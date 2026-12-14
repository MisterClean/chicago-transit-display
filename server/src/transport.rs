use jiff::Timestamp;
use reqwest::{Client, Url};
use serde_json::Value;
use std::time::Duration;

// These errors never contain request URLs, API keys, payloads or submitted addresses.
#[derive(Clone, Debug)]
pub struct FeedError {
    pub message: &'static str,
    pub retry_after_s: Option<u64>,
}
impl FeedError {
    pub fn invalid() -> Self {
        Self {
            message: "The provider returned an unsupported or invalid response.",
            retry_after_s: None,
        }
    }
}

pub fn allowed_url(url: &Url) -> bool {
    url.scheme() == "https"
        && url.port_or_known_default() == Some(443)
        && url.username().is_empty()
        && url.password().is_none()
        && matches!(
            url.host_str(),
            Some(
                "www.transitchicago.com"
                    | "www.pacebus.com"
                    | "transitdata.transitchicago.com"
                    | "gbfs.divvybikes.com"
                    | "gbfs.lyft.com"
                    | "api.geocod.io"
                    | "data.cityofchicago.org"
                    | "schedules.metrarail.com"
            )
        )
}

// Select the provider explicitly, including in standalone importer binaries.
// Hybrid TLS 1.3 where supported, Web PKI validation on every connection.
fn provider() -> rustls::crypto::CryptoProvider {
    rustls::crypto::aws_lc_rs::default_provider()
}

pub fn https() -> reqwest::ClientBuilder {
    let provider = provider();
    let roots = rustls::RootCertStore::from_iter(webpki_roots::TLS_SERVER_ROOTS.iter().cloned());
    let tls = rustls::ClientConfig::builder_with_provider(provider.into())
        .with_safe_default_protocol_versions()
        .expect("AWS-LC supports the default TLS versions")
        .with_root_certificates(roots)
        .with_no_client_auth();
    Client::builder()
        .https_only(true)
        .use_preconfigured_tls(tls)
        .redirect(reqwest::redirect::Policy::none())
}

pub fn client() -> Result<Client, reqwest::Error> {
    https()
        .connect_timeout(Duration::from_secs(5))
        .timeout(Duration::from_secs(12))
        .user_agent("ChicagoTransitDisplay/0.1 (open-source Chicago mobility display)")
        .build()
}

fn retry_after_seconds(value: &str, now: Timestamp) -> Option<u64> {
    if let Ok(seconds) = value.parse::<u64>() {
        return Some(seconds.clamp(1, 86400));
    }
    let at = jiff::fmt::rfc2822::parse(value).ok()?.timestamp();
    Some((at.as_second() - now.as_second()).clamp(1, 86400) as u64)
}

pub async fn bytes(client: &Client, url: Url, max_bytes: usize) -> Result<Vec<u8>, FeedError> {
    if !allowed_url(&url) {
        return Err(FeedError::invalid());
    }
    let mut response = client.get(url).send().await.map_err(|_| FeedError {
        message: "The provider could not be reached.",
        retry_after_s: None,
    })?;
    if !response.status().is_success() {
        let retry = response
            .headers()
            .get("retry-after")
            .and_then(|v| v.to_str().ok())
            .and_then(|v| retry_after_seconds(v, Timestamp::now()));
        return Err(FeedError {
            message: "The provider is temporarily unavailable or its credentials need attention.",
            retry_after_s: retry
                .or_else(|| matches!(response.status().as_u16(), 401 | 403).then_some(3600)),
        });
    }
    if response
        .content_length()
        .is_some_and(|n| n > max_bytes as u64)
    {
        return Err(FeedError::invalid());
    }
    let mut output = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(|_| FeedError::invalid())? {
        if output.len() + chunk.len() > max_bytes {
            return Err(FeedError::invalid());
        }
        output.extend_from_slice(&chunk);
    }
    Ok(output)
}

pub async fn json(client: &Client, url: Url, max_bytes: usize) -> Result<Value, FeedError> {
    serde_json::from_slice(&bytes(client, url, max_bytes).await?).map_err(|_| FeedError::invalid())
}

#[test]
fn retry_after_accepts_http_dates_and_bounds_delays() {
    let now = "2026-09-16T12:00:00Z".parse().unwrap();
    for (value, expected) in [
        ("Wed, 16 Sep 2026 12:00:45 GMT", Some(45)),
        ("Wed, 16 Sep 2026 11:59:00 GMT", Some(1)),
        ("15", Some(15)),
        ("999999", Some(86400)),
        ("invalid", None),
    ] {
        assert_eq!(retry_after_seconds(value, now), expected, "{value}");
    }
}

#[test]
fn upstream_tls_prefers_hybrid_key_exchange() {
    assert_eq!(
        provider().kx_groups[0].name(),
        rustls::NamedGroup::X25519MLKEM768
    );
}
