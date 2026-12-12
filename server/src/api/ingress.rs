//! Only the immediate, explicitly trusted proxy may supply a visitor address.
//! The same check runs before HTTP rate limiting and WebSocket admission.
use axum::http::{HeaderMap, header};
use std::{
    net::IpAddr,
    sync::Arc,
    time::{Duration, Instant},
};
use tokio::{net::lookup_host, sync::Mutex, time::timeout};

/// Direct connections by default. A configured private proxy must own the
/// socket peer address and overwrite the selected visitor header.
#[derive(Clone, Default)]
pub struct Ingress(Mode);

#[derive(Clone, Default)]
enum Mode {
    #[default]
    Direct,
    Railway,
    Closed,
    Proxy(Arc<Proxy>),
}

struct Proxy {
    host: String,
    header: &'static str,
    origin: String,
    addresses: Mutex<Option<(Instant, Vec<IpAddr>)>>,
}

impl Ingress {
    pub(crate) fn from_env() -> Result<Self, crate::schedule::Error> {
        let read = |name| match std::env::var(name) {
            Ok(value) => Ok(Some(value)),
            Err(std::env::VarError::NotPresent) => Ok(None),
            Err(_) => Err("Ingress settings must be UTF-8"),
        };
        let railway = match read("TRUST_RAILWAY_EDGE")?.as_deref() {
            None | Some("false") => false,
            Some("true") if std::env::var_os("RAILWAY_PUBLIC_DOMAIN").is_some() => true,
            _ => return Err("Invalid TRUST_RAILWAY_EDGE or missing Railway domain".into()),
        };
        Self::configure(
            railway,
            read("TRUSTED_PROXY_HOST")?.as_deref(),
            read("PROXY_CLIENT_IP_HEADER")?.as_deref(),
            read("PUBLIC_ORIGIN")?.as_deref(),
        )
    }

    fn configure(
        railway: bool,
        proxy: Option<&str>,
        header: Option<&str>,
        origin: Option<&str>,
    ) -> Result<Self, crate::schedule::Error> {
        if proxy.is_none() && header.is_none() && origin.is_none() {
            return Ok(Self(if railway { Mode::Railway } else { Mode::Direct }));
        }
        if railway {
            return Err("Configure only one trusted ingress".into());
        }
        let host = proxy.ok_or("TRUSTED_PROXY_HOST is required")?;
        if host.parse::<IpAddr>().is_err()
            && (host.len() > 253
                || host.split('.').any(|label| {
                    label.is_empty()
                        || label.len() > 63
                        || label.starts_with('-')
                        || label.ends_with('-')
                        || !label
                            .bytes()
                            .all(|b| b.is_ascii_alphanumeric() || b == b'-')
                }))
        {
            return Err("TRUSTED_PROXY_HOST must be one host or IP without a port".into());
        }
        let header = match header {
            Some("cf-connecting-ip") => "cf-connecting-ip",
            Some("x-real-ip") => "x-real-ip",
            _ => return Err("Set PROXY_CLIENT_IP_HEADER to cf-connecting-ip or x-real-ip".into()),
        };
        // A connector can be provisioned before DNS. Only health probes work
        // until the operator explicitly names the external HTTPS origin.
        let Some(origin) = origin else {
            return Ok(Self(Mode::Closed));
        };
        if !origin.starts_with("https://")
            || !reqwest::Url::parse(origin)
                .is_ok_and(|url| url.origin().ascii_serialization() == origin)
        {
            return Err("PUBLIC_ORIGIN must be a canonical HTTPS origin without a path".into());
        }
        Ok(Self(Mode::Proxy(Arc::new(Proxy {
            host: host.to_owned(),
            header,
            origin: origin.to_owned(),
            addresses: Mutex::default(),
        }))))
    }

    pub(super) async fn client_ip(
        &self,
        peer: Option<IpAddr>,
        headers: &HeaderMap,
    ) -> Result<Option<IpAddr>, ()> {
        let name = match &self.0 {
            Mode::Direct => return Ok(peer.map(|ip| ip.to_canonical())),
            Mode::Closed => return Err(()),
            Mode::Railway => "x-real-ip",
            Mode::Proxy(proxy) => {
                if single(headers, header::HOST.as_str())? != &proxy.origin["https://".len()..]
                    || (headers.contains_key(header::ORIGIN)
                        && single(headers, header::ORIGIN.as_str())? != proxy.origin)
                    || !proxy.matches(peer.ok_or(())?.to_canonical()).await
                {
                    return Err(());
                }
                proxy.header
            }
        };
        let ip = single(headers, name)?.parse::<IpAddr>().map_err(|_| ())?;
        Ok(Some(ip.to_canonical()))
    }
}

fn single<'a>(headers: &'a HeaderMap, name: &str) -> Result<&'a str, ()> {
    let mut values = headers.get_all(name).iter();
    let value = values.next().ok_or(())?;
    if values.next().is_some() {
        return Err(());
    }
    value.to_str().map_err(|_| ())
}

impl Proxy {
    async fn matches(&self, peer: IpAddr) -> bool {
        // A redeployed connector can get a new address. Coalesce lookups,
        // cache failures briefly, and never use stale addresses on DNS errors.
        let mut cache = self.addresses.lock().await;
        if let Some((until, addresses)) = cache.as_ref()
            && Instant::now() < *until
        {
            return addresses.contains(&peer);
        }
        let addresses: Vec<_> =
            match timeout(Duration::from_secs(2), lookup_host((self.host.as_str(), 0))).await {
                Ok(Ok(found)) => found.map(|addr| addr.ip().to_canonical()).collect(),
                _ => Vec::new(),
            };
        let matches = addresses.contains(&peer);
        let ttl = if addresses.is_empty() { 2 } else { 15 };
        *cache = Some((Instant::now() + Duration::from_secs(ttl), addresses));
        matches
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{
        api::{Admission, router},
        service::{AppState, Settings},
    };
    use axum::{
        body::Body,
        extract::ConnectInfo,
        http::{Request, StatusCode},
    };
    use std::net::SocketAddr;
    use tower::ServiceExt;

    const HOST: &str = "board.example";
    const ORIGIN: &str = "https://board.example";
    const HEADER: &str = "cf-connecting-ip";
    const PROXY: &str = "127.0.0.1";

    fn ingress(origin: Option<&str>) -> Ingress {
        Ingress::configure(false, Some(PROXY), Some(HEADER), origin).unwrap()
    }

    fn headers() -> HeaderMap {
        let mut headers = HeaderMap::new();
        headers.insert(header::HOST, HOST.parse().unwrap());
        headers.insert(header::ORIGIN, ORIGIN.parse().unwrap());
        headers.insert(HEADER, "192.0.2.4".parse().unwrap());
        headers.insert("x-forwarded-for", "192.0.2.5".parse().unwrap());
        headers.insert("x-real-ip", "192.0.2.6".parse().unwrap());
        headers
    }

    #[test]
    fn invalid_and_conflicting_trust_settings_fail_at_startup() {
        for origin in [
            "http://board.example",
            "https://board.example/",
            "https://user@board.example",
            "https://board.example/path",
            "",
        ] {
            assert!(Ingress::configure(false, Some(PROXY), Some(HEADER), Some(origin)).is_err());
        }
        for (railway, host, header) in [
            (true, Some(PROXY), Some(HEADER)),
            (false, None, Some(HEADER)),
            (false, Some(PROXY), None),
            (false, Some(PROXY), Some("x-forwarded-for")),
            (false, Some("https://proxy/"), Some(HEADER)),
        ] {
            assert!(Ingress::configure(railway, host, header, Some(ORIGIN)).is_err());
        }
    }

    #[tokio::test]
    async fn ingress_modes_only_use_their_own_source() {
        let peer = Some(PROXY.parse().unwrap());
        let h = headers();
        assert_eq!(Ingress::default().client_ip(peer, &h).await, Ok(peer));
        let railway = Ingress::configure(true, None, None, None).unwrap();
        assert_eq!(
            railway.client_ip(peer, &h).await,
            Ok(Some("192.0.2.6".parse().unwrap()))
        );
        let policy = ingress(Some(ORIGIN));
        assert_eq!(
            policy.client_ip(peer, &h).await,
            Ok(Some("192.0.2.4".parse().unwrap()))
        );
        assert!(policy.client_ip(None, &h).await.is_err());
        assert!(
            policy
                .client_ip(Some("127.0.0.2".parse().unwrap()), &h)
                .await
                .is_err()
        );
        let mut h = h;
        h.remove(header::ORIGIN);
        h.insert(HEADER, "::ffff:192.0.2.4".parse().unwrap());
        assert_eq!(
            policy.client_ip(peer, &h).await,
            Ok(Some("192.0.2.4".parse().unwrap()))
        );
    }

    #[tokio::test]
    async fn proxy_rejects_missing_ambiguous_or_cross_site_headers() {
        let policy = ingress(Some(ORIGIN));
        let peer = Some(PROXY.parse().unwrap());
        for name in ["host", "origin", HEADER] {
            let mut h = headers();
            h.append(name, h[name].clone());
            assert!(policy.client_ip(peer, &h).await.is_err());
        }
        for (name, value) in [
            ("host", "wrong.example"),
            ("origin", "https://wrong.example"),
            (HEADER, "bad"),
            (HEADER, "192.0.2.4, 192.0.2.5"),
        ] {
            let mut h = headers();
            h.insert(name, value.parse().unwrap());
            assert!(policy.client_ip(peer, &h).await.is_err());
        }
        let mut h = headers();
        h.remove(HEADER);
        assert!(policy.client_ip(peer, &h).await.is_err());
    }

    #[tokio::test]
    async fn source_limits_are_independent_behind_one_connector() {
        let admission = Admission::new(ingress(Some(ORIGIN)));
        let peer = Some(PROXY.parse().unwrap());
        let mut h = headers();
        let first = admission.ingress.client_ip(peer, &h).await.unwrap();
        assert!((0..600).all(|_| admission.allow(first)));
        assert!((0..6000).all(|_| !admission.allow(first)));
        h.insert(HEADER, "2001:db8::1".parse().unwrap());
        assert!(admission.allow(admission.ingress.client_ip(peer, &h).await.unwrap()));
    }

    #[tokio::test]
    async fn only_health_checks_work_before_an_origin_is_chosen() {
        let state = AppState::new(Settings {
            ingress: ingress(None),
            ..Settings::default()
        })
        .unwrap();
        let app = router(state, None);
        for (path, expected) in [
            ("/health/ready", StatusCode::OK),
            ("/health/live", StatusCode::OK),
            ("/", StatusCode::FORBIDDEN),
            ("/api/v1/capabilities", StatusCode::FORBIDDEN),
            ("/api/v1/board/stream", StatusCode::FORBIDDEN),
            ("/api/v1/board/updates", StatusCode::FORBIDDEN),
        ] {
            let mut req = Request::builder()
                .uri(path)
                .extension(ConnectInfo(SocketAddr::from(([127, 0, 0, 1], 5050))))
                .body(Body::empty())
                .unwrap();
            *req.headers_mut() = headers();
            let response = app.clone().oneshot(req).await.unwrap();
            assert_eq!(response.status(), expected, "{path}");
            assert_eq!(response.headers()["cache-control"], "no-store");
        }
    }
}
