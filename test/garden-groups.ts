/**
 * Three small group recipes over the garden fixture (one per habitat, the crew, one per year) and a summary
 * prompt, for the groups test. Every read goes through the query layer with the caller's audience.
 */
import type { GNode } from '../src/core';
import type { GroupOut } from '../src/core/plugin';
import type { Ask, GraphQuery } from '../src/core/query';
import type { GroupRecipeAi } from '../src/groups';

const byName = (a: GNode, b: GNode) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id);
const ids = (xs: readonly GNode[]) => xs.map((x) => x.id);
const at = async (q: GraphQuery, from: readonly string[], rel: string, dir: 'in' | 'out', a: Ask) => (from.length ? (await q.neighbors(from, { rel, dir, layer: 'thing' }, a)).map((s) => s.node).sort(byName) : []);

/** One line per member, for the AI summary. */
async function memberLines(q: GraphQuery, g: GroupOut, a: Ask) {
  const out: string[] = [];
  for (const id of g.members.slice(0, 40)) {
    const n = await q.node(id, a);
    if (n) out.push(`- ${n.kind}: ${n.name}${n.first_on ? ` (${n.first_on})` : ''}`);
  }
  return out.length ? `Details:\n${out.join('\n')}` : '';
}

const habitat: GroupRecipeAi = {
  id: 'habitat',
  async find(q, a) {
    const out: GroupOut[] = [];
    for (const h of (await q.nodes({ layer: 'thing', kind: 'habitat' }, a)).sort(byName)) {
      const plants = await at(q, [h.id], 'likes', 'in', a);
      out.push({ key: h.key, title: h.name, members: [h.id, ...ids(plants), ...ids(await at(q, ids(plants), 'kept by', 'out', a))] });
    }
    return out;
  },
  async factsText(q, g, a) {
    const h = (await q.nodes({ layer: 'thing', kind: 'habitat' }, a)).find((x) => x.key === g.key);
    const lines = [`${g.title}.`];
    for (const p of h ? await at(q, [h.id], 'likes', 'in', a) : []) lines.push(`${p.name} (${(await at(q, [p.id], 'kept by', 'out', a)).map((k) => k.name).join(', ')}), ${p.state === 'past' ? 'past' : `since ${p.first_on}`}.`);
    return lines.join('\n');
  },
  aiInput: memberLines,
};

const crew: GroupRecipeAi = {
  id: 'crew',
  async find(q, a) {
    const people = await q.nodes({ layer: 'thing', kind: 'person', state: ['current'] }, a);
    return [{ key: 'crew', title: 'Your crew', members: [...ids(people), ...ids(await at(q, ids(people), 'kept by', 'in', a)), ...ids(await q.nodes({ layer: 'thing', kind: 'gauge' }, a))] }];
  },
  async factsText(q, _g, a) {
    const lines: string[] = [];
    for (const p of (await q.nodes({ layer: 'thing', kind: 'person', state: ['current'] }, a)).sort(byName)) lines.push(`${p.name} keeps ${(await at(q, [p.id], 'kept by', 'in', a)).map((x) => x.name).join(', ')}.`);
    for (const g of (await q.nodes({ layer: 'thing', kind: 'gauge' }, a)).sort(byName)) {
      const s = await q.series(g.id, {}, a);
      if (s.first && s.last) lines.push(`${g.name}: ${s.first.value} ${s.unit} (${s.first.day}) to ${s.last.value} ${s.unit} (${s.last.day}), ${(s.change ?? 0) < 0 ? 'down' : 'up'} ${Math.round(Math.abs(s.change ?? 0) * 10) / 10}.`);
    }
    return lines.join('\n');
  },
  aiInput: memberLines,
};

const year = (today: string): GroupRecipeAi => {
  const parts = async (q: GraphQuery, y: string, a: Ask) => {
    const recs = (await q.nodes({ layer: 'record', kind: ['outing', 'reading', 'plant'], when: { from: `${y}-01-01`, to: `${y}-12-31` } }, a)).filter((r) => r.first_on?.startsWith(y));
    const started = (await q.nodes({ layer: 'thing', kind: 'plant' }, a)).filter((p) => p.first_on?.startsWith(y)).sort(byName);
    return { outings: recs.filter((r) => r.kind === 'outing'), high: recs.filter((r) => r.props.flag === 'H'), started };
  };
  return {
    id: 'year',
    async find(q, a) {
      const out: GroupOut[] = [];
      for (let y = Number(today.slice(0, 4)); y > Number(today.slice(0, 4)) - 6; y--) {
        const p = await parts(q, String(y), a);
        const members = ids([...p.outings, ...p.high, ...p.started]);
        if (members.length) out.push({ key: String(y), title: `Your year ${y}`, members });
      }
      return out;
    },
    async factsText(q, g, a) {
      const p = await parts(q, g.key, a);
      return [`In ${g.key}:`, `Outings: ${p.outings.length}.`, `High readings: ${p.high.length}.`, ...(p.started.length ? [`Plants started: ${p.started.map((x) => x.name).join(', ')}.`] : [])].join('\n');
    },
    aiInput: memberLines,
  };
};

export const gardenRecipes = (today: string): GroupRecipeAi[] => [habitat, crew, year(today)];

export const groupPrompt = (input: string, title: string) => ({
  system: 'Write a short summary. Use only the facts given; copy every number and date exactly.',
  user: `Title: ${title}\nFacts:\n${input}`,
});
