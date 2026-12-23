#!/usr/bin/env python3
"""Build directed paths and service dates for the CTA position experiment."""

import argparse
import csv
import json
import math
import sys
from bisect import bisect_left
from collections import defaultdict
from collections.abc import Iterator
from datetime import date, timedelta
from io import TextIOWrapper
from itertools import groupby, pairwise
from operator import itemgetter
from pathlib import Path
from typing import TypedDict
from zipfile import ZipFile

Point = tuple[float, float]
Trip = tuple[int, int, int]
WEEKDAYS: tuple[str, ...] = (
    "monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday",
)


class Shape(TypedDict):
    route: str
    points: list[Point]
    trips: list[Trip]
    platforms: dict[str, float]


def rows(feed: ZipFile, table: str) -> Iterator[dict[str, str]]:
    with (
        feed.open(f"{table}.txt") as file,
        TextIOWrapper(file, encoding="utf-8-sig", newline="") as text,
    ):
        yield from csv.DictReader(text)


def service_days(feed: ZipFile) -> dict[str, list[int]]:
    active: dict[str, set[int]] = defaultdict(set)
    for row in rows(feed, "calendar"):
        day = date.fromisoformat(row["start_date"])
        last = date.fromisoformat(row["end_date"])
        while day <= last:
            if row[WEEKDAYS[day.weekday()]] == "1":
                active[day.strftime("%Y%m%d")].add(int(row["service_id"]))
            day += timedelta(days=1)
    for row in rows(feed, "calendar_dates"):
        if row["exception_type"] == "1":
            active[row["date"]].add(int(row["service_id"]))
        elif row["exception_type"] == "2":
            active[row["date"]].discard(int(row["service_id"]))
        else:
            raise ValueError(f"Unknown service exception: {row}")
    return {day: sorted(services) for day, services in sorted(active.items())}


def simplify(points: list[Point], *, bus: bool) -> list[int]:
    """Retain source indices with Douglas-Peucker at 5 m on the cleaned path."""
    # Local metres around Chicago. Drop short bus curb spikes A → curb → A
    # before simplifying, as in the route tile importer. Never reverse a loop.
    xy: list[Point] = []
    path: list[int] = []
    for index, (lat, lon) in enumerate(points):
        p = (lon * 83_000, lat * 111_100)
        if bus and len(xy) >= 2 and math.dist(p, xy[-2]) < 2.5:
            span = math.dist(xy[-2], xy[-1])
            if span <= 25 and math.dist(p, xy[-2]) < 0.45 * span:
                xy.pop()
                path.pop()
        if not xy or xy[-1] != p:
            xy.append(p)
            path.append(index)

    keep = {0, len(xy) - 1}
    spans = [(0, len(xy) - 1)]
    while spans:
        start, end = spans.pop()
        x, y = xy[start]
        dx, dy = xy[end][0] - x, xy[end][1] - y
        length_sq = dx * dx + dy * dy
        worst, pivot = 5.0, None
        for i in range(start + 1, end):
            u, v = xy[i][0] - x, xy[i][1] - y
            # A closed loop has coincident endpoints until the first split.
            t = min(1.0, max(0.0, (u * dx + v * dy) / length_sq)) if length_sq else 0.0
            error = math.hypot(u - t * dx, v - t * dy)
            if error > worst:
                worst, pivot = error, i
        if pivot is not None:
            keep.add(pivot)
            spans.extend(((start, pivot), (pivot, end)))
    return [path[i] for i in sorted(keep)]


def rail_calls(feed: ZipFile, trains: dict[str, str]) -> dict[str, dict[str, set[float]]]:
    """Collect distinct GTFS distances per shape and platform in one pass."""
    calls: dict[str, dict[str, set[float]]] = defaultdict(dict)
    with (
        feed.open("stop_times.txt") as file,
        TextIOWrapper(file, encoding="utf-8-sig", newline="") as text,
    ):
        table = csv.reader(text)
        header = next(table)
        trip = header.index("trip_id")
        stop = header.index("stop_id")
        distance = header.index("shape_dist_traveled")
        for row in table:
            key = trains.get(row[trip])
            if key is not None and row[distance]:
                calls[key].setdefault(row[stop], set()).add(float(row[distance]))
    return calls


def platform_metres(
    path: list[Point], distances: list[float], calls: dict[str, set[float]]
) -> dict[str, float]:
    # Opposite platforms often have identical coordinates. Locate each stop
    # by its GTFS distance between retained vertices, then interpolate on the
    # simplified path using the same local metre scale as the Rust estimator.
    if any(a >= b for a, b in pairwise(distances)):
        return {}
    metres = [0.0]
    for (lat, lon), (y, x) in pairwise(path):
        metres.append(metres[-1] + math.hypot((y - lat) * 111_195, (x - lon) * 82_800))
    platforms = {}
    for stop, offsets in calls.items():
        if len(offsets) != 1:
            continue
        (offset,) = offsets
        if not distances[0] <= offset <= distances[-1]:
            continue
        i = max(1, bisect_left(distances, offset))
        fraction = (offset - distances[i - 1]) / (distances[i] - distances[i - 1])
        platforms[stop] = metres[i - 1] + fraction * (metres[i] - metres[i - 1])
    return platforms


def directed_shapes(feed: ZipFile) -> dict[str, Shape]:
    buses = {r["route_id"] for r in rows(feed, "routes") if r["route_type"] == "3"}
    trips: dict[str, list[Trip]] = defaultdict(list)
    routes: dict[str, set[str]] = defaultdict(set)
    trains = {}
    for row in rows(feed, "trips"):
        key = row["shape_id"]
        routes[key].add(row["route_id"])
        if row["route_id"] not in buses:
            trains[row["trip_id"]] = key
        # CTA reuses schd_trip_id across editions. Keep every service variant.
        trips[key].append((int(row["trip_id"]), int(row["schd_trip_id"]), int(row["service_id"])))
    calls = rail_calls(feed, trains)

    # CTA groups points by shape. Stream one group at a time to bound memory.
    shapes: dict[str, Shape] = {}
    for key, group in groupby(rows(feed, "shapes"), key=itemgetter("shape_id")):
        if len(routes[key]) != 1:
            continue
        if key in shapes:
            raise ValueError(f"Expected contiguous CTA shape rows for {key}")
        (route,) = routes[key]
        ordered = sorted(group, key=lambda r: int(r["shape_pt_sequence"]))
        if len({int(r["shape_pt_sequence"]) for r in ordered}) != len(ordered):
            raise ValueError(f"Duplicate point sequence on shape {key}")
        points = [(float(r["shape_pt_lat"]), float(r["shape_pt_lon"])) for r in ordered]
        indices = simplify(points, bus=route in buses)
        path = [points[i] for i in indices]
        if len(set(path)) < 2:
            raise ValueError(f"Degenerate shape {key}")
        platforms = {}
        if key in calls:
            distances = [float(ordered[i]["shape_dist_traveled"]) for i in indices]
            platforms = platform_metres(path, distances, calls[key])
        shapes[key] = {"route": route, "points": path, "trips": trips[key], "platforms": platforms}
    return shapes


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("archive", type=Path, help="CTA static GTFS ZIP")
    parser.add_argument("output", type=Path, help="JSON file for the position estimator")
    args = parser.parse_args()
    if args.archive.resolve() == args.output.resolve():
        parser.error("Choose an output path separate from the GTFS archive")
    with ZipFile(args.archive) as feed:
        days = service_days(feed)
        shapes = directed_shapes(feed)
    args.output.parent.mkdir(parents=True, exist_ok=True)
    data = {"shapes": shapes, "days": days}
    args.output.write_text(json.dumps(data, separators=(",", ":"), allow_nan=False), encoding="utf-8")
    anchors = sum(len(s["platforms"]) for s in shapes.values())
    sys.stdout.write(f"{len(shapes)} shapes, {len(days)} service days, {anchors} platform anchors\n")


if __name__ == "__main__":
    main()
