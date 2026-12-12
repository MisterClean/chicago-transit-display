//! Stream allowlisted GTFS columns into a private SQLite transaction.
use super::{Error, Operator, service_start};
use crate::domain::{Catalog, route_color, route_name};
use chrono::NaiveDate;
use rusqlite::{Connection, functions::FunctionFlags, params_from_iter};
use std::{
    collections::HashSet,
    io::{BufRead, BufReader, Read, Seek},
    time::{Duration, Instant},
};

pub fn seconds(value: &str) -> Result<u32, Error> {
    let mut parts = value.split(':').map(str::parse::<u32>);
    let [Some(Ok(h)), Some(Ok(m)), Some(Ok(s)), None] =
        [parts.next(), parts.next(), parts.next(), parts.next()]
    else {
        return Err("invalid GTFS time".into());
    };
    if h >= 72 || m >= 60 || s >= 60 {
        return Err("invalid GTFS time".into());
    }
    Ok(h * 3600 + m * 60 + s)
}

const TABLES: &[(&str, &str, bool)] = &[
    ("agency", "agency_timezone", false),
    (
        "calendar",
        "service_id monday tuesday wednesday thursday friday saturday sunday start_date end_date",
        true,
    ),
    ("calendar_dates", "service_id date exception_type", true),
    (
        "stops",
        "stop_id stop_name ?location_type ?parent_station",
        false,
    ),
    (
        "routes",
        "route_id ?route_short_name route_type ?route_color",
        false,
    ),
    ("trips", "trip_id service_id route_id ?trip_headsign", false),
    (
        "frequencies",
        "trip_id start_time end_time headway_secs ?exact_times",
        true,
    ),
    (
        "stop_times",
        "trip_id stop_sequence stop_id ?arrival_time ?departure_time ?pickup_type ?stop_headsign",
        false,
    ),
];
pub fn build(
    db: &mut Connection,
    reader: impl Read + Seek,
    operator: Operator,
    catalog: &Catalog,
) -> Result<(), Error> {
    let mut zip = zip::ZipArchive::new(reader)?;
    if zip.len() > 100 || zip.file_names().collect::<Result<HashSet<_>, _>>()?.len() != zip.len() {
        return Err("invalid GTFS entries".into());
    }
    let deadline = Instant::now() + Duration::from_secs(600);
    db.progress_handler(10000, Some(move || Instant::now() >= deadline))?;
    db.execute_batch("PRAGMA temp_store=FILE; PRAGMA temp.max_page_count=524288; PRAGMA cache_size=-4096; PRAGMA max_page_count=524288; PRAGMA journal_mode=DELETE; PRAGMA synchronous=FULL;")?;
    let flags = FunctionFlags::SQLITE_DETERMINISTIC | FunctionFlags::SQLITE_UTF8;
    db.create_scalar_function("seconds", 1, flags, |c| {
        let v = c.get::<String>(0)?;
        (!v.is_empty())
            .then(|| seconds(&v))
            .transpose()
            .map_err(rusqlite::Error::UserFunctionError)
    })?;
    db.create_scalar_function("whole", 1, flags, |c| {
        c.get::<String>(0)?
            .parse::<u32>()
            .map_err(|e| rusqlite::Error::UserFunctionError(Box::new(e)))
    })?;
    db.create_scalar_function("iso", 1, flags, |c| {
        NaiveDate::parse_from_str(&c.get::<String>(0)?, "%Y%m%d")
            .map(|d| d.to_string())
            .map_err(|e| rusqlite::Error::UserFunctionError(Box::new(e)))
    })?;
    db.create_scalar_function("service_start", 1, flags, |c| {
        c.get::<String>(0)?
            .parse()
            .map(|d| service_start(d).timestamp())
            .map_err(|e| rusqlite::Error::UserFunctionError(Box::new(e)))
    })?;
    db.create_scalar_function("route_label", 3, flags, move |c| {
        let id = c.get::<String>(0)?;
        let short = c.get::<String>(1)?;
        Ok(if operator == Operator::Cta && c.get::<String>(2)? != "3" {
            route_name(&id)
        } else if short.is_empty() {
            id
        } else {
            short
        })
    })?;
    db.create_scalar_function("route_color", 2, flags, |c| {
        let raw = c.get::<String>(1)?;
        Ok(route_color(&route_name(&c.get::<String>(0)?)).or_else(|| {
            (raw.len() == 6 && raw.bytes().all(|b| b.is_ascii_hexdigit()))
                .then(|| format!("#{raw}"))
        }))
    })?;
    let tx = db.transaction()?;
    tx.execute_batch(
        "CREATE TEMP TABLE known(place TEXT PRIMARY KEY); CREATE TEMP TABLE context(operator TEXT)",
    )?;
    tx.execute("INSERT INTO context VALUES (?)", [operator.name()])?;
    {
        let mut insert = tx.prepare("INSERT INTO known VALUES (?)")?;
        for p in &catalog.places {
            insert.execute([&p.id])?;
        }
    }
    let mut expanded_bytes = 0u64;
    for &(name, columns, optional) in TABLES {
        let fields: Vec<_> = columns.split_whitespace().collect();
        let names: Vec<_> = fields.iter().map(|s| s.trim_start_matches('?')).collect();
        tx.execute_batch(&format!("CREATE TEMP TABLE {name}({})", names.join(",")))?;
        let file = match zip.by_name(&format!("{name}.txt")) {
            Err(zip::result::ZipError::FileNotFound) if optional => continue,
            result => result?,
        };
        const LIMIT: u64 = 600_000_000;
        if file.size() > LIMIT {
            return Err("GTFS table too large".into());
        }
        let mut input = BufReader::new(file.take(LIMIT + 1));
        let mut parser = csv_core::Reader::new();
        let mut buffer = vec![0; 65536];
        let mut ends = [0; 256];
        let mut columns = None;
        let mut consumed = 0;
        let mut count = 0;
        let mut insert = tx.prepare(&format!(
            "INSERT INTO {name} VALUES ({})",
            vec!["?"; fields.len()].join(",")
        ))?;
        loop {
            let (mut size, mut nfields) = (0, 0);
            let record = loop {
                let chunk = input.fill_buf()?;
                let (result, used, written, fields_read) =
                    parser.read_record(chunk, &mut buffer[size..], &mut ends[nfields..]);
                input.consume(used);
                size += written;
                nfields += fields_read;
                consumed += used as u64;
                expanded_bytes += used as u64;
                if consumed > LIMIT || expanded_bytes > 1_000_000_000 || Instant::now() >= deadline
                {
                    return Err("GTFS table exceeded limit".into());
                }
                match result {
                    csv_core::ReadRecordResult::Record => break true,
                    csv_core::ReadRecordResult::End => break false,
                    csv_core::ReadRecordResult::InputEmpty => continue,
                    _ => return Err("GTFS row exceeded limit".into()),
                }
            };
            if !record {
                break;
            }
            let mut start = 0;
            let values = ends[..nfields]
                .iter()
                .map(|&end| {
                    let bytes = &buffer[start..end];
                    start = end;
                    std::str::from_utf8(bytes).map(str::trim)
                })
                .collect::<Result<Vec<_>, _>>()?;
            match &columns {
                None => {
                    let indices = fields
                        .iter()
                        .zip(&names)
                        .map(|(spec, name)| {
                            let pos = values.iter().position(|v| v == name);
                            if pos.is_none() && !spec.starts_with('?') {
                                return Err(format!("missing {name} in {spec}"));
                            }
                            Ok(pos)
                        })
                        .collect::<Result<Vec<_>, _>>()?;
                    columns = Some((nfields, indices));
                }
                Some((width, indices)) if nfields == *width => {
                    count += 1;
                    if count > 12_000_000 {
                        return Err("GTFS row count exceeded".into());
                    }
                    insert.execute(params_from_iter(
                        indices.iter().map(|pos| pos.map_or("", |i| values[i])),
                    ))?;
                }
                Some(_) => return Err("GTFS column count mismatch".into()),
            }
        }
        if columns.is_none() {
            return Err("GTFS table missing header".into());
        }
    }
    tx.execute_batch(include_str!("schema.sql"))?;
    tx.commit()?;
    Ok(())
}
