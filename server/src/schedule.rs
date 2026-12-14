//! Read-only timetable editions. Open handles pin the edition a board started with.
use crate::domain::*;
use jiff::{SignedDuration, Timestamp, ToSpan, civil::Date, tz};
use rusqlite::{Connection, OpenFlags, named_params};
use serde::{Deserialize, Serialize};
use std::{
    collections::{BTreeMap, HashMap},
    path::Path,
    sync::{
        Arc, Mutex,
        atomic::{AtomicUsize, Ordering},
    },
    time::Instant,
};
pub mod import;
pub mod refresh;
pub type Error = Box<dyn std::error::Error + Send + Sync>;

#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Operator {
    Cta,
    Metra,
}
impl Operator {
    pub const ALL: [Self; 2] = [Self::Cta, Self::Metra];
    pub fn name(self) -> &'static str {
        match self {
            Self::Cta => "cta",
            Self::Metra => "metra",
        }
    }
    pub fn source(self) -> &'static str {
        match self {
            Self::Cta => "https://www.transitchicago.com/downloads/sch_data/google_transit.zip",
            Self::Metra => "https://schedules.metrarail.com/gtfs/schedule.zip",
        }
    }
    pub fn provider(id: ProviderId) -> Option<Self> {
        match id {
            ProviderId::CtaBus | ProviderId::CtaRail => Some(Self::Cta),
            ProviderId::Metra => Some(Self::Metra),
            _ => None,
        }
    }
}
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct ScheduleInfo {
    pub version: String,
    pub imported_at: Timestamp,
    pub coverage_start: Date,
    pub coverage_end: Date,
    pub valid_until: Timestamp,
}
// Embed the Chicago rules so the minimal runtime image needs no system tzdata.
pub static CHICAGO: tz::TimeZone = tz::get!("America/Chicago");

pub fn service_start(date: Date) -> Timestamp {
    // GTFS counts elapsed time from local noon minus twelve hours, even across DST.
    CHICAGO
        .to_timestamp(date.at(12, 0, 0, 0))
        .expect("Chicago noon is unique")
        - SignedDuration::from_hours(12)
}
#[derive(Default, Clone)]
pub struct ScheduleStore(pub BTreeMap<Operator, Arc<Feed>>);
impl ScheduleStore {
    pub fn feed(&self, id: ProviderId) -> Option<&Feed> {
        self.0.get(&Operator::provider(id)?).map(Arc::as_ref)
    }
    pub fn enrich(&self, catalog: &mut Catalog) {
        for p in &mut catalog.places {
            if let Some(c) = self.feed(p.provider_id).and_then(|f| f.places.get(&p.id)) {
                p.routes = c.routes.clone();
            }
        }
    }
}
#[derive(Default)]
struct Coverage {
    routes: Vec<String>,
    untimed: bool,
    frequency: bool,
}
// Timetable results depend on the edition, stop and filters, never on a
// display's card ID. A replacement Feed automatically discards its cache.
#[derive(Hash, PartialEq, Eq)]
struct DepartureKey {
    place: String,
    route: Option<String>,
    destination: Option<String>,
    limit: usize,
}
struct Departures {
    freshness: Freshness,
    events: Vec<TransitEvent>,
}
impl Departures {
    fn usable(&self, now: Timestamp) -> bool {
        now >= self.freshness.fetched_at
            && now < self.freshness.fetched_at + SignedDuration::from_secs(60)
            && now < self.freshness.stale_at
            && self.events.iter().all(|e| e.time.instant() >= now)
    }
}

pub struct Feed {
    recent: Mutex<HashMap<DepartureKey, Arc<Departures>>>,
    pub info: ScheduleInfo,
    places: HashMap<String, Coverage>,
    pub(crate) stop_places: HashMap<String, String>,
    readers: Vec<Mutex<Connection>>,
    next: AtomicUsize,
}
pub struct TripCall {
    pub seq: u32,
    pub source: String,
    pub place: Option<String>,
    pub route: String,
    pub headsign: String,
    pub pickup: u8,
    pub arrival: Option<i64>,
    pub departure: Option<i64>,
}
impl Feed {
    pub fn open(path: &Path, operator: Operator) -> Result<Self, Error> {
        let open = || {
            Connection::open_with_flags(
                path,
                OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
            )
        };
        let db = open()?;
        db.execute_batch("PRAGMA trusted_schema=OFF; PRAGMA query_only=ON;")?;
        let version: u32 = db.query_row("PRAGMA user_version", [], |r| r.get(0))?;
        if version != 1 {
            return Err("unsupported schedule format".into());
        }
        let meta: String = db.query_row(
            "SELECT info FROM edition WHERE operator=?",
            [operator.name()],
            |r| r.get(0),
        )?;
        let info = serde_json::from_str(&meta)?;
        let mut places = HashMap::<String, Coverage>::new();
        let mut st =
            db.prepare("SELECT place,route,untimed,frequency FROM coverage ORDER BY place,route")?;
        let mut rows = st.query([])?;
        while let Some(r) = rows.next()? {
            let c = places.entry(r.get(0)?).or_default();
            c.routes.push(r.get(1)?);
            c.untimed |= r.get::<_, bool>(2)?;
            c.frequency |= r.get::<_, bool>(3)?;
        }
        let mut readers = Vec::new();
        for _ in 0..5 {
            let conn = open()?;
            conn.execute_batch("PRAGMA query_only=ON; PRAGMA trusted_schema=OFF; PRAGMA cache_size=-2048; SELECT * FROM edition LIMIT 1;")?;
            readers.push(Mutex::new(conn));
        }
        let stop_places = db
            .prepare("SELECT source,place FROM stop WHERE place IS NOT NULL")?
            .query_map([], |r| Ok((r.get(0)?, r.get(1)?)))?
            .collect::<Result<_, _>>()?;
        Ok(Self {
            info,
            places,
            stop_places,
            readers,
            next: AtomicUsize::new(0),
            recent: Default::default(),
        })
    }
    pub(crate) fn prune(&self, now: Timestamp) {
        if let Ok(mut cache) = self.recent.lock() {
            cache.retain(|_, v| v.usable(now));
        }
    }
    pub fn covers(&self, now: Timestamp) -> bool {
        now >= service_start(self.info.coverage_start) && now < self.info.valid_until
    }
    pub(crate) fn reader<T>(
        &self,
        live: bool,
        f: impl FnOnce(&Connection) -> Result<T, Error>,
    ) -> Result<T, Error> {
        let slot = if live {
            4
        } else {
            self.next.fetch_add(1, Ordering::Relaxed) % 4
        };
        let mut db = self.readers[slot]
            .lock()
            .map_err(|_| "schedule reader failed")?;
        let deadline = Instant::now() + std::time::Duration::from_secs(if live { 10 } else { 2 });
        db.progress_handler(2000, Some(move || Instant::now() > deadline))?;
        f(&db)
    }
    pub fn trip(db: &Connection, id: &str) -> Result<Vec<TripCall>, Error> {
        let mut st=db.prepare_cached("SELECT c.seq,s.source,s.place,t.route,coalesce(nullif(c.headsign,''),t.headsign),c.pickup,c.arrival,c.departure FROM trip t JOIN call c ON c.trip=t.id JOIN stop s ON s.id=c.stop WHERE t.source=? ORDER BY c.seq LIMIT 4097")?;
        let calls: Vec<_> = st
            .query_map([id], |r| {
                Ok(TripCall {
                    seq: r.get(0)?,
                    source: r.get(1)?,
                    place: r.get(2)?,
                    route: r.get(3)?,
                    headsign: r.get(4)?,
                    pickup: r.get(5)?,
                    arrival: r.get(6)?,
                    departure: r.get(7)?,
                })
            })?
            .collect::<Result<_, _>>()?;
        if calls.len() > 4096 {
            return Err("trip exceeds call limit".into());
        }
        Ok(calls)
    }
    pub fn fill_card(&self, card: &mut BoardCard, selection: &Selection, now: Timestamp) {
        card.schedule = Some(self.info.clone());
        let Some(place) = self
            .places
            .get(&selection.place_id)
            .filter(|_| self.covers(now))
        else {
            card.set(
                CardState::Unavailable,
                "Published schedule is outside its coverage or has no timetable for this stop.",
            );
            return;
        };
        let key = DepartureKey {
            place: selection.place_id.clone(),
            route: selection.route.clone(),
            destination: selection.destination.clone(),
            limit: selection.limit,
        };
        let cached = self
            .recent
            .lock()
            .ok()
            .and_then(|cache| cache.get(&key).filter(|v| v.usable(now)).cloned());
        if let Some(cached) = cached {
            card.events.clone_from(&cached.events);
            card.freshness = Some(cached.freshness.clone());
        } else {
            let mut fresh = Freshness::new(now, None, 300, 1800);
            fresh.expires_at = fresh.expires_at.min(self.info.valid_until);
            fresh.stale_at = fresh.stale_at.min(fresh.expires_at);
            let date = CHICAGO.to_datetime(now).date();
            let result = self.reader(false, |db| {
                let mut query = db.prepare_cached(include_str!("schedule/departures.sql"))?;
                let params = named_params! {
                    ":first": (date - 3.days()).to_string(), ":last": (date + 1.day()).to_string(),
                    ":now": now.as_second() + i64::from(now.subsec_nanosecond() != 0), ":until": now.as_second()+10800,
                    ":place": selection.place_id, ":route": selection.route, ":destination": selection.destination,
                    ":per_direction": i64::try_from(selection.limit.max(2))?
                };
                let rows = query.query_map(params, |row| {
                    let at: i64 = row.get(0)?;
                    let day: String = row.get(1)?;
                    let trip: String = row.get(2)?;
                    let seq: u32 = row.get(3)?;
                    Ok(TransitEvent {
                        id: format!("schedule:{}:{trip}:{day}:{seq}:{at}", card.provider_id.name()),
                        time: EventTime::Schedule(Timestamp::from_second(at).map_err(|_| rusqlite::Error::IntegralValueOutOfRange(0, at))?),
                        route: row.get(4)?,
                        destination: row.get(5)?,
                        color: row.get(6)?,
                        status: "normal",
                        approaching: false,
                        event_kind: EventKind::Departure,
                        freshness: fresh.clone(),
                    })
                })?;
                Ok(rows.collect::<Result<_, _>>()?)
            });
            let Ok(events) = result else {
                card.set(
                    CardState::Unavailable,
                    "Published timetable temporarily unavailable.",
                );
                return;
            };
            card.events = events;
            if card.events.len() <= 24
                && let Ok(mut cache) = self.recent.lock()
            {
                if cache.len() >= 128 {
                    cache.retain(|_, v| v.usable(now));
                }
                if cache.len() < 128 {
                    cache.insert(
                        key,
                        Arc::new(Departures {
                            freshness: fresh.clone(),
                            events: card.events.clone(),
                        }),
                    );
                }
            }
            card.freshness = Some(fresh);
        }
        if card.events.is_empty() {
            card.set(
                CardState::Empty,
                "No scheduled departures in the next 3 hours for this selection.",
            )
        } else {
            card.set(
                CardState::Ready,
                "Published schedule · realtime not connected.",
            )
        }
        if place.untimed {
            card.alerts
                .push("Some trips have no published time at this stop and are omitted.".into())
        }
        if place.frequency {
            card.alerts.push("Some service runs by frequency; exact departure times are not published and are omitted.".into())
        }
    }
}

#[derive(Clone, Copy, Default, PartialEq, Eq)]
pub enum ImportState {
    #[default]
    Loading,
    Current,
    Unavailable,
}
