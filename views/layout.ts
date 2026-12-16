/**
 * Where each dot goes, in three dimensions. Pure and repeatable: the same graph always gives the same picture
 * (ids sorted, a seeded start, a fixed number of steps). No React Native here; test/views-selftest.ts checks it.
 *
 * - web3dLayout: links pull like springs, every pair of dots pushes apart, so related things cluster.
 * - layered3dLayout(layeredLayout(...)): a link a -> b reads "a builds on b", so b sits in an earlier slab.
 * - groups3dLayout: one cluster per group, spread evenly over a ball.
 */
export type XY = { x: number; y: number };
type L = { a: string; b: string };

/** A small seeded random number source (mulberry32). */
function rng(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
function hash(s: string) {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619);
  return h >>> 0;
}

/**
 * Layered: each thing's column is the longest chain of "builds on" links behind it (link a → b puts
 * b before a). Loops are cut by giving up after n rounds. Within a column, dots are ordered by the
 * average row of what they build on (fewer crossings), then by `order` (their group) and ref. A
 * column taller than `maxRows` wraps into a second one beside it.
 */
export function layeredLayout(refs: string[], links: L[], opts: { order?: (ref: string) => number; maxRows?: number } = {}): { pos: Map<string, XY>; layer: Map<string, number> } {
  const ids = [...new Set(refs)].sort();
  const set = new Set(ids);
  const ls = links.filter((l) => set.has(l.a) && set.has(l.b) && l.a !== l.b);
  const layer = new Map(ids.map((r) => [r, 0]));
  for (let round = 0; round < ids.length; round++) {
    let moved = false;
    for (const l of ls) {
      const want = (layer.get(l.b) ?? 0) + 1;
      if (want > (layer.get(l.a) ?? 0) && want < ids.length) {
        layer.set(l.a, want);
        moved = true;
      }
    }
    if (!moved) break;
  }
  const before = new Map<string, string[]>();
  for (const l of ls) before.set(l.a, [...(before.get(l.a) ?? []), l.b]);
  const order = opts.order ?? (() => 0);
  const maxRows = opts.maxRows ?? 9;
  const nLayers = Math.max(...layer.values(), 0) + 1;
  const cols: string[][] = [];
  const row = new Map<string, number>();
  for (let L = 0; L < nLayers; L++) {
    const here = ids.filter((r) => layer.get(r) === L);
    const bary = (r: string) => {
      const b = (before.get(r) ?? []).map((x) => row.get(x)).filter((v): v is number => v != null);
      return b.length ? b.reduce((s, v) => s + v, 0) / b.length : Infinity;
    };
    here.sort((a, b) => bary(a) - bary(b) || order(a) - order(b) || a.localeCompare(b));
    // Wrap a tall column into several side by side.
    for (let i = 0; i < here.length; i += maxRows) {
      const col = here.slice(i, i + maxRows);
      col.forEach((r, j) => row.set(r, (j + 0.5) / col.length));
      cols.push(col);
    }
    if (!here.length) cols.push([]);
  }
  const pos = new Map<string, XY>();
  const nc = cols.length;
  cols.forEach((col, ci) => {
    col.forEach((r, j) => {
      const x = nc === 1 ? 0.5 : 0.08 + (0.84 * ci) / (nc - 1);
      // Stagger every other column a little, so names in neighbouring columns don't line up.
      const y = col.length === 1 ? 0.5 : 0.08 + 0.84 * (j / (col.length - 1)) + (ci % 2 ? 0.02 : 0);
      pos.set(r, { x, y: Math.min(0.95, y) });
    });
  });
  return { pos, layer };
}

export type XYZ = { x: number; y: number; z: number };

/**
 * The web in three dimensions, for the 3D view you can spin: springs, push and a little gravity,
 * with a depth. The result fills a ball of radius 1 (loners at most 1.1) around `pinned` or the
 * middle. Seeded and a fixed number of steps, so the same graph is always the same shape.
 */
export function web3dLayout(refs: string[], links: L[], opts: { pinned?: string; steps?: number } = {}): Map<string, XYZ> {
  const ids = [...new Set(refs)].sort();
  const n = ids.length;
  const idx = new Map(ids.map((r, i) => [r, i]));
  const r = rng(hash(`3d|${ids.join('|')}`) ^ links.length);
  const P = [new Float64Array(n), new Float64Array(n), new Float64Array(n)];
  for (let i = 0; i < n; i++) {
    // Seeded start inside a ball.
    let v: number[];
    do v = [r() * 2 - 1, r() * 2 - 1, r() * 2 - 1];
    while (v[0] * v[0] + v[1] * v[1] + v[2] * v[2] > 1);
    for (let a = 0; a < 3; a++) P[a][i] = v[a];
  }
  const pin = opts.pinned != null ? (idx.get(opts.pinned) ?? -1) : -1;
  if (pin >= 0) for (let a = 0; a < 3; a++) P[a][pin] = 0;
  const seen = new Set<string>();
  const E: [number, number][] = [];
  for (const l of links) {
    const i = idx.get(l.a);
    const j = idx.get(l.b);
    if (i == null || j == null || i === j || i === pin || j === pin) continue;
    const key = i < j ? `${i}|${j}` : `${j}|${i}`;
    if (seen.has(key)) continue;
    seen.add(key);
    E.push(i < j ? [i, j] : [j, i]);
  }
  E.sort((p, q) => p[0] - q[0] || p[1] - q[1]);
  const k = Math.cbrt(4 / Math.max(n, 1)) * 0.9;
  const k2 = k * k;
  const steps = opts.steps ?? (n > 200 ? 160 : 260);
  const D = [new Float64Array(n), new Float64Array(n), new Float64Array(n)];
  const e = [0, 0, 0];
  let temp = 0.25;
  const cool = Math.pow(0.004 / temp, 1 / steps);
  for (let s = 0; s < steps; s++) {
    for (const d of D) d.fill(0);
    for (let i = 0; i < n; i++)
      for (let j = i + 1; j < n; j++) {
        let d2 = 0;
        for (let a = 0; a < 3; a++) {
          e[a] = P[a][i] - P[a][j];
          d2 += e[a] * e[a];
        }
        if (d2 < 1e-9) {
          e[0] = (i - j) * 1e-3;
          e[1] = 1e-3;
          e[2] = 0;
          d2 = e[0] * e[0] + 1e-6;
        }
        const f = k2 / d2;
        for (let a = 0; a < 3; a++) {
          D[a][i] += e[a] * f;
          D[a][j] -= e[a] * f;
        }
      }
    for (const [i, j] of E) {
      let d2 = 0;
      for (let a = 0; a < 3; a++) {
        e[a] = P[a][i] - P[a][j];
        d2 += e[a] * e[a];
      }
      const f = (Math.sqrt(d2) || 1e-6) / k;
      for (let a = 0; a < 3; a++) {
        D[a][i] -= e[a] * f;
        D[a][j] += e[a] * f;
      }
    }
    for (let i = 0; i < n; i++) for (let a = 0; a < 3; a++) D[a][i] -= P[a][i] * 0.3 * k;
    for (let i = 0; i < n; i++) {
      if (i === pin) continue;
      const d = Math.hypot(D[0][i], D[1][i], D[2][i]) || 1e-9;
      const m = Math.min(d, temp);
      for (let a = 0; a < 3; a++) P[a][i] += (D[a][i] / d) * m;
    }
    temp *= cool;
  }
  // Center on the pinned dot (or the middle) and fit in a ball of radius 1.
  const c = [0, 1, 2].map((a) => (pin >= 0 ? P[a][pin] : P[a].reduce((t, v) => t + v, 0) / Math.max(n, 1)));
  // Most dots fill the ball (radius 1); the few far-out loners are pulled in to its edge (at most 1.1).
  const radii = ids.map((_, i) => Math.hypot(P[0][i] - c[0], P[1][i] - c[1], P[2][i] - c[2])).sort((a, b) => a - b);
  const R = Math.max(1e-9, radii[Math.floor((n - 1) * 0.85)] ?? 1);
  const out = new Map<string, XYZ>();
  ids.forEach((id, i) => {
    if (n === 1) return out.set(id, { x: 0, y: 0, z: 0 });
    const v = [0, 1, 2].map((a) => (P[a][i] - c[a]) / R);
    const len = Math.hypot(v[0], v[1], v[2]);
    const f = len > 1.1 ? 1.1 / len : 1;
    out.set(id, { x: v[0] * f, y: v[1] * f, z: v[2] * f });
  });
  return out;
}

/**
 * Groups, in 3D: the center dot in the middle, each group's center spread evenly over a sphere, and its
 * things in a small cap around that center, so spinning shows each group as a cluster.
 */
export function groups3dLayout(center: string, items: { ref: string; group: string }[], groupOrder: string[]): Map<string, XYZ> {
  const out = new Map<string, XYZ>([[center, { x: 0, y: 0, z: 0 }]]);
  const used = groupOrder.filter((g) => items.some((i) => i.group === g));
  const G = Math.max(used.length, 1);
  const golden = Math.PI * (3 - Math.sqrt(5));
  used.forEach((g, gi) => {
    // Fibonacci sphere: even spacing for any number of groups.
    const y = G === 1 ? 0 : 1 - (2 * gi + 1) / G;
    const rr = Math.sqrt(1 - y * y);
    const th = golden * gi;
    const c = { x: Math.cos(th) * rr * 0.6, y: y * 0.6, z: Math.sin(th) * rr * 0.6 };
    const mine = items.filter((i) => i.group === g);
    // Two vectors at right angles to the center direction, to place the cap around it.
    const n = { x: c.x / 0.6, y: c.y / 0.6, z: c.z / 0.6 };
    const up = Math.abs(n.y) < 0.9 ? { x: 0, y: 1, z: 0 } : { x: 1, y: 0, z: 0 };
    const u = norm(cross(n, up));
    const v = cross(n, u);
    mine.forEach((it, j) => {
      const ring = 0.12 + 0.08 * Math.floor(j / 8);
      const a = (2 * Math.PI * (j % 8)) / Math.min(8, mine.length) + (j >= 8 ? 0.4 : 0);
      const dx = mine.length === 1 ? 0 : Math.cos(a) * ring;
      const dy = mine.length === 1 ? 0 : Math.sin(a) * ring;
      const p = { x: c.x * 1.35 + u.x * dx + v.x * dy, y: c.y * 1.35 + u.y * dx + v.y * dy, z: c.z * 1.35 + u.z * dx + v.z * dy };
      out.set(it.ref, clampBall(p));
    });
  });
  return out;
}

/** Layered, in 3D: the columns of the flat view become slabs front to back, spread a little in depth. */
export function layered3dLayout(flat: Map<string, XY>, center: string): Map<string, XYZ> {
  const out = new Map<string, XYZ>([[center, { x: 0, y: -0.95, z: 0 }]]);
  let i = 0;
  for (const [ref, p] of flat) {
    if (ref === center) continue;
    const z = ((i++ % 5) - 2) * 0.16;
    out.set(ref, clampBall({ x: (p.x - 0.5) * 1.6, y: (p.y - 0.5) * 1.6, z }));
  }
  return out;
}

const cross = (a: XYZ, b: XYZ): XYZ => ({ x: a.y * b.z - a.z * b.y, y: a.z * b.x - a.x * b.z, z: a.x * b.y - a.y * b.x });
const norm = (a: XYZ): XYZ => {
  const l = Math.hypot(a.x, a.y, a.z) || 1;
  return { x: a.x / l, y: a.y / l, z: a.z / l };
};
/** Keep a point inside the unit ball the 3D view draws. */
const clampBall = (p: XYZ): XYZ => {
  const l = Math.hypot(p.x, p.y, p.z);
  return l > 1 ? { x: p.x / l, y: p.y / l, z: p.z / l } : p;
};
