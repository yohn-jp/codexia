/** Presentation geometry only. Never move the system pointer or execute a command. */
export const MIN_CLUSTER_WIDTH = 260;
export type Point = { x: number; y: number };
export type Bounds = { left: number; top: number; width: number; height: number };
export type Direction = 'north' | 'east' | 'south' | 'west';
export type Candidate<T> = { kind: 'none' | 'ambiguous' } | { kind: 'candidate'; value: T };

export function distanceToBounds({ x, y }: Point, box: Bounds): number {
  return Math.hypot(Math.max(box.left - x, 0, x - box.left - box.width), Math.max(box.top - y, 0, y - box.top - box.height));
}

/** Slow deliberate motion allows local assistance; fast motion retains precision of the ordinary hit area. */
export function assistanceRadius(speed: number): number {
  return Math.max(0, 8 - speed * 8);
}

export function nearCandidate<T>(point: Point, items: readonly T[], bounds: (item: T) => Bounds, radius: number): Candidate<T> {
  let best: T | undefined;
  let min = Infinity;
  let second = Infinity;
  for (const item of items) {
    const distance = distanceToBounds(point, bounds(item));
    if (distance < min) {
      second = min;
      min = distance;
      best = item;
    } else second = Math.min(second, distance);
  }
  if (best === undefined || min > radius) return { kind: 'none' };
  if (second <= radius && second - min < 2) return { kind: 'ambiguous' };
  return { kind: 'candidate', value: best };
}

const directions = ['east', 'south', 'west', 'north'] as const;
/** Hysteresis stabilizes the displayed candidate, never the strict release decision. */
export function directionCandidate(origin: Point, point: Point, shown?: Direction): Direction | undefined {
  const dx = point.x - origin.x;
  const dy = point.y - origin.y;
  if (Math.hypot(dx, dy) < 18) return;
  const angle = ((Math.atan2(dy, dx) * 180) / Math.PI + 360) % 360;
  const sector = Math.round(angle / 90);
  const boundary = 45 - Math.abs(angle - sector * 90);
  if (shown !== undefined) {
    const center = directions.indexOf(shown) * 90;
    if (Math.abs(((angle - center + 540) % 360) - 180) <= 53) return shown;
  }
  return boundary <= 1 ? undefined : directions[sector % 4];
}

/** Defer switching only while moving toward the visible submenu's near edge. */
export function aimsAtSubmenu(from: Point, to: Point, submenu: Bounds): boolean {
  if (to.x === from.x) return false;
  const edge = from.x <= submenu.left ? submenu.left : from.x >= submenu.left + submenu.width ? submenu.left + submenu.width : undefined;
  if (edge === undefined) return false;
  const t = (edge - from.x) / (to.x - from.x);
  const y = from.y + t * (to.y - from.y);
  return t >= 1 && y >= submenu.top && y <= submenu.top + submenu.height;
}
