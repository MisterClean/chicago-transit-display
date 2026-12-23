use super::*;
use crate::domain::Freshness;
use jiff::{Timestamp, civil::date};

#[test]
#[ignore = "requires the release image's generated CTA motion files"]
fn packaged_motion_model() -> Result<(), Error> {
    let dir = std::env::var_os("CTA_MOTION_DIR").ok_or("need CTA_MOTION_DIR")?;
    let model = Model::load(Path::new(&dir))?;
    let today = CHICAGO.to_datetime(Timestamp::now()).date();
    let day = model
        .days
        .get(&today.strftime("%Y%m%d").to_string())
        .ok_or("CTA forecast calendar does not cover today")?;
    let mut bus = false;
    let mut rail = false;
    for trip in model.trips.values().flat_map(Trips::candidates) {
        if !day.active[trip.service as usize] {
            continue;
        }
        let route = &model.routes[trip.route as usize];
        if route.speeds.local.is_empty() {
            continue;
        }
        if crate::domain::route_color(&crate::domain::route_name(&route.id)).is_some() {
            rail |= !model.shapes[trip.shape as usize].platforms.is_empty();
        } else {
            bus = true;
        }
        if bus && rail {
            return Ok(());
        }
    }
    Err("missing active bus or rail trips with speed profiles and rail platforms".into())
}

fn model() -> Model {
    let dir = tempfile::tempdir().unwrap();
    std::fs::write(
        dir.path().join("shapes.json"),
        r#"{
        "shapes":{
          "a":{"route":"77","points":[[41.94,-87.66],[41.94,-87.65],[41.95,-87.65]],
               "platforms":{},"trips":[[1001,1,10]]},
          "b":{"route":"77","points":[[41.94,-87.66],[41.94,-87.65]],
               "platforms":{},"trips":[[2001,1,20]]},
          "c":{"route":"Brn","points":[[41.94,-87.66],[41.94,-87.65],[41.94,-87.66]],
               "platforms":{"30001":800,"30002":1500},"trips":[[1002,2,10]]}
        },
        "days":{"20261224":[10],"20261225":[20],"20261226":[10,20]}}"#,
    )
    .unwrap();
    std::fs::write(
        dir.path().join("speeds.csv"),
        "route_id,cell_y,cell_x,context,seconds,n,mps\n77,0,0,0,0,500,4\nBrn,0,0,0,0,500,10\n",
    )
    .unwrap();
    Model::load(dir.path()).unwrap()
}

fn trip(route: &str, id: &str) -> TripDescriptor {
    TripDescriptor {
        route_id: route.into(),
        trip_id: id.into(),
        start_date: "20261224".into(),
        ..Default::default()
    }
}

fn report(provider_id: ProviderId) -> TransitPosition {
    let observed: Timestamp = "2026-12-25T06:30:00Z".parse().unwrap();
    TransitPosition {
        id: "v".into(),
        route: "77".into(),
        provider_id,
        lat: 41.94,
        lon: -87.652,
        bearing: Some(90.),
        estimate: vec![],
        freshness: Freshness::new(observed, Some(observed), 90, 120),
    }
}

#[test]
fn bus_follows_turns_even_after_midnight_and_stops_at_the_end_of_a_short_turn() {
    let model = model();
    let bus = report(ProviderId::CtaBus);
    let mut run = trip("77", "1");
    let path = model.predict(&run, &bus, "").unwrap();
    assert_eq!(path[0], [41.4, 41.94, -87.65]);
    assert_eq!(path[1][0], 75.);
    assert!(path[1][1] > bus.lat);
    run.start_date = "20261225".into();
    assert_eq!(model.predict(&run, &bus, "").unwrap(), &path[..1]);
    assert!(model.shape(&trip("77", "1001")).is_some());
    run.start_date = "20261226".into();
    assert!(model.shape(&run).is_none(), "ambiguous short ID");
    run.start_date = "20261227".into();
    assert!(model.shape(&run).is_none(), "no coverage");
}

#[test]
fn never_guess_on_detours_opposite_headings_or_unscheduled_trips() {
    let model = model();
    let mut bus = report(ProviderId::CtaBus);
    let mut run = trip("77", "1001");
    bus.bearing = Some(270.);
    assert!(model.predict(&run, &bus, "").is_none());
    bus.bearing = Some(90.);
    bus.lat += 0.001;
    assert!(model.predict(&run, &bus, "").is_none());
    bus.lat = 41.94;
    run.schedule_relationship = 1;
    assert!(model.predict(&run, &bus, "").is_none());
    assert!(model.predict(&trip("22", "1001"), &bus, "").is_none());
}

#[test]
fn platform_selects_direction_on_retraced_track_and_caps_the_estimate() {
    let model = model();
    let mut train = report(ProviderId::CtaRail);
    train.bearing = None;
    train.route = "Brown".into();
    let run = trip("Brn", "1002");
    assert!(model.predict(&run, &train, "").is_none());
    let path = model.predict(&run, &train, "30001").unwrap();
    assert_eq!(path.len(), 1);
    assert_eq!(path[0][0], 13.8);
    assert!(path[0][2] > train.lon);
    // Without a uniquely identifiable leg the track is ambiguous.
    assert!(model.predict(&run, &train, "30002").is_none());
}

#[test]
fn clock_and_service_day_influence_pace_and_cta_holidays_use_sunday() {
    let mut profiles = Profiles::new();
    for (key, mps) in [(0, 5.), (4, 4.), (54, 3.), (74, 6.)] {
        profiles.insert(((0, 0, key), 0), Profile { samples: 500, mps });
    }
    let speeds = Speeds::new(profiles).unwrap();
    let speed = |day, hour: usize| {
        speeds.pace((100, 100, 2), service_weekday(day), hour / 3, false)(BUS_HORIZON)
    };
    assert!(speed(date(2026, 12, 18), 9) < speed(date(2026, 12, 18), 12));
    assert!(speed(date(2026, 12, 25), 9) > speed(date(2026, 12, 18), 9));
    for day in [
        date(2027, 1, 1),
        date(2026, 5, 25),
        date(2026, 7, 4),
        date(2026, 9, 7),
        date(2026, 11, 26),
        date(2026, 12, 25),
    ] {
        assert_eq!(speed(day, 9), speed(date(2026, 12, 20), 9));
    }
}

#[test]
fn period_follows_chicago_wall_time_across_both_dst_changes() {
    for date in [date(2026, 3, 7), date(2026, 10, 31)] {
        let day = ServiceDay::new(date, vec![]).unwrap();
        let start = CHICAGO.to_timestamp(date.at(0, 0, 0, 0)).unwrap();
        for minute in -1..=50 * 60 {
            let at = Timestamp::from_second(start.as_second() + minute * 60).unwrap();
            let local = CHICAGO.to_datetime(at);
            let in_service = local.date() == date || local.date() == date.tomorrow().unwrap();
            let expected = in_service.then_some(local.hour() as usize / 3);
            assert_eq!(day.period(at), expected, "{local}");
        }
    }
}

#[test]
fn duplicate_aliases_do_not_hide_other_trip_variants() {
    let trip = Trip {
        service: 0,
        route: 0,
        shape: 1,
    };
    let mut entries = Trips::One(trip);
    entries.insert(trip);
    assert_eq!(entries.candidates().len(), 1);
    for shape in [2, 3, 2] {
        entries.insert(Trip { shape, ..trip });
    }
    assert_eq!(entries.candidates().len(), 3);
}
