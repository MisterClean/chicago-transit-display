export type LabelPoint = {
  id: string; x: number; y: number; width: number; height: number;
  centered?: boolean; optional?: boolean;
};
export type MapLabel = LabelPoint & { left: number; top: number; compact: boolean };
type Obstacle = { x: number; y: number; radius: number };

/** Keep each marker on its coordinates if possible. Displaced markers have
 * a leader to the exact point. Input order determines priority. */
export function placeMapLabels(points: LabelPoint[], width: number, height: number, obstacles: Obstacle[] = [], scale = 1): MapLabel[] {
  const placed: MapLabel[] = [];
  const dense = height < 280 && points.length > 10;
  const blocked = [...obstacles, ...points.map(p => ({ x: p.x, y: p.y, radius: dense ? 5 : 6 }))];
  for (const [index, point] of points.entries()) {
    const own = obstacles.length + index;
    const findPosition = (w: number, h: number, gap: number, maxRadius: number) => {
      const fits = (left: number, top: number, centered = false) =>
        left >= 6 && left + w <= width - 6 && top >= 54 && top + h <= height - 8 &&
        !blocked.some((p, i) => !(centered && own === i) &&
          left < p.x + p.radius && left + w > p.x - p.radius && top < p.y + p.radius && top + h > p.y - p.radius) &&
        !placed.some(p => left < p.left + p.width + gap && left + w + gap > p.left &&
          top < p.top + p.height + gap && top + h + gap > p.top);
      const x = point.x - w / 2, y = point.y - h / 2;
      // On short screens aligned rows leave fewer gaps too small to use.
      // Keep an anchor inside its own sign or entirely clear of its edge.
      if (dense) {
        let best: { left: number; top: number; score: number } | undefined;
        for (let top = 54; top + h <= height - 8; top += 33) {
          for (let left = 6; left + w <= width - 6; left += 3) {
            const dx = left - x, dy = top - y;
            const score = dx * dx + dy * dy;
            if (score > maxRadius ** 2 || (best && score >= best.score)) continue;
            const centered = point.centered && Math.abs(dx) <= w / 3 && Math.abs(dy) <= h / 3;
            if (fits(left, top, centered)) best = { left, top, score };
          }
        }
        return best;
      }
      if (point.centered && fits(x, y, true)) return { left: x, top: y };

      // Search outward from the anchor. Check a whole ring so that a point
      // close to an edge doesn't preferentially shift toward the upper left.
      for (let radius = 8; radius <= maxRadius; radius += 8) {
        let best: { left: number; top: number; score: number } | undefined;
        const consider = (dx: number, dy: number) => {
          const score = dx * dx + dy * dy;
          if (point.optional && score > maxRadius ** 2) return;
          if ((!best || score < best.score) && fits(x + dx, y + dy)) best = { left: x + dx, top: y + dy, score };
        };
        for (let d = -radius; d <= radius; d += 8) {
          consider(d, -radius); consider(d, radius);
          consider(-radius, d); consider(radius, d);
        }
        if (best) return best;
      }
    };
    // A train or bus without a route label is better than a long line that
    // makes it look like the vehicle is several streets from its location.
    const limit = Math.max(width, height);
    const full = findPosition(point.width, point.height, dense ? 3 : 5 * scale, point.optional ? 40 * scale : limit);
    const compact = !full;
    const size = 30 * scale;
    const position = full ?? findPosition(size, size, 3 * scale, point.optional ? 96 * scale : limit);
    // Avoid piling up impossible labels at a corner of a very small viewport.
    if (!position) continue;
    placed.push({ ...point, width: compact ? size : point.width, height: compact ? size : point.height, left: position.left, top: position.top, compact });
  }
  return placed;
}
