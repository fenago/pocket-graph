/** What the 3D view draws: dots and lines, read from the graph through the query API (never from the tables). */
import type { Ask, GraphQuery } from '../src/core/query';

export type Dot = { id: string; label: string; kind: string; /** The app marks it: drawn with a ring. */ marked?: boolean };
export type Line = { a: string; b: string; rel: string; /** Waiting for the person to confirm it. */ suggested?: boolean; /** Drawn lightly. */ faint?: boolean };
export type Picture = { dots: Dot[]; lines: Line[] };

export type PictureOpts = {
  kinds?: readonly string[];
  rels?: readonly string[];
  /** Links to draw lightly, such as "mentioned with". */
  faint?: readonly string[];
  /** Most dots to draw (default 150). The ones with the most links are kept. */
  limit?: number;
  /** Draw private things too. Default false: a screen can be seen by someone else. */
  showPrivate?: boolean;
};

/** The things of one scope and the links between them. `hidden` says how many did not fit. */
export async function loadPicture(q: GraphQuery, ask: Ask, o: PictureOpts = {}): Promise<Picture & { hidden: number }> {
  const PAGE = 500;
  const things = [];
  for (let offset = 0; ; offset += PAGE) {
    const page = await q.nodes({ layer: 'thing', ...(o.kinds ? { kind: o.kinds } : {}), limit: PAGE, offset }, ask);
    things.push(...page.filter((n) => o.showPrivate || !n.sensitive));
    if (page.length < PAGE) break;
  }
  const have = new Set(things.map((n) => n.id));
  const lines: Line[] = [];
  const seen = new Set<string>();
  const ids = [...have];
  const faint = new Set(o.faint ?? []);
  for (let i = 0; i < ids.length; i += 200)
    for (let offset = 0; ; offset += PAGE) {
      const page = await q.neighbors(ids.slice(i, i + 200), { dir: 'out', layer: 'thing', ...(o.rels ? { rel: o.rels } : {}), limit: PAGE, offset }, ask);
      for (const { edge: e } of page) {
        const key = `${e.a}|${e.rel}|${e.b}`;
        if (e.a === e.b || seen.has(key) || !have.has(e.a) || !have.has(e.b) || (e.sensitive && !o.showPrivate)) continue;
        seen.add(key);
        lines.push({ a: e.a, b: e.b, rel: e.rel, suggested: e.suggested, faint: faint.has(e.rel) });
      }
      if (page.length < PAGE) break;
    }
  const links = new Map<string, number>();
  for (const l of lines) for (const id of [l.a, l.b]) links.set(id, (links.get(id) ?? 0) + 1);
  const limit = o.limit ?? 150;
  const kept = [...things].sort((a, b) => (links.get(b.id) ?? 0) - (links.get(a.id) ?? 0) || a.id.localeCompare(b.id)).slice(0, limit);
  const keep = new Set(kept.map((n) => n.id));
  return {
    dots: kept.map((n) => ({ id: n.id, label: n.name, kind: n.kind })),
    lines: lines.filter((l) => keep.has(l.a) && keep.has(l.b)),
    hidden: things.length - kept.length,
  };
}
