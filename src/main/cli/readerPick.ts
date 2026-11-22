// Choosing the reader of a command (design-cli §2.5): I6 from the very first poll.
// Owner: cli-commands (担当 2).
//
// Locally the NFC service starts with preferredReader = CLI_PENDING_READER, a name no
// reader has: isCandidate() is false for every reader, so NO identification APDU
// goes anywhere until the command has chosen. Then:
//   --reader <name>  exact name first, else exactly one case-insensitive partial match
//   (none)           settings.preferredReader (exact) - never with --simulator: the
//                    virtual reader is then the only reader (2026-11-22 review)
//   auto / neither   the service's own auto rule (virtual with a tag, a contactless
//                    reader with a tag, the first contactless reader) - computed here
//                    from the reader list (no APDU), then selected by its full name.
// A device that is neither contactless nor virtual is refused even when named
// (NO_READER, not-contactless): no connect, no APDU, no override flag (I6).
// In the app's window (変更 C) the window's reader stays the window's: nothing is
// selected, --reader must name the reader the window uses. The window's VIRTUAL reader
// is refused (NO_READER, gui-virtual-reader): a request without --simulator means a
// real tag, and an issue there would put a virtual UID into the real issue log
// (2026-11-22 review). --simulator requests never reach the window (gui-server).
import type { ActiveReaderReason, ReaderInfo, ReaderStatus } from '@shared/types';
import type { CliReaderInfo } from '@shared/cli';
import { OpError } from '../errors';
import { CLI_PENDING_READER } from './types';
import type { CliContext, CommandOutcome } from './types';

/** The first PC/SC poll (service no longer 'unavailable') is awaited at most this long. */
export const FIRST_POLL_MS = 3000;

export type ReaderMatch = { ok: true; reader: ReaderInfo } | { ok: false; reason: 'reader-not-found' | 'reader-ambiguous'; candidates: string[] };

/** --reader matching: exact name, else exactly one case-insensitive partial match. */
export function matchReader(readers: readonly ReaderInfo[], query: string): ReaderMatch {
  const exact = readers.find((r) => r.name === query);
  if (exact) return { ok: true, reader: exact };
  const q = query.toLowerCase();
  const hits = readers.filter((r) => r.name.toLowerCase().includes(q));
  if (hits.length === 1) return { ok: true, reader: hits[0] };
  return { ok: false, reason: hits.length === 0 ? 'reader-not-found' : 'reader-ambiguous', candidates: (hits.length > 0 ? hits : readers).map((r) => r.name) };
}

/** The service's auto rule (service.ts resolveActive), from the list only. */
export function autoPick(readers: readonly ReaderInfo[]): { reader: ReaderInfo; reason: ActiveReaderReason } | null {
  const virtual = readers.find((r) => r.virtual);
  if (virtual && virtual.cardPresent) return { reader: virtual, reason: 'auto-virtual' };
  const withCard = readers.find((r) => r.likelyContactless && r.cardPresent);
  if (withCard) return { reader: withCard, reason: 'auto-card' };
  const first = readers.find((r) => r.likelyContactless);
  if (first) return { reader: first, reason: 'auto-first' };
  return null;
}

/** May a command talk to this reader at all (I6)? */
export function usableReader(r: ReaderInfo): boolean {
  return r.virtual || r.likelyContactless;
}

/** The reader info of the result, from a status snapshot (null when there is no active reader). */
export function readerInfoOf(status: ReaderStatus, reason?: ActiveReaderReason | null): CliReaderInfo | null {
  const name = status.activeReader;
  if (!name) return null;
  const info = status.readers.find((r) => r.name === name);
  return {
    name,
    virtual: info?.virtual === true,
    driver: status.activeDriver ?? null,
    reason: reason ?? status.activeReason,
    ...(info?.rawSession ? { rawSession: true } : {}),
  };
}

/** Resolve on the first status that `pick` answers (non-undefined), or with `onTimeout()` at the deadline. */
export function watchStatus<T>(
  ctx: Pick<CliContext, 'nfc' | 'signal'>,
  timeoutMs: number,
  pick: (s: ReaderStatus) => T | undefined,
  onTimeout: (s: ReaderStatus) => T,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let done = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let unsub: (() => void) | null = null;
    const finish = (fn: () => void): void => {
      if (done) return;
      done = true;
      if (timer) clearTimeout(timer);
      unsub?.();
      ctx.signal.removeEventListener('abort', onAbort);
      fn();
    };
    const onAbort = (): void => finish(() => reject(new OpError('CANCELLED')));
    const check = (s: ReaderStatus): void => {
      let v: T | undefined;
      try {
        v = pick(s);
      } catch (e) {
        finish(() => reject(e));
        return;
      }
      if (v !== undefined) finish(() => resolve(v as T));
    };
    if (ctx.signal.aborted) {
      reject(new OpError('CANCELLED'));
      return;
    }
    ctx.signal.addEventListener('abort', onAbort);
    unsub = ctx.nfc.onStatus(check);
    timer = setTimeout(() => finish(() => resolve(onTimeout(ctx.nfc.getStatus()))), Math.max(0, timeoutMs));
    check(ctx.nfc.getStatus());
  });
}

/** Wait for the first PC/SC poll (at most FIRST_POLL_MS). No APDU: only the reader list. */
export async function waitFirstPoll(ctx: Pick<CliContext, 'nfc' | 'signal'>, timeoutMs = FIRST_POLL_MS): Promise<ReaderStatus> {
  return watchStatus(
    ctx,
    timeoutMs,
    (s) => (s.service !== 'unavailable' ? s : undefined),
    (s) => s,
  );
}

function fail(reason: CommandOutcome['reason'], detail: string | null = null, code: CommandOutcome['code'] = 'NO_READER'): { ok: false; outcome: CommandOutcome } {
  return { ok: false, outcome: { code, reason: reason ?? null, detail } };
}

function serviceFailure(s: ReaderStatus): { ok: false; outcome: CommandOutcome } | null {
  if (s.service === 'unavailable' || s.service === 'error') return fail(null, s.serviceMessage, 'NO_SERVICE');
  return null;
}

export type PickResult = { ok: true; info: CliReaderInfo } | { ok: false; outcome: CommandOutcome };

/**
 * Choose the reader of a tag command (read / write-ndef / write-units / issue).
 * Waits up to --wait for a selected reader that is not connected yet.
 */
export async function pickReader(ctx: CliContext): Promise<PickResult> {
  const common = ctx.request.common;
  const waitMs = common.waitSec * 1000;
  const query = common.reader !== null && common.reader !== 'auto' ? common.reader : null;
  const first = await waitFirstPoll(ctx);
  const down = serviceFailure(first);
  if (down) return down;

  if (first.selectedReader !== CLI_PENDING_READER) return pickInWindow(ctx, query, waitMs);

  // --simulator: the virtual reader is the only one listed; a real reader saved in the settings is never waited for.
  const fromSettings = common.reader === null && !common.simulator ? ctx.settings.preferredReader : null;
  type Found = { reader: ReaderInfo; reason: ActiveReaderReason } | { failure: { ok: false; outcome: CommandOutcome } };
  const found = await watchStatus<Found>(
    ctx,
    waitMs,
    (s) => {
      if (query !== null) {
        const m = matchReader(s.readers, query);
        if (m.ok) return { reader: m.reader, reason: 'selected' };
        if (m.reason === 'reader-ambiguous') return { failure: fail('reader-ambiguous', `candidates: ${m.candidates.join(' | ')}`) };
        return undefined;
      }
      if (fromSettings) {
        const r = s.readers.find((x) => x.name === fromSettings);
        return r ? { reader: r, reason: 'selected' } : undefined;
      }
      const a = autoPick(s.readers);
      return a ? { reader: a.reader, reason: a.reason } : undefined;
    },
    (s) => {
      if (query !== null) return { failure: fail('reader-not-found', s.readers.length > 0 ? `readers: ${s.readers.map((r) => r.name).join(' | ')}` : 'no reader') };
      if (fromSettings) return { failure: fail('selected-missing') };
      return { failure: fail(null, s.readers.length > 0 ? 'no NFC reader among the connected devices' : 'no reader') };
    },
  );
  if ('failure' in found) return found.failure;
  if (!usableReader(found.reader)) return fail('not-contactless', null);
  await ctx.nfc.selectReader(found.reader.name);
  const after = ctx.nfc.getStatus();
  const info = readerInfoOf(after, found.reason) ?? { name: found.reader.name, virtual: found.reader.virtual, driver: null, reason: found.reason };
  return { ok: true, info };
}

/** The window's service: its reader stays as the operator chose it (never selectReader). */
async function pickInWindow(ctx: CliContext, query: string | null, waitMs: number): Promise<PickResult> {
  const s = await watchStatus<ReaderStatus | null>(
    ctx,
    waitMs,
    (st) => (st.activeReader ? st : undefined),
    () => null,
  );
  if (!s || !s.activeReader) {
    const now = ctx.nfc.getStatus();
    return fail(now.activeReason === 'selected-missing' ? 'selected-missing' : null);
  }
  const active = s.readers.find((r) => r.name === s.activeReader);
  if (!active) return fail(null);
  if (query !== null) {
    const m = matchReader(s.readers, query);
    if (!m.ok) return fail(m.reason, m.reason === 'reader-ambiguous' ? `candidates: ${m.candidates.join(' | ')}` : null);
    if (m.reader.name !== active.name) return fail('reader-not-found', `the app's window uses "${active.name}"`);
  }
  if (!usableReader(active)) return fail('not-contactless');
  // The window's virtual reader is never a real tag: refused unless the request itself is --simulator.
  if (active.virtual && !ctx.request.common.simulator) return fail('gui-virtual-reader', "the app's window uses its virtual reader");
  const info = readerInfoOf(s);
  return info ? { ok: true, info } : fail(null);
}
