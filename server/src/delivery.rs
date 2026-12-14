//! Stateless HTTP deltas and a bounded, single-subscription WebSocket.
//! Only section digests survive between updates. No board registry, history,
//! client coordinates in URLs, or unbounded queue of messages.
use crate::{domain::*, service::AppState};
use axum::{
    Extension, Json,
    extract::{
        State,
        ws::{Message, WebSocket, WebSocketUpgrade},
    },
    http::{HeaderMap, StatusCode, header},
    response::{IntoResponse, Response},
};
use flate2::{Compression, write::GzEncoder};
use jiff::Timestamp;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    collections::HashMap,
    net::IpAddr,
    sync::{
        Arc, Mutex,
        atomic::{AtomicUsize, Ordering},
    },
    time::Duration,
};
use tokio::time::{Instant, sleep_until, timeout};

#[derive(Default, Clone, Copy)]
pub(crate) struct Feeds {
    pub catalog: u64,
    pub cta: u64,
    pub positions: u64,
    pub divvy: u64,
}

#[derive(Serialize)]
struct Details<'a> {
    id: &'a str,
    kind: &'a str,
    title: &'a str,
    subtitle: &'a str,
    provider_id: ProviderId,
    #[serde(skip_serializing_if = "Option::is_none")]
    place: Option<&'a Place>,
}

#[derive(Serialize)]
struct Metadata<'a> {
    catalog_version: &'a str,
    providers: &'a [Provider],
    attributions: &'a [String],
    cards: Vec<Details<'a>>,
}

#[derive(Serialize)]
struct Live<'a> {
    state: CardState,
    #[serde(skip_serializing_if = "Option::is_none")]
    message: Option<&'a str>,
    events: &'a [TransitEvent],
    vehicles: &'a [Vehicle],
    #[serde(skip_serializing_if = "Option::is_none")]
    availability: Option<&'a Availability>,
    #[serde(skip_serializing_if = "Option::is_none")]
    freshness: Option<&'a Freshness>,
    alerts: &'a [String],
    #[serde(skip_serializing_if = "Option::is_none")]
    schedule: Option<&'a crate::schedule::ScheduleInfo>,
}

#[derive(Serialize)]
struct Frame<'a> {
    seq: u64,
    server_time: Timestamp,
    next_poll_after_s: u32,
    #[serde(skip_serializing_if = "Option::is_none")]
    metadata: Option<Metadata<'a>>,
    // Missing means unchanged. JSON null explicitly removes expired positions.
    #[serde(skip_serializing_if = "Option::is_none")]
    positions: Option<&'a Option<PositionSnapshot>>,
    cards: Vec<Option<Live<'a>>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    revisions: Option<&'a [String]>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Poll {
    query: BoardQuery,
    #[serde(default)]
    revisions: Vec<String>,
}

// These content fingerprints are cache hints, never credentials. A client
// supplying an arbitrary digest can only omit a section from its own response.
fn changed<T: Serialize>(
    data: T,
    old: &[String],
    next: &mut Vec<String>,
) -> Result<Option<T>, serde_json::Error> {
    let mut hash = Sha256::new();
    serde_json::to_writer(&mut hash, &data)?;
    let digest = format!("{:x}", hash.finalize());
    let tag = &digest[..32];
    let same = old.get(next.len()).is_some_and(|s| s == tag);
    next.push(tag.to_owned());
    Ok((!same).then_some(data))
}

struct Update {
    transit: Option<crate::metrics::Transit>,
    bytes: Vec<u8>,
    revisions: Vec<String>,
    after: u32,
}

fn encode(
    board: BoardResponse,
    old: &[String],
    seq: u64,
    stream: bool,
) -> Result<Update, crate::schedule::Error> {
    let transit = if stream && seq == 0 {
        crate::metrics::classify(&board.cards)
    } else {
        None
    };
    let mut revisions = Vec::with_capacity(board.cards.len() + 2);
    let metadata = changed(
        Metadata {
            catalog_version: &board.catalog_version,
            providers: &board.providers,
            attributions: &board.attributions,
            cards: board
                .cards
                .iter()
                .map(|c| Details {
                    id: &c.id,
                    kind: &c.kind,
                    title: &c.title,
                    subtitle: &c.subtitle,
                    provider_id: c.provider_id,
                    place: c.place.as_ref(),
                })
                .collect(),
        },
        old,
        &mut revisions,
    )?;
    let positions = changed(&board.transit_positions, old, &mut revisions)?;
    let mut cards = Vec::with_capacity(board.cards.len());
    for c in &board.cards {
        cards.push(changed(
            Live {
                state: c.state,
                message: c.message.as_deref(),
                events: &c.events,
                vehicles: &c.vehicles,
                availability: c.availability.as_ref(),
                freshness: c.freshness.as_ref(),
                alerts: &c.alerts,
                schedule: c.schedule.as_ref(),
            },
            old,
            &mut revisions,
        )?);
    }
    let after = board.next_poll_after_s;
    let frame = Frame {
        seq,
        server_time: board.server_time,
        next_poll_after_s: after,
        metadata,
        positions,
        cards,
        revisions: (!stream).then_some(&revisions),
    };
    let bytes = if stream && old == revisions {
        Vec::new()
    } else if stream {
        let mut gz = GzEncoder::new(Vec::new(), Compression::new(4));
        serde_json::to_writer(&mut gz, &frame)?;
        gz.finish()?
    } else {
        serde_json::to_vec(&frame)?
    };
    Ok(Update {
        transit,
        bytes,
        revisions,
        after,
    })
}

async fn update(
    state: &AppState,
    query: BoardQuery,
    old: Vec<String>,
    seq: u64,
    stream: bool,
) -> Result<Update, StatusCode> {
    let board = state
        .board(query, Timestamp::now())
        .await
        .map_err(|_| StatusCode::SERVICE_UNAVAILABLE)?;
    tokio::task::spawn_blocking(move || encode(board, &old, seq, stream))
        .await
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)
}
pub(crate) async fn poll(
    State(state): State<AppState>,
    payload: Result<Json<Poll>, axum::extract::rejection::JsonRejection>,
) -> Response {
    let Ok(Json(req)) = payload else {
        return crate::api::error(StatusCode::BAD_REQUEST, "Invalid update request.");
    };
    if req.query.validate().is_err()
        || (!req.revisions.is_empty()
            && (req.revisions.len()
                != req.query.selections.len() + req.query.vehicle_rules.len() + 2
                || req
                    .revisions
                    .iter()
                    .any(|s| s.len() != 32 || !s.bytes().all(|b| b.is_ascii_hexdigit()))))
    {
        return crate::api::error(StatusCode::BAD_REQUEST, "Invalid board or revisions.");
    }
    let initial = req.revisions.is_empty();
    match update(&state, req.query, req.revisions, 0, false).await {
        Ok(packet) => {
            state.metrics.count(if initial {
                crate::metrics::Count::InitialPoll
            } else {
                crate::metrics::Count::FollowupPoll
            });
            ([(header::CONTENT_TYPE, "application/json")], packet.bytes).into_response()
        }
        Err(status) => crate::api::retry(status, "Board unavailable.", 2),
    }
}

#[derive(Clone, Copy)]
pub(crate) struct Peer(pub IpAddr);

const MAX_STREAMS: usize = 1200;
const RESERVED_FILES: usize = 256;

fn stream_capacity(soft: usize) -> usize {
    soft.saturating_sub(RESERVED_FILES).min(MAX_STREAMS)
}

// Linux containers often start with only 1,024 descriptors. Leave room for
// HTTP, collectors and the timetable database even when all slots are taken.
#[cfg(target_os = "linux")]
fn file_budget() -> usize {
    use rustix::process::{Resource, Rlimit, getrlimit, setrlimit};
    let limits = getrlimit(Resource::Nofile);
    let wanted = (MAX_STREAMS + RESERVED_FILES) as u64;
    let target = limits.maximum.unwrap_or(wanted).min(wanted);
    let current = limits.current.unwrap_or(wanted);
    if current < target
        && setrlimit(
            Resource::Nofile,
            Rlimit {
                current: Some(target),
                ..limits
            },
        )
        .is_ok()
    {
        return target as usize;
    }
    current.min(wanted) as usize
}

#[cfg(not(target_os = "linux"))]
fn file_budget() -> usize {
    MAX_STREAMS + RESERVED_FILES
}

#[derive(Default)]
struct Counts {
    limit: usize,
    active: usize,
    per_ip: HashMap<IpAddr, usize>,
}
#[derive(Clone)]
pub(crate) struct Connections(Arc<Mutex<Counts>>);
struct Lease {
    connections: Connections,
    ip: IpAddr,
}

impl Connections {
    pub(crate) fn new(metrics: &crate::metrics::Metrics) -> Self {
        let limit = stream_capacity(file_budget());
        metrics.set_stream_limit(limit);
        Self(Arc::new(Mutex::new(Counts {
            limit,
            ..Counts::default()
        })))
    }

    fn reserve(&self, ip: IpAddr) -> Option<Lease> {
        let mut counts = self.0.lock().ok()?;
        if counts.active >= counts.limit
            || counts.per_ip.get(&ip).copied().unwrap_or_default() >= 128
        {
            return None;
        }
        counts.active += 1;
        *counts.per_ip.entry(ip).or_default() += 1;
        Some(Lease {
            connections: self.clone(),
            ip,
        })
    }
}
impl Drop for Lease {
    fn drop(&mut self) {
        if let Ok(mut counts) = self.connections.0.lock() {
            counts.active -= 1;
            if let Some(n) = counts.per_ip.get_mut(&self.ip) {
                *n -= 1;
                if *n == 0 {
                    counts.per_ip.remove(&self.ip);
                }
            }
        }
    }
}

fn allowed_origin(headers: &HeaderMap) -> bool {
    let Some(host) = headers.get(header::HOST).and_then(|s| s.to_str().ok()) else {
        return false;
    };
    let Some(origin) = headers.get(header::ORIGIN).and_then(|s| s.to_str().ok()) else {
        return false;
    };
    if headers.get_all(header::ORIGIN).iter().count() != 1 {
        return false;
    }
    let Ok(url) = reqwest::Url::parse(origin) else {
        return false;
    };
    let local = matches!(url.host_str(), Some("127.0.0.1" | "localhost" | "[::1]"));
    url.origin().ascii_serialization() == origin
        && (origin == format!("https://{host}") || (local && origin == format!("http://{host}")))
}
pub(crate) async fn stream(
    State(state): State<AppState>,
    Extension(connections): Extension<Connections>,
    Extension(Peer(ip)): Extension<Peer>,
    headers: HeaderMap,
    ws: WebSocketUpgrade,
) -> Response {
    if !allowed_origin(&headers) {
        return StatusCode::FORBIDDEN.into_response();
    }
    let Some(lease) = connections.reserve(ip) else {
        return StatusCode::TOO_MANY_REQUESTS.into_response();
    };
    ws.read_buffer_size(4096)
        .write_buffer_size(0)
        .max_write_buffer_size(1024 * 1024)
        .max_message_size(16 * 1024)
        .max_frame_size(16 * 1024)
        .on_upgrade(move |socket| async move {
            let _lease = lease;
            serve(socket, state).await;
        })
}

const WRITE_TIMEOUT: Duration = Duration::from_secs(5);
async fn send(socket: &mut WebSocket, msg: Message) -> bool {
    matches!(timeout(WRITE_TIMEOUT, socket.send(msg)).await, Ok(Ok(())))
}

async fn serve(mut socket: WebSocket, state: AppState) {
    let Ok(Some(Ok(Message::Text(input)))) = timeout(Duration::from_secs(5), socket.recv()).await
    else {
        return;
    };
    let Ok(query) = serde_json::from_str::<BoardQuery>(&input) else {
        return;
    };
    if query.validate().is_err() {
        return;
    }
    let started = Instant::now();
    state.metrics.count(crate::metrics::Count::Subscription);
    let mut _open = None;
    drop(input);
    let cta = query
        .selections
        .iter()
        .any(|s| s.place_id.starts_with("cta:"));
    let divvy = !query.vehicle_rules.is_empty()
        || query
            .selections
            .iter()
            .any(|s| s.place_id.starts_with("divvy:"));
    let mut rx = state.updates.subscribe();
    let mut old = Vec::new();
    let mut seq = 0;
    static PHASE: AtomicUsize = AtomicUsize::new(0);
    // Shift subscribers across a four-second window after a collector publishes.
    let stagger = Duration::from_millis((PHASE.fetch_add(157, Ordering::Relaxed) % 4000) as u64);
    let mut heartbeat = Instant::now() + Duration::from_secs(30);
    let mut waiting = false;
    loop {
        let feeds = *rx.borrow_and_update();
        let Ok(packet) = update(&state, query.clone(), old, seq, true).await else {
            if seq == 0 {
                state.metrics.failed_start();
            }
            return;
        };
        old = packet.revisions;
        if !packet.bytes.is_empty() {
            if !send(&mut socket, Message::Binary(packet.bytes.into())).await {
                if seq == 0 {
                    state.metrics.failed_start();
                }
                return;
            }
            if seq == 0 {
                _open = Some(state.metrics.opened(started.elapsed(), packet.transit));
            }
            seq += 1;
        }
        let start = Instant::now();
        let mut deadline = start + Duration::from_secs(packet.after.into()) + stagger;
        let mut coalescing = false;
        loop {
            tokio::select! {
                _ = sleep_until(deadline) => break,
                _ = sleep_until(heartbeat) => {
                    // Browser WebSocket APIs hide protocol pings. A one-byte
                    // heartbeat also lets a kiosk detect a lost connection.
                    if waiting || !send(&mut socket, Message::Ping(Default::default())).await
                        || !send(&mut socket, Message::Text(".".into())).await {
                        return
                    }
                    waiting = true;
                    heartbeat = Instant::now() + Duration::from_secs(30);
                }
                event = socket.recv() => match event {
                    Some(Ok(Message::Pong(_))) if waiting => waiting = false,
                    Some(Ok(Message::Close(_))) => {
                        // Poll once more to flush tungstenite's queued close reply.
                        let _ = timeout(WRITE_TIMEOUT, socket.recv()).await;
                        return
                    }
                    // Each connection accepts a single subscription.
                    _ => return,
                },
                result = rx.changed(), if !coalescing => {
                    if result.is_err() { return }
                    let next = *rx.borrow_and_update();
                    if feeds.catalog != next.catalog || (cta && feeds.cta != next.cta)
                        || (query.include_positions && feeds.positions != next.positions)
                        || (divvy && feeds.divvy != next.divvy) {
                        let earliest = start + Duration::from_secs(5);
                        deadline = deadline.min((Instant::now() + stagger).max(earliest));
                        coalescing = true;
                    }
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use flate2::read::GzDecoder;
    use serde_json::Value;

    #[test]
    fn only_same_origin_tls_or_loopback_can_subscribe() {
        let mut h = HeaderMap::new();
        h.insert(header::HOST, "display.example".parse().unwrap());
        assert!(!allowed_origin(&h));
        for origin in [
            "null",
            "https://other.example",
            "https://display.example:8443",
            "http://display.example",
            "https://display.example/path",
        ] {
            h.insert(header::ORIGIN, origin.parse().unwrap());
            assert!(!allowed_origin(&h));
        }
        h.insert(header::ORIGIN, "https://display.example".parse().unwrap());
        assert!(allowed_origin(&h));
        h.append(header::ORIGIN, "https://bad.example".parse().unwrap());
        assert!(!allowed_origin(&h));
        h.insert(header::ORIGIN, "http://127.0.0.1:8080".parse().unwrap());
        h.insert(header::HOST, "127.0.0.1:8080".parse().unwrap());
        assert!(allowed_origin(&h));
    }

    #[test]
    fn leave_room_for_files_and_http_even_on_constrained_hosts() {
        assert_eq!(stream_capacity(128), 0);
        assert_eq!(stream_capacity(1024), 768);
        assert_eq!(stream_capacity(1456), MAX_STREAMS);
        assert_eq!(stream_capacity(usize::MAX), MAX_STREAMS);
    }

    #[test]
    fn per_address_slots_return_on_drop() {
        let group = Connections::new(&Default::default());
        let ip = "127.0.0.1".parse().unwrap();
        let leases: Vec<_> = (0..128).map(|_| group.reserve(ip).unwrap()).collect();
        assert!(group.reserve(ip).is_none());
        assert!(group.reserve("127.0.0.2".parse().unwrap()).is_some());
        drop(leases);
        assert!(group.reserve(ip).is_some());
        assert!(group.0.lock().unwrap().per_ip.is_empty());
    }

    #[test]
    fn only_changed_sections_cross_the_wire_and_removed_positions_are_explicit() {
        let now = Timestamp::now();
        let board = |pos, state| {
            let mut card = BoardCard::placeholder("first", None);
            card.state = state;
            BoardResponse {
                schema_version: 1,
                catalog_version: "test".into(),
                server_time: now,
                next_poll_after_s: 30,
                cards: vec![card, BoardCard::placeholder("second", None)],
                transit_positions: pos,
                providers: vec![],
                attributions: vec![],
            }
        };
        let positions = Some(PositionSnapshot {
            freshness: Freshness::new(now, None, 30, 60),
            vehicles: vec![],
        });
        let first = encode(board(positions.clone(), CardState::Loading), &[], 0, true).unwrap();
        let initial: Value =
            serde_json::from_reader(GzDecoder::new(first.bytes.as_slice())).unwrap();
        assert_eq!(initial["metadata"]["cards"][0]["id"], "first");
        assert!(initial["positions"].is_object());
        let same = encode(
            board(positions, CardState::Loading),
            &first.revisions,
            1,
            true,
        )
        .unwrap();
        assert!(same.bytes.is_empty());
        let next = encode(
            board(None, CardState::Unavailable),
            &same.revisions,
            1,
            true,
        )
        .unwrap();
        let delta: Value = serde_json::from_reader(GzDecoder::new(next.bytes.as_slice())).unwrap();
        assert_eq!(delta["seq"], 1);
        assert!(delta.get("metadata").is_none());
        assert_eq!(delta.get("positions"), Some(&Value::Null));
        assert_eq!(delta["cards"][0]["state"], "unavailable");
        assert!(delta["cards"][1].is_null());
    }
}
