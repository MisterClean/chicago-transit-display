use crate::{
    catalog,
    domain::*,
    gtfs_realtime,
    providers::*,
    transport::{self, FeedError},
};
use chrono::{DateTime, Duration as ChronoDuration, Utc};
use reqwest::{Client, Url};
use serde_json::{Value, json};
use std::{collections::HashMap, sync::Arc, time::Duration};
use tokio::sync::{Notify, RwLock, Semaphore};

#[derive(Clone, Default)]
pub struct Settings {
    pub gtfs_rt_key: Option<String>,
    pub geocodio_key: Option<String>,
    pub divvy_enabled: bool,
}
impl Settings {
    pub fn from_env() -> Self {
        let key = |name| std::env::var(name).ok().filter(|v| !v.trim().is_empty());
        Self {
            gtfs_rt_key: key("CTA_GTFS_RT_API_KEY"),
            geocodio_key: key("GEOCODIO_API_KEY"),
            divvy_enabled: std::env::var("DIVVY_ENABLED").is_ok_and(|v| v == "true"),
        }
    }
    pub fn providers(&self, failed: &HashMap<String, &'static str>) -> Vec<Provider> {
        let cta_terms = "https://www.transitchicago.com/developers/terms/";
        [
            ("cta_bus", "CTA Bus", self.gtfs_rt_key.is_some(), "Add a CTA GTFS Realtime key to connect live predictions.", "Data provided by Chicago Transit Authority", cta_terms),
            ("cta_rail", "CTA Rail", self.gtfs_rt_key.is_some(), "Add a CTA GTFS Realtime key to connect live predictions.", "Data provided by Chicago Transit Authority", cta_terms),
            ("metra", "Metra", false, "Import the Metra schedule feed to show published departures. Realtime is not connected.", "Metra data. Not sponsored or operated by Metra.", "https://metra.com/sites/default/files/assets/developers/gtfs_license_agreement.pdf"),
            ("divvy", "Divvy", self.divvy_enabled, "Optional GBFS integration. Public launch requires confirmed live-data rights and any required written name/mark permission; see docs/mobility-compliance-review.md.", "Divvy availability data provided by Lyft / Divvy", "https://divvybikes.com/data-license-agreement"),
            ("lime", "Lime", false, "Disabled pending display and aggregation permission.", "Lime integration is not enabled", "https://www.li.me/legal/public-gbfs-terms"),
            ("spin", "Spin", false, "Disabled pending access, current service, and terms verification.", "Spin integration is not enabled", "https://www.spin.app/")
        ].into_iter().map(|(id, name, enabled, pending, attribution, terms)| Provider {
            id: id.into(), name: name.into(),
            realtime_configured: enabled, active_source: if enabled { "realtime" } else { "none" }.into(), schedule: None,
            connection_state: if !enabled { if ["lime", "spin"].contains(&id) { "disabled" } else { "pending" } } else if failed.contains_key(id) { "unavailable" } else { "enabled" }.into(),
            message: if enabled { failed.get(id).copied().unwrap_or("Connected adapter; live observations appear after the shared collector refreshes.") } else { pending }.into(),
            attribution: attribution.into(), terms_url: terms.into(),
        }).collect()
    }
    pub fn enabled(&self, id: &str) -> bool {
        match id {
            "cta_bus" | "cta_rail" => self.gtfs_rt_key.is_some(),
            "divvy" => self.divvy_enabled,
            _ => false,
        }
    }
}

pub struct Cache {
    pub schedules: Arc<crate::schedule::ScheduleStore>,
    pub schedule_refreshing: bool,
    pub schedule_error: Option<&'static str>,
    pub catalog: Catalog,
    pub places: HashMap<String, Place>,
    pub cta_demand: Option<DateTime<Utc>>,
    pub divvy_demand: Option<DateTime<Utc>>,
    pub cta: Option<CtaSnapshot>,
    pub stations: HashMap<String, StationSnapshot>,
    pub vehicles: Vec<Vehicle>,
    pub vehicles_freshness: Option<Freshness>,
    pub failed: HashMap<String, &'static str>,
    pub geocode_last_request: Option<DateTime<Utc>>,
    pub api_window_start: DateTime<Utc>,
    pub api_requests: u32,
}
impl Cache {
    pub fn new(catalog: Catalog) -> Self {
        Self {
            schedules: Arc::new(crate::schedule::ScheduleStore::default()),
            schedule_refreshing: false,
            schedule_error: None,
            places: catalog
                .places
                .iter()
                .map(|p| (p.id.clone(), p.clone()))
                .collect(),
            catalog,
            cta_demand: None,
            divvy_demand: None,
            cta: None,
            stations: HashMap::new(),
            vehicles: vec![],
            vehicles_freshness: None,
            failed: HashMap::new(),
            geocode_last_request: None,
            api_window_start: Utc::now(),
            api_requests: 0,
        }
    }
    pub fn cleanup(&mut self, now: DateTime<Utc>) {
        if self
            .cta_demand
            .is_some_and(|seen| seen <= now - ChronoDuration::minutes(5))
        {
            self.cta_demand = None;
        }
        if let Some(snapshot) = &mut self.cta
            && snapshot.freshness.expires_at <= now
        {
            snapshot.stops.clear();
        }
        for snapshot in self.stations.values_mut() {
            if snapshot.freshness.expires_at <= now {
                snapshot.availability = Availability {
                    classic: None,
                    electric: None,
                    scooters: None,
                    docks: None,
                    rental_state: "unknown".into(),
                };
            }
        }
        self.vehicles.retain(|v| v.freshness.expires_at > now);
    }
}
#[derive(Clone)]
pub struct AppState {
    pub settings: Settings,
    pub cache: Arc<RwLock<Cache>>,
    pub client: Client,
    pub geocode_slots: Arc<Semaphore>,
    pub(crate) cta_wake: Arc<Notify>,
}
impl AppState {
    pub fn new(settings: Settings) -> Result<Self, Box<dyn std::error::Error>> {
        let catalog = catalog::load()?;
        if catalog.places.is_empty() {
            return Err("Embedded catalog is empty".into());
        }
        Ok(Self {
            settings,
            cache: Arc::new(RwLock::new(Cache::new(catalog))),
            client: transport::client()?,
            geocode_slots: Arc::new(Semaphore::new(1)),
            cta_wake: Arc::new(Notify::new()),
        })
    }
    /// Install a fully validated store before starting collectors or accepting requests.
    pub fn with_schedules(
        mut self,
        schedules: crate::schedule::ScheduleStore,
    ) -> Result<Self, Box<dyn std::error::Error>> {
        schedules.validate()?;
        let mut catalog = catalog::load()?;
        schedules.enrich(&mut catalog);
        let mut cache = Cache::new(catalog);
        cache.schedules = Arc::new(schedules);
        self.cache = Arc::new(RwLock::new(cache));
        Ok(self)
    }
    pub fn providers(&self, cache: &Cache, now: DateTime<Utc>) -> Vec<Provider> {
        let mut providers = self.settings.providers(&cache.failed);
        for provider in &mut providers {
            if let Some(feed) = cache.schedules.feed(&provider.id) {
                provider.schedule = Some(feed.info.clone());
                if !provider.realtime_configured {
                    provider.active_source = "schedule".into();
                    provider.connection_state = if feed.covers(now) {
                        "enabled"
                    } else {
                        "unavailable"
                    }
                    .into();
                    provider.message = if feed.covers(now) { "Published schedules available; realtime is not connected." } else { "Published schedule is outside its coverage dates. Refresh the schedule feed." }.into();
                }
            } else if !provider.realtime_configured
                && ["cta_bus", "cta_rail", "metra"].contains(&provider.id.as_str())
            {
                if cache.schedule_refreshing {
                    provider.message =
                        "Downloading published schedules. Departures will appear automatically."
                            .into();
                } else if let Some(error) = cache.schedule_error {
                    provider.message = error.into();
                    provider.connection_state = "unavailable".into();
                }
            }
        }
        providers
    }
    pub async fn board(&self, query: BoardQuery, now: DateTime<Utc>) -> BoardResponse {
        let mut cache = self.cache.write().await;
        cache.cleanup(now);
        let mut cards = Vec::new();
        for selection in query.selections {
            let place = cache.places.get(&selection.place_id).cloned();
            let mut card = BoardCard::placeholder(&selection.id, place.clone());
            let Some(place) = place else {
                if selection.place_id.starts_with("divvy:shared_station:") {
                    card.kind = "shared_station".into();
                    card.provider_id = "divvy".into();
                    card.title = "Divvy station".into();
                    if !self.settings.divvy_enabled {
                        card.state = "not_connected".into();
                        card.message = Some("Divvy is not connected on this server. Your saved station is preserved.".into());
                        cards.push(card);
                        continue;
                    }
                    if !cache
                        .catalog
                        .places
                        .iter()
                        .any(|p| p.provider_id == "divvy")
                    {
                        cache.divvy_demand = Some(now);
                        unavailable_or_loading(&mut card, &cache, "divvy");
                        cards.push(card);
                        continue;
                    }
                }
                card.state = "removed".into();
                card.message = Some("Choose a replacement stop or station. The saved identifier is not in this catalog.".into());
                cards.push(card);
                continue;
            };
            if !self.settings.enabled(&place.provider_id) {
                if let Some(feed) = cache.schedules.feed(&place.provider_id) {
                    feed.fill_card(&mut card, &selection, now);
                    cards.push(card);
                    continue;
                }
                if cache.schedule_refreshing
                    && ["cta_bus", "cta_rail", "metra"].contains(&place.provider_id.as_str())
                {
                    card.state = "loading".into();
                    card.message = Some(
                        "Downloading published schedules. Departures will appear automatically."
                            .into(),
                    );
                    cards.push(card);
                    continue;
                }
                card.state = "not_connected".into();
                card.message = Some(
                    if ["cta_bus", "cta_rail", "metra"].contains(&place.provider_id.as_str()) {
                        cache.schedule_error.unwrap_or(
                            "Realtime is not connected and no published schedule is loaded yet.",
                        )
                    } else {
                        "This provider is not connected on this server."
                    }
                    .into(),
                );
                cards.push(card);
                continue;
            }
            if place.provider_id == "divvy" {
                cache.divvy_demand = Some(now);
                if let Some(snapshot) = cache.stations.get(&place.source_id) {
                    let mut freshness = snapshot.freshness.clone();
                    freshness.update(now);
                    card.state = if freshness.state == "unavailable" {
                        "unavailable"
                    } else if freshness.state == "stale" {
                        "stale"
                    } else {
                        "ready"
                    }
                    .into();
                    if freshness.state != "unavailable" {
                        let mut availability = snapshot.availability.clone();
                        if place.direction.as_deref() == Some("Virtual station") {
                            availability.docks = None;
                        }
                        card.availability = Some(availability);
                    }
                    card.freshness = Some(freshness);
                    if snapshot.availability.rental_state != "available" {
                        card.message =
                            Some("Rentals are unavailable or unconfirmed at this station.".into());
                    }
                } else {
                    unavailable_or_loading(&mut card, &cache, "divvy");
                }
            } else {
                if cache.cta_demand.replace(now).is_none() {
                    self.cta_wake.notify_one();
                }
                fill_cta_card(&mut card, &cache, &selection, now);
            }
            if card.state == "unavailable" && card.freshness.is_some() {
                card.message = Some(
                    "The last observation has expired. Waiting for a fresh provider response."
                        .into(),
                );
            }
            if cache.failed.contains_key(&place.provider_id)
                && card.freshness.as_ref().is_some_and(|f| f.expires_at > now)
            {
                card.state = "stale".into();
                card.message = Some(
                    "The latest refresh failed. Showing the last observation until it expires."
                        .into(),
                );
            }
            cards.push(card);
        }
        for rule in query.vehicle_rules {
            let mut card = BoardCard::placeholder(&rule.id, None);
            card.kind = "vehicles".into();
            card.provider_id = "divvy".into();
            card.title = if rule.vehicle_type == "scooter" {
                "Nearby Divvy scooters"
            } else {
                "Nearby electric bikes"
            }
            .into();
            card.subtitle = format!("Within {} m", rule.radius_m);
            if !self.settings.divvy_enabled {
                card.state = "not_connected".into();
                card.message = Some("Divvy is not connected on this server.".into());
            } else {
                cache.divvy_demand = Some(now);
                if let Some(ref freshness) = cache.vehicles_freshness {
                    let mut freshness = freshness.clone();
                    freshness.update(now);
                    if freshness.state != "unavailable" {
                        if let Some(origin) = query.origin {
                            card.vehicles = cache
                                .vehicles
                                .iter()
                                .filter(|v| {
                                    v.vehicle_type == rule.vehicle_type
                                        && v.freshness.stale_at > now
                                })
                                .cloned()
                                .map(|mut v| {
                                    v.distance_m = distance_m(origin, v.lat, v.lon);
                                    v.freshness.update(now);
                                    v
                                })
                                .filter(|v| v.distance_m <= f64::from(rule.radius_m))
                                .collect();
                            card.vehicles
                                .sort_by(|a, b| a.distance_m.total_cmp(&b.distance_m));
                            card.vehicles.truncate(rule.limit);
                        }
                        card.state = if freshness.state == "stale" {
                            "stale"
                        } else if card.vehicles.is_empty() {
                            "empty"
                        } else {
                            "ready"
                        }
                        .into();
                        card.freshness = Some(freshness);
                        if card.vehicles.is_empty() {
                            card.message = Some(
                                "No available vehicles of this type reported within this radius."
                                    .into(),
                            );
                        }
                    } else {
                        card.state = "unavailable".into();
                        card.message = Some(
                            "Vehicle observations have expired. Waiting for the provider.".into(),
                        );
                    }
                } else {
                    unavailable_or_loading(&mut card, &cache, "divvy");
                }
            }
            if cache.failed.contains_key("divvy")
                && card.freshness.as_ref().is_some_and(|f| f.expires_at > now)
            {
                card.state = "stale".into();
                card.message = Some(
                    "The latest refresh failed. Showing the last observation until it expires."
                        .into(),
                );
            }
            cards.push(card);
        }
        let providers = self.providers(&cache, now);
        let next_poll_after_s = if self.settings.gtfs_rt_key.is_some()
            && cards.iter().any(|card| {
                gtfs_realtime::PROVIDERS.contains(&card.provider_id.as_str())
                    && card.state == "loading"
            }) {
            5
        } else {
            30
        };
        BoardResponse {
            schema_version: 1,
            server_time: now,
            next_poll_after_s,
            catalog_version: cache.catalog.version.clone(),
            cards,
            attributions: vec![
                "Data provided by Chicago Transit Authority".into(),
                "This independent app is not affiliated with CTA, Metra or Divvy.".into(),
                format!(
                    "Not sponsored or operated by Metra. Station snapshot: {}.",
                    cache.catalog.version
                ),
            ],
            providers,
        }
    }
}

fn fill_cta_card(card: &mut BoardCard, cache: &Cache, selection: &Selection, now: DateTime<Utc>) {
    let Some(snapshot) = &cache.cta else {
        if let Some(message) = cache.failed.get(&card.provider_id) {
            card.state = "unavailable".into();
            card.message = Some((*message).into());
        } else {
            card.state = "loading".into();
            card.message = Some("Loading CTA GTFS Realtime predictions.".into());
        }
        return;
    };
    if card.provider_id == "cta_rail" && !snapshot.rail_mapped {
        card.state = if cache.schedule_refreshing
            || cache
                .schedules
                .feed("cta_rail")
                .is_some_and(|feed| !feed.rail_platforms.is_empty())
        {
            "loading"
        } else {
            "unavailable"
        }
        .into();
        card.message = Some(
            "Waiting for CTA's timetable to match live platform updates to this station.".into(),
        );
        return;
    }

    let mut freshness = snapshot.freshness.clone();
    freshness.update(now);
    let mut direction_counts = HashMap::new();
    card.events = snapshot
        .stops
        .get(&selection.place_id)
        .into_iter()
        .flatten()
        .filter(|event| {
            event.freshness.expires_at > now
                && event
                    .expected_at
                    .is_some_and(|time| time >= now - ChronoDuration::seconds(30))
                && selection
                    .route
                    .as_ref()
                    .is_none_or(|route| *route == event.route)
                && selection
                    .destination
                    .as_ref()
                    .is_none_or(|destination| destination.eq_ignore_ascii_case(&event.destination))
        })
        .filter(|event| {
            let count = direction_counts
                .entry((&event.route, &event.destination))
                .or_insert(0);
            *count += 1;
            *count <= selection.limit.max(2)
        })
        .take(100)
        .cloned()
        .map(|mut event| {
            event.freshness.update(now);
            event
        })
        .collect();
    card.state = match freshness.state.as_str() {
        "unavailable" => "unavailable",
        "stale" => "stale",
        _ if card.events.is_empty() => "empty",
        _ => "ready",
    }
    .into();
    card.freshness = Some(freshness);
    if card.state == "empty" {
        let mut scheduled = BoardCard::placeholder(&selection.id, None);
        if let Some(feed) = cache.schedules.feed(&card.provider_id) {
            feed.fill_card(&mut scheduled, selection, now);
        }
        card.message = Some(if scheduled.state == "empty" {
            let route = selection
                .route
                .as_deref()
                .map(|route| format!(" for {route}"))
                .unwrap_or_default();
            format!("CTA's timetable shows no departures{route} at this stop in the next 3 hours.")
        } else {
            "CTA has no live predictions for this selection. Service may still be running.".into()
        });
    }
}

fn unavailable_or_loading(card: &mut BoardCard, cache: &Cache, provider: &str) {
    if let Some(message) = cache.failed.get(provider) {
        card.state = "unavailable".into();
        card.message = Some((*message).into());
    } else {
        card.state = "loading".into();
        card.message = Some(
            "Loading live data. The shared collector refreshes in up to 30–60 seconds.".into(),
        );
    }
}

pub fn start_collectors(state: AppState) {
    if let Some(key) = &state.settings.gtfs_rt_key {
        tokio::spawn(gtfs_realtime::collect(state.clone(), key.clone()));
    }
    if state.settings.divvy_enabled {
        tokio::spawn(divvy_loop(state.clone()));
    }
    tokio::spawn(async move {
        loop {
            tokio::time::sleep(Duration::from_secs(30)).await;
            state.cache.write().await.cleanup(Utc::now());
        }
    });
}

#[derive(Default)]
struct GbfsFeed {
    url: Option<Url>,
    next: Option<DateTime<Utc>>,
    pending_next: Option<DateTime<Utc>>,
    value: Option<Value>,
}
async fn update_feed(
    state: &AppState,
    feed: &mut GbfsFeed,
    fallback: Option<&str>,
    now: DateTime<Utc>,
) -> Result<bool, FeedError> {
    if feed.next.is_some_and(|time| time > now) {
        return Ok(false);
    }
    let url = feed
        .url
        .clone()
        .or_else(|| fallback.and_then(|s| Url::parse(s).ok()))
        .ok_or_else(FeedError::invalid)?;
    let root = transport::json(&state.client, url, 12_000_000).await?;
    let (_, ttl) = gbfs_meta(&root, now)?;
    feed.pending_next = Some(now + ChronoDuration::seconds(ttl as i64));
    feed.value = Some(root);
    Ok(true)
}
async fn divvy_loop(state: AppState) {
    let mut discovery = GbfsFeed::default();
    let mut feeds = HashMap::<&str, GbfsFeed>::new();
    let mut types = HashMap::new();
    let mut failures = 0_u32;
    loop {
        let result = refresh_divvy(&state, &mut discovery, &mut feeds, &mut types).await;
        let delay = match result {
            Ok(()) => {
                failures = 0;
                state.cache.write().await.failed.remove("divvy");
                15
            }
            Err(error) => {
                failures = failures.saturating_add(1);
                state
                    .cache
                    .write()
                    .await
                    .failed
                    .insert("divvy".into(), error.message);
                error
                    .retry_after_s
                    .unwrap_or(0)
                    .max((30 * 2_u64.pow(failures.min(5))).min(900))
            }
        };
        tokio::time::sleep(Duration::from_secs(delay)).await;
    }
}
async fn refresh_divvy(
    state: &AppState,
    discovery: &mut GbfsFeed,
    feeds: &mut HashMap<&'static str, GbfsFeed>,
    types: &mut HashMap<String, String>,
) -> Result<(), FeedError> {
    let now = Utc::now();
    if update_feed(
        state,
        discovery,
        Some("https://gbfs.divvybikes.com/gbfs/2.3/gbfs.json"),
        now,
    )
    .await?
    {
        let root = discovery.value.as_ref().ok_or_else(FeedError::invalid)?;
        let advertised = root["data"]["en"]["feeds"]
            .as_array()
            .ok_or_else(FeedError::invalid)?;
        for name in [
            "system_information",
            "station_information",
            "station_status",
            "free_bike_status",
            "vehicle_types",
        ] {
            let raw_url = advertised
                .iter()
                .find(|v| v["name"] == name)
                .and_then(|v| v["url"].as_str())
                .ok_or_else(FeedError::invalid)?;
            let url = Url::parse(raw_url).map_err(|_| FeedError::invalid())?;
            if !transport::allowed_url(&url)
                || !matches!(
                    url.host_str(),
                    Some("gbfs.lyft.com" | "gbfs.divvybikes.com")
                )
                || !url.path().contains("/chi/")
            {
                return Err(FeedError::invalid());
            }
            let feed = feeds.entry(name).or_default();
            if feed.url.as_ref() != Some(&url) {
                feed.next = None;
                feed.url = Some(url);
            }
        }
        discovery.next = discovery.pending_next.take();
    }
    for name in ["system_information", "vehicle_types", "station_information"] {
        let feed = feeds.get_mut(name).ok_or_else(FeedError::invalid)?;
        if !update_feed(state, feed, None, now).await? {
            continue;
        }
        let root = feed.value.as_ref().ok_or_else(FeedError::invalid)?;
        match name {
            "system_information" => {
                if root["data"]["system_id"] != "lyft_chi"
                    || root["data"]["timezone"] != "America/Chicago"
                {
                    return Err(FeedError::invalid());
                }
                // Current metadata omits license_url. The adapter remains an explicit
                // operator opt-in against the provider's published data terms.
            }
            "vehicle_types" => {
                *types = parse_types(root)?;
            }
            "station_information" => {
                let stations = parse_stations(root)?;
                if stations.is_empty() {
                    return Err(FeedError::invalid());
                }
                let mut cache = state.cache.write().await;
                cache.catalog.places.retain(|p| p.provider_id != "divvy");
                cache.catalog.places.extend(stations);
                cache.catalog.places.sort_by(|a, b| a.id.cmp(&b.id));
                let mut hash = 14695981039346656037_u64;
                for byte in
                    serde_json::to_vec(&cache.catalog.places).map_err(|_| FeedError::invalid())?
                {
                    hash ^= u64::from(byte);
                    hash = hash.wrapping_mul(1099511628211);
                }
                cache.catalog.version = format!("{CATALOG_VERSION}-{hash:016x}");
                cache.places = cache
                    .catalog
                    .places
                    .iter()
                    .map(|p| (p.id.clone(), p.clone()))
                    .collect();
            }
            _ => unreachable!(),
        }
        feed.next = feed.pending_next.take();
    }
    let has_demand = state
        .cache
        .read()
        .await
        .divvy_demand
        .is_some_and(|t| t > now - ChronoDuration::minutes(5));
    if !has_demand {
        return Ok(());
    }
    for name in ["station_status", "free_bike_status"] {
        let feed = feeds.get_mut(name).ok_or_else(FeedError::invalid)?;
        if !update_feed(state, feed, None, now).await? {
            continue;
        }
        // Never retain raw individual-location payloads after normalization.
        let root = feed.value.take().ok_or_else(FeedError::invalid)?;
        if name == "station_status" {
            let stations = parse_station_status(&root, types, now)?;
            state.cache.write().await.stations = stations;
        } else {
            let vehicles = parse_vehicles(&root, types, now)?;
            let (source, _) = gbfs_meta(&root, now)?;
            let mut cache = state.cache.write().await;
            cache.vehicles = vehicles;
            cache.vehicles_freshness = Some(Freshness::new(now, Some(source), 90, 120));
        }
        feed.next = feed.pending_next.take();
    }
    Ok(())
}

pub async fn geocode(state: &AppState, query: &str) -> Result<Value, FeedError> {
    let key = state.settings.geocodio_key.as_deref().ok_or(FeedError {
        message: "Address search is not connected. Place the map pin or use your location.",
        retry_after_s: None,
    })?;
    let mut url = Url::parse("https://api.geocod.io/v2/geocode").expect("constant URL");
    url.query_pairs_mut()
        .append_pair("q", query)
        .append_pair("api_key", key)
        .append_pair("country", "USA")
        .append_pair("limit", "5");
    let root = transport::json(&state.client, url, 1_000_000).await?;
    let results = root["results"].as_array().ok_or_else(FeedError::invalid)?;
    let candidates = results
        .iter()
        .take(10)
        .filter_map(|r| {
            let lat = number(&r["location"]["lat"])?;
            let lon = number(&r["location"]["lng"])?;
            let label = text(&r["formatted_address"])?;
            (Origin { lat, lon })
                .valid()
                .then_some(json!({"label":label,"lat":lat,"lon":lon}))
        })
        .take(5)
        .collect::<Vec<_>>();
    Ok(
        json!({"candidates":candidates,"message":if candidates.is_empty() { "No matching Chicago-area address. Try another address or move the map pin." } else { "Confirm the entrance location before saving." }}),
    )
}
