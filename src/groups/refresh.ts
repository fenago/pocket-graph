/**
 * pocket-graph: group summaries (docs/design.md §6b).
 *
 * - `refreshGroups` (the rebuild's step 9): runs every recipe, and for each group whose member signature
 *   (member ids + their content keys) changed, rewrites its facts summary (code-written, instant). Unchanged
 *   groups are not touched; groups no longer found are removed.
 * - `writeAiSummaries` (when the device is idle): asks a model for a short summary of stale groups, using only
 *   the facts summary (and the recipe's extra input) as input. Kept only if every number and date in it is in
 *   that input (`groundedValues`); otherwise refused and the facts summary is used. A group with a sensitive
 *   member is never sent to a model marked `cloud`.
 * - `groupText`: the text to show or cite. For audience 'cloud', a group is found again with the cloud audience
 *   (sensitive members dropped by the query layer), its facts are rewritten from those members, and an AI
 *   summary of a sensitive group is never returned.
 */
import type { AskModel, GroupOut, GroupRecipe, GroupText } from '../core/plugin';
import type { Ask, GraphQuery } from '../core/query';
import { hash, nodeId, type Scope } from '../core/model';
import type { Sql } from '../core/sql';
import { groundedValues } from './check';
import { ensureGroups } from './ddl';

/** A recipe may add more input for the AI summary than the facts text (member lines). */
export type GroupRecipeAi = GroupRecipe & { aiInput?(q: GraphQuery, g: GroupOut, a: Ask, facts: string): Promise<string> };

export type MemberInfo = { id: string; h: string; sensitive: boolean };

export type GroupsOptions = {
  sql: Sql;
  q: GraphQuery;
  recipes: readonly GroupRecipeAi[];
  now?: () => number;
  /** Content keys and flags of member nodes. Default: read pg_nodes; falls back to `q.node`. */
  memberInfo?: (ids: readonly string[], scope: string) => Promise<MemberInfo[]>;
  tick?: () => Promise<void>;
};

export type GroupRow = { id: string; scope: Scope; recipe: string; key: string; title: string; member_sig: string; sensitive: boolean; built_at: number; members: string[] };

export const groupId = (scope: Scope, recipe: string, key: string) => nodeId(scope, 'group', `${recipe}:${key}`);

async function infoOf(o: GroupsOptions, ids: readonly string[], scope: string): Promise<MemberInfo[]> {
  if (o.memberInfo) return o.memberInfo(ids, scope);
  try {
    const out: MemberInfo[] = [];
    for (let i = 0; i < ids.length; i += 400) {
      const part = ids.slice(i, i + 400);
      const rows = await o.sql.all<{ id: string; h: string; sensitive: number }>(`SELECT id, h, sensitive FROM pg_nodes WHERE id IN (${part.map(() => '?').join(',')})`, ...part);
      out.push(...rows.map((r) => ({ id: r.id, h: r.h, sensitive: !!r.sensitive })));
    }
    return out;
  } catch {
    const a: Ask = { scope, audience: 'device' };
    const nodes = await Promise.all(ids.map((id) => o.q.node(id, a)));
    return nodes.filter((n) => !!n).map((n) => ({ id: n!.id, h: n!.h, sensitive: n!.sensitive }));
  }
}

/** Hash of member ids and their content keys: when it changes, the summaries are stale. */
export const memberSig = (info: readonly MemberInfo[]) =>
  hash(
    info
      .map((m) => `${m.id}:${m.h}`)
      .sort()
      .join('|'),
  );

export type RefreshResult = { groups: number; changed: number; unchanged: number; removed: number; ms: number };

export async function refreshGroups(o: GroupsOptions, scope: string): Promise<RefreshResult> {
  const t0 = Date.now();
  const now = o.now ?? Date.now;
  await ensureGroups(o.sql);
  const a: Ask = { scope, audience: 'device' };
  const res: RefreshResult = { groups: 0, changed: 0, unchanged: 0, removed: 0, ms: 0 };
  for (const recipe of o.recipes) {
    const found = new Map<string, GroupOut>();
    for (const g of await recipe.find(o.q, a)) if (g.members.length && !found.has(g.key)) found.set(g.key, { ...g, members: [...new Set(g.members)].sort() });
    const keep = new Set<string>();
    for (const g of found.values()) {
      const id = groupId(scope, recipe.id, g.key);
      keep.add(id);
      res.groups++;
      const info = await infoOf(o, g.members, scope);
      const sig = memberSig(info);
      const sensitive = info.some((m) => m.sensitive);
      const [old] = await o.sql.all<{ member_sig: string; title: string; fsig: string | null }>(
        "SELECT g.member_sig, g.title, t.member_sig AS fsig FROM pg_groups g LEFT JOIN pg_group_text t ON t.group_id = g.id AND t.kind = 'facts' WHERE g.id = ?",
        id,
      );
      if (old && old.member_sig === sig && old.fsig === sig && old.title === g.title) {
        res.unchanged++;
        continue;
      }
      const facts = await recipe.factsText(o.q, g, a);
      const t = now();
      await o.sql.tx(async () => {
        await o.sql.run(
          'INSERT OR REPLACE INTO pg_groups (id, scope, recipe, key, title, member_sig, sensitive, built_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
          id,
          scope,
          recipe.id,
          g.key,
          g.title,
          sig,
          sensitive ? 1 : 0,
          t,
        );
        await o.sql.run("INSERT OR REPLACE INTO pg_group_text (group_id, kind, text, model, member_sig, at) VALUES (?, 'members', ?, NULL, ?, ?)", id, JSON.stringify(g.members), sig, t);
        await o.sql.run("INSERT OR REPLACE INTO pg_group_text (group_id, kind, text, model, member_sig, at) VALUES (?, 'facts', ?, NULL, ?, ?)", id, facts, sig, t);
      });
      res.changed++;
      await o.tick?.();
    }
    // Groups this recipe no longer finds.
    const old = await o.sql.all<{ id: string }>('SELECT id FROM pg_groups WHERE scope = ? AND recipe = ?', scope, recipe.id);
    const gone = old.map((r) => r.id).filter((id) => !keep.has(id));
    if (gone.length)
      await o.sql.tx(async () => {
        for (const id of gone) {
          await o.sql.run('DELETE FROM pg_group_text WHERE group_id = ?', id);
          await o.sql.run('DELETE FROM pg_groups WHERE id = ?', id);
        }
      });
    res.removed += gone.length;
  }
  res.ms = Date.now() - t0;
  return res;
}

type GRow = { id: string; scope: string | null; recipe: string; key: string; title: string; member_sig: string; sensitive: number; built_at: number };
const toRow = (r: GRow, members: string[]): GroupRow => ({ ...r, sensitive: !!r.sensitive, members });

async function membersOf(sql: Sql, id: string): Promise<string[]> {
  const [r] = await sql.all<{ text: string }>("SELECT text FROM pg_group_text WHERE group_id = ? AND kind = 'members'", id);
  try {
    return r ? (JSON.parse(r.text) as string[]) : [];
  } catch {
    return [];
  }
}

/** Groups of a scope (one recipe or all). */
export async function listGroups(sql: Sql, scope: string, recipe?: string): Promise<GroupRow[]> {
  await ensureGroups(sql);
  const rows = await sql.all<GRow>(`SELECT * FROM pg_groups WHERE scope = ?${recipe ? ' AND recipe = ?' : ''} ORDER BY recipe, key`, ...(recipe ? [scope, recipe] : [scope]));
  return Promise.all(rows.map(async (r) => toRow(r, await membersOf(sql, r.id))));
}

/** The groups of a scope a node is in. */
export async function groupsWith(sql: Sql, scope: string, nodeIdOf: string): Promise<string[]> {
  await ensureGroups(sql);
  const rows = await sql.all<{ group_id: string }>(
    "SELECT t.group_id FROM pg_group_text t JOIN pg_groups g ON g.id = t.group_id WHERE g.scope = ? AND t.kind = 'members' AND instr(t.text, ?) > 0 ORDER BY t.group_id",
    scope,
    JSON.stringify(nodeIdOf),
  );
  return rows.map((r) => r.group_id);
}

export type AiSummaryOptions = GroupsOptions & {
  /** A text model. On the device by default. */
  model: AskModel;
  /** Model id kept with the text (a new model writes new summaries). */
  modelName: string;
  /** True for a model that is not on this device: groups with a sensitive member are never sent. */
  cloud: boolean;
  /** The app's prompt: system and user text from the input (facts + extra lines) and the group title. */
  prompt: (input: string, title: string) => { system: string; user: string };
  /** Most groups per call (an idle window). Default 5. */
  limit?: number;
  signal?: AbortSignal;
  /** Longest kept summary, in characters (default 900). */
  maxChars?: number;
};

export type AiAttempt = { group_id: string; title: string; ok: boolean; reason: string | null; missing: string[]; ms: number; text: string };
export type AiSummaryResult = { tried: number; accepted: number; refused: number; skippedSensitive: number; errors: number; attempts: AiAttempt[] };

/** Clean a model's text: no code fences, no markdown headings or bold, one paragraph. */
export const cleanSummary = (s: string) =>
  s
    .replace(/```[\s\S]*?```/g, (m) => m.replace(/```\w*/g, ''))
    .replace(/^#+\s*/gm, '')
    .replace(/\*\*|__/g, '')
    .replace(/\s+/g, ' ')
    .trim();

/** Write AI summaries for stale groups (no AI text for the current members and this model). */
export async function writeAiSummaries(o: AiSummaryOptions, scope: string): Promise<AiSummaryResult> {
  const now = o.now ?? Date.now;
  await ensureGroups(o.sql);
  const out: AiSummaryResult = { tried: 0, accepted: 0, refused: 0, skippedSensitive: 0, errors: 0, attempts: [] };
  const pending = await o.sql.all<GRow & { facts: string }>(
    `SELECT g.*, f.text AS facts FROM pg_groups g JOIN pg_group_text f ON f.group_id = g.id AND f.kind = 'facts' AND f.member_sig = g.member_sig
     WHERE g.scope = ? AND NOT EXISTS (SELECT 1 FROM pg_group_text t WHERE t.group_id = g.id AND t.kind = 'ai' AND t.member_sig = g.member_sig AND t.model = ?)
     ORDER BY g.recipe, g.key`,
    scope,
    o.modelName,
  );
  const max = o.limit ?? 5;
  for (const g of pending) {
    if (out.tried >= max || o.signal?.aborted) break;
    if (o.cloud && g.sensitive) {
      out.skippedSensitive++;
      continue;
    }
    const recipe = o.recipes.find((r) => r.id === g.recipe);
    if (!recipe) continue;
    const a: Ask = { scope, audience: o.cloud ? 'cloud' : 'device' };
    const grp: GroupOut = { key: g.key, title: g.title, members: await membersOf(o.sql, g.id) };
    const extra = recipe.aiInput ? await recipe.aiInput(o.q, grp, a, g.facts) : '';
    const input = extra ? `${g.facts}\n${extra}` : g.facts;
    const p = o.prompt(input, g.title);
    out.tried++;
    const t0 = Date.now();
    let raw: string;
    try {
      raw = await o.model(p.system, p.user, o.signal);
    } catch {
      out.errors++;
      out.attempts.push({ group_id: g.id, title: g.title, ok: false, reason: 'model error', missing: [], ms: Date.now() - t0, text: '' });
      continue;
    }
    const ms = Date.now() - t0;
    const text = cleanSummary(raw);
    const check = groundedValues(text, input);
    const reason = !text ? 'empty' : text.length > (o.maxChars ?? 900) ? 'too long' : !check.ok ? 'number or date not in its input' : null;
    out.attempts.push({ group_id: g.id, title: g.title, ok: !reason, reason, missing: check.missing, ms, text });
    if (reason) out.refused++;
    else out.accepted++;
    await o.sql.run("INSERT OR REPLACE INTO pg_group_text (group_id, kind, text, model, member_sig, at) VALUES (?, 'ai', ?, ?, ?, ?)", g.id, reason ? '' : text, o.modelName, g.member_sig, now());
  }
  return out;
}

export type GroupSummary = { group_id: string; recipe: string; key: string; title: string; text: string; kind: GroupText['kind']; model: string | null; sensitive: boolean; members: string[] };

/**
 * The summary to show or cite for one group. 'device': the AI summary when it is fresh, else the facts.
 * 'cloud': found again with the cloud audience; null when the group has nothing left without its sensitive
 * members; facts written from the members a cloud AI may see; an AI summary only for a group with no
 * sensitive member.
 */
export async function groupText(o: GroupsOptions, id: string, a: Ask): Promise<GroupSummary | null> {
  await ensureGroups(o.sql);
  const [g] = await o.sql.all<GRow>('SELECT * FROM pg_groups WHERE id = ?', id);
  if (!g || g.scope !== a.scope) return null;
  const texts = await o.sql.all<{ kind: string; text: string; model: string | null; member_sig: string }>('SELECT kind, text, model, member_sig FROM pg_group_text WHERE group_id = ?', id);
  const ai = texts.find((t) => t.kind === 'ai' && t.member_sig === g.member_sig && t.text);
  const facts = texts.find((t) => t.kind === 'facts');
  const base = { group_id: g.id, recipe: g.recipe, key: g.key };
  if (a.audience === 'cloud' && g.sensitive) {
    const recipe = o.recipes.find((r) => r.id === g.recipe);
    if (!recipe) return null;
    const again = (await recipe.find(o.q, a)).find((x) => x.key === g.key);
    if (!again || !again.members.length) return null;
    const text = await recipe.factsText(o.q, again, a);
    return { ...base, title: again.title, text, kind: 'facts', model: null, sensitive: false, members: [...new Set(again.members)].sort() };
  }
  const members = await membersOf(o.sql, id);
  if (ai) return { ...base, title: g.title, text: ai.text, kind: 'ai', model: ai.model, sensitive: !!g.sensitive, members };
  if (!facts) return null;
  return { ...base, title: g.title, text: facts.text, kind: 'facts', model: null, sensitive: !!g.sensitive, members };
}
