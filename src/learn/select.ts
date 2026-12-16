/**
 * @pocket-graph/learn: which model file to run when there is more than one (the one inside the app, a newer one
 * that came with an over-the-air update, the last one that loaded well). Pure: the app passes the bytes.
 *
 * A candidate is valid when it parses, its header carries a payload checksum that matches (SHA-256), it is the
 * expected model, and every number in it is finite. The newest valid version that is not switched off wins; on a
 * tie the earlier candidate in the list wins (the app lists the one inside the app first).
 */
import { modelName, modelVersion, type Weights } from './types';
import { loadPgw, sha256 } from './weights';

export type ModelCandidate = { from: string; bytes: Uint8Array | null };
export type ModelChoice = { w: Weights; from: string; id: string; sha: string };
export type ModelRejection = { from: string; id: string | null; why: string };

/**
 * Compare two version strings: numeric parts in order ('50.10' > '50.9'), then a release beats a pre-release with the
 * same numbers ('50.0' > '50.0-dev'), then plain text order of the suffix. Returns < 0, 0, > 0.
 */
export function compareVersions(a: string, b: string): number {
  const split = (v: string) => {
    const m = /^([0-9.]*)(.*)$/.exec(String(v).trim()) ?? ['', '', ''];
    return { nums: m[1].split('.').filter(Boolean).map(Number), rest: m[2].replace(/^[-+.]/, '') };
  };
  const x = split(a);
  const y = split(b);
  for (let i = 0; i < Math.max(x.nums.length, y.nums.length); i++) {
    const d = (x.nums[i] ?? 0) - (y.nums[i] ?? 0);
    if (d) return d;
  }
  if (!x.rest !== !y.rest) return x.rest ? -1 : 1;
  return x.rest < y.rest ? -1 : x.rest > y.rest ? 1 : 0;
}

/** Load and check one candidate. Never throws. */
export function checkModel(c: ModelCandidate, o: { model?: string } = {}): { ok: ModelChoice } | { bad: ModelRejection } {
  if (!c.bytes || !c.bytes.length) return { bad: { from: c.from, id: null, why: 'missing' } };
  let w: Weights;
  try {
    w = loadPgw(c.bytes);
  } catch (e) {
    return { bad: { from: c.from, id: null, why: String((e as Error)?.message ?? e) } };
  }
  const id = w.id;
  if (!w.header.payload_sha256) return { bad: { from: c.from, id, why: 'no checksum in the header' } };
  if (o.model && modelName(w.header) !== o.model) return { bad: { from: c.from, id, why: `a different model (${modelName(w.header)})` } };
  for (const [name, t] of w.t) {
    const a = t.data;
    for (let i = 0; i < a.length; i++) if (!Number.isFinite(a[i])) return { bad: { from: c.from, id, why: `${name} has a number that is not finite` } };
  }
  // The header counts too: the same weights with other thresholds say other things, so they are another file.
  const hn = new DataView(c.bytes.buffer, c.bytes.byteOffset, 8).getUint32(4, true);
  return { ok: { w, from: c.from, id, sha: `${w.header.payload_sha256}:${sha256(c.bytes.subarray(8, 8 + hn))}` } };
}

/** The newest valid candidate that is not switched off (`disabled` holds `model@version` ids), and why others lost. */
export function pickModel(cands: readonly ModelCandidate[], o: { disabled?: ReadonlySet<string>; model?: string } = {}): { pick: ModelChoice | null; rejected: ModelRejection[] } {
  const rejected: ModelRejection[] = [];
  let pick: ModelChoice | null = null;
  const seen = new Set<string>();
  for (const c of cands) {
    const r = checkModel(c, o);
    if ('bad' in r) {
      if (r.bad.why !== 'missing') rejected.push(r.bad);
      continue;
    }
    const k = r.ok;
    if (o.disabled?.has(k.id)) {
      rejected.push({ from: k.from, id: k.id, why: 'switched off' });
      continue;
    }
    if (seen.has(k.sha)) continue; // the same file twice (e.g. the saved copy of the one inside the app)
    seen.add(k.sha);
    if (!pick || compareVersions(modelVersion(k.w.header), modelVersion(pick.w.header)) > 0) pick = k;
  }
  return { pick, rejected };
}
