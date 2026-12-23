use jiff::{SignedDuration, Timestamp};
use serde::{Deserialize, Serialize};
use std::collections::HashSet;

pub const MAX_CARDS: usize = 12;
pub const CATALOG_VERSION: &str = "chicago-2026-09-14";

#[derive(Clone, Copy, Debug, Eq, PartialEq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ProviderId {
    CtaBus,
    CtaRail,
    Metra,
    Divvy,
    Lime,
    Spin,
    Unknown,
}
impl ProviderId {
    pub fn name(self) -> &'static str {
        match self {
            Self::CtaBus => "cta_bus",
            Self::CtaRail => "cta_rail",
            Self::Metra => "metra",
            Self::Divvy => "divvy",
            Self::Lime => "lime",
            Self::Spin => "spin",
            Self::Unknown => "unknown",
        }
    }
}
#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum ConnectionState {
    Enabled,
    Unavailable,
    Pending,
    Disabled,
}
#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum ActiveSource {
    Realtime,
    Schedule,
    None,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Place {
    pub id: String,
    pub provider_id: ProviderId,
    pub source_id: String,
    pub kind: String,
    pub name: String,
    pub lat: f64,
    pub lon: f64,
    pub routes: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub direction: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub color: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Catalog {
    pub version: String,
    pub places: Vec<Place>,
    pub coverage_note: String,
}

#[derive(Clone, Debug, Serialize)]
pub struct Provider {
    pub id: ProviderId,
    pub name: String,
    pub connection_state: ConnectionState,
    pub realtime_configured: bool,
    pub active_source: ActiveSource,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub schedule: Option<crate::schedule::ScheduleInfo>,
    pub message: String,
    pub attribution: String,
    pub terms_url: String,
}

#[derive(Copy, Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Age {
    Fresh,
    Stale,
    Unavailable,
}
#[derive(Copy, Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum CardState {
    Ready,
    Loading,
    Empty,
    Unavailable,
    Stale,
    NotConnected,
    Removed,
}
/// A departure carries exactly one clock. Keep both v1 JSON keys for existing displays.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum EventTime {
    Prediction(Timestamp),
    Schedule(Timestamp),
}
impl EventTime {
    pub fn instant(self) -> Timestamp {
        match self {
            Self::Prediction(t) | Self::Schedule(t) => t,
        }
    }
}
impl Serialize for EventTime {
    fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        use serde::ser::SerializeStruct;
        let (basis, expected, scheduled) = match self {
            Self::Prediction(at) => ("prediction", Some(at), None),
            Self::Schedule(at) => ("schedule", None, Some(at)),
        };
        let mut fields = serializer.serialize_struct("EventTime", 3)?;
        fields.serialize_field("time_basis", basis)?;
        fields.serialize_field("expected_at", &expected)?;
        fields.serialize_field("scheduled_at", &scheduled)?;
        fields.end()
    }
}
#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum EventKind {
    Arrival,
    Departure,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Freshness {
    pub fetched_at: Timestamp,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub source_observed_at: Option<Timestamp>,
    pub stale_at: Timestamp,
    pub expires_at: Timestamp,
    pub state: Age,
}
impl Freshness {
    pub fn new(now: Timestamp, source: Option<Timestamp>, stale_s: i64, expire_s: i64) -> Self {
        // A provider timestamp cannot extend the time we trust a response.
        let basis = source.unwrap_or(now).min(now);
        let mut value = Self {
            fetched_at: now,
            source_observed_at: source,
            stale_at: basis + SignedDuration::from_secs(stale_s),
            expires_at: basis + SignedDuration::from_secs(expire_s),
            state: Age::Fresh,
        };
        value.update(now);
        value
    }
    pub fn update(&mut self, now: Timestamp) {
        self.state = if now >= self.expires_at {
            Age::Unavailable
        } else if now >= self.stale_at {
            Age::Stale
        } else {
            Age::Fresh
        };
    }
}

#[derive(Clone, Debug, Serialize)]
pub struct TransitEvent {
    pub id: String,
    pub route: String,
    pub destination: String,
    #[serde(flatten)]
    pub time: EventTime,
    pub status: &'static str,
    pub approaching: bool,
    pub event_kind: EventKind,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub color: Option<String>,
    pub freshness: Freshness,
}

#[derive(Clone)]
pub struct CtaSnapshot {
    pub freshness: Freshness,
    pub rail_mapped: bool,
    pub stops: std::collections::HashMap<String, Vec<TransitEvent>>,
}

#[derive(Clone, Debug, Serialize)]
pub struct TransitPosition {
    pub id: String,
    pub provider_id: ProviderId,
    pub route: String,
    pub lat: f64,
    pub lon: f64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub bearing: Option<f32>,
    /// Seconds from the observation, latitude, longitude. The reported point stays at t=0.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub estimate: Vec<[f64; 3]>,
    pub freshness: Freshness,
}

#[derive(Clone, Debug, Serialize)]
pub struct PositionSnapshot {
    pub freshness: Freshness,
    pub vehicles: Vec<TransitPosition>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Vehicle {
    pub id: String,
    pub lat: f64,
    pub lon: f64,
    #[serde(rename = "type")]
    pub vehicle_type: String,
    pub distance_m: f64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub location_label: Option<String>,
    pub freshness: Freshness,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Availability {
    pub classic: Option<u32>,
    pub electric: Option<u32>,
    pub scooters: Option<u32>,
    pub docks: Option<u32>,
    pub rental_state: String,
}

#[derive(Clone, Debug, Serialize)]
pub struct BoardCard {
    pub id: String,
    pub kind: String,
    pub title: String,
    pub subtitle: String,
    pub provider_id: ProviderId,
    pub state: CardState,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub place: Option<Place>,
    pub events: Vec<TransitEvent>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub availability: Option<Availability>,
    pub vehicles: Vec<Vehicle>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub freshness: Option<Freshness>,
    pub alerts: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub schedule: Option<crate::schedule::ScheduleInfo>,
}
impl BoardCard {
    pub fn set(&mut self, state: CardState, message: impl Into<String>) {
        self.state = state;
        self.message = Some(message.into());
    }
    pub fn observation(&mut self, mut fresh: Freshness, now: Timestamp, empty: bool, failed: bool) {
        fresh.update(now);
        self.state = match fresh.state {
            Age::Unavailable => CardState::Unavailable,
            Age::Stale => CardState::Stale,
            Age::Fresh if failed => CardState::Stale,
            Age::Fresh if empty => CardState::Empty,
            Age::Fresh => CardState::Ready,
        };
        self.freshness = Some(fresh);
        match self.state {
            CardState::Unavailable => {
                self.message = Some("The last observation expired. Waiting for fresh data.".into())
            }
            CardState::Stale if failed => {
                self.message = Some(
                    "The latest refresh failed. Showing the last observation until it expires."
                        .into(),
                )
            }
            _ => {}
        }
    }
    pub fn placeholder(id: &str, place: Option<Place>) -> Self {
        Self {
            id: id.into(),
            kind: place.as_ref().map_or("bus_stop".into(), |p| p.kind.clone()),
            title: place
                .as_ref()
                .map_or("Selection no longer available".into(), |p| p.name.clone()),
            subtitle: place
                .as_ref()
                .and_then(|p| p.direction.clone())
                .unwrap_or_default(),
            provider_id: place
                .as_ref()
                .map_or(ProviderId::Unknown, |p| p.provider_id),
            state: CardState::Loading,
            message: None,
            place,
            events: vec![],
            availability: None,
            vehicles: vec![],
            freshness: None,
            alerts: vec![],
            schedule: None,
        }
    }
}

#[derive(Clone, Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Selection {
    pub id: String,
    pub place_id: String,
    pub route: Option<String>,
    pub destination: Option<String>,
    pub limit: usize,
}
#[derive(Clone, Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct VehicleRule {
    pub id: String,
    pub provider_id: ProviderId,
    #[serde(rename = "type")]
    pub vehicle_type: String,
    pub radius_m: u32,
    pub limit: usize,
}
#[derive(Clone, Copy, Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Origin {
    pub lat: f64,
    pub lon: f64,
}
impl Origin {
    pub fn valid(self) -> bool {
        self.lat.is_finite()
            && self.lon.is_finite()
            && (41.60..=42.10).contains(&self.lat)
            && (-88.00..=-87.45).contains(&self.lon)
    }
}
#[derive(Clone, Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct BoardQuery {
    #[serde(default)]
    pub include_positions: bool,
    pub selections: Vec<Selection>,
    pub vehicle_rules: Vec<VehicleRule>,
    pub origin: Option<Origin>,
}
impl Selection {
    pub fn limit_events(
        &self,
        events: impl Iterator<Item = TransitEvent>,
    ) -> impl Iterator<Item = TransitEvent> {
        let mut counts = std::collections::HashMap::new();
        events
            .filter(move |e| {
                let count = counts
                    .entry((e.route.clone(), e.destination.clone()))
                    .or_insert(0);
                *count += 1;
                *count <= self.limit.max(2)
            })
            .take(100)
    }
}

fn valid_id(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= 128
        && s.bytes()
            .all(|c| c.is_ascii_alphanumeric() || b"-_:".contains(&c))
}
fn valid_filter(s: &Option<String>) -> bool {
    s.as_ref()
        .is_none_or(|x| !x.trim().is_empty() && x.len() <= 120 && !x.chars().any(char::is_control))
}
impl BoardQuery {
    pub fn validate(&self) -> Result<(), &'static str> {
        if self.selections.len() + self.vehicle_rules.len() > MAX_CARDS
            || self.vehicle_rules.len() > 3
        {
            return Err("A board supports 12 cards and up to 3 vehicle rules.");
        }
        if self.origin.is_some_and(|p| !p.valid()) {
            return Err("Choose a location in the Chicago area.");
        }
        if !self.vehicle_rules.is_empty() && self.origin.is_none() {
            return Err("Vehicle rules require an origin.");
        }
        let mut ids = HashSet::new();
        for selection in &self.selections {
            if !valid_id(&selection.id)
                || !valid_id(&selection.place_id)
                || !(1..=5).contains(&selection.limit)
                || !valid_filter(&selection.route)
                || !valid_filter(&selection.destination)
                || !ids.insert(&selection.id)
            {
                return Err("Invalid or duplicate selection.");
            }
        }
        for rule in &self.vehicle_rules {
            if !valid_id(&rule.id)
                || !ids.insert(&rule.id)
                || rule.provider_id != ProviderId::Divvy
                || !["electric", "scooter"].contains(&rule.vehicle_type.as_str())
                || !(100..=2000).contains(&rule.radius_m)
                || !(1..=5).contains(&rule.limit)
            {
                return Err("Invalid vehicle rule.");
            }
        }
        Ok(())
    }
}

#[derive(Serialize)]
pub struct BoardResponse {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub transit_positions: Option<PositionSnapshot>,
    pub schema_version: u8,
    pub server_time: Timestamp,
    pub next_poll_after_s: u32,
    pub catalog_version: String,
    pub cards: Vec<BoardCard>,
    pub providers: Vec<Provider>,
    pub attributions: Vec<String>,
}

pub fn distance_m(origin: Origin, lat: f64, lon: f64) -> f64 {
    let p = origin.lat.to_radians();
    let q = lat.to_radians();
    let h = ((q - p) / 2.0).sin().powi(2)
        + p.cos() * q.cos() * ((lon - origin.lon).to_radians() / 2.0).sin().powi(2);
    12_742_000.0 * h.sqrt().atan2((1.0 - h).sqrt())
}

pub fn route_color(route: &str) -> Option<String> {
    Some(
        match route {
            "Red" => "#c60c30",
            "Blue" => "#00a1de",
            "Brn" | "Brown" => "#62361b",
            "G" | "Green" => "#009b3a",
            "Org" | "Orange" => "#f9461c",
            "P" | "Pexp" | "Purple" => "#522398",
            "Pink" => "#e27ea6",
            "Y" | "Yellow" => "#f9e300",
            _ => return None,
        }
        .into(),
    )
}

pub fn route_name(route: &str) -> String {
    match route {
        "Brn" => "Brown",
        "G" => "Green",
        "Org" => "Orange",
        "P" | "Pexp" => "Purple",
        "Y" => "Yellow",
        other => other,
    }
    .into()
}
