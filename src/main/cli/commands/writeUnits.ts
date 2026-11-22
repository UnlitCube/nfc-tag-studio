// `write-units` - pages / blocks as hex (design-cli §2.4, design-cli-delta 変更 A).
// Owner: cli-commands (担当 2).
//
//  0. A tag whose kind is only a manual guess (read --kind / the window's manual kind)
//     -> KIND_MISMATCH (manual-kind): its layout is not known (2026-11-22 review).
//  1. Read the tag right before writing (U5); apply the edits to a copy of the image.
//     Any unit an edit names that could not be read (unitStatus not ok) -> ACCESS_DENIED
//     (unreadable) for the whole write, whether its bytes would change or not: a unit
//     that could not be read is 00 in the image, so writing 00 there would otherwise be
//     "no change" and answered as done without writing (2026-11-22 review).
//  2. checkProtectedWrite (protect.ts): protected units need advanced mode +
//     --allow-protected + --expect-uid; irreversible changes also --allow-irreversible.
//  3. planWrites (plan.ts, the binary editor's plan): anything the plan cannot write
//     refuses the WHOLE write (never silently left out): UID / block 0 / a trailer with
//     an unknown key A -> FORBIDDEN_UNIT, invalid access bits -> INVALID_ACCESS_BITS,
//     locked -> LOCKED, a unit that could not be read -> ACCESS_DENIED (unreadable).
//  4. writeTag in the plan's order (NTAG password setup: PWD, PACK, CFG1, CFG0 last).
// --dry-run reports the plan and the irreversible changes whatever the flags.
import { specFor } from '@shared/tags';
import type { TagKind } from '@shared/tags';
import { bytesToHex, hexToBytes } from '@shared/hex';
import { writeCodeOf, wroteOf } from '@shared/cli';
import type { CliWarning, CliWriteReport, Wrote } from '@shared/cli';
import type { ErrorCode, TagImage, UnitWrite, WriteResult } from '@shared/types';
import { planWrites } from '@shared/tag/plan';
import type { WritePlan } from '@shared/tag/plan';
import type { WriteRisk } from '@shared/tag/risk';
import { OpError } from '../../errors';
import { checkProtectedWrite, noteWritePassword } from '../protect';
import { secretUnitsOf } from '../secrets';
import { abortOutcome, cliWarning, outcomeOfError, planWarnings } from '../output';
import type { CliContext, CliUnitEdit, CommandModule, CommandOutcome } from '../types';
import { keyIdsOf, manualKindRefusal, notePasswordFromImage, passwordGate, tagOf, tagOfImage } from './read';

// ---------------------------------------------------------------------------
// One writeTag call -> code / wrote / write report (shared with write-ndef)
// ---------------------------------------------------------------------------

export interface WriteRun {
  code: CommandOutcome['code'];
  cause: ErrorCode | null;
  detail: string | null;
  wrote: Wrote;
  write: CliWriteReport | null;
  warnings: CliWarning[];
}

/**
 * Send the writes (the caller checked everything before). From the `writing`
 * progress on, nothing stops it: Ctrl+C / --timeout / the window starting wait for
 * the real result (design-cli §4.5).
 */
export async function runWrite(
  ctx: CliContext,
  p: { kind: TagKind; uid: string; base: TagImage; writes: UnitWrite[]; allowProtected: boolean; password: string | undefined; keyIds: string[] },
): Promise<WriteRun> {
  const warnings: CliWarning[] = [];
  const planned = p.writes.map((w) => w.unit);
  const driver = ctx.nfc.getStatus().activeDriver ?? null;
  // A storage reader (PaSoRi) can report success for a lock-protected page: always verify there.
  const verify = ctx.request.common.verify || driver === 'storage';
  if (!ctx.request.common.verify && verify) warnings.push(cliWarning('VERIFY_FORCED', ctx.lang, { severity: 'info' }));
  ctx.owner?.setState('writing');
  ctx.progress({ type: 'writing', uid: p.uid, units: p.writes.length });
  let res: WriteResult | null = null;
  let rejected: OpError | null = null;
  let unknown: unknown = null;
  try {
    res = await ctx.nfc.writeTag({
      kind: p.kind,
      expectedUid: p.uid,
      writes: p.writes,
      allowProtected: p.allowProtected,
      verify,
      mifareKeyIds: p.keyIds,
      ...(p.password ? { ntagPassword: p.password } : {}),
    });
  } catch (e) {
    if (e instanceof OpError) rejected = e;
    else unknown = e;
  } finally {
    ctx.owner?.setState('idle');
  }
  // What the tag answered to the password, and a new PWD written (AUTHLIM across processes).
  try {
    await noteWritePassword({ kind: p.kind, uid: p.uid, store: ctx.refusedPasswords, base: p.base, writes: p.writes, result: res, password: p.password ?? null });
  } catch (e) {
    ctx.log(`refused-passwords: could not record the answer (${e instanceof Error ? e.name : 'error'})`);
  }
  const flags = { rejected: rejected !== null, unknown: unknown !== null };
  const code = writeCodeOf(res, { ...flags, rejectedCode: rejected?.code ?? null });
  const wrote = wroteOf(res, flags);
  if (unknown !== null) {
    const o = outcomeOfError(unknown, null);
    return { code, cause: 'INTERNAL', detail: o.detail ?? null, wrote, write: null, warnings };
  }
  if (rejected) return { code, cause: null, detail: rejected.detail ?? null, wrote, write: null, warnings };
  const r = res as WriteResult;
  const cause = r.aborted ?? r.failed[0]?.error ?? null;
  const detail = code === null ? null : detailOf(r);
  return { code, cause: code === null ? null : cause, detail, wrote, write: { ...r, planned }, warnings };
}

function detailOf(r: WriteResult): string | null {
  const parts: string[] = [];
  if (r.failed.length > 0) parts.push(`failed ${r.failed.map((f) => `${f.unit}:${f.error}`).join(',')}`);
  if (r.notAttempted.length > 0) parts.push(`not attempted ${r.notAttempted.join(',')}`);
  if (r.mismatched.length > 0) parts.push(`mismatched ${r.mismatched.join(',')}`);
  if (r.aborted) parts.push(`aborted ${r.aborted}`);
  return parts.length > 0 ? parts.join('; ') : null;
}

export interface PlanEntry {
  unit: number;
  /** Hex as read; null for a unit that carries a secret (NTAG PWD / PACK, MIFARE trailer). */
  before: string | null;
  /** Hex to write; null for a unit that carries a secret (never printed, I4). */
  after: string | null;
  redacted?: true;
}

/** A unit write as shown in a plan: number, before / after (hex; never a password or a key). */
export function planEntry(kind: TagKind, base: Uint8Array, w: UnitWrite): PlanEntry {
  const size = specFor(kind).unitSize;
  if (secretUnitsOf(kind, [{ start: w.unit, hex: bytesToHex(w.data) }]).length > 0) return { unit: w.unit, before: null, after: null, redacted: true };
  return { unit: w.unit, before: bytesToHex(base.subarray(w.unit * size, (w.unit + 1) * size)), after: bytesToHex(w.data) };
}

// ---------------------------------------------------------------------------
// write-units
// ---------------------------------------------------------------------------

/** The image's bytes with the edits applied (bounds checked by request.ts). */
export function applyEdits(kind: TagKind, data: Uint8Array, edits: readonly CliUnitEdit[]): Uint8Array {
  const size = specFor(kind).unitSize;
  const out = new Uint8Array(data);
  for (const e of edits) out.set(hexToBytes(e.hex), e.start * size);
  return out;
}

/** The units the edits name (each edit flows over hex.length / unitSize units), ascending, once each. */
export function editedUnits(kind: TagKind, edits: readonly CliUnitEdit[]): number[] {
  const size = specFor(kind).unitSize;
  const set = new Set<number>();
  for (const e of edits) {
    const n = Math.ceil(e.hex.length / 2 / size);
    for (let u = e.start; u < e.start + n; u++) set.add(u);
  }
  return [...set].sort((a, b) => a - b);
}

/** Units the edits name that the read right before could not read (unitStatus not ok). */
export function unreadableEditedUnits(base: TagImage, edits: readonly CliUnitEdit[]): number[] {
  return editedUnits(base.kind, edits).filter((u) => base.unitStatus[u] !== 'ok');
}

/** What the plan cannot write -> the refusal (the whole write is refused). */
export function refusalOfPlan(plan: WritePlan, base: TagImage): CommandOutcome | null {
  if (plan.forbiddenUnits.length > 0) {
    const codeOf = (u: number): string[] => plan.warnings.filter((w) => w.unit === u).map((w) => w.code);
    const units = plan.forbiddenUnits;
    const uid = units.filter((u) => codeOf(u).some((c) => c === 'UID_READONLY' || c === 'KEY_A_UNKNOWN' || c === 'LOCK_IRREVERSIBLE'));
    const bits = units.filter((u) => codeOf(u).includes('ACCESS_BITS_INVALID'));
    const locked = units.filter((u) => codeOf(u).includes('LOCKED'));
    if (uid.length > 0 || (bits.length === 0 && locked.length === 0)) return { code: 'FORBIDDEN_UNIT', detail: `units ${units.join(',')}` };
    if (bits.length > 0) return { code: 'INVALID_ACCESS_BITS', detail: `units ${bits.join(',')}` };
    return { code: 'LOCKED', detail: `units ${locked.join(',')}` };
  }
  const unread = plan.writes.filter((w) => base.unitStatus[w.unit] !== 'ok').map((w) => w.unit);
  if (unread.length > 0 || plan.warnings.some((w) => w.code === 'UNREAD_UNIT')) {
    const units = unread.length > 0 ? unread : plan.warnings.filter((w) => w.code === 'UNREAD_UNIT').map((w) => w.unit ?? -1);
    return { code: 'ACCESS_DENIED', reason: 'unreadable', detail: `units ${units.join(',')}` };
  }
  return null;
}

export const writeUnitsCommand: CommandModule<'write-units'> = {
  name: 'write-units',
  needsReader: () => true,
  writes: (req) => !req.common.dryRun,
  run: async (ctx) => {
    const req = ctx.request;
    const a = req.args;
    const keys = keyIdsOf(ctx, a);
    if (!keys.ok) return { ...keys.outcome, wrote: 'none', write: null };
    const found = await tagOf(ctx);
    if (!found.ok) return { ...found.outcome, wrote: 'none', write: null };
    const guessed = manualKindRefusal(ctx, found.card, found.tag);
    if (guessed) return guessed;
    if (found.card.kind !== a.kind) return { code: 'KIND_MISMATCH', tag: found.tag, detail: `tag ${found.card.kind ?? 'unknown'}, --kind ${a.kind}`, wrote: 'none', write: null };
    const gate = await passwordGate(ctx, found.card, a.forgetRefusedPassword);
    if (!gate.ok) return { ...gate.outcome, tag: found.tag, wrote: 'none', write: null };
    if (ctx.signal.aborted) return abortOutcome(ctx.signal, { tag: found.tag, wrote: 'none', write: null });

    let base: TagImage;
    try {
      base = await ctx.nfc.readTag({ mifareKeyIds: keys.ids, ...(gate.password ? { ntagPassword: gate.password } : {}) });
    } catch (e) {
      return outcomeOfError(e, ctx.signal, { tag: found.tag, wrote: 'none', write: null });
    }
    const tag = tagOfImage(found.card, base);
    if (req.common.expectUid && base.uid.toUpperCase() !== req.common.expectUid) return { code: 'UID_MISMATCH', tag, detail: `expected ${req.common.expectUid}`, wrote: 'none', write: null };
    if (base.kind !== a.kind) return { code: 'KIND_MISMATCH', tag, detail: `tag ${base.kind}, --kind ${a.kind}`, wrote: 'none', write: null };
    const guessedNow = manualKindRefusal(ctx, found.card, tag);
    if (guessedNow) return guessedNow;
    await notePasswordFromImage(ctx, gate.password, base);
    // Every unit named must have been read (--dry-run too): never "no change" for a unit whose content is unknown.
    const unreadable = unreadableEditedUnits(base, a.edits);
    if (unreadable.length > 0) {
      return { code: 'ACCESS_DENIED', reason: 'unreadable', detail: `units ${unreadable.join(',')}`, tag, wrote: 'none', write: null, warnings: gate.warnings, result: { unreadable } };
    }

    const edited = applyEdits(a.kind, base.data, a.edits);
    const decision = checkProtectedWrite({
      kind: a.kind,
      base,
      edited,
      advancedMode: ctx.settings.advancedMode,
      allowProtected: a.allowProtected,
      allowIrreversible: a.allowIrreversible,
      expectUid: req.common.expectUid,
      anyTag: a.anyTag,
      lang: ctx.lang,
    });
    const risk: WriteRisk = decision.risk;
    // --dry-run shows the protected units in the plan whatever the flags; a real write includes them only when every gate passed.
    const includeProtected = req.common.dryRun ? risk.protectedUnits.length > 0 : decision.ok && decision.allowProtected;
    // A real write uses the gate's own plan (protect.ts: includeProtected, NTAG order PWD -> PACK -> CFG1 ->
    // CFG0), so the gate and the write judge the same plan (2026-11-22 integration, safety's request 2).
    const plan = !req.common.dryRun && decision.ok ? decision.plan : planWrites(a.kind, base, edited, { includeProtected });
    const warnings = [...gate.warnings, ...planWarnings(plan.warnings, ctx.lang), ...irreversibleWarnings(ctx, risk)];
    const result = {
      plan: plan.writes.map((w) => planEntry(a.kind, base.data, w)),
      protectedUnits: risk.protectedUnits,
      irreversible: risk.irreversible,
      forbiddenUnits: plan.forbiddenUnits,
    };
    const refusal = refusalOfPlan(plan, base);
    if (refusal) return { ...refusal, tag, wrote: 'none', write: null, warnings, result };
    if (req.common.dryRun) {
      const gates = decision.ok ? null : { code: decision.outcome.code, reason: decision.outcome.reason ?? null };
      return { code: null, tag, wrote: 'none', write: null, warnings, result: { ...result, dryRun: true, includeProtected, gates } };
    }
    if (!decision.ok) return { ...decision.outcome, tag, wrote: 'none', write: null, warnings, result };
    if (plan.protectedUnits.length > 0 && !decision.allowProtected) {
      // Defensive: the gate said "no protected units" but the plan found some.
      return { code: 'PROTECTED_UNIT', reason: 'needs-allow-protected', tag, wrote: 'none', write: null, warnings, result };
    }
    if (plan.writes.length === 0) return { code: null, tag, wrote: 'none', write: null, warnings, result: { ...result, changed: false } };
    if (ctx.signal.aborted) return abortOutcome(ctx.signal, { tag, wrote: 'none', write: null, warnings, result });

    const run = await runWrite(ctx, { kind: a.kind, uid: base.uid, base, writes: plan.writes, allowProtected: decision.allowProtected, password: gate.password, keyIds: keys.ids });
    return {
      code: run.code,
      cause: run.cause,
      detail: run.detail,
      tag,
      wrote: run.wrote,
      write: run.write,
      warnings: [...warnings, ...run.warnings],
      result: { ...result, changed: run.wrote !== 'none' },
      units: run.write?.written ?? [],
    };
  },
};

function irreversibleWarnings(ctx: CliContext, risk: WriteRisk): CliWarning[] {
  return risk.irreversible.map((x) => ({ ...cliWarning('IRREVERSIBLE_CHANGE', ctx.lang, { unit: x.unit, severity: 'danger' }), code: x.code }));
}
