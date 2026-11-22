// Waiting for the tag of a command (design-cli §2.6). Owner: cli-commands (担当 2).
//
//  --wait 0   only a tag on the reader now; the identification (and its retries,
//             300 / 600 / 1200 ms) may take up to IDENTIFY_GRACE_MS.
//  --wait N   a tag placed within N seconds.
//  --new-tag  a tag on the reader at the start is never used: it must leave (absent
//             for REMOVAL_SETTLE_MS, as the issue engine's waitForTagGone), then the
//             next tag placed is used.
//  --expect-uid  another UID -> UID_MISMATCH at once (never waits for another tag).
// An IC card (My Number Card ...) -> UNSUPPORTED_TAG with uid null: its UID changes
// on every placement (Type B PUPI) and is never an identifier (CLAUDE.md, 2026-11-14) -
// not even in the remove-tag progress of --new-tag (2026-11-22 review).
//  acceptUnidentified (read --kind): a tag the service could not identify (unsupported,
//             or an error with its UID read and no kind) is returned instead of refused,
//             so the command can force its kind. Never an IC card (ic-card as always).
import { cardTypeFromAtr, isIso14443_4Atr } from '@shared/cardType';
import type { CliTagInfo } from '@shared/cli';
import { hexToBytes } from '@shared/hex';
import type { CardInfo, ErrorCode, ReaderStatus } from '@shared/types';
import { watchStatus } from './readerPick';
import type { CliContext, CommandOutcome } from './types';

/** --wait 0: how long the identification of a tag already there may take (retries included). */
export const IDENTIFY_GRACE_MS = 3500;
/** --new-tag: the tag counts as lifted after this long without one (engine.ts REMOVAL_SETTLE_MS). */
export const REMOVAL_SETTLE_MS = 400;

function atrBytes(atr: string | null | undefined): Uint8Array {
  if (!atr) return new Uint8Array(0);
  try {
    return hexToBytes(atr);
  } catch {
    return new Uint8Array(0);
  }
}

/** The ATR says ISO/IEC 14443-4 (an IC card, not a memory tag). */
export function isIcCardAtr(atr: string | null | undefined): boolean {
  const b = atrBytes(atr);
  return b.length > 0 && (isIso14443_4Atr(b) || cardTypeFromAtr(b).form === 'smartcard');
}

/** The tag info of the result. An IC card never shows its UID (random per placement). */
export function tagInfoOf(card: CardInfo | null, atr: string | null): CliTagInfo | null {
  const theAtr = card?.atr ?? atr ?? null;
  if (!card && !theAtr) return null;
  const ic = isIcCardAtr(theAtr);
  const uidLen = card && !ic ? card.uid.length / 2 : undefined;
  return {
    uid: ic || !card ? null : card.uid,
    kind: card?.kind ?? null,
    kindSource: card?.kindSource ?? null,
    uidStable: !ic && !!card,
    atr: theAtr,
    cardType: theAtr ? cardTypeFromAtr(atrBytes(theAtr), uidLen) : null,
  };
}

export interface TagWaitOptions {
  waitMs: number;
  newTag: boolean;
  /** Normalised uppercase hex. */
  expectUid: string | null;
  /**
   * read --kind: return a tag that could not be identified (cardState 'unsupported', or
   * 'error' with its UID read and kind null) instead of failing - never an IC card.
   */
  acceptUnidentified?: boolean;
}

export type TagWaitResult = { ok: true; card: CardInfo; tag: CliTagInfo } | { ok: false; outcome: CommandOutcome };

function activeInfo(s: ReaderStatus): { present: boolean; atr: string | null } {
  const r = s.readers.find((x) => x.name === s.activeReader);
  return { present: !!r?.cardPresent, atr: r?.atr ?? null };
}

type Decision = { found: CardInfo } | { failed: CommandOutcome };

/** The state of the active reader -> a decision now, or undefined to keep waiting. */
function decide(
  s: ReaderStatus,
  opts: { now: number; deadline: number; graceUntil: number; detectedAfter: number | null; acceptUnidentified: boolean },
  last: { error: ErrorCode | null },
): Decision | undefined {
  if (!s.activeReader || s.cardState === 'no-reader') return { failed: { code: 'NO_READER', reason: s.activeReason === 'selected-missing' ? 'selected-missing' : null } };
  const fresh = (c: CardInfo): boolean => opts.detectedAfter === null || c.detectedAt >= opts.detectedAfter;
  switch (s.cardState) {
    case 'ready':
      if (s.card && fresh(s.card)) return { found: s.card };
      return undefined;
    case 'unsupported': {
      if (s.card && !fresh(s.card)) return undefined;
      const atr = s.card?.atr ?? activeInfo(s).atr;
      const ic = isIcCardAtr(atr);
      // read --kind: a tag (not an IC card) the service could not identify takes the kind given.
      if (!ic && opts.acceptUnidentified && s.card) return { found: s.card };
      return { failed: { code: s.cardError ?? 'UNSUPPORTED_TAG', reason: ic ? 'ic-card' : null, tag: tagInfoOf(s.card, atr) } };
    }
    case 'error':
      if (s.card && !fresh(s.card)) return undefined;
      // read --kind: the UID was read but the kind could not be confirmed (e.g. a read-protected NTAG on a storage reader).
      if (opts.acceptUnidentified && s.card && s.card.kind === null && !isIcCardAtr(s.card.atr ?? activeInfo(s).atr)) return { found: s.card };
      last.error = s.cardError ?? 'READ_FAILED';
      // A tag at the edge of the field may be moved into place: keep waiting while there is time.
      if (opts.now >= opts.deadline) return { failed: { code: last.error, reason: null, tag: tagInfoOf(s.card, activeInfo(s).atr) } };
      return undefined;
    case 'detecting':
      return undefined;
    case 'absent':
      if (opts.now >= opts.deadline && opts.now >= opts.graceUntil) return { failed: { code: 'NO_CARD', reason: null } };
      return undefined;
  }
}

/**
 * Wait for the tag on the active reader (already chosen by pickReader). Rejects
 * OpError CANCELLED on abort (the command turns it into its outcome).
 */
export async function waitForTag(ctx: CliContext, opts: TagWaitOptions): Promise<TagWaitResult> {
  const start = ctx.now();
  const deadline = start + Math.max(0, opts.waitMs);
  let detectedAfter: number | null = null;
  const reader = ctx.nfc.getStatus().activeReader;

  if (opts.newTag && activeInfo(ctx.nfc.getStatus()).present) {
    const s0 = ctx.nfc.getStatus();
    // tagInfoOf: an IC card's UID (random per placement) is never printed (2026-11-22 review).
    ctx.progress({ type: 'remove-tag', uid: tagInfoOf(s0.card, activeInfo(s0).atr)?.uid ?? null });
    const gone = await waitGone(ctx, deadline);
    if (!gone) return { ok: false, outcome: { code: 'NO_CARD', reason: null, detail: 'the tag on the reader was not lifted' } };
    detectedAfter = gone;
  }
  ctx.progress({ type: 'waiting', reader, waitMs: Math.max(0, opts.waitMs), newTag: opts.newTag });

  const last = { error: null as ErrorCode | null };
  const acceptUnidentified = opts.acceptUnidentified === true;
  // --wait 0 with a tag already there (or being identified): up to IDENTIFY_GRACE_MS.
  const t1 = ctx.now();
  const s1 = ctx.nfc.getStatus();
  let graceUntil = opts.waitMs === 0 && (activeInfo(s1).present || s1.cardState === 'detecting') ? t1 + IDENTIFY_GRACE_MS : t1;
  type Step = Decision | { identifying: true };
  const wait = (until: number): Promise<Step> =>
    watchStatus<Step>(ctx, until - ctx.now(), (s) => decide(s, { now: ctx.now(), deadline, graceUntil, detectedAfter, acceptUnidentified }, last), () => {
      const s = ctx.nfc.getStatus();
      const d = decide(s, { now: Number.POSITIVE_INFINITY, deadline, graceUntil, detectedAfter, acceptUnidentified }, last);
      if (d) return d;
      if (s.cardState === 'detecting') return { identifying: true };
      return { failed: { code: last.error ?? 'NO_CARD', reason: null } };
    });
  let step = await wait(Math.max(deadline, graceUntil));
  if ('identifying' in step) {
    // A tag placed right at the end of --wait is still being identified: give it the
    // identification's time once (its retries), then report what was last seen.
    graceUntil = ctx.now() + IDENTIFY_GRACE_MS;
    step = await wait(graceUntil);
  }
  if ('identifying' in step) {
    const s = ctx.nfc.getStatus();
    return { ok: false, outcome: { code: last.error ?? 'NO_CARD', reason: null, tag: tagInfoOf(s.card, activeInfo(s).atr) } };
  }
  const decision = step;
  if ('failed' in decision) return { ok: false, outcome: decision.failed };
  const card = decision.found;
  const tag = tagInfoOf(card, card.atr) as CliTagInfo;
  ctx.progress({ type: 'tag', uid: tag.uid, kind: card.kind });
  if (opts.expectUid && card.uid.toUpperCase() !== opts.expectUid) {
    return { ok: false, outcome: { code: 'UID_MISMATCH', reason: null, tag, detail: `expected ${opts.expectUid}` } };
  }
  return { ok: true, card, tag };
}

/** --new-tag: resolve with the epoch ms the tag was gone (absent for REMOVAL_SETTLE_MS), or null at the deadline. */
async function waitGone(ctx: CliContext, deadline: number): Promise<number | null> {
  for (;;) {
    const remaining = deadline - ctx.now();
    if (remaining <= 0) return null;
    const absentAt = await watchStatus<number | null>(
      ctx,
      remaining,
      (s) => (activeInfo(s).present ? undefined : ctx.now()),
      () => null,
    );
    if (absentAt === null) return null;
    // Absent: does it stay absent for REMOVAL_SETTLE_MS?
    const back = await watchStatus<boolean>(
      ctx,
      Math.min(REMOVAL_SETTLE_MS, Math.max(0, deadline - ctx.now())),
      (s) => (activeInfo(s).present ? true : undefined),
      () => false,
    );
    if (!back) return absentAt;
  }
}
