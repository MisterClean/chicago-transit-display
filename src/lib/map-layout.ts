export type MarkerPoint = { id: string; x: number; y: number; size: number };
export type MapMarker = MarkerPoint & { left: number; top: number };
type Box = { left: number; top: number; right: number; bottom: number };

/** Keep isolated icons centered on their coordinates. At a busy intersection,
 * the nearest free center is on the edge of a neighboring icon or control.
 * Search only those edges, preserving input priority and a small clear gap. */
export function placeMapMarkers(points: MarkerPoint[], width: number, height: number, obstacles: Box[] = []): MapMarker[] {
  const placed: MapMarker[] = [];
  const occupied = [...obstacles];
  for (const point of points) {
    const { x, y, size } = point;
    const half = size / 2;
    const maxX = width - size - 5, maxY = height - size - 80;
    if (x < 0 || x > width || y < 0 || y > height - 38 || maxX < 5 || maxY < 52) continue;
    const desiredX = x - half, desiredY = y - half;
    const xs = [Math.max(5, Math.min(maxX, desiredX))];
    const ys = [Math.max(52, Math.min(maxY, desiredY))];
    for (const b of occupied) {
      xs.push(b.left - size - 3, b.right + 3);
      ys.push(b.top - size - 3, b.bottom + 3);
    }
    let best: MapMarker | undefined;
    let score = Infinity;
    for (const left of xs) {
      if (left < 5 || left > maxX || (left - desiredX) ** 2 >= score) continue;
      for (const top of ys) {
        if (top < 52 || top > maxY) continue;
        const distance = (left - desiredX) ** 2 + (top - desiredY) ** 2;
        if (distance >= score) continue;
        if (occupied.some(b => left < b.right + 3 && left + size + 3 > b.left &&
          top < b.bottom + 3 && top + size + 3 > b.top)) continue;
        score = distance;
        best = { ...point, left, top };
      }
    }
    if (!best) continue;
    placed.push(best);
    occupied.push({ left: best.left, top: best.top, right: best.left + size, bottom: best.top + size });
  }
  return placed;
}
