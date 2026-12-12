-- All input tables are temporary. A constraint failure abandons the staged edition.
CREATE TEMP TABLE valid(ok INTEGER NOT NULL CHECK(ok = 1));
INSERT INTO valid SELECT count(*) > 0 AND min(agency_timezone='America/Chicago') FROM agency;
INSERT INTO valid SELECT 0 FROM trips WHERE length(trip_id) NOT BETWEEN 1 AND 120 OR length(trip_headsign)>120 LIMIT 1;
INSERT INTO valid SELECT 0 FROM stops WHERE length(stop_id) NOT BETWEEN 1 AND 120 OR length(stop_name)>200 LIMIT 1;
INSERT INTO valid SELECT 0 FROM routes WHERE length(route_id) NOT BETWEEN 1 AND 120 OR length(route_short_name)>120 LIMIT 1;
CREATE UNIQUE INDEX route_key ON routes(route_id);
CREATE UNIQUE INDEX stop_key ON stops(stop_id);
CREATE UNIQUE INDEX trip_key ON trips(trip_id);
CREATE UNIQUE INDEX calendar_key ON calendar(service_id);
CREATE UNIQUE INDEX exception_key ON calendar_dates(service_id,date);
INSERT INTO valid SELECT 0 FROM routes WHERE NOT (
    (route_type IN ('0','1','3') AND (SELECT operator FROM context)='cta')
    OR (route_type='2' AND (SELECT operator FROM context)='metra')) LIMIT 1;
INSERT INTO valid SELECT 0 FROM calendar WHERE julianday(iso(end_date))-julianday(iso(start_date)) NOT BETWEEN 0 AND 3660
    OR monday||tuesday||wednesday||thursday||friday||saturday||sunday GLOB '*[^01]*'
    OR length(monday||tuesday||wednesday||thursday||friday||saturday||sunday)<>7 LIMIT 1;
INSERT INTO valid SELECT 0 FROM calendar_dates WHERE exception_type NOT IN ('1','2') LIMIT 1;
CREATE TABLE service_day(service TEXT, day TEXT, epoch INTEGER NOT NULL, PRIMARY KEY(service,day)) WITHOUT ROWID;
WITH RECURSIVE days(service,d,last,week) AS (
    SELECT service_id,iso(start_date),iso(end_date),sunday||monday||tuesday||wednesday||thursday||friday||saturday FROM calendar
    UNION ALL SELECT service,date(d,'+1 day'),last,week FROM days WHERE d<last)
INSERT INTO service_day SELECT service,d,service_start(d) FROM days WHERE substr(week,1+strftime('%w',d),1)='1';
INSERT OR IGNORE INTO service_day SELECT service_id,iso(date),service_start(iso(date)) FROM calendar_dates WHERE exception_type='1';
DELETE FROM service_day WHERE (service,day) IN (SELECT service_id,iso(date) FROM calendar_dates WHERE exception_type='2');
CREATE INDEX service_dates ON service_day(day,epoch);
CREATE TEMP VIEW bounds AS SELECT iso(start_date) d FROM calendar UNION ALL SELECT iso(end_date) FROM calendar UNION ALL SELECT iso(date) FROM calendar_dates;
CREATE TABLE trip(id INTEGER PRIMARY KEY, source TEXT NOT NULL UNIQUE, service TEXT NOT NULL, route TEXT NOT NULL, color TEXT, headsign TEXT NOT NULL);
INSERT INTO valid SELECT 0 FROM trips WHERE service_id NOT IN (SELECT service_id FROM calendar UNION SELECT service_id FROM calendar_dates) LIMIT 1;
INSERT INTO trip SELECT t.rowid,t.trip_id,t.service_id,route_label(r.route_id,r.route_short_name,r.route_type),route_color(r.route_id,r.route_color),t.trip_headsign
    FROM trips t LEFT JOIN routes r USING(route_id);
CREATE TABLE stop(id INTEGER PRIMARY KEY,source TEXT NOT NULL UNIQUE, place TEXT, name TEXT NOT NULL);
INSERT INTO stop SELECT s.rowid,s.stop_id,k.place,s.stop_name FROM stops s LEFT JOIN known k ON s.location_type<>'1' AND k.place=(
    CASE (SELECT operator FROM context)
    WHEN 'metra' THEN 'metra:metra_station:'||coalesce(nullif(s.parent_station,''),s.stop_id)
    ELSE CASE s.parent_station WHEN '' THEN 'cta:bus_stop:'||s.stop_id ELSE 'cta:rail_station:'||s.parent_station END END);
CREATE TABLE call(trip INTEGER NOT NULL, seq INTEGER NOT NULL, stop INTEGER NOT NULL, arrival INTEGER, departure INTEGER,
    pickup INTEGER NOT NULL CHECK(pickup BETWEEN 0 AND 3), headsign TEXT NOT NULL CHECK(length(headsign)<=120), PRIMARY KEY(trip,seq)) WITHOUT ROWID;
INSERT INTO call SELECT t.id,whole(c.stop_sequence),s.id,seconds(c.arrival_time),seconds(c.departure_time),whole(coalesce(nullif(c.pickup_type,''),'0')),c.stop_headsign
    FROM stop_times c LEFT JOIN trip t ON t.source=c.trip_id LEFT JOIN stop s ON s.source=c.stop_id;
DROP TABLE stop_times;
UPDATE trip SET headsign=coalesce((SELECT s.name FROM call c JOIN stop s ON s.id=c.stop WHERE c.trip=trip.id ORDER BY c.seq DESC LIMIT 1),'') WHERE headsign='';
CREATE TEMP TABLE period(trip INTEGER NOT NULL,start INTEGER NOT NULL,end INTEGER NOT NULL,headway INTEGER NOT NULL,exact INTEGER NOT NULL,
    CHECK(end>start AND headway>0 AND (end-start)/headway<=1440 AND exact IN (0,1)), PRIMARY KEY(trip,start)) WITHOUT ROWID;
INSERT INTO period SELECT t.id,seconds(f.start_time),seconds(f.end_time),whole(f.headway_secs),whole(coalesce(nullif(f.exact_times,''),'0'))
    FROM frequencies f LEFT JOIN trip t ON t.source=f.trip_id;
INSERT INTO valid SELECT 0 FROM period a JOIN period b ON a.trip=b.trip AND b.start>a.start AND b.start<a.end LIMIT 1;
CREATE TEMP TABLE offset(trip INTEGER PRIMARY KEY, first INTEGER NOT NULL);
INSERT INTO offset SELECT DISTINCT p.trip,(SELECT departure FROM call WHERE trip=p.trip AND departure IS NOT NULL ORDER BY seq LIMIT 1) FROM period p WHERE exact=1;
CREATE TABLE departure(place TEXT NOT NULL,sec INTEGER NOT NULL CHECK(sec BETWEEN 0 AND 259199),trip INTEGER,seq INTEGER,
    PRIMARY KEY(place,sec,trip,seq)) WITHOUT ROWID;
INSERT INTO departure SELECT s.place,c.departure,c.trip,c.seq FROM call c JOIN stop s ON s.id=c.stop
    WHERE s.place IS NOT NULL AND c.pickup=0 AND c.departure IS NOT NULL AND NOT EXISTS (SELECT 1 FROM period WHERE trip=c.trip);
WITH RECURSIVE runs(trip,at,end,headway) AS (
    SELECT trip,start,end,headway FROM period WHERE exact=1 UNION ALL SELECT trip,at+headway,end,headway FROM runs WHERE at+headway<end)
INSERT INTO departure SELECT s.place,r.at+(c.departure-o.first),c.trip,c.seq FROM runs r JOIN offset o USING(trip)
    JOIN call c USING(trip) JOIN stop s ON s.id=c.stop WHERE s.place IS NOT NULL AND c.pickup=0 AND c.departure IS NOT NULL;
CREATE TABLE coverage AS SELECT s.place,t.route,max(c.departure IS NULL AND c.pickup=0) untimed,
    max(EXISTS(SELECT 1 FROM period WHERE trip=c.trip AND exact=0)) frequency
    FROM call c JOIN stop s ON s.id=c.stop JOIN trip t ON t.id=c.trip WHERE s.place IS NOT NULL GROUP BY s.place,t.route;
CREATE TABLE metadata AS SELECT (SELECT operator FROM context) operator,min(d) first,max(d) last,
    max(service_start(date(max(d),'+1 day')),coalesce((SELECT max(last_epoch+latest+1) FROM
        (SELECT service,max(epoch) last_epoch FROM service_day GROUP BY service)
        JOIN (SELECT t.service,max(d.sec) latest FROM departure d JOIN trip t ON t.id=d.trip GROUP BY t.service) USING(service)),0)) until
    FROM bounds;
PRAGMA user_version=1;
