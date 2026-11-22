// PC/SC reader backend (koffi -> winscard.dll / PCSC.framework / libpcsclite.so.1).
// Owner: agent "main-pcsc" / "main-nfc". Signature createPcscBackend(log) is frozen.
//
// This wires the pure helpers (./pure.ts) to the native binding (./winscard.ts)
// into the ReaderBackend contract. It is a dumb APDU pipe: it never writes a UID
// and knows nothing of magic-card backdoors (I1/I2). It must never throw
// synchronously and must keep the app alive when the card service or the native
// library is missing (emit a 'service' event and retry).
//
// It reports presence for EVERY reader (tokens included). Deciding which reader
// may receive APDUs is the service's job (I6): this layer only sends an APDU when
// the service calls connect() / transmit(). The one exception is the D16 recovery
// End (recoverRawReader), sent only to readers whose NAME says PaSoRi 4.0.
//
// D16 (2026-11-22): connect(reader, { rawSession: true }) opens a raw session on
// the escape channel (Sony PaSoRi 4.0, see pure.ts for the measurements). Windows
// reports the reader EMPTY during the session and for ~0.4 s after End, so the
// backend masks the reader (reports it as before the session, emits nothing)
// until the tag is reported again, or reports the removal when it does not come
// back within RAW_SESSION_RETURN_MS.

import type { BackendEvent, CardConnection, ConnectOptions, ReaderBackend } from '../backend';
import type { ReaderInfo } from '@shared/types';
import { OpError } from '../../errors';
import { loadWinscard, type Handle, type Winscard } from './winscard';
import {
  c0Status,
  cardSwapSuspected,
  eventCountOf,
  isEscapeUnsupportedRv,
  isOk,
  isPresent,
  isRawRecoveryRetryRv,
  isRawSettleTransientRv,
  isRemovedCardRv,
  isServiceUnavailableRv,
  isNoReadersRv,
  opErrorForPcsc,
  pcscErrorCode,
  rawFrameOk,
  rawSessionFrameKind,
  rawSessionMaskDecision,
  noteRawReturnPresence,
  RAW_RETURN_STABLE_MS,
  readerInfoFrom,
  readerListEqual,
  rvName,
  normalizeRv,
  scardCtlCode,
  serviceDownMeansNoReaders,
  statusWord,
  RAW_SESSION_END,
  RAW_SESSION_RETURN_MS,
  RAW_SESSION_START,
  RAW_SWITCH_A_LAYER3,
  SCARD_CTL_ESCAPE,
  SCARD_E_NO_SMARTCARD,
  SCARD_E_SHARING_VIOLATION,
  SCARD_E_UNKNOWN_READER,
  SCARD_E_READER_UNAVAILABLE,
  SCARD_F_INTERNAL_ERROR,
  SCARD_W_UNRESPONSIVE_CARD,
  effectiveInUse,
  supportsRawSession,
  type RawSessionPhase,
} from './pure';

/**
 * 2026-11-12 UX audit CARD-9: 600 ms missed short placements and made the app
 * feel slow to notice a tag. One poll is two cheap non-blocking calls
 * (SCardListReaders + SCardGetStatusChange with timeout 0).
 */
/** After our connection closes, an INUSE flag on that reader is still taken as ours for this long. */
const OWN_INUSE_GRACE_MS = 1000;
const POLL_INTERVAL_MS = 300;
const RETRY_INTERVAL_MS = 3000;
/**
 * The native calls are synchronous; a long read is a chain of already-resolved
 * promises that never returns to the event loop, so the window cannot repaint or
 * move ("not responding", CARD-13). Give the loop a turn this often.
 */
const YIELD_EVERY_MS = 40;

// D16 raw sessions (Sony PaSoRi 4.0, measured 2026-11-22; see pure.ts).
/** A DIRECT connect refused with SHARING_VIOLATION (Windows probing the tag ~0.4-0.7 s after it came back) is retried this often... */
const RAW_DIRECT_RETRY_MS = 100;
/** ...for at most this long (100 ms retries got through after ~0.4 s), then READER_IN_USE. */
const RAW_DIRECT_LIMIT_MS = 2000;
/** How often a connect waiting for the tag to come back after End looks at the reader. */
const RAW_RETURN_STEP_MS = 50;
/** Before opening a raw session, how long an EMPTY reader is given to show its tag again. */
const RAW_PRESENT_WAIT_MS = 1500;
/**
 * After the tag is reported again following End, Windows probes it and flashes
 * INUSE several times (~0.4-0.7 s): an INUSE flag on that reader is ours this long.
 */
const RAW_PROBE_INUSE_MS = 1500;
/**
 * After the tag is reported again following End, a SHARED connect that fails with
 * a transient rv (isRawSettleTransientRv) is retried until this long has passed
 * (shared connections worked ~1 s after End, i.e. ~0.6 s after PRESENT).
 */
const RAW_SETTLE_MS = 1500;
const RAW_SETTLE_RETRY_MS = 100;
/**
 * PCSC-2: recovery Ends that did not go through are sent again on the next polls,
 * at most this many per reader and context since the reader last showed a tag.
 */
const RAW_RECOVERY_MAX_ENDS = 3;
/**
 * PCSC-2: a recovery DIRECT connect refused with a transient rv (isRawRecoveryRetryRv;
 * SHARING_VIOLATION only where our own session's End failed, fix2 N2) is tried again
 * on the next polls, at most this many times in a row (~6 s of polls).
 */
const RAW_RECOVERY_MAX_REFUSED = 20;

type ServiceState = 'ok' | 'unavailable' | 'error';

interface PrevState {
  present: boolean;
  atr: Uint8Array;
  /** Insertion/removal counter (dwEventState >>> 16), null when unknown. */
  events: number | null;
}

/** A reader with (or just after) a raw session of ours: shown as it was before the session. */
interface RawMask {
  phase: RawSessionPhase;
  /** The reader as reported right before the session (inUse forced false). */
  info: ReaderInfo;
  /** The context generation the session was opened in (a context reset kills its handles). */
  gen: number;
}

export function createPcscBackend(log: (line: string) => void): ReaderBackend {
  let listener: ((e: BackendEvent) => void) | null = null;
  let running = false;
  let loopDone: Promise<void> = Promise.resolve();

  let native: Winscard | null = null;
  let ctx: Handle | null = null;

  let lastReaders: ReaderInfo[] | null = null;
  let lastService: { state: ServiceState; message: string | null; noReaders: boolean } | null = null;
  let prev = new Map<string, PrevState>();

  const connections = new Set<CardConnection>();
  /** Readers with one of OUR connections open: their counter is not judged meanwhile. */
  const openCount = new Map<string, number>();
  /** Readers whose next counter value is accepted silently (our own connection just closed). */
  const rebase = new Set<string>();
  /** Until when (epoch ms) an INUSE flag on a reader is still our own doing (just closed). */
  const ownUntil = new Map<string, number>();
  /** Consecutive polls with a foreign INUSE flag, per reader (effectiveInUse). */
  const inUseStreak = new Map<string, number>();

  /**
   * D16: readers with an open raw session of ours, or whose session ended and the
   * tag is not reported again yet (rawSessionMaskDecision). Their presence / ATR
   * is reported as before the session, in the reader list and in the events.
   */
  const rawMasks = new Map<string, RawMask>();
  /** Bumped whenever a new context is established (a context reset kills every handle). */
  let ctxGen = 0;
  /**
   * Raw-session readers already looked at for the recovery End in this context.
   * Taken out again (so a later EMPTY poll sends End once more) when a mask expires
   * - the session's End may not have gone through - and when the recovery itself
   * could not get through (PCSC-2).
   */
  const rawSeen = new Set<string>();
  /** PCSC-2: recovery attempts per reader in this context since it last showed a tag. */
  const rawRecovery = new Map<string, { ends: number; refused: number }>();
  /**
   * Fix2 N2 (2026-11-22): readers where the End of one of OUR sessions did not go
   * through (endRawSession, both tries), so the reader may be locked in our session.
   * Only there is a recovery DIRECT connect refused with SHARING_VIOLATION tried
   * again: anywhere else (the startup recovery, a tag lifted after a session whose
   * End went through) SHARING_VIOLATION means another process holds the reader - a
   * retry could get its End in when that process lets go for a moment and end ITS
   * session - so it is given up at once, as before PCSC-2. Kept across a context
   * reset (still our session); cleared when the reader shows a tag, a recovery End
   * goes through, or the reader goes away.
   */
  const rawEndFailed = new Set<string>();
  /**
   * D16-INV-7: readers that refused the escape command itself in this context
   * (isEscapeUnsupportedRv, or a Start not answered 90 00): shown without
   * ReaderInfo.rawSession, so the service stops opening sessions there and the
   * screens keep the storage warnings.
   */
  const rawRefused = new Set<string>();
  /** Until when (epoch ms) a SHARED connect retries transient rvs after a raw session. */
  const rawSettleUntil = new Map<string, number>();

  function ours(name: string): boolean {
    return (openCount.get(name) ?? 0) > 0 || (ownUntil.get(name) ?? 0) > Date.now() || rawMasks.has(name);
  }

  function rawOpen(name: string): boolean {
    return rawMasks.get(name)?.phase.phase === 'open';
  }

  /** D16-INV-7: the reader as shown, without the raw-session capability it refused in this context. */
  function withoutRefusedRaw(info: ReaderInfo): ReaderInfo {
    if (!info.rawSession || !rawRefused.has(info.name)) return info;
    const { rawSession: _refused, ...rest } = info;
    return rest;
  }

  /** Hide our own (and momentary) INUSE: see effectiveInUse. */
  function withEffectiveInUse(infos: ReaderInfo[]): ReaderInfo[] {
    return infos.map((i) => {
      const r = effectiveInUse(i.inUse, ours(i.name), inUseStreak.get(i.name) ?? 0);
      inUseStreak.set(i.name, r.streak);
      return r.inUse === i.inUse ? i : { ...i, inUse: r.inUse };
    });
  }
  let wake: (() => void) | null = null;

  function emit(e: BackendEvent): void {
    try {
      listener?.(e);
    } catch (err) {
      log(`pcsc: listener threw: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  function emitService(state: ServiceState, message: string | null, noReaders = false): void {
    if (lastService && lastService.state === state && lastService.message === message && lastService.noReaders === noReaders) return;
    lastService = { state, message, noReaders };
    emit({ type: 'service', state, message, noReaders });
  }

  function emitServiceDown(rv: number, call: string): void {
    if (isServiceUnavailableRv(rv)) {
      emitService('unavailable', `PC/SC service unavailable (${rvName(rv)})`, serviceDownMeansNoReaders(rv, process.platform));
    } else {
      log(`pcsc: ${call} -> ${rvName(rv)} (dropping context)`);
      emitService('error', `${call} failed (${rvName(rv)})`);
    }
  }

  /** A plain wait (not the poll loop's wakeable delay). */
  function sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  function delay(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const t = setTimeout(() => {
        wake = null;
        resolve();
      }, ms);
      wake = () => {
        clearTimeout(t);
        wake = null;
        resolve();
      };
    });
  }

  /**
   * Drop the native context (keeps the library loaded for the next attempt).
   * `lost`: the context died under us (service restart, sleep / resume, USB
   * reset). We can no longer see the readers, so every tag we reported is
   * reported gone and the reader list emptied; the next successful poll reports
   * whatever is really there again (2026-11-12 UX audit CARD-6: before, the
   * service kept showing a tag that had been taken away during the outage).
   */
  function teardownContext(lost: boolean): void {
    if (native && ctx != null) {
      try {
        native.releaseContext(ctx);
      } catch {
        // ignore
      }
    }
    ctx = null;
    const before = prev;
    const hadReaders = !!lastReaders && lastReaders.length > 0;
    prev = new Map();
    lastReaders = null;
    rebase.clear();
    // D16: an open raw session's handle is dead with the context, so its End can
    // no longer be sent here; the next context sends one when it first sees the
    // reader EMPTY (recoverRawReader), and the connection's own disconnect()
    // retries on a fresh DIRECT handle.
    rawMasks.clear();
    rawSeen.clear();
    rawRecovery.clear();
    // A new context gets another chance (so does a reader plugged in again, see pollOnce).
    rawRefused.clear();
    rawSettleUntil.clear();
    if (!lost) return;
    for (const [name, st] of before) {
      if (st.present) emit({ type: 'card-removed', reader: name });
    }
    if (hadReaders) emit({ type: 'readers', readers: [] });
  }

  function emitReadersIfChanged(infos: ReaderInfo[]): void {
    if (lastReaders && readerListEqual(lastReaders, infos)) return;
    lastReaders = infos;
    emit({ type: 'readers', readers: infos });
  }

  function diffPresence(
    infos: ReaderInfo[],
    states: { name: string; eventState: number | null; atr: Uint8Array }[],
    masked: ReadonlySet<string> = new Set(),
    released: ReadonlySet<string> = new Set(),
  ): void {
    const byName = new Map(states.map((s) => [s.name, s]));
    const next = new Map<string, PrevState>();
    for (const info of infos) {
      const st = byName.get(info.name);
      const atr = st?.atr ?? new Uint8Array(0);
      const events = st && st.eventState !== null ? eventCountOf(st.eventState) : null;
      const before = prev.get(info.name);
      let baseline: PrevState = { present: info.cardPresent, atr, events };
      if (before && masked.has(info.name)) {
        // D16: our raw session (or the wait for the tag after its End): Windows
        // reports EMPTY meanwhile - keep the pre-session baseline, emit nothing.
        next.set(info.name, before);
        continue;
      }
      if (before && before.present && info.cardPresent && released.has(info.name)) {
        // D16: the tag is reported again after our End. Its counter moved (EMPTY ->
        // PRESENT) by our own doing, and Windows reported the reader EMPTY for the
        // whole session, so a tag lifted and another one placed meanwhile left no
        // trace - and NTAG213 / 215 / 216 all show the same storage ATR (PCSC-1,
        // 2026-11-22). So every release is a card-changed, once: the service
        // confirms by the UID over a storage connection (same UID: nothing happens;
        // it opens no session, so this does not loop).
        rebase.delete(info.name);
        const atrNow = atr.length > 0 ? atr : before.atr;
        emit({ type: 'card-changed', reader: info.name, atr: atrNow });
        next.set(info.name, { present: true, atr: atrNow, events });
        continue;
      }
      if (info.cardPresent && (!before || !before.present)) {
        rebase.delete(info.name);
        emit({ type: 'card-inserted', reader: info.name, atr });
      } else if (!info.cardPresent && before && before.present) {
        rebase.delete(info.name);
        emit({ type: 'card-removed', reader: info.name });
      } else if (info.cardPresent && before && before.present) {
        if ((openCount.get(info.name) ?? 0) > 0) {
          // One of our connections is open: whatever the counter does now may be
          // our own doing - keep the old baseline and judge after it closes.
          baseline = before;
        } else if (rebase.delete(info.name)) {
          // Our connection just closed without seeing the card leave: accept.
        } else if (cardSwapSuspected(before, { atr, events })) {
          emit({ type: 'card-changed', reader: info.name, atr });
        }
      }
      next.set(info.name, baseline);
    }
    // Readers that disappeared while holding a card.
    for (const [name, before] of prev) {
      if (!next.has(name) && before.present) {
        emit({ type: 'card-removed', reader: name });
      }
    }
    prev = next;
  }

  async function pollOnce(): Promise<'ok' | 'retry'> {
    if (!native) {
      native = await loadWinscard(); // throws -> caught by loop -> service unavailable
    }
    if (ctx == null) {
      const r = native.establishContext();
      if (!isOk(r.rv)) {
        emitServiceDown(r.rv, 'SCardEstablishContext');
        return 'retry';
      }
      ctx = r.ctx;
      ctxGen++;
    }

    const list = native.listReaders(ctx);
    if (!isOk(list.rv) && !isNoReadersRv(list.rv)) {
      // Non-ok and not "no readers": the context may be invalid (PC/SC service
      // restart, USB reader surprise-removal -> SCARD_E_INVALID_HANDLE, etc.).
      // Drop the context so the next poll rebuilds it from establishContext,
      // instead of looping forever on a dead handle while still reporting
      // "service ok / 0 readers". Only NO_READERS is a benign empty list.
      teardownContext(true);
      emitServiceDown(list.rv, 'SCardListReaders');
      return 'retry';
    }
    const names = list.names;

    let states: { name: string; eventState: number; atr: Uint8Array }[] = [];
    if (names.length > 0) {
      const sc = native.getStatusChange(ctx, 0, names);
      if (!isOk(sc.rv)) {
        // Same reasoning as listReaders: a non-ok status change (e.g. the
        // context went invalid under us) must drop the context and rebuild,
        // never be treated as "every reader is empty" (getStatusChange returns
        // states regardless of rv). The tags we reported are reported gone by
        // the teardown (we cannot see them any more) and re-detected on recovery.
        teardownContext(true);
        emitServiceDown(sc.rv, 'SCardGetStatusChange');
        return 'retry';
      }
      states = sc.states;
    }

    const complete = states.length === names.length;
    const raw: ReaderInfo[] = complete
      ? states.map((s) => readerInfoFrom(s.name, s.eventState, s.atr))
      : names.map((name) => readerInfoFrom(name, 0, null));
    // A reader that went away: its next appearance is judged afresh.
    for (const name of [...rawRefused, ...rawRecovery.keys(), ...rawEndFailed]) {
      if (!names.includes(name)) {
        rawRefused.delete(name);
        rawRecovery.delete(name);
        rawEndFailed.delete(name); // unplugged: its session is gone with it
      }
    }
    if (complete) {
      for (const info of raw) {
        try {
          recoverRawReader(info);
        } catch (err) {
          // PCSC-3: the recovery is best-effort; it must never take PC/SC down for every reader.
          log(`pcsc: ${info.name}: raw session recovery failed: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
    }
    const { masked, released } = judgeRawMasks(raw, complete);
    const infos: ReaderInfo[] = withEffectiveInUse(raw).map((i) => {
      const m = masked.has(i.name) ? rawMasks.get(i.name) : undefined;
      return withoutRefusedRaw(m ? m.info : i);
    });

    // The readers first, then "ok": the other order showed "ok with no readers" for a moment - the
    // command's list-readers answered no-readers on a PC with a reader (2026-11-22).
    emitReadersIfChanged(infos);
    emitService('ok', null);
    diffPresence(
      infos,
      complete ? states : infos.map((i) => ({ name: i.name, eventState: null, atr: new Uint8Array(0) })),
      masked,
      released,
    );
    return 'ok';
  }

  /**
   * D16: decide, for every reader with a raw-session mask, whether this poll keeps
   * masking it, releases it (the tag is back after End) or lets it expire (still
   * EMPTY RAW_SESSION_RETURN_MS after End: the normal diff reports the removal).
   */
  function judgeRawMasks(raw: ReaderInfo[], complete: boolean): { masked: Set<string>; released: Set<string> } {
    const masked = new Set<string>();
    const released = new Set<string>();
    if (rawMasks.size === 0) return { masked, released };
    const now = Date.now();
    const byName = new Map(raw.map((i) => [i.name, i]));
    for (const [name, m] of rawMasks) {
      const info = byName.get(name);
      if (!info) {
        // The reader itself went away; an open session ends with its connection.
        if (m.phase.phase === 'closing') rawMasks.delete(name);
        continue;
      }
      // An incomplete status read says nothing about presence: keep masking.
      if (complete) {
        const had = m.phase.phase === 'closing' ? m.phase.presentSince : undefined;
        noteRawReturnPresence(m.phase, info.cardPresent, now);
        if (m.phase.phase === 'closing' && had !== undefined && m.phase.presentSince === undefined) {
          log(`pcsc: ${name}: the tag was reported EMPTY again ${now - m.phase.closedAt} ms after the raw session ended (still waiting)`);
        }
      }
      const d = complete ? rawSessionMaskDecision(m.phase, info.cardPresent, now) : 'mask';
      if (d === 'mask') {
        masked.add(name);
        continue;
      }
      rawMasks.delete(name);
      if (d === 'release') {
        released.add(name);
        // Windows probes the tag it just re-detected: its INUSE flashes are ours.
        ownUntil.set(name, now + RAW_PROBE_INUSE_MS);
        rawSettleUntil.set(name, now + RAW_SETTLE_MS);
      } else {
        log(`pcsc: ${name}: no tag ${RAW_SESSION_RETURN_MS} ms after the raw session ended (taken as removed)`);
        // PCSC-2: the tag may really be gone - or the session's End did not go
        // through and the reader is locked in it. The next EMPTY poll sends the
        // recovery End once more (recoverRawReader); End on a reader that is not in
        // a session is harmless (the startup recovery sends it the same way).
        rawSeen.delete(name);
      }
    }
    return { masked, released };
  }

  /**
   * D16 recovery: a raw session left open (the app crashed / was killed before its
   * End) keeps the reader detecting no tag until an End arrives on a DIRECT handle
   * (measured 2026-11-22: one End brought it back in ~0.3 s). So the first time a
   * context sees a raw-session reader (by name, I6) EMPTY, send End once. A reader
   * showing a tag is not stuck and gets nothing.
   *
   * PCSC-2 (2026-11-22): within one context the reader can also get locked (both
   * Ends of a session failed), so a mask that expires takes the reader out of
   * rawSeen again (judgeRawMasks) and the next EMPTY poll sends End once more. An
   * End that does not go through is tried again on the next polls (at most
   * RAW_RECOVERY_MAX_ENDS since the reader last showed a tag), and so is a DIRECT
   * connect refused with a transient rv (isRawRecoveryRetryRv, at most
   * RAW_RECOVERY_MAX_REFUSED in a row): before, either left the reader detecting no
   * tag until the context was rebuilt or the app restarted. SHARING_VIOLATION is
   * retried only on a reader whose own session End failed (rawEndFailed, fix2 N2):
   * elsewhere it is another process's session, left alone after one try.
   */
  function recoverRawReader(info: ReaderInfo): void {
    if (!info.rawSession) return;
    const name = info.name;
    // The reader detects a tag: it is not stuck, the attempt counts start over.
    if (info.cardPresent) {
      rawRecovery.delete(name);
      rawEndFailed.delete(name);
    }
    if (rawSeen.has(name)) return;
    rawSeen.add(name);
    if (info.cardPresent || rawMasks.has(name) || rawRefused.has(name) || !native || ctx == null) return;
    const tries = rawRecovery.get(name) ?? { ends: 0, refused: 0 };
    if (tries.ends >= RAW_RECOVERY_MAX_ENDS) return; // given up in this context (logged then)
    const c = connectDirectSafe(native, ctx, name);
    if (!isOk(c.rv)) {
      const refused = tries.refused + 1;
      // Fix2 N2: SHARING_VIOLATION (another process holds the reader) is retried
      // only after our own session's End failed; the other transient rvs as before.
      const retry =
        isRawRecoveryRetryRv(c.rv) && (normalizeRv(c.rv) !== SCARD_E_SHARING_VIOLATION || rawEndFailed.has(name));
      if (retry && refused < RAW_RECOVERY_MAX_REFUSED) {
        rawRecovery.set(name, { ends: tries.ends, refused });
        rawSeen.delete(name); // the next poll tries again
        if (refused === 1) log(`pcsc: ${name}: raw session recovery deferred (${rvName(c.rv)}), trying again on the next polls`);
        return;
      }
      rawRecovery.set(name, { ends: tries.ends, refused: 0 });
      log(`pcsc: ${name}: raw session recovery skipped (${rvName(c.rv)})`);
      return;
    }
    const r = controlSafe(c.hCard, RAW_SESSION_END);
    disconnectSafe(c.hCard);
    const ends = tries.ends + 1;
    rawRecovery.set(name, { ends, refused: 0 });
    // Measured 2026-11-22 (PaSoRi 4.0, no session open): End answers C0 03 00 90 00
    // 90 00, the same as in a session, so a reader that was not stuck counts as done.
    const accepted = endAccepted(r);
    if (accepted) rawEndFailed.delete(name);
    log(`pcsc: ${name}: sent one End in case a raw session was left open (${isOk(r.rv) ? swText(r.resp) : rvName(r.rv)})`);
    if (accepted) return;
    if (ends < RAW_RECOVERY_MAX_ENDS) rawSeen.delete(name); // did not go through: again on the next poll
    else log(`pcsc: ${name}: ${ends} recovery Ends did not go through; giving up until the reader shows a tag or the context is rebuilt`);
  }

  /** SCardConnect(DIRECT); a throw becomes SCARD_F_INTERNAL_ERROR (PCSC-3, like controlSafe). */
  function connectDirectSafe(lib: Winscard, c: Handle, readerName: string): { rv: number; hCard: Handle } {
    try {
      return lib.connectDirect(c, readerName);
    } catch {
      return { rv: SCARD_F_INTERNAL_ERROR, hCard: 0 };
    }
  }

  function escapeCode(): number {
    return scardCtlCode(SCARD_CTL_ESCAPE, process.platform);
  }

  /**
   * SCardControl on the escape channel; a throw becomes SCARD_F_INTERNAL_ERROR.
   * `lib`: the binding the handle came from (the backend's may have been dropped
   * since, when the library failed under the poll loop).
   */
  function controlSafe(hCard: Handle, frame: Uint8Array, lib: Winscard | null = native): { rv: number; resp: Uint8Array } {
    if (!lib) return { rv: SCARD_F_INTERNAL_ERROR, resp: new Uint8Array(0) };
    try {
      return lib.control(hCard, escapeCode(), frame);
    } catch {
      return { rv: SCARD_F_INTERNAL_ERROR, resp: new Uint8Array(0) };
    }
  }

  function disconnectSafe(hCard: Handle, lib: Winscard | null = native): void {
    try {
      lib?.disconnect(hCard);
    } catch {
      // ignore - releasing is best-effort
    }
  }

  /** End accepted: the call worked and the response is 90 00 without a failing C0 status. */
  function endAccepted(r: { rv: number; resp: Uint8Array }): boolean {
    if (!isOk(r.rv) || statusWord(r.resp) !== 0x9000) return false;
    const c0 = c0Status(r.resp);
    return c0 == null || c0.sw === 0x9000;
  }

  /**
   * Send End on the session's handle and release it. When End does not go through
   * (dead handle, USB hiccup) the reader would stay locked, so open a fresh DIRECT
   * handle and send End once more (D16 policy 5).
   */
  function endRawSession(hCard: Handle, readerName: string, lib: Winscard): void {
    const first = controlSafe(hCard, RAW_SESSION_END, lib);
    disconnectSafe(hCard, lib);
    if (endAccepted(first)) {
      rawEndFailed.delete(readerName);
      return;
    }
    if (native && ctx != null) {
      const c = connectDirectSafe(native, ctx, readerName);
      if (isOk(c.rv)) {
        const again = controlSafe(c.hCard, RAW_SESSION_END);
        disconnectSafe(c.hCard);
        if (endAccepted(again)) {
          rawEndFailed.delete(readerName);
          return;
        }
      }
    }
    // PCSC-2: the mask expires (the reader stays EMPTY) and the recovery End takes
    // over - which may retry SHARING_VIOLATION only here (fix2 N2). Noted before the
    // log line: a throwing logger must not lose it (PCSC-3).
    rawEndFailed.add(readerName);
    log(`pcsc: ${readerName}: the raw session End did not go through (${isOk(first.rv) ? swText(first.resp) : rvName(first.rv)})`);
  }

  async function loop(): Promise<void> {
    while (running) {
      let outcome: 'ok' | 'retry' = 'ok';
      try {
        outcome = await pollOnce();
      } catch (err) {
        // Native library missing / failed to load, or an unexpected fault.
        teardownContext(true);
        native = null;
        emitService('unavailable', nativeLoadMessage(err));
        outcome = 'retry';
      }
      if (!running) break;
      await delay(outcome === 'retry' ? RETRY_INTERVAL_MS : POLL_INTERVAL_MS);
    }
    // Final cleanup once the loop stops (no events: the app is shutting down).
    teardownContext(false);
  }

  /** Our connection on `reader` closed: take the reader's current counter as the new baseline. */
  function onConnectionClosed(conn: PcscConnection): void {
    connections.delete(conn);
    const name = conn.readerName;
    // Windows may keep INUSE set briefly after our handle closes: still ours.
    ownUntil.set(name, Date.now() + OWN_INUSE_GRACE_MS);
    const n = (openCount.get(name) ?? 1) - 1;
    if (n > 0) openCount.set(name, n);
    else openCount.delete(name);
    if (n > 0 || conn.lostCard) return; // the card left / stopped answering: let the counter speak
    const p = prev.get(name);
    if (!p || !p.present) return;
    if (native && ctx != null) {
      try {
        const sc = native.getStatusChange(ctx, 0, [name]);
        const st = isOk(sc.rv) ? sc.states.find((s) => s.name === name) : undefined;
        if (st && isPresent(st.eventState)) {
          prev.set(name, { present: true, atr: st.atr.length > 0 ? st.atr : p.atr, events: eventCountOf(st.eventState) });
          return;
        }
      } catch {
        // fall through to the lazy rebase
      }
    }
    rebase.add(name);
  }

  /**
   * D16: after one of our raw sessions ended, wait until the reader reports the
   * tag again (~0.4 s measured, at most RAW_SESSION_RETURN_MS after End) before
   * the next connection, so an operation right after a session does not fail with
   * NO_CARD. Only observes: releasing the mask (and its events) is the poll's job.
   */
  async function waitForRawReturn(readerName: string): Promise<void> {
    const m = rawMasks.get(readerName);
    if (!m || m.phase.phase !== 'closing') return;
    const deadline = m.phase.closedAt + RAW_SESSION_RETURN_MS + RAW_RETURN_STABLE_MS;
    for (;;) {
      if (!native || ctx == null) return;
      const sc = native.getStatusChange(ctx, 0, [readerName]);
      const st = isOk(sc.rv) ? sc.states.find((s) => s.name === readerName) : undefined;
      const t = Date.now();
      const cur = rawMasks.get(readerName);
      if (!cur || cur.phase.phase !== 'closing') return; // the poll released / expired it
      const present = !!st && isPresent(st.eventState);
      noteRawReturnPresence(cur.phase, present, t);
      // Settled: PRESENT without a break for RAW_RETURN_STABLE_MS (a first PRESENT
      // can be followed by one more EMPTY - measured 2026-11-22 in the app).
      if (present && cur.phase.presentSince !== undefined && t - cur.phase.presentSince >= RAW_RETURN_STABLE_MS) {
        rawSettleUntil.set(readerName, t + RAW_SETTLE_MS);
        return;
      }
      if (t >= deadline) return;
      await sleep(RAW_RETURN_STEP_MS);
    }
  }

  function connect(readerName: string, opts?: ConnectOptions): Promise<CardConnection> {
    return opts?.rawSession ? connectRaw(readerName) : connectShared(readerName);
  }

  async function connectShared(readerName: string): Promise<CardConnection> {
    if (!native || ctx == null) {
      throw new OpError('NO_SERVICE');
    }
    // D16: Windows sees the tag removed while our raw session is open.
    if (rawOpen(readerName)) throw new OpError('BUSY', 'a raw session is open on this reader');
    await waitForRawReturn(readerName);
    if (!native || ctx == null) throw new OpError('NO_SERVICE');
    if (rawOpen(readerName)) throw new OpError('BUSY', 'a raw session is open on this reader');
    let c = native.connect(ctx, readerName);
    // Right after a raw session Windows is still re-detecting / probing the tag.
    while (!isOk(c.rv) && isRawSettleTransientRv(c.rv) && Date.now() < (rawSettleUntil.get(readerName) ?? 0)) {
      await sleep(RAW_SETTLE_RETRY_MS);
      if (!native || ctx == null) throw new OpError('NO_SERVICE');
      c = native.connect(ctx, readerName);
    }
    if (!isOk(c.rv)) {
      const code = normalizeRv(c.rv);
      if (code === SCARD_E_NO_SMARTCARD) throw new OpError('NO_CARD');
      if (code === SCARD_E_UNKNOWN_READER || code === SCARD_E_READER_UNAVAILABLE) throw new OpError('NO_READER');
      throw new OpError(pcscErrorCode(c.rv), rvName(c.rv));
    }
    // Fetch the ATR for the connected card (fresh, fall back to last known).
    let atr = prev.get(readerName)?.atr ?? new Uint8Array(0);
    try {
      const sc = native.getStatusChange(ctx, 0, [readerName]);
      const st = sc.states.find((s) => s.name === readerName);
      if (st && st.atr.length > 0) atr = st.atr;
    } catch {
      // keep fallback
    }
    openCount.set(readerName, (openCount.get(readerName) ?? 0) + 1);
    // By name, like ReaderInfo.rawSession: a reader shown without the capability
    // because it refused the escape (D16-INV-7) is still guarded.
    const guard = supportsRawSession(readerName, process.platform);
    const conn = new PcscConnection(native, c.hCard, readerName, atr, c.activeProtocol, onConnectionClosed, guard);
    connections.add(conn);
    return conn;
  }

  /**
   * D16: open the card in a raw session (ConnectOptions.rawSession): DIRECT handle,
   * Start, Switch Protocol (ISO 14443-A layer 3), all over SCardControl. The reader
   * is masked (shown as before) from BEFORE Start, because Windows reports it EMPTY
   * from then on. End is always sent once Start may have gone out.
   */
  async function connectRaw(readerName: string): Promise<CardConnection> {
    if (!native || ctx == null) throw new OpError('NO_SERVICE');
    const capable = (): ReaderInfo => {
      const r = lastReaders?.find((i) => i.name === readerName);
      if (!r) throw new OpError('NO_READER');
      if (!r.rawSession) throw new OpError('READ_FAILED', 'no raw session on this reader');
      return r;
    };
    const busy = (): boolean => rawOpen(readerName) || (openCount.get(readerName) ?? 0) > 0;
    capable();
    // A shared handle would die at Start (REMOVED_CARD), and DIRECT is exclusive.
    if (busy()) throw new OpError('BUSY', 'another connection of ours is open on this reader');
    await waitForRawReturn(readerName);
    if (!native || ctx == null) throw new OpError('NO_SERVICE');
    capable();
    if (busy()) throw new OpError('BUSY', 'another connection of ours is open on this reader');

    // Never open a session on an empty reader (the DIRECT handle would not notice).
    // Windows may report the tag EMPTY for a moment while it re-detects / probes it:
    // give it RAW_PRESENT_WAIT_MS before saying there is no tag.
    let st: { eventState: number; atr: Uint8Array } | undefined;
    for (const until = Date.now() + RAW_PRESENT_WAIT_MS; ; ) {
      if (!native || ctx == null) throw new OpError('NO_SERVICE');
      const sc = native.getStatusChange(ctx, 0, [readerName]);
      st = isOk(sc.rv) ? sc.states.find((s) => s.name === readerName) : undefined;
      if (st && isPresent(st.eventState)) break;
      if (Date.now() >= until) {
        log(`pcsc: raw session on "${readerName}" not opened: no tag (state 0x${((st?.eventState ?? 0) >>> 0).toString(16)})`);
        throw new OpError('NO_CARD');
      }
      await sleep(RAW_RETURN_STEP_MS);
    }
    // Fix2 N5 (2026-11-22): the wait above may have awaited, so check again - with
    // no await from here to the mask and openCount below, "one connection at a time"
    // stays atomic (another connect that waited alongside gets BUSY instead of
    // taking this session's mask over). `known` is taken now too: the poll may have
    // updated the reader (and its baseline) meanwhile.
    if (!native || ctx == null) throw new OpError('NO_SERVICE');
    const known = capable();
    if (busy()) throw new OpError('BUSY', 'another connection of ours is open on this reader');
    const atr = st.atr.length > 0 ? st.atr : (prev.get(readerName)?.atr ?? new Uint8Array(0));

    // Mask first. lastReaders already holds the masked (pre-session) view when an
    // earlier session's wait is still running, so `known` is the right picture.
    const gen = ctxGen;
    // PCSC-4: a session opened right after another one takes over that one's
    // 'closing' mask (waitForRawReturn returned before the poll released it). Kept
    // to be put back if nothing reaches the reader: its release still has to take
    // the new baseline (Start / End moved the counter) and hide Windows' probe INUSE.
    const prior = rawMasks.get(readerName);
    rawMasks.set(readerName, { phase: { phase: 'open' }, info: { ...known, inUse: false }, gen });
    openCount.set(readerName, (openCount.get(readerName) ?? 0) + 1);
    let hCard: Handle | null = null;
    let lib: Winscard = native;
    /** D16-INV-7: the reader refused the escape command itself (not the tag, not a passing state). */
    let escapeRefused = false;
    try {
      ({ hCard, lib } = await openDirect(readerName, gen));
      const start = controlSafe(hCard, RAW_SESSION_START, lib);
      if (!isOk(start.rv)) {
        escapeRefused = isEscapeUnsupportedRv(start.rv);
        throw opErrorForPcsc(start.rv);
      }
      if (!rawFrameOk(start.resp)) {
        // Start involves no tag: an answer other than C0 .. 90 00 / 90 00 is the reader's no.
        escapeRefused = true;
        throw new OpError('READ_FAILED', `raw session start refused (${swText(start.resp)})`);
      }
      const sw = controlSafe(hCard, RAW_SWITCH_A_LAYER3, lib);
      if (!isOk(sw.rv)) {
        // Fix2 N1 (2026-11-22): Start just went through on this same escape, so the
        // reader does take it - a failing Switch (a tag at the edge, none at all; not
        // measured how the driver answers there) is this attempt's failure only and
        // never takes the capability back (that would leave READER_NO_AUTH for the
        // rest of the context after one misplacement).
        throw isEscapeUnsupportedRv(sw.rv)
          ? new OpError('READ_FAILED', `switch protocol (${rvName(sw.rv)})`)
          : opErrorForPcsc(sw.rv);
      }
      // No NFC-A tag answered the re-select (the tag's doing: the capability stays).
      if (!rawFrameOk(sw.resp)) throw new OpError('NO_CARD', `switch protocol (${swText(sw.resp)})`);
    } catch (err) {
      // Diagnostic only: the PC/SC code and the session frame's SW (never tag data).
      log(`pcsc: raw session on "${readerName}" failed to open: ${err instanceof OpError ? `${err.code} ${err.detail ?? ''}` : String(err)}`);
      if (hCard != null) {
        // PCSC-3: the wait is set up whatever happens to End, and the caller gets
        // the session's own error.
        try {
          endRawSession(hCard, readerName, lib);
        } catch (endErr) {
          log(`pcsc: ${readerName}: ending the raw session threw: ${endErr instanceof Error ? endErr.message : String(endErr)}`);
        } finally {
          rawClosed(readerName, gen);
        }
      } else {
        // Nothing reached the reader: nothing to wait for - but an earlier session's
        // wait (PCSC-4) goes on as it was.
        if (rawMasks.get(readerName)?.gen === gen) {
          if (prior && prior.phase.phase === 'closing' && prior.gen === gen && gen === ctxGen) rawMasks.set(readerName, prior);
          else rawMasks.delete(readerName);
        }
        decOpen(readerName);
      }
      if (escapeRefused) escapeRefusedBy(readerName, gen);
      throw err;
    }
    const session = hCard;
    const conn = new RawSessionConnection(lib, session, readerName, atr, escapeCode(), (self) => {
      connections.delete(self);
      // PCSC-3: the mask and openCount are released whatever happens to End;
      // otherwise the reader would stay "placed" and every connect BUSY.
      try {
        endRawSession(session, readerName, lib);
      } catch (err) {
        log(`pcsc: ${readerName}: ending the raw session threw: ${err instanceof Error ? err.message : String(err)}`);
      } finally {
        rawClosed(readerName, gen);
      }
    });
    connections.add(conn);
    return conn;
  }

  /**
   * D16-INV-7 (2026-11-22): `name` refused the escape command (judged on Start's rv
   * and answer only, fix2 N1) in a way that says the reader or its driver does not
   * take it here. ReaderInfo.rawSession
   * is a guess from the name, so take it back for the rest of the context and show
   * the reader list again: the service then stops opening sessions there and the
   * screens warn as for a storage reader (a protection set now could not be undone
   * with this reader). A context reset gives the reader another chance.
   */
  function escapeRefusedBy(name: string, gen: number): void {
    if (gen !== ctxGen || ctx == null || rawRefused.has(name)) return;
    rawRefused.add(name);
    log(`pcsc: ${name}: the reader refused the raw session's escape command; shown without raw sessions until the PC/SC context is rebuilt`);
    if (lastReaders) emitReadersIfChanged(lastReaders.map(withoutRefusedRaw));
  }

  /** DIRECT connect; SHARING_VIOLATION (Windows probing the tag) is retried for a while. */
  async function openDirect(readerName: string, gen: number): Promise<{ hCard: Handle; lib: Winscard }> {
    const deadline = Date.now() + RAW_DIRECT_LIMIT_MS;
    for (;;) {
      if (!native || ctx == null || ctxGen !== gen) throw new OpError('READ_FAILED', 'PC/SC context reset');
      const c = connectDirectSafe(native, ctx, readerName);
      if (isOk(c.rv)) return { hCard: c.hCard, lib: native };
      const code = normalizeRv(c.rv);
      if (code === SCARD_E_SHARING_VIOLATION && Date.now() < deadline) {
        await sleep(RAW_DIRECT_RETRY_MS);
        continue;
      }
      if (code === SCARD_E_UNKNOWN_READER || code === SCARD_E_READER_UNAVAILABLE) throw new OpError('NO_READER');
      throw opErrorForPcsc(c.rv); // SHARING_VIOLATION -> READER_IN_USE
    }
  }

  function decOpen(name: string): void {
    const n = (openCount.get(name) ?? 1) - 1;
    if (n > 0) openCount.set(name, n);
    else openCount.delete(name);
  }

  /** The raw session on `name` ended (End sent or tried): wait for the tag to be reported again. */
  function rawClosed(name: string, gen: number): void {
    decOpen(name);
    const m = rawMasks.get(name);
    if (!m || m.gen !== gen) return; // the context was reset meanwhile (masks cleared)
    if (gen !== ctxGen || ctx == null) {
      rawMasks.delete(name);
      return;
    }
    m.phase = { phase: 'closing', closedAt: Date.now() };
  }

  return {
    id: 'pcsc',

    async start(l) {
      listener = l;
      if (running) return;
      running = true;
      loopDone = loop();
    },

    async stop() {
      running = false;
      if (wake) wake();
      // Release any open cards first.
      for (const conn of [...connections]) {
        try {
          await conn.disconnect();
        } catch {
          // ignore
        }
      }
      if (native && ctx != null) {
        try {
          native.cancel(ctx);
        } catch {
          // ignore
        }
      }
      await loopDone;
      lastService = null;
      listener = null;
    },

    async refresh() {
      if (wake) wake();
    },

    readers() {
      return lastReaders ?? [];
    },

    connect,
  };
}

function nativeLoadMessage(err: unknown): string {
  const base = err instanceof Error ? err.message : String(err);
  return `PC/SC library unavailable: ${base}`;
}

function yieldToEventLoop(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

/** SW and C0 status of an escape response, for diagnostics (never the payload: it can carry a UID / PACK). */
function swText(resp: Uint8Array): string {
  const sw = statusWord(resp).toString(16).toUpperCase().padStart(4, '0');
  const c0 = c0Status(resp);
  return c0 ? `SW ${sw}, C0 ${c0.pos.toString(16).toUpperCase().padStart(2, '0')}/${c0.sw.toString(16).toUpperCase().padStart(4, '0')}` : `SW ${sw}`;
}

/** Message of the guard on shared connections to a raw-session reader. */
const SHARED_SESSION_FRAME =
  'FF C2 00 00 / FF C2 00 02 over a shared connection lock this reader up (it stops detecting tags)';

/** One connected card. transmit() is serialized; disconnect() is idempotent. */
class PcscConnection implements CardConnection {
  readonly readerName: string;
  readonly atr: Uint8Array;
  /** A transmit saw the card leave / stop answering. */
  lostCard = false;
  /** No more APDUs go out on this handle (the card left, or disconnect() was called). */
  private closed = false;
  /**
   * SCardDisconnect was called. Separate from `closed`: a handle whose card left
   * still has to be released, or every tag lifted mid-operation leaks one card
   * handle for the life of the context (2026-11-12 review R-MAIN-8).
   */
  private released = false;
  private chain: Promise<unknown> = Promise.resolve();
  private lastYield = Date.now();

  constructor(
    private readonly native: Winscard,
    private readonly hCard: Handle,
    readerName: string,
    atr: Uint8Array,
    private readonly activeProtocol: number,
    private readonly onClose: (self: PcscConnection) => void,
    /**
     * D16: the reader can open raw sessions (PaSoRi 4.0). Start / End / Switch
     * Protocol sent over THIS shared handle would drop the handle and leave the
     * reader in a session detecting no tag (measured 2026-11-22), so they are
     * refused before they reach the reader (the service refuses them too).
     */
    private readonly guardSessionFrames = false,
  ) {
    this.readerName = readerName;
    this.atr = atr;
  }

  transmit(apdu: Uint8Array): Promise<Uint8Array> {
    const run = this.chain.then(async () => {
      if (Date.now() - this.lastYield >= YIELD_EVERY_MS) {
        await yieldToEventLoop();
        this.lastYield = Date.now();
      }
      return this.doTransmit(apdu);
    });
    // Keep the serialization chain alive even if this call rejects.
    this.chain = run.catch(() => undefined);
    return run;
  }

  private doTransmit(apdu: Uint8Array): Uint8Array {
    if (this.closed) throw new OpError('CARD_REMOVED');
    if (this.guardSessionFrames && rawSessionFrameKind(apdu) !== null) {
      throw new OpError('INVALID_INPUT', SHARED_SESSION_FRAME);
    }
    let result: { rv: number; resp: Uint8Array };
    try {
      result = this.native.transmit(this.hCard, apdu, this.activeProtocol);
    } catch (err) {
      throw new OpError('READ_FAILED', err instanceof Error ? err.message : String(err));
    }
    if (isOk(result.rv)) return result.resp;
    if (isRemovedCardRv(result.rv)) {
      this.closed = true;
      this.lostCard = true;
      throw new OpError('CARD_REMOVED', rvName(result.rv));
    }
    if (normalizeRv(result.rv) === SCARD_W_UNRESPONSIVE_CARD) this.lostCard = true;
    throw opErrorForPcsc(result.rv);
  }

  async disconnect(): Promise<void> {
    this.closed = true;
    if (!this.released) {
      this.released = true;
      try {
        // SCARD_LEAVE_CARD; the rv is ignored (a removed card's handle returns an
        // error but is released all the same).
        this.native.disconnect(this.hCard);
      } catch {
        // ignore - releasing is best-effort
      }
    }
    this.finish();
  }

  private notified = false;
  private finish(): void {
    if (this.notified) return;
    this.notified = true;
    this.onClose(this);
  }
}

/**
 * D16: one raw session (ConnectOptions.rawSession) on a DIRECT handle. transmit()
 * sends each APDU over SCardControl(SCARD_CTL_CODE(3500)), serialized and yielding
 * like PcscConnection. disconnect() is idempotent and always ends the session
 * (End, then a retry on a fresh DIRECT handle if needed) - also when a transmit
 * failed or the card left - because a session left open keeps the reader from
 * detecting tags.
 */
class RawSessionConnection implements CardConnection {
  readonly readerName: string;
  readonly atr: Uint8Array;
  readonly rawSession = true;
  /** No more APDUs go out (the reader went away, or disconnect() was called). */
  private closed = false;
  /** End was sent (or tried) and the handle released. Separate from `closed`, see disconnect(). */
  private ended = false;
  private chain: Promise<unknown> = Promise.resolve();
  private lastYield = Date.now();

  constructor(
    private readonly native: Winscard,
    private readonly hCard: Handle,
    readerName: string,
    atr: Uint8Array,
    private readonly code: number,
    private readonly onEnd: (self: RawSessionConnection) => void,
  ) {
    this.readerName = readerName;
    this.atr = atr;
  }

  transmit(apdu: Uint8Array): Promise<Uint8Array> {
    const run = this.chain.then(async () => {
      if (Date.now() - this.lastYield >= YIELD_EVERY_MS) {
        await yieldToEventLoop();
        this.lastYield = Date.now();
      }
      return this.doTransmit(apdu);
    });
    this.chain = run.catch(() => undefined);
    return run;
  }

  private doTransmit(apdu: Uint8Array): Uint8Array {
    if (this.closed) throw new OpError('CARD_REMOVED');
    // Start / End are the backend's: an End sent from above would leave the
    // backend masking a reader whose session it believes open.
    if (rawSessionFrameKind(apdu) === 'manage') {
      throw new OpError('INVALID_INPUT', 'a raw session is started and ended by the backend');
    }
    let result: { rv: number; resp: Uint8Array };
    try {
      result = this.native.control(this.hCard, this.code, apdu);
    } catch (err) {
      throw new OpError('READ_FAILED', err instanceof Error ? err.message : String(err));
    }
    if (isOk(result.rv)) return result.resp;
    if (isRemovedCardRv(result.rv)) {
      this.closed = true;
      throw new OpError('CARD_REMOVED', rvName(result.rv));
    }
    throw opErrorForPcsc(result.rv);
  }

  async disconnect(): Promise<void> {
    this.closed = true;
    if (this.ended) return;
    this.ended = true;
    this.onEnd(this);
  }
}
