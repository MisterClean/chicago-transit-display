use super::*;
use crate::domain::Freshness;
use jiff::{Timestamp, civil::date};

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
    let speed = |day, hour| pace(&profiles, (100, 100, 2), day, hour, BUS_HORIZON).unwrap();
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
fn complex_geometry_produces_a_bounded_monotone_path() {
    let shape = Shape {
        route: "77".into(),
        points: (0..50)
            .map(|i| [41.94, -87.66 + f64::from(i) * 0.0001])
            .collect(),
        platforms: HashMap::new(),
        trips: vec![],
    };
    let mut path = vec![];
    shape.trace(&mut path, 0., 300., 0., 4.);
    assert_eq!(path.len(), MAX_POINTS);
    assert!(path.windows(2).all(|p| p[0][0] < p[1][0] && p[1][0] <= 75.));
}
