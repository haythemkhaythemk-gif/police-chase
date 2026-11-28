'use strict';

// Distance from a point to a stroked segment. All coordinates are scaled into
// the same space first: x by scaleX, y by scaleY. The board's smaller side is
// the unit for both the ball radius and the barrier thickness.
function distanceToSegmentSquared(px, py, ax, ay, bx, by) {
  const abx = bx - ax;
  const aby = by - ay;
  const lengthSquared = abx * abx + aby * aby;
  let t = 0;
  if (lengthSquared > 0) {
    t = ((px - ax) * abx + (py - ay) * aby) / lengthSquared;
    t = Math.min(1, Math.max(0, t));
  }
  const dx = px - (ax + t * abx);
  const dy = py - (ay + t * aby);
  return dx * dx + dy * dy;
}

function hitsSegment(px, py, ax, ay, bx, by, limitSquared) {
  return distanceToSegmentSquared(px, py, ax, ay, bx, by) <= limitSquared;
}

function ballHitsBarrier(barriers, x, y, radius, scaleX = 1, scaleY = 1) {
  if (!Array.isArray(barriers)) return false;
  const px = x * scaleX;
  const py = y * scaleY;
  for (const barrier of barriers) {
    if (!barrier) continue;
    const limit = radius + (barrier.thickness || 0) / 2;
    const limitSquared = limit * limit;
    if (barrier.type === 'freehand' && Array.isArray(barrier.points)) {
      for (let i = 1; i < barrier.points.length; i += 1) {
        const a = barrier.points[i - 1];
        const b = barrier.points[i];
        if (!a || !b) continue;
        if (hitsSegment(
          px, py,
          a.x * scaleX, a.y * scaleY, b.x * scaleX, b.y * scaleY,
          limitSquared,
        )) return true;
      }
    } else if (barrier.type === 'rect' || barrier.type === 'rectangle') {
      const left = barrier.x * scaleX;
      const top = barrier.y * scaleY;
      const right = (barrier.x + barrier.w) * scaleX;
      const bottom = (barrier.y + barrier.h) * scaleY;
      const edges = [
        [left, top, right, top],
        [right, top, right, bottom],
        [right, bottom, left, bottom],
        [left, bottom, left, top],
      ];
      for (const [ax, ay, bx, by] of edges) {
        if (hitsSegment(px, py, ax, ay, bx, by, limitSquared)) return true;
      }
    }
  }
  return false;
}

module.exports = { distanceToSegmentSquared, ballHitsBarrier };
