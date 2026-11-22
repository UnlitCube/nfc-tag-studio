// `write-ndef` - URL / text / any NDEF records, or --clear (design-cli §2.4).
// Owner: cli-commands (担当 2).
//
// Same plan as the NDEF editor (planNdefWrite, src/shared/ndef/writePlan.ts): read the
// tag right before writing (U5), write only the units that change, never a protected
// unit (allowProtected false). Like the screen, it rewrites the user area from its
// start, so an NTAG213's factory Lock Control TLV is overwritten (undecided, CLAUDE.md).
// A tag whose kind is only a manual guess -> KIND_MISMATCH (manual-kind). With
// secrets.ntagPassword the read before writing uses it and the plan does not refuse
// pages from AUTH0 on (the write authenticates; 2026-11-22 review: a right password
// always got ACCESS_DENIED password).
import { encodeDrafts } from '@shared/ndef';
import type { ImageNdef, NdefPlanError, NdefWritePlan } from '@shared/ndef';
import type { TagImage } from '@shared/types';
import { planNdefWrite } from '@shared/ndef';
import type { CliCode, CliReason } from '@shared/cli';
import { isNtag, ntagPages } from '@shared/tags';
import { abortOutcome, outcomeOfError } from '../output';
import type { CommandModule } from '../types';
import { keyIdsOf, manualKindRefusal, notePasswordFromImage, passwordGate, tagOf, tagOfImage } from './read';
import { planEntry, runWrite } from './writeUnits';

/** planNdefWrite's refusal -> the result code (design-cli §2.4). */
export const NDEF_PLAN_CODES: Record<NdefPlanError, { code: CliCode; reason: CliReason | null }> = {
  'unsupported-kind': { code: 'UNSUPPORTED_TAG', reason: null },
  'not-formatted': { code: 'NDEF_NOT_FORMATTED', reason: null },
  'too-large': { code: 'NDEF_TOO_LARGE', reason: null },
  unreadable: { code: 'ACCESS_DENIED', reason: 'unreadable' },
  password: { code: 'ACCESS_DENIED', reason: 'password' },
  locked: { code: 'LOCKED', reason: null },
};

/**
 * planNdefWrite, and with the NTAG password: the pages from AUTH0 on can be written
 * (writeTag authenticates with it first), so the AUTH0 refusal ('password') does not
 * apply. planNdefWrite reads AUTH0 only when CFG0 / CFG1 were read; the plan is made
 * again with CFG0 hidden from it (the lock check, the area and the unread pages stay
 * as they are; nothing else of the plan looks at CFG0).
 */
export function planNdefWriteWith(target: TagImage, message: Uint8Array, password: string | undefined): NdefWritePlan {
  const plan = planNdefWrite(target, message);
  if (plan.ok || plan.reason !== 'password' || !password || !isNtag(target.kind)) return plan;
  const unitStatus = target.unitStatus.slice();
  unitStatus[ntagPages(target.kind).cfg0] = 'unread';
  return planNdefWrite({ ...target, unitStatus }, message);
}

function previousOf(n: ImageNdef): { state: ImageNdef['state']; count: number } {
  return { state: n.state, count: n.state === 'records' ? n.drafts.length : 0 };
}

export const writeNdefCommand: CommandModule<'write-ndef'> = {
  name: 'write-ndef',
  needsReader: () => true,
  writes: (req) => !req.common.dryRun,
  run: async (ctx) => {
    const req = ctx.request;
    const a = req.args;
    let message: Uint8Array;
    try {
      message = encodeDrafts(a.clear ? [] : a.records);
    } catch {
      return { code: 'INVALID_INPUT', reason: 'bad-value', detail: 'a record cannot be encoded', wrote: 'none', write: null };
    }
    const keys = keyIdsOf(ctx, a);
    if (!keys.ok) return { ...keys.outcome, wrote: 'none', write: null };
    const found = await tagOf(ctx);
    if (!found.ok) return { ...found.outcome, wrote: 'none', write: null };
    const guessed = manualKindRefusal(ctx, found.card, found.tag);
    if (guessed) return guessed;
    const gate = await passwordGate(ctx, found.card, a.forgetRefusedPassword);
    if (!gate.ok) return { ...gate.outcome, tag: found.tag, wrote: 'none', write: null };
    if (ctx.signal.aborted) return abortOutcome(ctx.signal, { tag: found.tag, wrote: 'none', write: null });

    let target: TagImage;
    try {
      target = await ctx.nfc.readTag({ mifareKeyIds: keys.ids, ...(gate.password ? { ntagPassword: gate.password } : {}) });
    } catch (e) {
      return outcomeOfError(e, ctx.signal, { tag: found.tag, wrote: 'none', write: null });
    }
    const tag = tagOfImage(found.card, target);
    if (req.common.expectUid && target.uid.toUpperCase() !== req.common.expectUid) return { code: 'UID_MISMATCH', tag, detail: `expected ${req.common.expectUid}`, wrote: 'none', write: null };
    const guessedNow = manualKindRefusal(ctx, found.card, tag);
    if (guessedNow) return guessedNow;
    await notePasswordFromImage(ctx, gate.password, target);

    const plan = planNdefWriteWith(target, message, gate.password);
    if (!plan.ok) {
      const m = NDEF_PLAN_CODES[plan.reason];
      return {
        code: m.code,
        reason: m.reason,
        detail: plan.reason,
        tag,
        wrote: 'none',
        write: null,
        warnings: gate.warnings,
        result: { messageBytes: plan.messageBytes, capacity: plan.capacity },
      };
    }
    const base = {
      messageBytes: plan.messageBytes,
      capacity: plan.capacity,
      previous: previousOf(plan.existing),
      plan: plan.writes.map((w) => planEntry(target.kind, target.data, w)),
    };
    if (req.common.dryRun) return { code: null, tag, wrote: 'none', write: null, warnings: gate.warnings, result: { ...base, changed: plan.writes.length > 0, dryRun: true } };
    if (plan.writes.length === 0) return { code: null, tag, wrote: 'none', write: null, warnings: gate.warnings, result: { ...base, changed: false } };
    if (ctx.signal.aborted) return abortOutcome(ctx.signal, { tag, wrote: 'none', write: null });

    const run = await runWrite(ctx, { kind: target.kind, uid: target.uid, base: target, writes: plan.writes, allowProtected: false, password: gate.password, keyIds: keys.ids });
    return {
      code: run.code,
      cause: run.cause,
      detail: run.detail,
      tag,
      wrote: run.wrote,
      write: run.write,
      warnings: [...gate.warnings, ...run.warnings],
      result: { ...base, changed: run.wrote !== 'none' },
      units: run.write?.written ?? [],
    };
  },
};
