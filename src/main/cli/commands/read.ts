// `read` - the tag's image (redactSecrets) and NDEF (design-cli §2.4, design-cli-delta 変更 A).
// Owner: cli-commands (担当 2).
//
//  - MIFARE: only the three public standard keys unless keys are named (I3, D9).
//  - An IC card -> UNSUPPORTED_TAG (14) with uid null (tagWait).
//  - --kind: only for a tag the service could not identify (unsupported, or an error
//    with its UID read and no kind). An identified tag -> USAGE (kind-identified); an IC
//    card -> UNSUPPORTED_TAG (ic-card), setManualKind never called. The kind is forced
//    after the tag was found (so --new-tag forces it on the NEW tag) and always cleared
//    again when the read ends - success or not, locally or in the app's window (where the
//    service outlives the request: a kind left behind would lay out the operator's next
//    tag; 2026-11-22 review).
//  - --details: model / NFC counter / signature (a PaSoRi 4.0 opens a raw session for
//    this read only, D16; a process killed meanwhile is recovered by the next start's
//    End, the pcsc backend's own mechanism). An NTAG203 has none of them: no `ntag` in
//    the result and an info warning DETAILS_UNAVAILABLE (2026-11-22).
//  - NTAG password: secrets.ntagPassword of --request only; a password this tag refused
//    before is never sent again (refused-passwords.ts, across processes: AUTHLIM).
import { isNtag, isNtag203 } from '@shared/tags';
import { bytesToHex } from '@shared/hex';
import type { CliTagInfo, CliWarning } from '@shared/cli';
import type { CardInfo, TagImage } from '@shared/types';
import type { TagKind } from '@shared/tags';
import { readImageNdef } from '@shared/ndef';
import { redactSecrets } from '@shared/tag';
import { specFor } from '@shared/tags';
import { checkPasswordUse, notePasswordResult, passwordAnswerOfRead } from '../protect';
import { resolveKeySelection } from '../keys';
import { abortOutcome, cliWarning, outcomeOfError } from '../output';
import { watchStatus } from '../readerPick';
import { IDENTIFY_GRACE_MS, isIcCardAtr, tagInfoOf, waitForTag } from '../tagWait';
import type { CliContext, CliKeySelection, CliRequest, CommandModule, CommandOutcome } from '../types';

// ---------------------------------------------------------------------------
// Shared by read / write-ndef / write-units
// ---------------------------------------------------------------------------

/** The MIFARE key ids of the request (built-in public keys + the named ones), or the USAGE outcome. */
export function keyIdsOf(ctx: CliContext, sel: CliKeySelection): { ok: true; ids: string[] } | { ok: false; outcome: CommandOutcome } {
  const r = resolveKeySelection(ctx.keys, sel);
  if (r.ok) return r;
  return { ok: false, outcome: { code: 'USAGE', reason: r.reason, detail: r.name !== null && /^[\w .:@()-]{1,64}$/u.test(r.name) ? `key: ${r.name}` : null } };
}

/**
 * Wait for the tag of the request (common --wait / --new-tag / --expect-uid).
 * acceptUnidentified: read --kind only (a tag the service could not identify is returned).
 */
export async function tagOf(
  ctx: CliContext,
  opts: { acceptUnidentified?: boolean } = {},
): Promise<{ ok: true; card: CardInfo; tag: CliTagInfo } | { ok: false; outcome: CommandOutcome }> {
  const c = ctx.request.common;
  try {
    return await waitForTag(ctx, { waitMs: c.waitSec * 1000, newTag: c.newTag, expectUid: c.expectUid, acceptUnidentified: opts.acceptUnidentified === true });
  } catch (e) {
    return { ok: false, outcome: outcomeOfError(e, ctx.signal) };
  }
}

/**
 * A write never goes to a tag whose kind is only a manual guess (read --kind, or the
 * window's "set the kind by hand"): the layout (lock / CFG pages, size) would be the
 * guessed kind's, and the protected-unit gates would judge the wrong pages (2026-11-22
 * review: an NTAG213's dynamic lock page written as a "user page" of an NTAG216).
 * Also looks at the status now (the window's operator may have set it meanwhile).
 */
export function manualKindRefusal(ctx: CliContext, card: CardInfo, tag: CliTagInfo): CommandOutcome | null {
  const now = ctx.nfc.getStatus().card;
  const manual = card.kindSource === 'manual' || (now !== null && now.uid.toUpperCase() === card.uid.toUpperCase() && now.kindSource === 'manual');
  if (!manual) return null;
  return { code: 'KIND_MISMATCH', reason: 'manual-kind', tag, detail: `the kind ${card.kind ?? 'unknown'} was set by hand (not identified); a command does not write to it`, wrote: 'none', write: null };
}

export type PasswordGate = { ok: true; password: string | undefined; warnings: CliWarning[] } | { ok: false; outcome: CommandOutcome };

/**
 * The NTAG password to send to `card`, after the refused-password record said yes
 * (no-secure-storage / refused-before -> AUTH_FAILED). Not an NTAG: not sent (a warning).
 */
export async function passwordGate(ctx: CliContext, card: CardInfo, forget: boolean): Promise<PasswordGate> {
  const password = ctx.request.secrets?.ntagPassword;
  if (!password) return { ok: true, password: undefined, warnings: [] };
  if (!card.kind || !isNtag(card.kind)) return { ok: true, password: undefined, warnings: [cliWarning('PASSWORD_IGNORED', ctx.lang, { severity: 'info' })] };
  const r = await checkPasswordUse({ uid: card.uid, password, store: ctx.refusedPasswords, forget, lang: ctx.lang });
  if (!r.ok) return { ok: false, outcome: r.outcome };
  return { ok: true, password, warnings: [] };
}

/**
 * What the tag answered to the password, from the image read with it
 * (protect.ts passwordAnswerOfRead): refused = recorded, never sent to this tag again;
 * accepted = the tag's records are forgotten; unknown = left as they are.
 */
export async function notePasswordFromImage(ctx: CliContext, password: string | undefined, image: TagImage): Promise<void> {
  if (!password || !isNtag(image.kind)) return;
  const answer = passwordAnswerOfRead(image);
  if (answer === 'unknown') return;
  try {
    await notePasswordResult({ uid: image.uid, password, store: ctx.refusedPasswords, refused: answer === 'refused' });
  } catch (e) {
    ctx.log(`refused-passwords: could not record the answer (${e instanceof Error ? e.name : 'error'})`);
  }
}

/** The tag info of an image just read (the status card's, with the image's UID / kind). */
export function tagOfImage(card: CardInfo, image: TagImage): CliTagInfo {
  const base = tagInfoOf(card, card.atr) as CliTagInfo;
  return { ...base, uid: image.uid, kind: image.kind };
}

// ---------------------------------------------------------------------------
// read
// ---------------------------------------------------------------------------

export interface ReadResult {
  image: {
    kind: TagImage['kind'];
    unitSize: number;
    unitCount: number;
    /** Uppercase hex of the whole image (keys / passwords cleared); absent with --no-data. */
    data?: string;
    unitStatus: TagImage['unitStatus'];
    /** Units whose key / password bytes were cleared (redactSecrets). */
    redacted: number[];
    readAt: number;
  };
  ndef: { state: string; records?: unknown[]; error?: string };
  ntag?: TagImage['ntag'];
  mifare?: TagImage['mifare'];
  felica?: TagImage['felica'];
}

export const readCommand: CommandModule<'read'> = {
  name: 'read',
  needsReader: () => true,
  writes: () => false,
  run: async (ctx) => {
    const req = ctx.request;
    const keys = keyIdsOf(ctx, req.args);
    if (!keys.ok) return keys.outcome;
    const forced = req.args.kind;
    const found = await tagOf(ctx, { acceptUnidentified: forced !== null });
    if (!found.ok) return found.outcome;
    const manual = { set: false };
    try {
      let card = found.card;
      let foundTag = found.tag;
      if (forced !== null) {
        const f = await forceKind(ctx, found.card, forced, manual);
        if (!f.ok) return f.outcome;
        card = f.card;
        foundTag = tagInfoOf(card, card.atr) ?? found.tag;
      }
      const gate = await passwordGate(ctx, card, req.args.forgetRefusedPassword);
      if (!gate.ok) return { ...gate.outcome, tag: foundTag };
      if (ctx.signal.aborted) return abortOutcome(ctx.signal, { tag: foundTag });

      let image: TagImage;
      try {
        image = await ctx.nfc.readTag({
          mifareKeyIds: keys.ids,
          ...(gate.password ? { ntagPassword: gate.password } : {}),
          ...(req.args.details ? { details: true } : {}),
        });
      } catch (e) {
        return outcomeOfError(e, ctx.signal, { tag: foundTag });
      }
      const tag = tagOfImage(card, image);
      const expect = req.common.expectUid;
      if (expect && image.uid.toUpperCase() !== expect) return { code: 'UID_MISMATCH', tag, detail: `expected ${expect}` };
      await notePasswordFromImage(ctx, gate.password, image);
      // NTAG203 (2026-11-22): --details has nothing to read (no GET_VERSION / counter / signature) - said, not silent.
      const details = req.args.details && isNtag203(image.kind) ? [cliWarning('DETAILS_UNAVAILABLE', ctx.lang, { severity: 'info' })] : [];
      return { code: null, tag, result: readResultOf(image, req), warnings: [...gate.warnings, ...details, ...deniedWarning(ctx, image)] };
    } finally {
      // Never leave a forced kind behind (the window's service outlives the request).
      if (manual.set) await clearManualKind(ctx);
    }
  },
};

/**
 * read --kind on the tag found: only a tag the service could not identify takes it.
 * `manual.set` turns true right before setManualKind, so the caller's finally undoes it
 * whatever happens next (lifted, stopped, timed out).
 */
async function forceKind(
  ctx: CliContext,
  card: CardInfo,
  kind: TagKind,
  manual: { set: boolean },
): Promise<{ ok: true; card: CardInfo } | { ok: false; outcome: CommandOutcome }> {
  const tag = tagInfoOf(card, card.atr) ?? undefined;
  // I6: an IC card gets nothing but FF CA, so never a kind (its UID is never printed either).
  if (isIcCardAtr(card.atr)) return { ok: false, outcome: { code: 'UNSUPPORTED_TAG', reason: 'ic-card', tag } };
  if (card.kind !== null) {
    // Already forced to this very kind (the window's operator did): use it, nothing to undo.
    if (card.kindSource === 'manual' && card.kind === kind) return { ok: true, card };
    const how = card.kindSource === 'manual' ? `its kind was set by hand to ${card.kind}` : `the tag was identified as ${card.kind}`;
    return { ok: false, outcome: { code: 'USAGE', reason: 'kind-identified', tag, detail: `--kind is only for a tag that cannot be identified; ${how}` } };
  }
  manual.set = true;
  await ctx.nfc.setManualKind(kind);
  const uid = card.uid.toUpperCase();
  type Forced = { ok: true; card: CardInfo } | { ok: false; outcome: CommandOutcome };
  try {
    return await watchStatus<Forced>(
      ctx,
      IDENTIFY_GRACE_MS,
      (s) => {
        if (s.cardState === 'ready' && s.card && s.card.kindSource === 'manual' && s.card.kind === kind && s.card.uid.toUpperCase() === uid) return { ok: true, card: s.card };
        if (s.cardState === 'absent' || s.cardState === 'no-reader') return { ok: false, outcome: { code: 'CARD_REMOVED', reason: null, tag } };
        return undefined;
      },
      (s) => ({ ok: false, outcome: { code: s.cardError ?? 'READ_FAILED', reason: null, tag, detail: `the tag did not take the kind ${kind}` } }),
    );
  } catch (e) {
    return { ok: false, outcome: outcomeOfError(e, ctx.signal, { tag }) };
  }
}

async function clearManualKind(ctx: CliContext): Promise<void> {
  try {
    await ctx.nfc.setManualKind(null);
  } catch (e) {
    ctx.log(`--kind: could not clear the forced kind (${e instanceof Error ? e.name : 'error'})`);
  }
}

function deniedWarning(ctx: CliContext, image: TagImage): CliWarning[] {
  const denied = image.unitStatus.flatMap((s, i) => (s === 'ok' ? [] : [i]));
  if (denied.length === 0) return [];
  return [cliWarning('UNITS_DENIED', ctx.lang, { severity: 'info', vars: { units: compactRanges(denied) } })];
}

/** [4,5,6,9] -> "4-6, 9". */
export function compactRanges(units: readonly number[]): string {
  const out: string[] = [];
  for (let i = 0; i < units.length; ) {
    let j = i;
    while (j + 1 < units.length && units[j + 1] === units[j] + 1) j++;
    out.push(i === j ? String(units[i]) : `${units[i]}-${units[j]}`);
    i = j + 1;
  }
  return out.join(', ');
}

export function readResultOf(image: TagImage, req: Extract<CliRequest, { command: 'read' }>): ReadResult {
  const { image: red, redacted } = redactSecrets(image);
  const spec = specFor(red.kind);
  const ndef = readImageNdef(red);
  const out: ReadResult = {
    image: {
      kind: red.kind,
      unitSize: spec.unitSize,
      unitCount: spec.unitCount,
      ...(req.args.noData ? {} : { data: bytesToHex(red.data) }),
      unitStatus: red.unitStatus,
      redacted,
      readAt: red.readAt,
    },
    ndef:
      ndef.state === 'records'
        ? { state: ndef.state, records: ndef.drafts }
        : ndef.state === 'invalid'
          ? { state: ndef.state, error: ndef.error }
          : { state: ndef.state },
  };
  if (red.ntag) out.ntag = red.ntag;
  if (red.mifare) out.mifare = red.mifare;
  if (red.felica) out.felica = red.felica;
  return out;
}
