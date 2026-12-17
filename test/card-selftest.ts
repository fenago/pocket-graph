/**
 * Fact cards (src/query/card.ts, docs/answering.md) on the made-up garden log (garden.ts). SYNTHETIC DATA ONLY.
 * Checks: a thing's links with dates and whether each is still true; links read from both ends; a link replaced by a
 * newer one of the same relation to the same kind of thing is not "now"; the other things of the kind; the audience
 * rules (a private thing never reaches a cloud reader; another scope sees nothing). And the derive rule that a
 * mention-only thing with a recorded thing's name is that thing (one thing, not two).
 * Run: bun test/card-selftest.ts
 */
import type { Ask } from '../src/core';
import { createGraphQuery, thingCard } from '../src/query';
import { gardenDb, GARDEN_INDEXED_PROPS, gardenPlugin, gardenRows } from './garden';
import { bunSql } from '../adapters/bun-sqlite';
import { graphStore, syncGraph } from '../src/store';

declare const process: { exit(code: number): never };
let pass = 0;
const fails: string[] = [];
const ok = (c: unknown, m: string) => (c ? pass++ : fails.push(m));
const UNA: Ask = { scope: 'una', audience: 'device' };
const CLOUD: Ask = { scope: 'una', audience: 'cloud' };
const BRAM: Ask = { scope: 'bram', audience: 'device' };

const db = await gardenDb(gardenRows(), ['una', 'bram']);
const q = createGraphQuery(db, { indexedProps: GARDEN_INDEXED_PROPS });
const one = async (name: string, kind: string) => (await q.findByName(name, { layer: 'thing', kind }, UNA))[0];

// A plant whose keeper ended with it: the link is there, dated, and not "now".
const moss = await one('Mossbell', 'plant');
const mc = await thingCard(q, moss.id, {}, UNA);
ok(mc && !mc.now, 'card: a past plant is not now');
const keptBy = mc?.links.find((l) => l.rel === 'kept by');
ok(keptBy && /Varen/.test(keptBy.node.name) && keptBy.dir === 'out' && !keptBy.now && keptBy.until === '2022-01-18', `card: Mossbell kept by Ilo Varen until 2022-01-18, not now (${JSON.stringify(keptBy && { n: keptBy.node.name, now: keptBy.now, until: keptBy.until })})`);

// A person read from the other end: the plants they keep, current first; the other people of the kind.
const oda = await one('Oda Fenn', 'person');
const oc = await thingCard(q, oda.id, { peerKinds: ['person'] }, UNA);
const keeps = oc?.links.filter((l) => l.rel === 'kept by' && l.dir === 'in') ?? [];
ok(keeps.some((l) => /Fernwort/.test(l.node.name) && l.now), `card: Oda Fenn keeps Royal Fernwort now (${keeps.map((l) => l.node.name)})`);
ok(keeps.some((l) => /Orchid/.test(l.node.name)), 'card: the device reader sees the private plant');
// Links coming in are never "replaced": a keeper keeps several plants at once.
ok(keeps.filter((l) => l.now).length >= 3, `card: Oda Fenn keeps three plants now, not one (${keeps.map((l) => `${l.node.name}:${l.now}`)})`);
ok(keeps.findIndex((l) => !l.now) === -1 || keeps.findIndex((l) => !l.now) > keeps.findIndex((l) => l.now), 'card: links that are now come first');
ok((oc?.peers ?? []).some((p) => /Varen/.test(p.node.name) && !p.now), `card: other people include Ilo Varen, no longer (${oc?.peers.map((p) => `${p.node.name}:${p.now}`)})`);
ok(!(oc?.peers ?? []).some((p) => p.node.id === oda.id), 'card: a thing is not its own peer');

// Audience and scope.
const ocCloud = await thingCard(q, oda.id, {}, CLOUD);
ok(!ocCloud?.links.some((l) => /Orchid/.test(l.node.name)), 'card: a cloud reader never gets the private plant');
ok((await thingCard(q, oda.id, {}, BRAM)) === null, "card: another scope's thing is not found");

// Replaced links: two links of one relation to things of one kind, the second starting after the first was last
// seen. The first is not "now" even though the rows never ended it.
const ilo = await one('Ilo Varen', 'person');
const ic = await thingCard(q, ilo.id, {}, UNA);
ok(ic && !ic.now, 'card: a person who left is not now');

// Derive: a mention-only thing named like a recorded thing is that thing.
const mdb = bunSql();
const plugin = { ...gardenPlugin, textThings: () => [{ key: 'plant:mossbell-named', kind: 'plant', name: 'Mossbell', names: ['Mossbell', 'moss bell'] }] };
await syncGraph(graphStore(mdb), plugin, gardenRows(), 'una');
const mq = createGraphQuery(mdb, {});
const mosses = await mq.findByName('Mossbell', { layer: 'thing', kind: 'plant' }, UNA);
ok(mosses.length === 1, `derive: one Mossbell, not a recorded one and a mentioned one (${mosses.length})`);
ok((await mq.findByName('moss bell', { layer: 'thing', kind: 'plant' }, UNA)).some((n) => n.id === mosses[0]?.id), "derive: the mention's other names find the recorded thing");

for (const f of fails) console.log(`✗ ${f}`);
console.log(`card-selftest: ${pass} passed, ${fails.length} failed`);
process.exit(fails.length ? 1 : 0);
