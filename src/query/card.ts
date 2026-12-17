/**
 * pocket-graph query recipe: a fact card for one thing (docs/answering.md).
 *
 * What a small model needs to answer about a thing without working anything out itself: the thing and whether it
 * is still true, each link to another thing with its dates and whether it is still true, and the other things of
 * the same kind (the place used before this one, the person seen before this one).
 *
 * A link is "now" when it has not ended AND no newer link going out, of the same relation, to a thing of the same
 * kind replaced it: two "tested at" links, the second starting after the first was last seen, mean the first ended
 * when it was last seen, even if the rows never said so. Rows of the record layer are left out: the plug-in
 * renders records itself. Pure reads through GraphQuery, so the audience rules (private, suggested) hold.
 */
import type { GEdge, GNode, IsoDay } from '../core/model';
import type { Ask, GraphQuery } from '../core/query';

export type CardLink = {
  rel: string;
  /** 'out': thing → node ("ordered by" a person); 'in': node → thing (an item "kept at" this place). */
  dir: 'out' | 'in';
  node: GNode;
  from: IsoDay | null;
  /** The day it stopped: its own end; or, when the end has no date or a newer link replaced it, the last day it was seen. */
  until: IsoDay | null;
  now: boolean;
};
export type CardPeer = { node: GNode; from: IsoDay | null; until: IsoDay | null; now: boolean };
export type ThingCard = { thing: GNode; now: boolean; links: CardLink[]; peers: CardPeer[] };
export type CardOpts = {
  /** Relations not shown (co-mentions are noise on a card). Default: 'mentioned with'. */
  skipRels?: readonly string[];
  /** At most this many links per relation and direction, newest first. Default 4. */
  perRel?: number;
  /** Peers only for these kinds (places and people the person changes between). Default: all kinds. */
  peerKinds?: readonly string[];
  /** At most this many peers. Default 6; more than `peerMax` things of the kind: no peers (a list, not a choice). */
  peerMax?: number;
};

const ended = (u: GEdge['valid_until']) => (u && u !== 'ended' ? u : u === 'ended' ? '' : null);
const later = (a: IsoDay | null, b: IsoDay | null) => (a ?? '') > (b ?? '');

/** The fact card for `id`, or null when the thing is not there (or not for this audience). */
export async function thingCard(q: GraphQuery, id: string, o: CardOpts, a: Ask): Promise<ThingCard | null> {
  const thing = await q.node(id, a);
  if (!thing) return null;
  const skip = new Set(o.skipRels ?? ['mentioned with']);
  const steps = await q.neighbors(id, { dir: 'both', layer: 'thing', ended: 'include' }, a);
  const raw: CardLink[] = steps
    .filter((s) => !skip.has(s.edge.rel) && s.node.id !== id)
    .map((s) => {
      const until = ended(s.edge.valid_until);
      return { rel: s.edge.rel, dir: s.edge.a === id ? 'out' : 'in', node: s.node, from: s.edge.valid_from, until: until === '' ? s.edge.last_seen : until, now: until === null };
    });
  // Replaced without an end on record: a newer link of the same relation to the same kind of thing. Only links
  // going out: a thing has one keeper at a time, but a keeper keeps many things at once (links coming in).
  for (const l of raw) {
    if (!l.now || l.dir !== 'out') continue;
    const edge = steps.find((s) => s.node.id === l.node.id && s.edge.rel === l.rel)!.edge;
    const newer = raw.find((x) => x !== l && x.rel === l.rel && x.dir === l.dir && x.node.kind === l.node.kind && later(x.from, edge.last_seen ?? l.from));
    if (newer && edge.last_seen) {
      l.now = false;
      l.until = edge.last_seen;
    }
  }
  const per = o.perRel ?? 4;
  const links: CardLink[] = [];
  for (const key of [...new Set(raw.map((l) => `${l.dir}|${l.rel}`))]) {
    const group = raw.filter((l) => `${l.dir}|${l.rel}` === key).sort((x, y) => Number(y.now) - Number(x.now) || (y.from ?? '').localeCompare(x.from ?? ''));
    links.push(...group.slice(0, per));
  }
  let peers: CardPeer[] = [];
  if (!o.peerKinds || o.peerKinds.includes(thing.kind)) {
    const max = o.peerMax ?? 6;
    const same = (await q.nodes({ layer: 'thing', kind: thing.kind, limit: max + 2 }, a)).filter((n) => n.id !== id && n.state !== 'mentioned');
    if (same.length <= max)
      peers = same
        .map((n) => ({ node: n, from: n.first_on, until: n.state === 'past' || n.ended != null ? (n.ended || n.last_on) : null, now: n.state === 'current' && n.ended == null }))
        .sort((x, y) => Number(y.now) - Number(x.now) || (y.from ?? '').localeCompare(x.from ?? ''));
  }
  return { thing, now: thing.state === 'current' && thing.ended == null, links, peers };
}
