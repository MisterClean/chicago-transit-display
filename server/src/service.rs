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

#[derive(Clone)]
pub struct Settings {
    pub daily_summary: bool,
    pub ingress: crate::api::Ingress,
    pub map_origins: Vec<String>,
    pub cta_budget: u32,
    pub geocode_budget: u32,
    pub gtfs_rt_key: Option<String>,
    pub geocodio_key: Option<String>,
    pub divvy_enabled: bool,
}
impl Default for Settings {
    fn default() -> Self {
        Self {
            daily_summary: false,
            ingress: Default::default(),
            map_origins: vec![],
            gtfs_rt_key: None,
            geocodio_key: None,
            divvy_enabled: false,
            cta_budget: 2880,
            geocode_budget: 0,
        }
    }
}
impl Settings {
    pub fn from_env() -> Result<Self, Error> {
        let key = |name| std::env::var(name).ok().filter(|v| !v.trim().is_empty());
        let mut map_origins = Vec::new();
        for origin in std::env::var("MAP_ORIGINS")
            .unwrap_or_default()
            .split_whitespace()
        {
            let url = Url::parse(origin)?;
            if url.scheme() != "https" || url.origin().ascii_serialization() != origin {
                return Err("MAP_ORIGINS requires space-separated HTTPS origins".into());
            }
            map_origins.push(origin.to_owned());
        }
        Ok(Self {
            daily_summary: std::env::var("BOARD_DAILY_SUMMARY").is_ok_and(|v| v == "true"),
            ingress: crate::api::Ingress::from_env()?,
            map_origins,
            cta_budget: std::env::var("CTA_DAILY_BUDGET").map_or(Ok(2880), |s| s.parse())?,
            geocode_budget: std::env::var("GEOCODIO_DAILY_BUDGET").map_or(Ok(0), |s| s.parse())?,
            gtfs_rt_key: key("CTA_GTFS_RT_API_KEY"),
            geocodio_key: key("GEOCODIO_API_KEY"),
            divvy_enabled: std::env::var("DIVVY_ENABLED").is_ok_and(|v| v == "true"),
        })
    }
    pub fn providers(&self, failed: &HashMap<ProviderId, &'static str>) -> Vec<Provider> {
        let cta_terms = "https://www.transitchicago.com/developers/terms/";
        [
            (ProviderId::CtaBus, "CTA Bus", self.gtfs_rt_key.is_some(), "Add a CTA GTFS Realtime key to connect live predictions.", "Data provided by Chicago Transit Authority", cta_terms),
            (ProviderId::CtaRail, "CTA Rail", self.gtfs_rt_key.is_some(), "Add a CTA GTFS Realtime key to connect live predictions.", "Data provided by Chicago Transit Authority", cta_terms),
            (ProviderId::Metra, "Metra", false, "Import the Metra schedule feed to show published departures. Realtime is not connected.", "Metra data. Not sponsored or operated by Metra.", "https://metra.com/sites/default/files/assets/developers/gtfs_license_agreement.pdf"),
            (ProviderId::Divvy, "Divvy", self.divvy_enabled, "Optional GBFS integration. Public launch requires confirmed live-data rights and any required written name/mark permission; see docs/mobility-compliance-review.md.", "Divvy availability data provided by Lyft / Divvy", "https://divvybikes.com/data-license-agreement"),
            (ProviderId::Lime, "Lime", false, "Disabled pending display and aggregation permission.", "Lime integration is not enabled", "https://www.li.me/legal/public-gbfs-terms"),
            (ProviderId::Spin, "Spin", false, "Disabled pending access, current service, and terms verification.", "Spin integration is not enabled", "https://www.spin.app/")
        ].into_iter().map(|(id, name, enabled, pending, attribution, terms)| Provider {
            id, name: name.into(),
            realtime_configured: enabled, active_source: if enabled { ActiveSource::Realtime } else { ActiveSource::None }, schedule: None,
            connection_state: match (enabled,failed.contains_key(&id),id){
                (true,true,_)=>ConnectionState::Unavailable,(true,false,_)=>ConnectionState::Enabled,
                (_,_,ProviderId::Lime|ProviderId::Spin)=>ConnectionState::Disabled,_=>ConnectionState::Pending
            },
            message: if enabled { failed.get(&id).copied().unwrap_or("Connected adapter; live observations appear after the shared collector refreshes.") } else { pending }.into(),
            attribution: attribution.into(), terms_url: terms.into(),
        }).collect()
    }
}

use crate::schedule::{Error, Feed, ImportState, Operator, ScheduleStore};
use sha2::{Digest, Sha256};
use std::{collections::BTreeMap, path::PathBuf};
use tokio::sync::Mutex;

pub struct Places {
    pub data: Catalog,
    pub(crate) bytes: tokio::sync::OnceCell<axum::body::Bytes>,
    index: HashMap<String, usize>,
    pub(crate) by_lat: Vec<usize>,
}
impl Places {
    fn new(mut data: Catalog) -> Result<Self, Error> {
        data.places.sort_unstable_by(|a, b| a.id.cmp(&b.id));
        let mut digest = Sha256::new();
        serde_json::to_writer(&mut digest, &data)?;
        let hash = digest.finalize();
        data.version = format!("{}-{:x}", data.version, hash);
        let index = data
            .places
            .iter()
            .enumerate()
            .map(|(i, p)| (p.id.clone(), i))
            .collect();
        let mut by_lat: Vec<_> = (0..data.places.len()).collect();
        by_lat.sort_unstable_by(|&a, &b| data.places[a].lat.total_cmp(&data.places[b].lat));
        Ok(Self {
            by_lat,
            bytes: Default::default(),
            data,
            index,
        })
    }
    pub(crate) fn get(&self, key: &str) -> Option<&Place> {
        Some(&self.data.places[*self.index.get(key)?])
    }
}
#[derive(Clone)]
pub struct Cache {
    pub catalog: Arc<Places>,
    pub schedules: ScheduleStore,
    pub imports: BTreeMap<Operator, ImportState>,
    pub cta: Option<Arc<CtaSnapshot>>,
    pub positions: Option<Arc<PositionSnapshot>>,
    pub stations: Arc<HashMap<String, StationSnapshot>>,
    pub vehicles: Arc<Vec<Vehicle>>,
    pub vehicles_freshness: Option<Freshness>,
    pub failed: HashMap<ProviderId, &'static str>,
}
impl Cache {
    pub fn cleanup(&mut self, now: DateTime<Utc>) {
        if let Some(s) = self
            .cta
            .as_mut()
            .filter(|s| s.freshness.expires_at <= now && !s.stops.is_empty())
        {
            *s = Arc::new(CtaSnapshot {
                freshness: s.freshness.clone(),
                rail_mapped: s.rail_mapped,
                stops: HashMap::new(),
            });
        }
        if let Some(snapshot) = self.positions.as_mut() {
            if snapshot.freshness.expires_at <= now {
                self.positions = None;
            } else if snapshot
                .vehicles
                .iter()
                .any(|v| v.freshness.expires_at <= now)
            {
                Arc::make_mut(snapshot)
                    .vehicles
                    .retain(|v| v.freshness.expires_at > now);
            }
        }
        if self.vehicles.iter().any(|v| v.freshness.expires_at <= now) {
            Arc::make_mut(&mut self.vehicles).retain(|v| v.freshness.expires_at > now);
        }
    }
}
#[derive(Default)]
pub struct Demand {
    pub cta: Option<DateTime<Utc>>,
    pub positions: Option<DateTime<Utc>>,
    pub divvy: Option<DateTime<Utc>>,
}
pub fn active(seen: Option<DateTime<Utc>>, now: DateTime<Utc>) -> bool {
    seen.is_some_and(|t| now - t < ChronoDuration::minutes(5))
}
#[derive(Clone)]
pub struct AppState {
    pub(crate) metrics: crate::metrics::Metrics,
    pub(crate) admission: Arc<crate::api::Admission>,
    pub settings: Arc<Settings>,
    pub cache: Arc<RwLock<Cache>>,
    pub client: Client,
    pub demand: Arc<Mutex<Demand>>,
    pub(crate) cta_wake: Arc<Notify>,
    pub(crate) positions_wake: Arc<Notify>,
    writer: Arc<Mutex<()>>,
    pub slots: Arc<Semaphore>,
    pub(crate) search_slots: Arc<Semaphore>,
    pub(crate) updates: tokio::sync::watch::Sender<crate::delivery::Feeds>,
    pub geocode_slots: Arc<Semaphore>,
    pub data_dir: PathBuf,
}
impl AppState {
    pub fn new(settings: Settings) -> Result<Self, Error> {
        let catalog = Arc::new(Places::new(catalog::load()?)?);
        Ok(Self {
            metrics: Default::default(),
            admission: Arc::new(crate::api::Admission::new(settings.ingress.clone())),
            settings: Arc::new(settings),
            cache: Arc::new(RwLock::new(Cache {
                catalog,
                schedules: Default::default(),
                imports: Default::default(),
                cta: None,
                positions: None,
                stations: Default::default(),
                vehicles: Default::default(),
                vehicles_freshness: None,
                failed: Default::default(),
            })),
            client: transport::client()?,
            demand: Default::default(),
            cta_wake: Default::default(),
            positions_wake: Default::default(),
            writer: Default::default(),
            slots: Arc::new(Semaphore::new(4)),
            search_slots: Arc::new(Semaphore::new(2)),
            updates: tokio::sync::watch::Sender::new(Default::default()),
            geocode_slots: Arc::new(Semaphore::new(1)),
            data_dir: std::env::var_os("DATA_DIR")
                .map(PathBuf::from)
                .unwrap_or_else(|| crate::schedule::refresh::DEFAULT_DIR.into()),
        })
    }
    pub async fn install(&self, op: Operator, feed: Arc<Feed>) -> Result<(), Error> {
        self.publish(CatalogChange::Schedule(op, feed)).await
    }
    async fn publish(&self, change: CatalogChange) -> Result<(), Error> {
        let _writer = self.writer.lock().await;
        let current = self.cache.read().await.clone();
        let mut schedules = current.schedules;
        let cta_changed = matches!(change, CatalogChange::Schedule(Operator::Cta, _));
        let stations = match change {
            CatalogChange::Schedule(op, f) => {
                schedules.0.insert(op, f);
                current
                    .catalog
                    .data
                    .places
                    .iter()
                    .filter(|p| p.provider_id == ProviderId::Divvy)
                    .cloned()
                    .collect()
            }
            CatalogChange::Stations(stations) => stations,
        };
        let (catalog, schedules) = tokio::task::spawn_blocking(move || {
            let mut catalog = catalog::load()?;
            schedules.enrich(&mut catalog);
            catalog.places.extend(stations);
            Ok::<_, Error>((Arc::new(Places::new(catalog)?), schedules))
        })
        .await??;
        let mut cache = self.cache.write().await;
        cache.schedules = schedules;
        cache.catalog = catalog;
        if cta_changed {
            cache.cta = None;
        }
        self.updates.send_modify(|f| f.catalog += 1);
        Ok(())
    }
    pub fn providers(&self, cache: &Cache, now: DateTime<Utc>) -> Vec<Provider> {
        let mut list = self.settings.providers(&cache.failed);
        for p in &mut list {
            if let Some(feed) = cache.schedules.feed(p.id) {
                p.schedule = Some(feed.info.clone());
                if !p.realtime_configured {
                    p.active_source = ActiveSource::Schedule;
                    p.connection_state = if feed.covers(now) {
                        ConnectionState::Enabled
                    } else {
                        ConnectionState::Unavailable
                    };
                    p.message = "Published schedule. Live service changes are unavailable.".into();
                }
            }
        }
        list
    }
    pub async fn board(
        &self,
        query: BoardQuery,
        now: DateTime<Utc>,
    ) -> Result<BoardResponse, &'static str> {
        let permit = self.slots.clone();
        let permit = tokio::time::timeout(Duration::from_secs(1), permit.acquire_owned())
            .await
            .map_err(|_| "Board readers are busy.")?
            .map_err(|_| "Board readers unavailable.")?;
        let view = self.cache.read().await.clone();
        let mut waking_positions = false;
        {
            let mut demand = self.demand.lock().await;
            if self.settings.gtfs_rt_key.is_some()
                && query
                    .selections
                    .iter()
                    .filter_map(|s| view.catalog.get(&s.place_id))
                    .any(|p| gtfs_realtime::PROVIDERS.contains(&p.provider_id))
            {
                if !active(demand.cta, now) {
                    self.cta_wake.notify_one();
                }
                demand.cta = Some(now);
                if query.include_positions && self.settings.cta_budget >= 2 {
                    if !active(demand.positions, now) {
                        waking_positions = true;
                        self.positions_wake.notify_one();
                    }
                    demand.positions = Some(now);
                }
            }
            if self.settings.divvy_enabled
                && (!query.vehicle_rules.is_empty()
                    || query
                        .selections
                        .iter()
                        .any(|s| s.place_id.starts_with("divvy:shared_station:")))
            {
                demand.divvy = Some(now);
            }
        }
        let state = self.clone();
        tokio::task::spawn_blocking(move || {
            let _permit = permit;
            let cards: Vec<_> = query
                .selections
                .iter()
                .map(|s| state.selection(&view, s, now))
                .chain(
                    query
                        .vehicle_rules
                        .iter()
                        .map(|r| state.vehicles(&view, r, query.origin, now)),
                )
                .collect();
            let next_poll_after_s =
                if waking_positions || cards.iter().any(|c| c.state == CardState::Loading) {
                    5
                } else if !cards.is_empty() && cards.iter().all(|c| c.schedule.is_some()) {
                    cards
                        .iter()
                        .flat_map(|c| &c.events)
                        .map(|e| e.time.instant())
                        .map(|t| (t - now).num_seconds().clamp(5, 300) as u32)
                        .min()
                        .unwrap_or(300)
                } else {
                    30
                };
            let transit_positions = view
                .positions
                .as_deref()
                .filter(|_| query.include_positions && state.settings.gtfs_rt_key.is_some())
                .and_then(|snapshot| {
                    gtfs_realtime::positions::for_board(snapshot, &query, &view.catalog, now)
                });
            let next_poll_after_s =
                transit_positions
                    .as_ref()
                    .map_or(next_poll_after_s, |snapshot| {
                        next_poll_after_s.min(gtfs_realtime::positions::poll_in(
                            snapshot,
                            now,
                            state.settings.cta_budget,
                        ))
                    });
            BoardResponse {
                transit_positions,
                schema_version: 1,
                server_time: now,
                next_poll_after_s,
                catalog_version: view.catalog.data.version.clone(),
                providers: state.providers(&view, now),
                cards,
                attributions: vec![
                    "Data provided by Chicago Transit Authority".into(),
                    format!(
                        "Not sponsored or operated by Metra. Station snapshot: {}.",
                        CATALOG_VERSION
                    ),
                ],
            }
        })
        .await
        .map_err(|_| "Board worker unavailable.")
    }
    fn selection(&self, view: &Cache, s: &Selection, now: DateTime<Utc>) -> BoardCard {
        let place = view.catalog.get(&s.place_id);
        let mut card = BoardCard::placeholder(&s.id, place.cloned());
        let Some(p) = place else {
            if s.place_id.starts_with("divvy:shared_station:") {
                card.kind = "shared_station".into();
                card.provider_id = ProviderId::Divvy;
                if !self.settings.divvy_enabled {
                    card.set(
                        CardState::NotConnected,
                        "Shared mobility is disabled. Your saved selection is preserved.",
                    );
                    return card;
                }
                if !view
                    .catalog
                    .data
                    .places
                    .iter()
                    .any(|p| p.provider_id == ProviderId::Divvy)
                {
                    waiting(&mut card, view);
                    return card;
                }
            }
            card.set(
                CardState::Removed,
                "This saved stop has been removed. Choose a replacement.",
            );
            return card;
        };
        match p.provider_id {
            ProviderId::Divvy if self.settings.divvy_enabled => {
                if let Some(st) = view.stations.get(&p.source_id) {
                    card.observation(
                        st.freshness.clone(),
                        now,
                        false,
                        view.failed.contains_key(&ProviderId::Divvy),
                    );
                    // A station's last inventory is useful even after its live
                    // status expires. Preserve the original age and card state.
                    let mut counts = st.availability.clone();
                    if p.direction.as_deref() == Some("Virtual station") {
                        counts.docks = None;
                    }
                    if card.state != CardState::Ready {
                        card.message = Some(
                            "Last known station counts. Current availability unconfirmed.".into(),
                        );
                    } else if counts.rental_state != "available" {
                        card.message = Some("Rentals are unavailable or unconfirmed.".into());
                    }
                    card.availability = Some(counts);
                } else {
                    waiting(&mut card, view);
                }
            }
            ProviderId::CtaBus | ProviderId::CtaRail if self.settings.gtfs_rt_key.is_some() => {
                cta_card(&mut card, s, view, now)
            }
            id => match (
                view.schedules.feed(id),
                Operator::provider(id).and_then(|op| view.imports.get(&op)),
            ) {
                (Some(feed), _) => feed.fill_card(&mut card, s, now),
                (_, Some(ImportState::Loading)) => {
                    card.set(CardState::Loading, "Downloading published schedules.")
                }
                (_, Some(ImportState::Unavailable)) => card.set(
                    CardState::Unavailable,
                    "Timetable unavailable. Retrying automatically.",
                ),
                _ => card.set(CardState::NotConnected, "This provider is not connected."),
            },
        }
        card
    }
    fn vehicles(
        &self,
        view: &Cache,
        r: &VehicleRule,
        origin: Option<Origin>,
        now: DateTime<Utc>,
    ) -> BoardCard {
        let mut card = BoardCard::placeholder(&r.id, None);
        card.kind = "vehicles".into();
        card.provider_id = ProviderId::Divvy;
        card.title = if r.vehicle_type == "scooter" {
            "Nearby scooters"
        } else {
            "Nearby electric bikes"
        }
        .into();
        card.subtitle = format!("Within {} m", r.radius_m);
        if !self.settings.divvy_enabled {
            card.set(CardState::NotConnected, "Shared mobility is disabled.");
            return card;
        }
        let Some(f) = &view.vehicles_freshness else {
            waiting(&mut card, view);
            return card;
        };
        if let Some(origin) = origin.filter(|_| f.expires_at > now) {
            for v in view
                .vehicles
                .iter()
                .filter(|v| v.freshness.stale_at > now && v.vehicle_type == r.vehicle_type)
            {
                let distance = distance_m(origin, v.lat, v.lon);
                if distance > f64::from(r.radius_m) {
                    continue;
                }
                let pos = card
                    .vehicles
                    .partition_point(|other| other.distance_m <= distance);
                if pos < r.limit {
                    let mut v = v.clone();
                    v.distance_m = distance;
                    card.vehicles.insert(pos, v);
                    card.vehicles.truncate(r.limit);
                }
            }
        }
        for ride in &mut card.vehicles {
            view.catalog.label_ride(ride);
        }
        card.observation(
            f.clone(),
            now,
            card.vehicles.is_empty(),
            view.failed.contains_key(&ProviderId::Divvy),
        );
        card
    }
}
enum CatalogChange {
    Schedule(Operator, Arc<Feed>),
    Stations(Vec<Place>),
}
fn waiting(card: &mut BoardCard, view: &Cache) {
    match view.failed.get(&card.provider_id) {
        Some(msg) => card.set(CardState::Unavailable, *msg),
        None => card.set(CardState::Loading, "Loading shared provider observations."),
    }
}
fn cta_card(card: &mut BoardCard, selection: &Selection, view: &Cache, now: DateTime<Utc>) {
    let Some(live) = &view.cta else {
        waiting(card, view);
        return;
    };
    if card.provider_id == ProviderId::CtaRail && !live.rail_mapped {
        card.set(CardState::Loading, "Waiting for CTA platform mappings.");
        return;
    }
    let events = live
        .stops
        .get(&selection.place_id)
        .into_iter()
        .flatten()
        .filter(|e| {
            e.freshness.expires_at > now
                && e.time.instant() >= now - ChronoDuration::seconds(30)
                && selection.route.as_ref().is_none_or(|r| r == &e.route)
                && selection
                    .destination
                    .as_ref()
                    .is_none_or(|s| s.eq_ignore_ascii_case(&e.destination))
        })
        .cloned()
        .map(|mut e| {
            e.freshness.update(now);
            e
        });
    card.events = selection.limit_events(events).collect();
    card.observation(
        live.freshness.clone(),
        now,
        card.events.is_empty(),
        view.failed.contains_key(&card.provider_id),
    );
    if card.state == CardState::Empty {
        let mut scheduled = BoardCard::placeholder(&selection.id, None);
        if let Some(f) = view.schedules.feed(card.provider_id) {
            f.fill_card(&mut scheduled, selection, now);
        }
        card.message = Some(
            if scheduled.state == CardState::Empty {
                "CTA's timetable shows no departures for this selection in the next 3 hours."
            } else {
                "CTA has no live predictions for this selection. Service may still be running."
            }
            .into(),
        );
    }
}
pub fn collectors(state: AppState) -> tokio::task::JoinSet<Result<(), Error>> {
    let mut tasks = tokio::task::JoinSet::new();
    if let Some(key) = state.settings.gtfs_rt_key.clone() {
        let app = state.clone();
        let position_key = key.clone();
        tasks.spawn(async move {
            gtfs_realtime::positions::collect(app, position_key).await;
            Ok(())
        });
        let app = state.clone();
        tasks.spawn(async move {
            gtfs_realtime::collect(app, key).await;
            Ok(())
        });
    }
    if state.settings.divvy_enabled {
        let app = state.clone();
        tasks.spawn(async move {
            divvy_loop(app).await;
            Ok(())
        });
    }
    tasks.spawn(crate::metrics::observe(state.clone()));
    tasks.spawn(crate::schedule::refresh::run(
        state.clone(),
        state.data_dir.clone(),
    ));
    tasks.spawn(async move {
        loop {
            tokio::time::sleep(Duration::from_secs(1)).await;
            state.admission.expire();
            state.cache.write().await.cleanup(Utc::now());
        }
    });
    tasks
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

struct GbfsSource {
    url: Url,
    next: DateTime<Utc>,
}
struct Received {
    body: Value,
    next: DateTime<Utc>,
}
impl GbfsSource {
    async fn fetch(
        &self,
        state: &AppState,
        now: DateTime<Utc>,
    ) -> Result<Option<Received>, FeedError> {
        if self.next > now {
            return Ok(None);
        }
        let body = transport::json(&state.client, self.url.clone(), 12_000_000).await?;
        let (_, ttl) = gbfs_meta(&body, now)?;
        Ok(Some(Received {
            body,
            next: now + ChronoDuration::seconds(ttl as i64),
        }))
    }
}
async fn divvy_loop(state: AppState) {
    let mut discovery = GbfsSource {
        url: Url::parse("https://gbfs.divvybikes.com/gbfs/2.3/gbfs.json").expect("constant URL"),
        next: DateTime::UNIX_EPOCH,
    };
    let mut feeds = BTreeMap::new();
    let mut types = HashMap::new();
    let mut failures = 0u32;
    loop {
        let now = Utc::now();
        let result = async {
            let names = [
                "system_information",
                "vehicle_types",
                "station_information",
                "station_status",
                "free_bike_status",
            ];
            if let Some(data) = discovery.fetch(&state, now).await? {
                let items = data.body["data"]["en"]["feeds"]
                    .as_array()
                    .ok_or_else(FeedError::invalid)?;
                for name in names {
                    let url = items
                        .iter()
                        .find(|x| x["name"] == name)
                        .and_then(|x| x["url"].as_str())
                        .and_then(|s| Url::parse(s).ok())
                        .filter(|u| {
                            transport::allowed_url(u)
                                && matches!(
                                    u.host_str(),
                                    Some("gbfs.lyft.com" | "gbfs.divvybikes.com")
                                )
                                && u.path().contains("/chi/")
                        })
                        .ok_or_else(FeedError::invalid)?;
                    if !feeds.get(name).is_some_and(|f: &GbfsSource| f.url == url) {
                        feeds.insert(
                            name,
                            GbfsSource {
                                url,
                                next: DateTime::UNIX_EPOCH,
                            },
                        );
                    }
                }
                discovery.next = data.next;
            }
            let dynamic = active(state.demand.lock().await.divvy, now);
            for name in names.into_iter().take(if dynamic { 5 } else { 3 }) {
                let feed = feeds.get_mut(name).ok_or_else(FeedError::invalid)?;
                let Some(data) = feed.fetch(&state, now).await? else {
                    continue;
                };
                let body = &data.body;
                match name {
                    "system_information"
                        if body["data"]["system_id"] != "lyft_chi"
                            || body["data"]["timezone"] != "America/Chicago" =>
                    {
                        return Err(FeedError::invalid());
                    }
                    "vehicle_types" => types = parse_types(body)?,
                    "station_information" => {
                        let places = parse_stations(body)?;
                        if places.is_empty() {
                            return Err(FeedError::invalid());
                        }
                        state
                            .publish(CatalogChange::Stations(places))
                            .await
                            .map_err(|_| FeedError::invalid())?;
                    }
                    "station_status" => {
                        let mut stations = parse_station_status(body, &types, now)?;
                        let mut cache = state.cache.write().await;
                        // A partial or delayed report shouldn't erase a more
                        // recent reading. Keep just one per listed station.
                        for (id, previous) in cache.stations.iter() {
                            if stations.get(id).is_none_or(|next| {
                                next.freshness.source_observed_at
                                    < previous.freshness.source_observed_at
                            }) && cache
                                .catalog
                                .get(&format!("divvy:shared_station:{id}"))
                                .is_some()
                            {
                                stations.insert(id.clone(), previous.clone());
                            }
                        }
                        cache.stations = Arc::new(stations);
                        state.updates.send_modify(|f| f.divvy += 1);
                    }
                    "free_bike_status" => {
                        let vehicles = parse_vehicles(body, &types, now)?;
                        let (observed, _) = gbfs_meta(body, now)?;
                        let mut c = state.cache.write().await;
                        c.vehicles = Arc::new(vehicles);
                        state.updates.send_modify(|f| f.divvy += 1);
                        c.vehicles_freshness = Some(Freshness::new(now, Some(observed), 90, 120));
                    }
                    _ => {}
                }
                feed.next = data.next;
            }
            Ok(())
        }
        .await;
        let delay = match result {
            Ok(()) => {
                failures = 0;
                state.cache.write().await.failed.remove(&ProviderId::Divvy);
                15
            }
            Err(err) => {
                state.metrics.count(crate::metrics::Count::ProviderError);
                failures += 1;
                state
                    .cache
                    .write()
                    .await
                    .failed
                    .insert(ProviderId::Divvy, err.message);
                err.retry_after_s
                    .unwrap_or(0)
                    .max(30 << failures.min(5))
                    .min(86400)
            }
        };
        tokio::time::sleep(Duration::from_secs(delay)).await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn expired_station_inventory_keeps_its_counts_and_original_timestamp() {
        let state = AppState::new(Settings {
            divvy_enabled: true,
            ..Settings::default()
        })
        .unwrap();
        let stations = parse_stations(&json!({"data":{"stations":[{
            "station_id":"dock", "name":"Test dock", "lat":41.94, "lon":-87.65
        }]}}))
        .unwrap();
        state
            .publish(CatalogChange::Stations(stations))
            .await
            .unwrap();
        let observed = DateTime::from_timestamp(1_800_000_000, 0).unwrap();
        let station = StationSnapshot {
            availability: Availability {
                classic: Some(0),
                electric: Some(3),
                scooters: None,
                docks: Some(7),
                rental_state: "available".into(),
            },
            freshness: Freshness::new(observed, Some(observed), 90, 180),
        };
        state.cache.write().await.stations = Arc::new(HashMap::from([("dock".into(), station)]));
        let query = serde_json::from_value(json!({
            "selections":[{"id":"pin","place_id":"divvy:shared_station:dock","limit":2}],
            "vehicle_rules":[]
        }))
        .unwrap();
        let board = state
            .board(query, observed + ChronoDuration::minutes(8))
            .await
            .unwrap();
        let card = &board.cards[0];
        assert_eq!(card.state, CardState::Unavailable);
        assert_eq!(
            card.freshness.as_ref().unwrap().source_observed_at,
            Some(observed)
        );
        let counts = card.availability.as_ref().unwrap();
        assert_eq!(counts.classic, Some(0));
        assert_eq!(counts.electric, Some(3));
        assert_eq!(counts.scooters, None);
        assert_eq!(counts.docks, Some(7));
    }
}
