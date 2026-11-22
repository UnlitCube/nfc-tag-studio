// NfcService implementation: binds the PC/SC and simulator backends, tracks the
// tag on each reader, identifies cards, and serialises every read/write through
// one mutex. Owner: agent "main-nfc". Exported as createNfcService(deps, init?)
// (see ./contract.ts).
//
// 2026-11-12 UX audit (CARD-1/2/3/5/10, FIRST-1, ISSUE-5/6, WALK-3): the old
// service kept ONE `card` that any reader's identification overwrote, never
// retried a failed identification and identified USB tokens too. Now:
//   - every reader has its own slot {state, card, error, placedAt}; the status
//     shows only the ACTIVE reader's slot (the one read/write use), so a token or
//     a second reader can never blank or replace the tag the operator sees;
//   - only candidate readers are identified (the selected reader, or - in auto -
//     the virtual reader and likely-contactless real readers): no APDU reaches a
//     USB token / YubiKey unless the operator selected it (I6);
//   - a failed identification is retried while the tag stays on the reader
//     (300 -> 600 -> 1200 ms), then reported as 'error' with a code;
//   - a successful read / write refreshes the slot with what is really on the reader.
//
// 2026-11-12 adversarial review, round 2:
//   - R-MAIN-4: a tag whose kind cannot be confirmed (CC read-protected / badly
//     placed) is 'error' with the reason and its UID (card.kind null), never
//     "unsupported"; 'unsupported' only for an answer that says so;
//   - R-MAIN-7: after the quick retries, a few slow quiet re-checks (2.5/5/10 s);
//   - R-MAIN-5: a read / write does not cancel a re-identification that a setting
//     change asked for while it ran; R-MAIN-6: reidentify() waits for ITS round;
//   - R-MAIN-3: a refused unit on a storage reader is checked against "the tag left";
//   - R-MAIN-2: dispose() lets the operation in progress finish;
//   - R-WRITE-2: NTAG PWD / PACK are not compared by the write verify (they read 00);
//   - D11 / R-UX-1: a password on a storage reader -> READER_NO_AUTH (never skipped);
//   - R-UX-11: UID / manufacturer block -> FORBIDDEN_UNIT (not PROTECTED_UNIT).
//
// D16 (2026-11-22, Sony PaSoRi 4.0): a reader whose ReaderInfo.rawSession is true
// keeps the storage transport for everything, and opens a raw session
// (ConnectOptions.rawSession) only for an operation the operator asked for that
// needs raw NFC-A commands on an NFC Forum Type 2 tag: a read / write with an NTAG
// password, and a read with ReadOptions.details (model, counter, signature).
// Identification, the automatic read, writes without a password and the issue
// run's ordinary writes never open one (E13: one automatic read per placement).
// The whole operation - UID, PWD_AUTH, reads / writes, verify - runs in that one
// session: the authentication does not survive a re-select, so nothing is read
// again over storage afterwards. Measured 2026-11-22 (PaSoRi 4.0 + NTAG213):
// Start / Switch Protocol sent over a SHARED connection freezes the reader (it
// stays EMPTY until an End arrives on a DIRECT handle), so transmitApdu() refuses
// those frames on such readers.
//
// NTAG203 (2026-11-22): the older NFC Forum Type 2 tag, the same CC and ATR as an
// NTAG213. identifyWith tells them apart with probeNtag203 (the read from page 40
// wraps to pages 0-1 on an NTAG203) when GET_VERSION did not name the tag; a read /
// write of a tag already told apart does not ask again (knownType2Of). On a PaSoRi 4.0
// the probe of a read-protected NTAG213 is refused and idles the tag: the operation
// goes on over a new connection, the identification holds the mutex 150 ms after it.
// An NTAG203 is read / written page-wise like an NTAG21x (isType2), but never gets a
// password (refused before any PWD_AUTH), GET_VERSION / READ_CNT / READ_SIG, nor a
// raw session.

import { createHmac, randomBytes } from 'node:crypto';
import type { TagKind } from '@shared/tags';
import {
  isFelica,
  isForbiddenUnit,
  isMifare,
  isNtag,
  isNtag203,
  isProtectedUnit,
  isType2,
  kindFromCc,
  kindFromVersion,
  kindHintFromAtr,
  mifareIsTrailer,
  ntagPages,
  parseAccessBits,
  parseStorageAtr,
  specFor,
  type2Layout,
} from '@shared/tags';
import type {
  ActiveReaderReason,
  CardInfo,
  CardState,
  ErrorCode,
  KindSource,
  NtagAuthAnswer,
  ReadOptions,
  ReaderDriverMode,
  ReaderInfo,
  ReaderStatus,
  ResolvedDriver,
  ServiceState,
  TagImage,
  UnitStatus,
  WriteRequest,
  WriteResult,
} from '@shared/types';
import { bytesEqual, bytesToHex, hexToBytes } from '@shared/hex';
import { isIso14443_4Atr } from '@shared/cardType';
import { VIRTUAL_READER_NAME } from '@shared/reader';
import { OpError } from '../errors';
import type { BackendEvent, CardConnection, ReaderBackend } from './backend';
import type { NfcService, NfcServiceDeps, NfcServiceInit } from './contract';
import { createPcscBackend } from './pcsc';
import { createSimulatorBackend, type SimulatorBackend } from './simulator';
import { ReaderIo, resolveDriver, storageRefusalIdlesTag, supportsRawCommands } from './driver';
import { ntag203PasswordRefusal, ntagGetVersionBytes, probeNtag203, readNtag, readNtagPage, writeNtagPages, type NtagOpOptions } from './ntag';
import { mifareTrailerReadbackMask, readMifare, readMifareBlock, writeMifare } from './mifare';
import { probeFelicaLiteS, readFelica, readFelicaBlock, writeFelica } from './felica';
import { errorCodeOf, isLinkLost, type UnitWriteOutcome } from './unit-ops';
import { isSuccessSw } from './apdu';

/** Wait after a real tag is placed before talking to it (it is often still sliding into place). */
export const IDENTIFY_SETTLE_MS = 200;
/** Retry delays for a failed identification while the tag stays on the reader. */
export const IDENTIFY_RETRY_MS: readonly number[] = [300, 600, 1200];
/**
 * After the quick retries ended in 'error': a few slow, quiet re-checks while the
 * tag stays on a candidate reader (2026-11-12 review R-MAIN-7). A tag that was
 * half on the reader and is then slid into place - without the reader ever
 * reporting "empty" - is picked up without the operator pressing anything. The
 * status keeps showing the error meanwhile (no flicker, no "identify" busy).
 */
export const IDENTIFY_SLOW_RETRY_MS: readonly number[] = [2500, 5000, 10_000];
/**
 * The last quick attempt failed with CARD_REMOVED (the tag left while we talked
 * to it, e.g. SCARD_W_REMOVED_CARD) although the reader's last poll still said
 * "present": wait this long - longer than one PC/SC poll (300 ms) - and try once
 * more before concluding 'error'. A tag that is really gone is reported removed
 * meanwhile and the status goes straight to "place a tag", without flashing
 * "cannot be read" (2026-11-13 live check on the PaSoRi: 0.15 s red flash).
 */
export const REMOVED_GRACE_MS = 500;
/**
 * D16: a card-changed this soon after one of our raw sessions on the reader (one
 * that opened, or that the backend started and could not open - review N3) is the
 * backend reporting the tag back after the session (End + ~0.45 s + 0.8 s settle,
 * at most ~3.3 s): its UID check runs quietly, and the passwords the tag refused
 * are kept (any other card-changed forgets them - review N2).
 */
const RAW_SESSION_CHANGED_WINDOW_MS = 6000;
/**
 * D16: before opening the new connection that checks a Sony PaSoRi 4.0 tag after a
 * refused page (reopenAfterRefusal). Measured 2026-11-22: reconnecting at once finds
 * the tag still IDLE; 50 ms and more between the two connections wakes it again.
 */
const REOPEN_AFTER_REFUSAL_MS = 150;
/** reidentify() resolves at the latest after this long. */
const SETTLE_TIMEOUT_MS = 10_000;
/**
 * dispose() waits at most this long for the read / write in progress (R-MAIN-2:
 * closing the window mid-write must not leave a half-written tag). A full
 * NTAG216 / MIFARE 4K write with verify on a slow storage reader takes a few seconds.
 */
export const DISPOSE_WAIT_MS = 15_000;

function delay(ms: number): Promise<void> {
  return ms > 0 ? new Promise((r) => setTimeout(r, ms)) : Promise.resolve();
}

/** Promise-chain mutex: run() calls execute strictly one after another. */
class Mutex {
  private tail: Promise<unknown> = Promise.resolve();
  run<T>(fn: () => Promise<T>): Promise<T> {
    const result = this.tail.then(
      () => fn(),
      () => fn(),
    );
    this.tail = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }
}

/**
 * The tag on one reader. No slot = no tag. 'idle' = a tag is present but the
 * reader is not a candidate, so it was not identified (e.g. a USB token).
 */
interface ReaderSlot {
  state: 'idle' | 'detecting' | 'ready' | 'unsupported' | 'error';
  /**
   * D16: when one of our raw sessions on this reader ended (epoch ms, 0 = none). The
   * backend reports a card-changed once the tag is back after it; that UID check is
   * ours, so it runs quietly (no 'identify' busy flash after every session).
   */
  rawSessionEndedAt?: number;
  card: CardInfo | null;
  error: ErrorCode | null;
  /** When this tag was placed (epoch ms). CardInfo.detectedAt carries it. */
  placedAt: number;
  /** Bumped when a different tag is on the reader; removal waiters key on it. */
  placement: number;
  /** Bumped to abandon a pending identification. */
  generation: number;
  attempt: number;
  timer: ReturnType<typeof setTimeout> | null;
  /**
   * A foreground identification round (first try + quick retries) of the CURRENT
   * generation has not concluded yet. reidentify() / settle waiters wait on this,
   * not on "some attempt is running": an abandoned older attempt finishing must
   * not end the wait for the newer one (2026-11-12 review R-MAIN-6). The slow
   * background re-checks of R-MAIN-7 never set it.
   */
  settling: boolean;
  /** Slow background re-checks done since the last (re)start of detection. */
  slow: number;
  /** The REMOVED_GRACE_MS extra attempt was already given in this round. */
  removedGrace: boolean;
  /**
   * Re-checking after a possible swap (card-changed) or a setting change: the UID
   * that was on the reader. The old card stays shown until the check ends; the
   * same UID keeps the placement (nothing happened), another UID is a new tag.
   */
  confirmUid: string | null;
  /**
   * A re-check that ended in error: we no longer know which tag is there, but we
   * do not claim it changed either (issue mode must neither re-issue the same tag
   * nor miss a new one). The next UID read decides.
   */
  pendingUid: string | null;
  changedAt: number;
}

interface CardWaiter {
  resolve: (c: CardInfo) => void;
  reject: (e: unknown) => void;
  signal: AbortSignal;
  onAbort: () => void;
  detectedAfter: number;
}

interface RemovalWaiter {
  resolve: () => void;
  reject: (e: unknown) => void;
  signal: AbortSignal;
  onAbort: () => void;
  reader: string;
  placement: number;
}

interface SettleWaiter {
  reader: string;
  slot: ReaderSlot;
  resolve: () => void;
  timer: ReturnType<typeof setTimeout>;
}

interface Identified {
  kind: TagKind | null;
  source: KindSource | null;
  version: string | null;
  /** kind is null because a probe failed (not because the tag answered "something else"): retry. */
  unsure: ErrorCode | null;
}

const NOT_RETRYABLE: ReadonlySet<ErrorCode> = new Set<ErrorCode>(['UNSUPPORTED_TAG', 'NO_READER', 'NO_SERVICE', 'CANCELLED']);

/**
 * The ATR says the card is not an NFC Forum Type 2 tag (NTAG / Ultralight): a
 * PC/SC Part 3 storage ATR of another standard (ISO 14443-B, ISO 15693, ...), or
 * the Part 3 ATR of an ISO/IEC 14443-4 card (3B 8n 80 01 + historical bytes:
 * DESFire, bank cards, phones). An empty / unknown ATR says nothing.
 */
export function atrSaysNotType2(atr: Uint8Array): boolean {
  const p = parseStorageAtr(atr);
  if (p) return p.standard !== 0x03; // 0x03 = ISO/IEC 14443 A part 3 (Type 2, MIFARE)
  return isIso14443_4Atr(atr);
}

/**
 * D16: raw NFC-A commands are usable for the tag with this ATR through a raw
 * session on this reader (CardInfo.rawSession): the reader can open one
 * (ReaderInfo.rawSession) and the ATR says NFC Forum Type 2 (NTAG / Ultralight -
 * the only family the session is measured with, 2026-11-22). A MIFARE / FeliCa /
 * ISO 14443-4 / unknown ATR: false.
 */
export function rawSessionForTag(reader: Pick<ReaderInfo, 'rawSession'> | undefined, atr: Uint8Array | null): boolean {
  return reader?.rawSession === true && !!atr && kindHintFromAtr(atr) === 'TYPE2';
}

/** What an operation asks for (wantsRawSession). */
export interface RawSessionAsk {
  /** ReadOptions / WriteRequest.ntagPassword (empty = no password). */
  ntagPassword?: string;
  /** ReadOptions.details: model (GET_VERSION), NFC counter, originality signature. */
  details?: boolean;
  /**
   * writeTag: the kind of the data; readTag: the kind of the tag identified on the
   * reader (if any). A password / details for a kind that is not NTAG21x (NTAG203,
   * MIFARE, FeliCa) asks for nothing.
   */
  kind?: TagKind;
}

/**
 * D16: does this operation open a raw session? Only when all hold:
 *  - the resolved driver has no raw commands of its own (storage; a raw driver
 *    sends them on the shared connection),
 *  - the reader can open a raw session and the tag's ATR is NFC Forum Type 2
 *    (rawSessionForTag),
 *  - the operator asked for something that needs raw commands: an NTAG password
 *    or the details. Nothing else (identification, the automatic read, a write
 *    without a password) - one session per explicit operator action. Pure.
 */
export function wantsRawSession(
  driver: ResolvedDriver,
  reader: Pick<ReaderInfo, 'rawSession'> | undefined,
  atr: Uint8Array | null,
  ask: RawSessionAsk,
): boolean {
  if (supportsRawCommands(driver)) return false;
  if (!rawSessionForTag(reader, atr)) return false;
  if (ask.kind !== undefined && !isNtag(ask.kind)) return false;
  return !!ask.ntagPassword || ask.details === true;
}

/** Sony PaSoRi 4.0 (RC-S300) by name, whatever the platform / ReaderInfo.rawSession says. */
const PASORI_4_NAME = /PaSoRi\s*4\.0|RC-S300/i;

/**
 * D16: an APDU transmitApdu() must not send to this reader over a shared
 * connection. Measured 2026-11-22 on a PaSoRi 4.0: Start Session (FF C2 00 00
 * 02 81 00) over SCardTransmit made the next SCardTransmit fail with
 * SCARD_W_REMOVED_CARD; the reader then detected no tag until an End Session
 * arrived on a SHARE_DIRECT handle (which this app sends only for readers it
 * knows: ReaderInfo.rawSession). So on a reader that can open a raw session - or
 * that is a PaSoRi 4.0 by name - every PC/SC part 3 command other than the
 * Transparent Exchange (FF C2 00 01: harmless without a session, answers
 * C0 03 01 63 01) is refused: Manage Session (P2 00), Switch Protocol (P2 02) and
 * the reserved P1 / P2 values. Other readers (ACS, Identiv...) open their sessions
 * this way and are not refused. Returns the reason, or null. Pure.
 */
export function sessionFrameRefusal(readerName: string, reader: Pick<ReaderInfo, 'rawSession'> | undefined, apdu: Uint8Array): string | null {
  if (!(reader?.rawSession === true || PASORI_4_NAME.test(readerName))) return null;
  if (apdu.length < 4 || apdu[0] !== 0xff || apdu[1] !== 0xc2) return null;
  if (apdu[2] === 0x00 && apdu[3] === 0x01) return null;
  return 'FF C2 session / switch-protocol frames over a shared connection freeze this reader (D16)';
}

/**
 * An NTAG READ / FF B0 that starts before AUTH0 and runs past it, without the
 * password (PROT = 1), wraps: the pages from AUTH0 on come back as the pages from
 * page 0 (measured 2026-11-22, PaSoRi 4.0 + NTAG213 with AUTH0 = 0x10: READ 0D ->
 * pages 13-15 + page 0, READ 0E -> pages 14, 15 + pages 0, 1). The number k (1-3;
 * 0 = none) of trailing pages of the `pages`-page group `chunk` that equal the first
 * k pages of `image` (which must have been read) - the largest that matches, as
 * ntag.ts hideAuth0Wrap does: a chance match leaves readable pages 'denied' rather
 * than wrong data in the image (review B-5). Pure.
 */
export function ntagWrappedTail(chunk: Uint8Array, pages: number, image: { data: Uint8Array; unitStatus: readonly UnitStatus[] }): number {
  for (let k = Math.min(3, pages - 1); k >= 1; k--) {
    let same = true;
    for (let q = 0; q < k && same; q++) {
      if (image.unitStatus[q] !== 'ok') same = false;
      for (let b = 0; b < 4 && same; b++) if (chunk[(pages - k + q) * 4 + b] !== image.data[q * 4 + b]) same = false;
    }
    if (same) return k;
  }
  return 0;
}

/** PC/SC backend stand-in when PC/SC is disabled (E2E / CI: init.pcsc === false). */
function createDisabledPcscBackend(): ReaderBackend {
  return {
    id: 'pcsc',
    async start() {},
    async stop() {},
    async refresh() {},
    readers: () => [],
    async connect() {
      throw new OpError('NO_READER', 'PC/SC disabled');
    },
  };
}

export function createNfcService(deps: NfcServiceDeps, init: NfcServiceInit = {}): NfcService {
  const sim: SimulatorBackend = init.simulator ?? createSimulatorBackend();
  const pcscEnabled = init.pcsc !== false;
  // Never created (koffi never loaded, no PC/SC call) when disabled.
  const pcsc: ReaderBackend = pcscEnabled ? createPcscBackend(deps.log) : createDisabledPcscBackend();

  let pcscState: 'ok' | 'unavailable' | 'error' = pcscEnabled ? 'unavailable' : 'ok';
  let pcscMessage: string | null = null;
  let pcscNoReaders = false;
  // Initial settings are applied BEFORE the backends start (CARD-2): the very
  // first poll already honours the saved reader / driver.
  let selectedReader: string | null = init.preferredReader ?? null;
  let driverMode: ReaderDriverMode = init.driverMode ?? 'auto';
  /**
   * Operator override of the detected kind, for ONE tag: the one on the active
   * reader when it was set (or, when none was there, the next one placed). It ends
   * when that tag leaves, so a kind forced for one odd tag never lays out the
   * data of a later, different tag (WRITE-8).
   */
  let manual: { kind: TagKind; reader: string | null; placement: number | null } | null = null;
  let opBusy: ReaderStatus['busy'] = null;
  let issueBusy: ReaderStatus['busy'] = null;
  let disposed = false;

  const slots = new Map<string, ReaderSlot>();
  /** Placement ids are unique across slots, so a re-created slot never matches an old waiter. */
  let placementSeq = 0;
  const nextPlacement = (): number => ++placementSeq;
  const statusListeners = new Set<(s: ReaderStatus) => void>();
  const cardWaiters: CardWaiter[] = [];
  const removalWaiters: RemovalWaiter[] = [];
  const settleWaiters: SettleWaiter[] = [];
  const mutex = new Mutex();

  // --- readers & selection ----------------------------------------------------

  function allReaders(): ReaderInfo[] {
    return [...pcsc.readers(), ...sim.readers()];
  }

  function readerInfo(name: string): ReaderInfo | undefined {
    return allReaders().find((r) => r.name === name);
  }

  function resolveActive(readers: ReaderInfo[]): { name: string | null; reason: ActiveReaderReason; ignoredReal: string | null } {
    if (selectedReader) {
      // D1: a selected reader that is not connected is NOT silently replaced.
      return readers.some((r) => r.name === selectedReader)
        ? { name: selectedReader, reason: 'selected', ignoredReal: null }
        : { name: null, reason: 'selected-missing', ignoredReal: null };
    }
    // Auto. The virtual reader with a tag on it wins (the operator turned it on to
    // use it; keeps demos/tests deterministic). A real tag it hides is reported.
    const virtual = readers.find((r) => r.virtual);
    if (virtual && virtual.cardPresent) {
      const real = readers.find((r) => !r.virtual && r.likelyContactless && r.cardPresent);
      return { name: virtual.name, reason: 'auto-virtual', ignoredReal: real ? real.name : null };
    }
    const withCard = readers.find((r) => r.likelyContactless && r.cardPresent);
    if (withCard) return { name: withCard.name, reason: 'auto-card', ignoredReal: null };
    const first = readers.find((r) => r.likelyContactless);
    if (first) return { name: first.name, reason: 'auto-first', ignoredReal: null };
    return { name: null, reason: 'none', ignoredReal: null };
  }

  function activeReaderName(): string | null {
    return resolveActive(allReaders()).name;
  }

  function requireActiveReader(): string {
    const name = activeReaderName();
    if (!name) throw new OpError('NO_READER');
    return name;
  }

  /**
   * May this reader receive identification APDUs? (I6) Only the selected reader
   * when one is selected; otherwise the virtual reader and real readers that look
   * contactless. A USB token / YubiKey is never probed unless the operator chose it.
   */
  function isCandidate(name: string): boolean {
    if (selectedReader) return name === selectedReader;
    if (name === VIRTUAL_READER_NAME) return true;
    const info = pcsc.readers().find((r) => r.name === name);
    return !!info && info.likelyContactless;
  }

  function backendFor(name: string): ReaderBackend {
    return name === VIRTUAL_READER_NAME ? sim : pcsc;
  }

  // --- status ----------------------------------------------------------------

  function computeService(readers: ReaderInfo[]): ServiceState {
    if (pcscState === 'ok' || sim.state.enabled) return readers.length > 0 ? 'ok' : 'no-readers';
    // Windows starts SCardSvr only when a reader is connected (CARD-8).
    if (pcscState === 'unavailable' && pcscNoReaders) return 'no-readers';
    return pcscState;
  }

  function snapshot(): ReaderStatus {
    const readers = allReaders();
    const act = resolveActive(readers);
    let cardState: CardState = 'no-reader';
    let card: CardInfo | null = null;
    let cardError: ErrorCode | null = null;
    let cardRetrying = false;
    if (act.name) {
      const slot = slots.get(act.name);
      if (!slot) {
        // A reader that already reports a tag we have not been told about yet.
        cardState = readers.find((r) => r.name === act.name)?.cardPresent ? 'detecting' : 'absent';
      } else if (slot.state === 'ready' && slot.card) {
        cardState = 'ready';
        card = slot.card;
      } else if (slot.state === 'unsupported') {
        cardState = 'unsupported';
        card = slot.card;
        cardError = slot.error ?? 'UNSUPPORTED_TAG';
      } else if (slot.state === 'error') {
        cardState = 'error';
        // The UID when it was read but the kind could not be confirmed (kind null,
        // e.g. a read-protected NTAG on a storage reader): R-MAIN-4.
        card = slot.card;
        cardError = slot.error ?? 'READ_FAILED';
      } else {
        cardState = 'detecting';
        // An attempt already failed: the tag answers poorly (at the edge of the
        // field, or still moving). The UI asks to hold it still in the middle.
        cardRetrying = slot.attempt > 0;
      }
    }
    return {
      service: computeService(readers),
      serviceMessage: pcscMessage,
      readers,
      selectedReader,
      activeReader: act.name,
      activeReason: act.reason,
      activeDriver: act.name ? resolveDriver(act.name, driverMode) : null,
      // D16: known with no tag on the reader (the renderer offers the password with it).
      activeRawSession: act.name ? readers.find((r) => r.name === act.name)?.rawSession === true : false,
      driverMode,
      card,
      cardState,
      cardError,
      cardRetrying,
      ignoredRealReader: act.ignoredReal,
      busy: issueBusy ?? opBusy,
      simulator: sim.state,
    };
  }

  function push(): void {
    if (disposed) return;
    const s = snapshot();
    settle(s);
    for (const cb of [...statusListeners]) {
      try {
        cb(s);
      } catch {
        // a listener must not break status delivery to the others
      }
    }
  }

  /** Resolve the waiters whose condition the new status meets. */
  function settle(s: ReaderStatus): void {
    if (s.card && (s.cardState === 'ready' || s.cardState === 'unsupported')) {
      const card = s.card;
      for (const w of [...cardWaiters]) {
        if (card.detectedAt < w.detectedAfter) continue;
        cardWaiters.splice(cardWaiters.indexOf(w), 1);
        w.signal.removeEventListener('abort', w.onAbort);
        w.resolve(card);
      }
    }
    for (const w of [...removalWaiters]) {
      const slot = slots.get(w.reader);
      if (slot && slot.placement === w.placement) continue;
      removalWaiters.splice(removalWaiters.indexOf(w), 1);
      w.signal.removeEventListener('abort', w.onAbort);
      w.resolve();
    }
    for (const w of [...settleWaiters]) {
      const slot = slots.get(w.reader);
      if (slot === w.slot && slot.settling) continue;
      settleWaiters.splice(settleWaiters.indexOf(w), 1);
      clearTimeout(w.timer);
      w.resolve();
    }
  }

  // --- identification --------------------------------------------------------

  function manualKindFor(reader: string): TagKind | null {
    if (!manual) return null;
    if (manual.placement === null) return manual.kind; // not bound yet: the next tag
    const slot = slots.get(reader);
    return manual.reader === reader && slot !== undefined && slot.placement === manual.placement ? manual.kind : null;
  }

  /** A pending manual kind binds to the next tag placed on a candidate reader. */
  function bindManual(reader: string, slot: ReaderSlot): void {
    if (manual && manual.placement === null && isCandidate(reader)) {
      manual.reader = reader;
      manual.placement = slot.placement;
    }
  }

  /**
   * NTAG203 / NTAG213 as the identification of the tag now on `reader` found it (the
   * slot's card: the same UID, the kind decided by the tag's own answers - never by
   * hand). A read / write of that tag passes it to identifyWith, which then does not
   * ask again: on a Sony PaSoRi 4.0 the probe of a read-protected NTAG213 is refused
   * and leaves the tag IDLE (2026-11-22). null = not known (ask).
   */
  function knownType2Of(reader: string, uid: string): 'NTAG203' | 'NTAG213' | null {
    const card = slots.get(reader)?.card;
    if (!card || card.uid.toUpperCase() !== uid.toUpperCase()) return null;
    if (card.kindSource !== 'cc' && card.kindSource !== 'version') return null;
    return card.kind === 'NTAG203' || card.kind === 'NTAG213' ? card.kind : null;
  }

  /** The kind of the tag identified on `reader` (slot 'ready'), or undefined (none / not yet known). */
  function readyKindOf(reader: string): TagKind | undefined {
    const slot = slots.get(reader);
    return slot && slot.state === 'ready' && slot.card?.kind ? slot.card.kind : undefined;
  }

  /**
   * `known` (knownType2Of): NTAG203 / NTAG213 already decided for this tag - used when
   * the CC says "NTAG213 or NTAG203" and GET_VERSION did not answer, instead of
   * probeNtag203 (2026-11-22, NTAG203).
   */
  async function identifyWith(
    io: ReaderIo,
    atrBytes: Uint8Array,
    uidBytes: Uint8Array,
    manualKind: TagKind | null,
    known: 'NTAG203' | 'NTAG213' | null = null,
  ): Promise<Identified> {
    // An ISO/IEC 14443-4 card (an IC card: My Number card, driving licence, bank card,
    // passport, phone) is never a tag this app edits, and the ATR says so for sure (a
    // memory tag always has the PC/SC storage ATR). Decide from the ATR alone and send it
    // nothing more - no CC read, no GET_VERSION, no retries (2026-11-14: a My Number card
    // got FF B0 three times over ~2.3 s of "checking" before "unsupported").
    // BEFORE the manual kind (2026-11-22 CLI review, I6): `nfcts read --kind NTAG213`
    // with a My Number card on the reader made it an NTAG213, and the read sent it FF B0
    // (FF 82 / FF 86 with a MIFARE kind) and printed its random UID. The screen never
    // offers the manual kind for an IC card; the service now refuses it too.
    if (isIso14443_4Atr(atrBytes)) return { kind: null, source: null, version: null, unsure: null };

    if (manualKind) return { kind: manualKind, source: 'manual', version: null, unsure: null };

    const hint = kindHintFromAtr(atrBytes);
    if (hint === 'FELICA') {
      // A FeliCa ATR is shared by Suica, ID cards and Lite-S: confirm Lite-S by its
      // system code instead of assuming it (CARD-12). Not an ISO-A tag, so skip the
      // NTAG GET_VERSION / CC probes entirely.
      try {
        const r = await probeFelicaLiteS(io, uidBytes);
        if (r === 'lite-s') return { kind: 'FELICA_LITE_S', source: 'atr', version: null, unsure: null };
        if (r === 'other') return { kind: null, source: null, version: null, unsure: null };
        // 'refused': most likely another FeliCa product - retried, then unsupported.
        // 'unknown': no usable answer - retried, then a read error (R-MAIN-4).
        return { kind: null, source: null, version: null, unsure: r === 'refused' ? 'UNSUPPORTED_TAG' : 'READ_FAILED' };
      } catch (e) {
        if (isLinkLost(e)) throw e;
        return { kind: null, source: null, version: null, unsure: errorCodeOf(e, 'READ_FAILED') };
      }
    }

    let version: string | null = null;
    // T9 (2026-11-22 audit): GET_VERSION's command code 0x60 is MIFARE Classic's
    // AUTH (key A). A card whose ATR says MIFARE Classic gets no GET_VERSION, on any
    // raw driver: a half AUTH may halt it and spoil the FF 82 / FF 86 that follow.
    const mifareAtr = hint === 'MIFARE_CLASSIC_1K' || hint === 'MIFARE_CLASSIC_4K';
    if (io.rawCommands && !mifareAtr) {
      const v = await ntagGetVersionBytes(io);
      if (v) {
        const k = kindFromVersion(v);
        if (k) return { kind: k, source: 'version', version: bytesToHex(v), unsure: null };
        version = bytesToHex(v);
      }
    }
    let unsure: ErrorCode | null = null;
    let ccKind: TagKind | null = null;
    try {
      const cc = await io.readBinary(3, 4);
      ccKind = kindFromCc(cc.subarray(0, 4));
    } catch (e) {
      // The tag left: the whole identification / operation fails.
      if (isLinkLost(e)) throw e;
      // CC unreadable (e.g. a MIFARE sector 0 trailer, or a glitch) -> fall through
      unsure = errorCodeOf(e, 'READ_FAILED');
    }
    if (ccKind === 'NTAG213' && version === null) {
      // NTAG203 (2026-11-22): the same CC (E1 10 12 00) and ATR as an NTAG213, and no
      // GET_VERSION answer either (an NTAG213 that answered was named above). The read
      // from page 40 tells them apart (probeNtag203: an NTAG203 wraps to pages 0-1 there).
      // Before, every NTAG203 was an NTAG213: page 41 (its counter) read as CFG0 =
      // "AUTH0 = 0, all password-protected", pages 42-44 that do not exist 'denied'.
      // A probe that could not decide is retried (never a guess between the two).
      const k = known ?? (await probeNtag203(io, uidBytes));
      if (k === 'unknown') return { kind: null, source: null, version, unsure: 'READ_FAILED' };
      return { kind: k, source: 'cc', version, unsure: null };
    }
    if (ccKind) return { kind: ccKind, source: 'cc', version, unsure: null };
    if (hint === 'MIFARE_CLASSIC_1K' || hint === 'MIFARE_CLASSIC_4K') return { kind: hint, source: 'atr', version, unsure: null };
    // R-MAIN-4: an unreadable CC on what may be an NTAG (read-protected, or badly
    // placed) is reported with its reason, never as "unsupported". Only a tag known
    // NOT to be an NFC Forum Type 2 tag - its ATR names another family, or GET_VERSION
    // answered with another product - is "probably unsupported" (retried first).
    if (unsure && (atrSaysNotType2(atrBytes) || version !== null)) unsure = 'UNSUPPORTED_TAG';
    return { kind: null, source: null, version, unsure };
  }

  /** D16: one of our raw sessions on `reader` is running / just ended (see ReaderSlot.rawSessionEndedAt). */
  function markRawSession(reader: string): void {
    const slot = slots.get(reader);
    if (slot) slot.rawSessionEndedAt = Date.now();
  }

  /**
   * The connection of a read / write. `session` (wantsRawSession): ask for a raw
   * session. It is marked BEFORE connecting and again when the connect fails, not
   * only once it is open (2026-11-22 review N3 / PCSC N6): a session that the
   * backend started and then could not open (Switch Protocol found no tag, an
   * escape refused...) is ended and its tag reported back with a card-changed too,
   * and that check is ours as well (quiet; the AUTHLIM memory is kept - N2).
   */
  async function connectForOp(reader: string, session: boolean): Promise<CardConnection> {
    if (!session) return backendFor(reader).connect(reader);
    markRawSession(reader);
    try {
      const conn = await backendFor(reader).connect(reader, { rawSession: true });
      if (conn.rawSession) markRawSession(reader);
      return conn;
    } catch (e) {
      markRawSession(reader);
      throw e;
    }
  }

  /**
   * The ReaderIo for an operation on `reader`. A Sony PaSoRi 4.0 (by name, or any
   * reader with ReaderInfo.rawSession) leaves the tag IDLE after a refused page on
   * the storage transport (measured 2026-11-22): tell the ReaderIo so it reads 6A 82
   * as the refusal and never probes for presence after one.
   */
  function makeIo(conn: CardConnection, driver: ResolvedDriver, reader: string): ReaderIo {
    return new ReaderIo(conn, driver, { refusalIdlesTag: storageRefusalIdlesTag(reader) || readerInfo(reader)?.rawSession === true });
  }

  function cardInfoOf(reader: string, uid: string, atr: Uint8Array, id: Identified, io: ReaderIo, detectedAt: number): CardInfo {
    return {
      readerName: reader,
      uid,
      atr: bytesToHex(atr),
      kind: id.kind,
      kindSource: id.source,
      version: id.version,
      // The driver's own raw commands - not a raw session this operation opened
      // (D16: io.rawCommands is true inside one, but the next read without a
      // password is storage again; the renderer reads the session from rawSession).
      rawCommands: supportsRawCommands(io.driver),
      rawSession: rawSessionForTag(readerInfo(reader), atr),
      driver: io.driver,
      detectedAt,
    };
  }

  /**
   * The ATR of the tag on `reader` BEFORE connecting (D16: whether to open a raw
   * session is decided before the connection). The backend's last poll; else the
   * identified card's.
   */
  function knownAtr(reader: string): Uint8Array | null {
    const hex = readerInfo(reader)?.atr ?? slots.get(reader)?.card?.atr ?? null;
    if (!hex) return null;
    try {
      return hexToBytes(hex);
    } catch {
      return null;
    }
  }

  async function identifyReader(reader: string, slot: ReaderSlot): Promise<{ card: CardInfo; unsure: ErrorCode | null }> {
    const conn = await backendFor(reader).connect(reader);
    let idled = false;
    try {
      const io = makeIo(conn, resolveDriver(reader, driverMode), reader);
      const uidBytes = await io.getUid();
      const id = await identifyWith(io, conn.atr, uidBytes, manualKindFor(reader));
      idled = io.refusalIdled;
      return { card: cardInfoOf(reader, bytesToHex(uidBytes), conn.atr, id, io, slot.placedAt), unsure: id.kind ? null : id.unsure };
    } finally {
      await conn.disconnect();
      // NTAG203 (2026-11-22): the probe of a read-protected NTAG213 is refused, and on a
      // Sony PaSoRi 4.0 the tag stays IDLE until a connection opened at least ~50 ms
      // later wakes it (measured: reopenAfterRefusal). The automatic read follows this
      // identification at once - hold the mutex that long, so its connection finds the
      // tag awake.
      if (idled) await delay(init.reopenAfterRefusalMs ?? REOPEN_AFTER_REFUSAL_MS);
    }
  }

  function newSlot(now: number): ReaderSlot {
    return {
      state: 'detecting',
      card: null,
      error: null,
      placedAt: now,
      placement: 0,
      generation: 0,
      attempt: 0,
      timer: null,
      settling: false,
      slow: 0,
      removedGrace: false,
      confirmUid: null,
      pendingUid: null,
      changedAt: now,
    };
  }

  /**
   * The tag on `slot` turned out to be `uid`. If we knew (or half knew) another
   * tag there, a different tag was placed: new placement (ends removal waits,
   * counts as "detected" for waitForCard). Same UID: nothing happened.
   */
  function settleIdentity(slot: ReaderSlot, uid: string, changedAt: number): void {
    const ref = slot.confirmUid ?? slot.card?.uid ?? slot.pendingUid;
    if (ref !== null && ref !== uid) {
      slot.placement = nextPlacement();
      slot.placedAt = changedAt;
    }
    slot.confirmUid = null;
    slot.pendingUid = null;
  }

  function clearTimer(slot: ReaderSlot): void {
    if (slot.timer !== null) {
      clearTimeout(slot.timer);
      slot.timer = null;
    }
  }

  function settleDelay(reader: string): number {
    return reader === VIRTUAL_READER_NAME ? 0 : IDENTIFY_SETTLE_MS;
  }

  /** (Re)start identification of the tag on `reader`. `confirmUid` = quiet re-check. */
  function startDetection(reader: string, slot: ReaderSlot, delayMs: number, confirmUid: string | null, quiet = false): void {
    clearTimer(slot);
    slot.generation++;
    slot.attempt = 0;
    slot.slow = 0;
    slot.removedGrace = false;
    slot.confirmUid = confirmUid;
    if (confirmUid) slot.changedAt = Date.now();
    if (!isCandidate(reader)) {
      slot.state = 'idle';
      slot.card = null;
      slot.error = null;
      slot.confirmUid = null;
      slot.settling = false;
      return;
    }
    if (!confirmUid || !slot.card) {
      // Nothing to keep showing while checking.
      slot.state = 'detecting';
      slot.card = null;
      slot.error = null;
    }
    slot.settling = true;
    scheduleAttempt(reader, slot, delayMs, quiet && !!confirmUid && !!slot.card);
  }

  /** `quiet`: a slow background re-check (R-MAIN-7) - no 'identify' busy, no state flip. */
  function scheduleAttempt(reader: string, slot: ReaderSlot, delayMs: number, quiet: boolean): void {
    const gen = slot.generation;
    slot.timer = setTimeout(() => {
      slot.timer = null;
      void mutex
        .run(() => attemptIdentify(reader, slot, gen, quiet))
        .catch((e) => {
          deps.log(`identify "${reader}": unexpected ${e instanceof Error ? e.message : String(e)}`);
          // Never leave a reidentify() waiting on a round that died.
          if (slot.generation === gen && slot.timer === null) slot.settling = false;
        })
        .finally(() => push());
    }, delayMs);
  }

  /** The round of the current generation concluded with `state`. */
  function conclude(slot: ReaderSlot, state: ReaderSlot['state'], card: CardInfo | null, error: ErrorCode | null): void {
    slot.card = card ? { ...card, detectedAt: slot.placedAt } : null;
    slot.state = state;
    slot.error = error;
    slot.settling = false;
  }

  async function attemptIdentify(reader: string, slot: ReaderSlot, gen: number, quiet: boolean): Promise<void> {
    const current = () => !disposed && slots.get(reader) === slot && slot.generation === gen;
    if (!current()) return;
    if (!isCandidate(reader)) {
      slot.confirmUid = null;
      conclude(slot, 'idle', null, null);
      return;
    }
    if (!quiet) {
      opBusy = { op: 'identify', startedAt: Date.now() };
      push();
    }
    let result: { card: CardInfo; unsure: ErrorCode | null } | null = null;
    let error: ErrorCode | null = null;
    try {
      result = await identifyReader(reader, slot);
    } catch (e) {
      error = errorCodeOf(e, 'READ_FAILED');
      const detail = e instanceof OpError ? e.detail : e instanceof Error ? e.message : undefined;
      // I4: identification never involves keys / passwords; detail is a PC/SC rv name or a short diagnostic.
      deps.log(`identify "${reader}" attempt ${slot.attempt + 1}: ${error}${detail ? ` (${detail})` : ''}`);
    } finally {
      if (!quiet) opBusy = null;
    }
    if (!current()) return; // removed / replaced meanwhile

    slot.attempt++;
    const present = readerInfo(reader)?.cardPresent ?? false;
    if (result && (result.card.kind || result.unsure === null)) {
      // Identified, or a definitive answer (the tag answered: it is not a kind we
      // support, e.g. another FeliCa product).
      settleIdentity(slot, result.card.uid, slot.changedAt);
      conclude(slot, result.card.kind ? 'ready' : 'unsupported', result.card, result.card.kind ? null : 'UNSUPPORTED_TAG');
      return;
    }
    // Not concluded: the tag answered its UID but a probe failed (result.unsure),
    // or the connection itself failed (error).
    const code: ErrorCode = result?.unsure ?? error ?? 'READ_FAILED';
    const retryable = result !== null || !NOT_RETRYABLE.has(code);
    if (retryable && present && slot.attempt <= IDENTIFY_RETRY_MS.length) {
      if (slot.confirmUid && slot.state !== 'detecting') {
        // Could not confirm the tag quietly: stop showing the old one.
        slot.state = 'detecting';
        slot.card = null;
      }
      scheduleAttempt(reader, slot, IDENTIFY_RETRY_MS[slot.attempt - 1], false);
      return;
    }

    // The tag left while we talked to it, but the reader has not reported the
    // removal yet: give the next poll a chance before showing an error.
    if (code === 'CARD_REMOVED' && present && !quiet && !slot.removedGrace) {
      slot.removedGrace = true;
      scheduleAttempt(reader, slot, REMOVED_GRACE_MS, false);
      return;
    }

    // Out of retries (or nothing to retry). A UID we read decides whether it is
    // still the tag we knew; without one we cannot tell: keep the placement,
    // decide on the next UID read.
    if (result) {
      settleIdentity(slot, result.card.uid, slot.changedAt);
    } else {
      if (slot.confirmUid) slot.pendingUid = slot.confirmUid;
      slot.confirmUid = null;
    }
    if (code === 'UNSUPPORTED_TAG') {
      // Definitive (PC/SC refused the card), or "probably unsupported" that persisted.
      conclude(slot, 'unsupported', result?.card ?? null, 'UNSUPPORTED_TAG');
      return;
    }
    // R-MAIN-4: 'error' with the reason (protected / unreadable / not answering)
    // and - when the UID was read - the tag (kind null), never "unsupported".
    if (result && (slot.slow === 0 || slot.error !== code)) {
      deps.log(`identify "${reader}": the tag answered but its type could not be confirmed (${code})`);
    }
    conclude(slot, 'error', result?.card ?? null, code);
    // R-MAIN-7: a few slow, quiet re-checks while the tag stays on this reader.
    if (retryable && present && slot.slow < IDENTIFY_SLOW_RETRY_MS.length) {
      scheduleAttempt(reader, slot, IDENTIFY_SLOW_RETRY_MS[slot.slow++], true);
    }
  }

  /** What the reader / slot looked like when a read / write started (R-MAIN-5). */
  interface OpStart {
    slot: ReaderSlot | undefined;
    generation: number;
    /** removals of this reader (the AUTHLIM memory drops a result from a tag that left meanwhile). */
    epoch: number;
  }

  function opStart(reader: string): OpStart {
    const slot = slots.get(reader);
    return { slot, generation: slot?.generation ?? -1, epoch: removals.get(reader) ?? 0 };
  }

  /**
   * A read / write just talked to the tag on `reader`: make the slot say what is
   * really there (CARD-10). A different UID than the slot's card = the tag was
   * replaced without a presence change -> a new placement.
   *
   * R-MAIN-5: when something happened while the operation ran - the tag left or
   * was replaced, or a setting change (driver mode, manual kind) asked for a new
   * identification - that newer request decides the status: the operation's
   * card (identified with the old settings) must not cancel it.
   */
  function noteCard(reader: string, card: CardInfo, start: OpStart): void {
    const now = Date.now();
    let slot = slots.get(reader);
    if (slot !== start.slot) return; // removed / re-inserted meanwhile: its own detection reports it
    if (slot && slot.generation !== start.generation) return; // a newer identification is pending
    if (!slot) {
      slot = newSlot(now);
      slot.placement = nextPlacement();
      slots.set(reader, slot);
      bindManual(reader, slot);
    } else {
      settleIdentity(slot, card.uid, now);
    }
    clearTimer(slot);
    slot.generation++;
    slot.attempt = 0;
    slot.slow = 0;
    slot.removedGrace = false;
    conclude(slot, card.kind ? 'ready' : 'unsupported', card, card.kind ? null : 'UNSUPPORTED_TAG');
  }

  // --- backend events --------------------------------------------------------

  function onInserted(reader: string): void {
    const now = Date.now();
    let slot = slots.get(reader);
    if (!slot) {
      slot = newSlot(now);
      slots.set(reader, slot);
    }
    slot.placement = nextPlacement();
    slot.placedAt = now;
    slot.changedAt = now;
    slot.pendingUid = null;
    slot.card = null;
    bindManual(reader, slot);
    startDetection(reader, slot, settleDelay(reader), null);
  }

  function onRemoved(reader: string): void {
    // The tag left: the passwords it refused are forgotten (AUTHLIM memory, D16 review).
    forgetPasswords(reader);
    const slot = slots.get(reader);
    if (!slot) return;
    clearTimer(slot);
    slot.generation++;
    slots.delete(reader);
    // The tag a manual kind was set for has left: the override ends with it.
    if (manual && manual.reader === reader && manual.placement === slot.placement) manual = null;
  }

  function onChanged(reader: string): void {
    const slot = slots.get(reader);
    // D16: the card-changed the backend reports after one of our raw sessions (PCSC-1:
    // once per session, at most ~3.6 s after its End) - the tag was shown as placed all along.
    const afterOurSession = !!slot?.rawSessionEndedAt && Date.now() - slot.rawSessionEndedAt < RAW_SESSION_CHANGED_WINDOW_MS;
    // 2026-11-22 review N2: any other card-changed may be the tag lifted and placed
    // again faster than one poll (the backend saw its counter move, never EMPTY): a
    // re-placement for the AUTHLIM memory too, as the texts promise ("place the tag
    // again and it is sent again"). Our own session's is not - the answers its
    // PWD_AUTH got stay remembered.
    if (!afterOurSession) forgetPasswords(reader);
    if (!slot) {
      onInserted(reader);
      return;
    }
    const uid = slot.card?.uid ?? slot.pendingUid;
    if (uid && slot.state !== 'idle') {
      // D16: our own session's card-changed is checked quietly.
      startDetection(reader, slot, settleDelay(reader), uid, afterOurSession);
    } else {
      // No known tag to compare with: a new placement.
      onInserted(reader);
    }
  }

  /** Drop slots of readers that are gone; identify tags on readers that just became candidates. */
  function reconcile(): void {
    const present = new Set(allReaders().map((r) => r.name));
    for (const name of [...slots.keys()]) {
      if (!present.has(name)) onRemoved(name);
    }
    for (const name of [...refusedPasswords.keys()]) {
      if (!present.has(name)) forgetPasswords(name);
    }
    for (const [name, slot] of slots) {
      // The tag has been there a while: no settle delay.
      if (slot.state === 'idle' && isCandidate(name)) startDetection(name, slot, 0, null);
    }
  }

  function onBackendEvent(source: 'pcsc' | 'sim', e: BackendEvent): void {
    if (disposed) return;
    switch (e.type) {
      case 'service':
        if (source === 'pcsc') {
          pcscState = e.state;
          pcscMessage = e.message;
          pcscNoReaders = !!e.noReaders;
        }
        reconcile();
        break;
      case 'readers':
        reconcile();
        break;
      case 'card-inserted':
        onInserted(e.reader);
        break;
      case 'card-removed':
        onRemoved(e.reader);
        break;
      case 'card-changed':
        onChanged(e.reader);
        break;
    }
    push();
  }

  // --- waiters ---------------------------------------------------------------

  function waitForCard(signal: AbortSignal, opts?: { detectedAfter?: number }): Promise<CardInfo> {
    if (signal.aborted) return Promise.reject(new OpError('CANCELLED'));
    const detectedAfter = opts?.detectedAfter ?? 0;
    const s = snapshot();
    if (s.card && (s.cardState === 'ready' || s.cardState === 'unsupported') && s.card.detectedAt >= detectedAfter) {
      return Promise.resolve(s.card);
    }
    return new Promise<CardInfo>((resolve, reject) => {
      const w: CardWaiter = { resolve, reject, signal, onAbort: () => {}, detectedAfter };
      w.onAbort = () => {
        const i = cardWaiters.indexOf(w);
        if (i >= 0) cardWaiters.splice(i, 1);
        reject(new OpError('CANCELLED'));
      };
      cardWaiters.push(w);
      signal.addEventListener('abort', w.onAbort, { once: true });
    });
  }

  function waitForRemoval(signal: AbortSignal): Promise<void> {
    if (signal.aborted) return Promise.reject(new OpError('CANCELLED'));
    // "The current card" = the tag on the active reader, tracked by presence (not
    // by identification), so a failed identification cannot leave this hanging.
    const reader = activeReaderName();
    const slot = reader ? slots.get(reader) : undefined;
    if (!reader || !slot) return Promise.resolve();
    return new Promise<void>((resolve, reject) => {
      const w: RemovalWaiter = { resolve, reject, signal, onAbort: () => {}, reader, placement: slot.placement };
      w.onAbort = () => {
        const i = removalWaiters.indexOf(w);
        if (i >= 0) removalWaiters.splice(i, 1);
        reject(new OpError('CANCELLED'));
      };
      removalWaiters.push(w);
      signal.addEventListener('abort', w.onAbort, { once: true });
    });
  }

  function whenSettled(reader: string, slot: ReaderSlot): Promise<void> {
    if (slots.get(reader) !== slot || !slot.settling) return Promise.resolve();
    return new Promise<void>((resolve) => {
      const w: SettleWaiter = {
        reader,
        slot,
        resolve,
        timer: setTimeout(() => {
          const i = settleWaiters.indexOf(w);
          if (i >= 0) settleWaiters.splice(i, 1);
          resolve();
        }, SETTLE_TIMEOUT_MS),
      };
      settleWaiters.push(w);
    });
  }

  // --- NTAG passwords a tag refused (AUTHLIM) --------------------------------
  //
  // 2026-11-22 review D16-RAW-1 / INV-3 / F3: one click in the binary editor can be
  // several operations - read the target, write, read back - and each sent the same
  // PWD_AUTH. With a wrong password an NTAG with AUTHLIM = 1 (2 tries) was locked out
  // for good by ONE click (the "once per operation" rule of ntag.ts holds inside one
  // operation only). So the service remembers, for the tag on each reader, which
  // passwords that tag refused, and does not send one of them again: the protected
  // pages are then 'denied' (read) / refused (write) exactly as after a refusal.
  // Memory only, and never the password: an HMAC digest under a key made at start
  // (nothing is logged or put into an error - I4). Forgotten when the tag leaves the
  // reader (card-removed / the reader is gone), when it may have been placed again
  // (a card-changed that is not our own raw session's - review N2) and when the app
  // restarts; a password the tag accepted is taken off the list again.

  /** reader -> UID -> digests of the passwords that tag refused. */
  const refusedPasswords = new Map<string, Map<string, Set<string>>>();
  /** Bumped when the tag on a reader leaves: a result that arrives after that is dropped. */
  const removals = new Map<string, number>();
  const passwordKey = randomBytes(32);

  /** The digest of an NTAG password as PWD_AUTH sends it (4 bytes), or null (none / not sendable). */
  function passwordDigest(password: string | undefined): string | null {
    if (!password) return null;
    let bytes: Uint8Array;
    try {
      bytes = hexToBytes(password);
    } catch {
      return null;
    }
    return bytes.length === 4 ? createHmac('sha256', passwordKey).update(bytes).digest('hex') : null;
  }

  function passwordRefused(reader: string, uid: string, digest: string): boolean {
    return refusedPasswords.get(reader)?.get(uid.toUpperCase())?.has(digest) === true;
  }

  /**
   * Record what the tag `uid` answered to the password `digest`. `epoch` = removals
   * at the start of the operation: a tag that left meanwhile was forgotten, and so is
   * this result. 'ok' takes only THIS password off the list - the others it refused
   * are still wrong (a new PWD written by this app is handled by writeTag).
   */
  function notePassword(reader: string, epoch: number, uid: string, digest: string, result: 'ok' | 'rejected'): void {
    if ((removals.get(reader) ?? 0) !== epoch) return;
    const id = uid.toUpperCase();
    let byUid = refusedPasswords.get(reader);
    if (result === 'ok') {
      byUid?.get(id)?.delete(digest);
      return;
    }
    if (!byUid) refusedPasswords.set(reader, (byUid = new Map()));
    let set = byUid.get(id);
    if (!set) byUid.set(id, (set = new Set()));
    set.add(digest);
  }

  /** The tag on `reader` left: its refused passwords are forgotten. */
  function forgetPasswords(reader: string): void {
    removals.set(reader, (removals.get(reader) ?? 0) + 1);
    refusedPasswords.delete(reader);
  }

  // The record kept across processes (deps.refusedPasswords, 2026-11-22 CLI review):
  // the memory above is forgotten when the tag leaves and when the process ends, so a
  // command called in a loop - or the window after a command - sent the same wrong
  // password again. The file is looked at in addition to the memory, and written in
  // call order; one operation waits for its writes before it resolves (the next
  // command must see them). A failure to write it is logged without the password or
  // the UID (I4) and does not fail the operation (the memory still spares the tag in
  // this process).

  /** The file record of one operation (no-op without deps.refusedPasswords). */
  interface FileRecord {
    refused(uid: string, password: string): void;
    forget(uid: string): void;
    /** Resolves when every write asked for so far is done (never rejects). */
    done(): Promise<void>;
  }

  function fileRecord(op: 'read' | 'write', reader: string): FileRecord {
    const store = deps.refusedPasswords;
    let chain: Promise<void> = Promise.resolve();
    const then = (fn: (s: NonNullable<NfcServiceDeps['refusedPasswords']>) => Promise<void>): void => {
      if (!store) return;
      chain = chain
        .then(() => fn(store))
        .catch((e: unknown) => deps.log(`${op} "${reader}": the record of refused passwords could not be updated (${errorCodeOf(e, 'FILE_ERROR')})`));
    };
    return {
      refused: (uid, password) => then((s) => s.add(uid, password)),
      forget: (uid) => then((s) => s.forget(uid)),
      done: () => chain,
    };
  }

  /** The file says this tag refused this password before (false without a file / on its failure). */
  function fileRefused(reader: string, uid: string, password: string): boolean {
    const store = deps.refusedPasswords;
    if (!store) return false;
    try {
      return store.has(uid, password);
    } catch (e) {
      deps.log(`"${reader}": the record of refused passwords could not be read (${errorCodeOf(e, 'FILE_ERROR')})`);
      return false;
    }
  }

  /**
   * The NTAG password options of one operation on the tag `uid` (ntag.ts): a password
   * this tag refused before - in this process (memory) or in any (deps.refusedPasswords)
   * - is not sent (skipAuth - and the password is left out too, so nothing can send
   * it); the answer to one that is sent is recorded in both (onAuthResult - called by
   * ntag.ts only when a PWD_AUTH went out) and kept in `answer()` for the result
   * (TagImage.ntag.auth / WriteResult.ntagAuth).
   */
  function ntagAuthOptions(
    reader: string,
    epoch: number,
    uid: string,
    password: string | undefined,
    probePage: number | null,
    op: 'read' | 'write',
    file: FileRecord,
  ): { opts: NtagOpOptions; digest: string | null; skipped: boolean; answer: () => NtagAuthAnswer | null } {
    const digest = passwordDigest(password);
    const skipped = digest !== null && (passwordRefused(reader, uid, digest) || fileRefused(reader, uid, password!));
    if (skipped) deps.log(`${op} "${reader}": this tag refused that password before - not sent again (AUTHLIM)`);
    let answer: NtagAuthAnswer | null = null;
    const opts: NtagOpOptions = {
      password: skipped ? undefined : password,
      probePage,
      skipAuth: skipped,
      onAuthResult: (r) => {
        answer = r === 'ok' ? 'accepted' : 'rejected';
        if (digest === null) return;
        notePassword(reader, epoch, uid, digest, r);
        // The file is keyed by the UID, not the reader: a refusal stays true even when
        // the tag left meanwhile (no epoch check).
        if (r === 'ok') file.forget(uid);
        else file.refused(uid, password!);
      },
    };
    return { opts, digest, skipped, answer: () => answer };
  }

  /**
   * A write that reached the PWD page of the NTAG `uid` (D16-RAW-1): the tag's
   * password is - or, when the page failed (an ACK the reader could not confirm),
   * may be - the new one now. The password the write authenticated with is then
   * recorded as refused (it would only count a wrong try if sent again), and the new
   * one is taken off the list (it may be one this tag refused before).
   * The file (deps.refusedPasswords): the tag is forgotten and the old password
   * recorded - but not after a PWD page refused for want of the password
   * (ACCESS_DENIED / AUTH_FAILED: nothing was written; the same rule as
   * noteWritePassword in cli/protect.ts), which would wipe the tag's other records.
   */
  function notePasswordChange(
    reader: string,
    epoch: number,
    uid: string,
    req: WriteRequest,
    out: UnitWriteOutcome,
    oldDigest: string | null,
    file: FileRecord,
  ): void {
    if (!isNtag(req.kind)) return;
    const pwdPage = ntagPages(req.kind).pwd;
    const w = req.writes.find((x) => x.unit === pwdPage);
    if (!w) return;
    const tried = out.written.includes(pwdPage) || out.failed.some((f) => f.unit === pwdPage);
    if (!tried) return;
    const newPassword = bytesToHex(w.data).toUpperCase();
    const newDigest = passwordDigest(newPassword);
    if (newDigest !== null) notePassword(reader, epoch, uid, newDigest, 'ok');
    if (oldDigest !== null && oldDigest !== newDigest) notePassword(reader, epoch, uid, oldDigest, 'rejected');
    const reached = out.written.includes(pwdPage) || out.failed.some((f) => f.unit === pwdPage && f.error !== 'ACCESS_DENIED' && f.error !== 'AUTH_FAILED');
    if (!reached) return;
    file.forget(uid);
    if (oldDigest !== null && oldDigest !== newDigest && req.ntagPassword) file.refused(uid, req.ntagPassword);
  }

  // --- read / write ----------------------------------------------------------

  async function withOp<T>(op: 'read' | 'write', fn: () => Promise<T>): Promise<T> {
    opBusy = { op, startedAt: Date.now() };
    push();
    try {
      return await fn();
    } finally {
      opBusy = null;
      push();
    }
  }

  function keyIds(ids: string[] | undefined): string[] {
    if (ids !== undefined) return ids;
    // FLOW-2 / WRITE-3: no keys named -> every key in the store (the public
    // standard keys first, then the operator's own; I3).
    return typeof deps.allKeyIds === 'function' ? deps.allKeyIds() : [];
  }

  function validateWrites(req: WriteRequest): void {
    const unitCount = specFor(req.kind).unitCount;
    for (const w of req.writes) {
      // A unit outside the tag (2026-11-22 review D16-INV-6, there before D16): the
      // storage / ACR122 framing keeps only the low byte of the page / block, so unit
      // 256 of an NTAG went out as page 0 (FF D6 00 00 / WRITE 00) - past the UID check
      // below, which only sees the unit number (I1/I2).
      if (!Number.isInteger(w.unit) || w.unit < 0 || w.unit >= unitCount) throw new OpError('INVALID_INPUT', `unit ${w.unit} outside the tag`);
      // UID / manufacturer block: never writable, whatever is allowed (I1/I2). Its
      // own code, so the message never suggests a switch that would allow it (R-UX-11).
      if (isForbiddenUnit(req.kind, w.unit)) throw new OpError('FORBIDDEN_UNIT', `unit ${w.unit}`);
      if (isMifare(req.kind) && mifareIsTrailer(w.unit)) {
        if (w.data.length < 16 || parseAccessBits(w.data) === null) throw new OpError('INVALID_ACCESS_BITS', `block ${w.unit}`);
      }
      if (isProtectedUnit(req.kind, w.unit) && !req.allowProtected) throw new OpError('PROTECTED_UNIT', `unit ${w.unit}`);
    }
  }

  /** Shutting down: an operation that has not started yet is not started (nothing is sent). */
  function refuseIfDisposed(): void {
    if (disposed) throw new OpError('CANCELLED', 'shutting down');
  }

  /**
   * The "did the tag leave?" check for a whole-tag operation (R-MAIN-3). NTAG on a
   * storage reader: re-read the CC page, which the identification just read (raw
   * drivers: none - a refusal there is the tag's own NAK). A manually forced kind
   * proves nothing about what the tag answers, so FeliCa is not probed then;
   * MIFARE only ever re-opens a sector this tag opened in the same operation.
   */
  function presenceOptions(io: ReaderIo, id: Identified): { probePage: number | null; checkPresence: boolean } {
    return {
      probePage: !io.rawCommands && id.source === 'cc' ? 3 : null,
      checkPresence: id.source !== 'manual',
    };
  }

  /**
   * R-MAIN-3 on a Sony PaSoRi 4.0 (2026-11-22 review F5 / B-4 / N4). A refusal over
   * its storage transport (6A 82) leaves the tag IDLE and every later FF B0 / FF D6
   * on that connection answers 6A 82 as well, so the in-operation presence probe is
   * off there (ntagGuard) - and a tag lifted mid-read / mid-write would come back as
   * "password-protected" pages (what a 4.0 answers for a tag that left is not
   * measured). So after such a refusal a NEW connection (it activates the tag again)
   * reads the UID and `probePage` (the CC page the identification read; null = the
   * UID only): the same tag answers = the refusals were the tag's own. Returns that
   * connection (open) and its ReaderIo. Throws OpError CARD_REMOVED when no tag /
   * another tag answers; a connect that fails for another reason (another app holds
   * the reader...) is thrown as it is. `first` is closed first (one connection at a time).
   */
  async function reopenAfterRefusal(
    first: CardConnection,
    reader: string,
    driver: ResolvedDriver,
    uid: string,
    probePage: number | null,
  ): Promise<{ conn: CardConnection; io: ReaderIo }> {
    await first.disconnect();
    // Measured 2026-11-22 (PaSoRi 4.0, NTAG213 with PROT = 1): a connection opened
    // right after the refused one (SCardConnect back in ~1 ms) still finds the tag
    // IDLE - FF B0 of an open page answers 6A 82. With >= 50 ms between them the
    // connect takes ~110-160 ms (the reader activates the tag again) and the tag
    // answers. So wait REOPEN_AFTER_REFUSAL_MS first, and give a refused check one
    // more try on a fresh connection before calling the tag gone.
    for (let attempt = 0; ; attempt++) {
      const wait = init.reopenAfterRefusalMs ?? REOPEN_AFTER_REFUSAL_MS;
      if (wait > 0) await new Promise((r) => setTimeout(r, wait));
      let c: CardConnection;
      try {
        c = await backendFor(reader).connect(reader);
      } catch (e) {
        if (!isLinkLost(e)) throw e;
        throw new OpError('CARD_REMOVED', 'the tag is gone after a refused page');
      }
      const io = makeIo(c, driver, reader);
      let answered = false;
      let other = false;
      try {
        const again = bytesToHex(await io.getUid());
        other = again !== uid.toUpperCase();
        if (!other) {
          if (probePage === null) answered = true;
          else {
            const { data, sw } = await io.readBinarySw(probePage, 16);
            answered = isSuccessSw(sw) && data.length >= 4;
          }
        }
      } catch {
        answered = false; // no answer
      }
      if (answered) return { conn: c, io };
      await c.disconnect();
      if (other || attempt >= 1) {
        throw new OpError('CARD_REMOVED', 'the tag did not answer after a refused page'); // or another tag did
      }
    }
  }

  /**
   * F5 for a read (see reopenAfterRefusal): the whole read fails with CARD_REMOVED
   * when the tag is not confirmed (CARD-4: a half-read image is never a success).
   * Review B-5: a 6A 82 may also be a tag that did not answer for a moment (the edge
   * of the field) - the tag is IDLE after it all the same, so every later group of
   * the read came back 'denied' too. NTAG protection runs from AUTH0 to the end, so
   * a real one refuses its first group on the new connection as well: the first
   * 'denied' group is read again there, and when it answers, so are the 'denied'
   * groups after it (until one is refused - that is where the protection starts).
   */
  async function confirmTagAfterRefusal(
    first: CardConnection,
    reader: string,
    driver: ResolvedDriver,
    uid: string,
    probePage: number,
    image: { data: Uint8Array; unitStatus: UnitStatus[] },
  ): Promise<void> {
    const again = await reopenAfterRefusal(first, reader, driver, uid, probePage);
    try {
      const fixed = await rereadDeniedGroups(again.io, image);
      if (fixed > 0) deps.log(`read "${reader}": a refused page answered over a new connection - ${fixed} pages read again (not protected)`);
    } catch (e) {
      if (isLinkLost(e)) throw new OpError('CARD_REMOVED', 'the tag left while a refused page was read again');
      // anything else: the refusals stand
    } finally {
      await again.conn.disconnect();
    }
  }

  /**
   * B-5: read the 'denied' groups of 4 pages of an NTAG image again over `io` (a new
   * connection), from the first one on, and put what answers into the image. Stops
   * at the first group refused again, and at a group that runs past AUTH0 (its last
   * pages come back as the pages from page 0 - measured 2026-11-22: READ 0D with
   * AUTH0 = 0x10 gave pages 13-15 + page 0; those pages stay 'denied'). A first
   * 'denied' page inside a group means the read itself found AUTH0 there: nothing to
   * do. Returns the number of pages put in.
   */
  async function rereadDeniedGroups(io: ReaderIo, image: { data: Uint8Array; unitStatus: UnitStatus[] }): Promise<number> {
    const pages = image.unitStatus.length;
    const first = image.unitStatus.indexOf('denied');
    if (first < 0 || first % 4 !== 0) return 0;
    let fixed = 0;
    for (let page = first; page < pages; page += 4) {
      const count = Math.min(4, pages - page);
      if (!image.unitStatus.slice(page, page + count).every((s) => s === 'denied')) continue;
      const { data, sw } = await io.readBinarySw(page, 16);
      if (!isSuccessSw(sw) || data.length < count * 4) break; // refused again: protected from here on
      const wrapped = ntagWrappedTail(data, count, image);
      for (let q = 0; q < count - wrapped; q++) {
        image.data.set(data.subarray(q * 4, q * 4 + 4), (page + q) * 4);
        image.unitStatus[page + q] = 'ok';
        fixed++;
      }
      if (wrapped > 0) break;
    }
    return fixed;
  }

  function readTag(opts: ReadOptions): Promise<TagImage> {
    return mutex.run(async () => {
      refuseIfDisposed();
      const reader = requireActiveReader();
      const start = opStart(reader);
      const driver = resolveDriver(reader, driverMode);
      // D16: a password / the details on a raw-session reader -> this read only. Never
      // for a tag identified as an NTAG203 (no password, no GET_VERSION / signature).
      const session = wantsRawSession(driver, readerInfo(reader), knownAtr(reader), {
        ntagPassword: opts.ntagPassword,
        details: opts.details,
        kind: readyKindOf(reader),
      });
      return withOp('read', async () => {
        let conn = await connectForOp(reader, session);
        try {
          // A raw-session connection gives this ReaderIo the raw commands (conn.rawSession).
          let io = makeIo(conn, driver, reader);
          const uidBytes = await io.getUid();
          const uid = bytesToHex(uidBytes);
          const id = await identifyWith(io, conn.atr, uidBytes, manualKindFor(reader), knownType2Of(reader, uid));
          const card = cardInfoOf(reader, uid, conn.atr, id, io, Date.now());
          const kind = id.kind;
          if (!kind) {
            // R-MAIN-4: a probe failed -> say why (protected / unreadable), the
            // same way the identification does; "unsupported" only for an answer
            // that says so (definitive, or "probably" - not marked on the status).
            if (id.unsure && id.unsure !== 'UNSUPPORTED_TAG') throw new OpError(id.unsure, 'could not identify the tag');
            if (id.unsure === null) noteCard(reader, card, start);
            throw new OpError('UNSUPPORTED_TAG');
          }
          // NTAG203 / NTAG213 probe refused on a Sony PaSoRi 4.0 (a read-protected NTAG213):
          // the tag is IDLE on this connection - go on over a new one (same UID + CC checked).
          if (io.refusalIdled) ({ conn, io } = await reopenAfterRefusal(conn, reader, driver, uid, 3));
          const presence = presenceOptions(io, id);
          let image: TagImage;
          if (isType2(kind)) {
            if (opts.ntagPassword && isNtag203(kind)) {
              // NTAG203: no password at all - refused before anything is sent with it.
              noteCard(reader, card, start);
              throw ntag203PasswordRefusal();
            }
            if (opts.ntagPassword && !io.rawCommands) {
              // D11 / R-UX-1: never skip the password silently on a storage reader
              // (D16: one with no raw session either, or whose session gave none).
              noteCard(reader, card, start);
              throw new OpError('READER_NO_AUTH', `driver ${io.driver}`);
            }
            // D16-RAW-5: the PWD page of THIS model (a WRITE there forgets the session's PWD_AUTH).
            io.setNtagKind(kind);
            // AUTHLIM: a password this tag refused before is not sent again (D16 review),
            // in this process or in any (deps.refusedPasswords - CLI review).
            const file = fileRecord('read', reader);
            const auth = ntagAuthOptions(reader, start.epoch, uid, opts.ntagPassword, presence.probePage, 'read', file);
            let r: Awaited<ReturnType<typeof readNtag>>;
            try {
              r = await readNtag(io, kind, auth.opts);
              // Sony PaSoRi 4.0 (storage): a refusal idled the tag - is it still there, and
              // was it the tag's own refusal? (F5 / B-5: the image is corrected in place)
              if (io.refusalIdled && presence.probePage !== null) await confirmTagAfterRefusal(conn, reader, driver, uid, presence.probePage, r);
            } finally {
              // the answer is on file before the read resolves - also when it then failed
              await file.done();
            }
            // CLI review: the tag's own answer to the password, so a caller never has to guess it.
            const extras = opts.ntagPassword ? { ...r.extras, auth: auth.answer() } : r.extras;
            image = { kind, uid, data: r.data, unitStatus: r.unitStatus, readAt: Date.now() };
            // NTAG21x only: an NTAG203 has no model / counter / signature to show.
            if (isNtag(kind)) image.ntag = extras;
          } else if (isFelica(kind)) {
            const r = await readFelica(io, kind, uidBytes, { checkPresence: presence.checkPresence });
            image = { kind, uid, data: r.data, unitStatus: r.unitStatus, readAt: Date.now(), felica: r.info };
          } else {
            const keys = deps.resolveKeys(keyIds(opts.mifareKeyIds));
            const r = await readMifare(io, kind, keys);
            image = { kind, uid, data: r.data, unitStatus: r.unitStatus, readAt: Date.now(), mifare: { sectors: r.sectors } };
          }
          // What was just read is what is on the reader (CARD-10).
          noteCard(reader, card, start);
          return image;
        } finally {
          await conn.disconnect();
          if (conn.rawSession) markRawSession(reader);
        }
      });
    });
  }

  /**
   * NTAG PWD / PACK always read back as 00 (NTAG21x datasheet): nothing to compare (R-WRITE-2).
   * NTAG203 page 41 (the one-way counter): the first WRITE sets the value, every later one
   * ADDS what it carries (NTAG203 data sheet, not measured) - what reads back is not what was
   * written, so it is not compared either.
   */
  function unverifiable(kind: TagKind, unit: number): boolean {
    if (isNtag203(kind)) return unit === type2Layout(kind).counterPage;
    if (!isNtag(kind)) return false;
    const p = ntagPages(kind);
    return unit === p.pwd || unit === p.pack;
  }

  function writeTag(req: WriteRequest): Promise<WriteResult> {
    return mutex.run(async () => {
      refuseIfDisposed();
      // Refuse an invalid request before touching the tag.
      validateWrites(req);
      // NTAG203: no password at all - refused before any APDU (nothing is sent with it).
      if (req.ntagPassword && isNtag203(req.kind)) throw ntag203PasswordRefusal();
      const reader = requireActiveReader();
      const driver = resolveDriver(reader, driverMode);
      const info = readerInfo(reader);
      const needsAuth = !!req.ntagPassword && isNtag(req.kind);
      if (needsAuth && !supportsRawCommands(driver) && info?.rawSession !== true) {
        // D11 / R-UX-1: a storage reader with no raw session (D16) cannot
        // authenticate - refuse before any APDU.
        throw new OpError('READER_NO_AUTH', `driver ${driver}`);
      }
      // D16: an NTAG password on a raw-session reader -> this write only. Not for
      // a write without a password (the issue run's ordinary writes included).
      const session = wantsRawSession(driver, info, knownAtr(reader), { ntagPassword: req.ntagPassword, kind: req.kind });
      const start = opStart(reader);
      return withOp('write', async () => {
        let conn = await connectForOp(reader, session);
        // Sony PaSoRi 4.0 (storage): after a refused page, the presence check and the
        // read-back go over a new connection.
        let verifyConn: CardConnection | null = null;
        try {
          let io = makeIo(conn, driver, reader);
          if (needsAuth && !io.rawCommands) {
            // No raw commands after all (no raw session for this tag: not an NFC
            // Forum Type 2 ATR, or the backend gave a shared connection): never
            // skip the password silently, and send nothing.
            throw new OpError('READER_NO_AUTH', `driver ${driver}`);
          }
          const uidBytes = await io.getUid();
          const uid = bytesToHex(uidBytes);
          // WRITE-8: the kind decides which pages are config / password / lock -
          // never lay out one model's data on another model.
          const id = await identifyWith(io, conn.atr, uidBytes, manualKindFor(reader), knownType2Of(reader, uid));
          if (id.kind) noteCard(reader, cardInfoOf(reader, uid, conn.atr, id, io, Date.now()), start);
          if (req.expectedUid && uid !== req.expectedUid.toUpperCase()) throw new OpError('UID_MISMATCH');
          if (id.kind !== req.kind) {
            if (!id.kind && id.unsure) throw new OpError(id.unsure, 'could not identify the tag');
            throw new OpError('KIND_MISMATCH', `tag ${id.kind ?? 'unknown'}, data ${req.kind}`);
          }
          // NTAG203 / NTAG213 probe refused on a Sony PaSoRi 4.0 (a read-protected NTAG213):
          // the tag is IDLE on this connection and would refuse every page - write over a
          // new one (same UID + CC checked; nothing was written yet, so a failure here
          // rejects the write like any failure before the first unit).
          if (io.refusalIdled) ({ conn, io } = await reopenAfterRefusal(conn, reader, driver, uid, 3));

          const presence = presenceOptions(io, id);
          let out: UnitWriteOutcome;
          /** CLI review: the tag's answer to the password of this write (only with one). */
          let ntagAuth: NtagAuthAnswer | null | undefined;
          if (isType2(req.kind)) {
            // D16-RAW-5: the PWD page of THIS model (a WRITE there forgets the session's PWD_AUTH).
            io.setNtagKind(req.kind);
            // AUTHLIM: a password this tag refused before is not sent again (D16 review),
            // in this process or in any (deps.refusedPasswords - CLI review).
            const file = fileRecord('write', reader);
            const auth = ntagAuthOptions(reader, start.epoch, uid, req.ntagPassword, presence.probePage, 'write', file);
            try {
              out = await writeNtagPages(io, req.writes, auth.opts);
              notePasswordChange(reader, start.epoch, uid, req, out, auth.digest, file);
            } finally {
              // on file before the write resolves (the next command must see it)
              await file.done();
            }
            if (req.ntagPassword) ntagAuth = auth.answer();
          } else if (isFelica(req.kind)) {
            out = await writeFelica(io, req.kind, uidBytes, req.writes, { checkPresence: presence.checkPresence });
          } else {
            out = await writeMifare(io, req.writes, deps.resolveKeys(keyIds(req.mifareKeyIds)));
          }

          let aborted = out.aborted;
          let failed = out.failed;
          let verified: boolean | null = req.verify ? aborted === null : null;
          const mismatched: number[] = [];
          let vio = io;
          /** The read-back cannot run (no connection to read it over): not verified. */
          let noReadBack = false;
          if (io.refusalIdled && aborted === null) {
            // Sony PaSoRi 4.0 (storage, measured 2026-11-22): a refused page left the tag
            // IDLE, so nothing on this connection answers now - and a tag lifted mid-write
            // would look like "protected" pages (2026-11-22 review B-4). Whatever was
            // written and whether or not a verify was asked for: a new connection (it
            // activates the tag again) checks that the same tag answers (UID + the CC page;
            // review N4: the read-back below goes over it, so it never compares another
            // tag's pages), as the read does (F5).
            try {
              const again = await reopenAfterRefusal(conn, reader, driver, uid, presence.probePage);
              verifyConn = again.conn;
              vio = again.io;
            } catch (e) {
              // Pages may be written already: whatever failed here, the result says so and
              // the call resolves (contract §3.1 - writeTag rejects only before the first
              // unit is sent; 2026-11-22 review F4: a READER_IN_USE / READ_FAILED here was
              // thrown, the issue run then took the tag for an untouched one).
              noReadBack = true;
              if (req.verify) verified = false;
              if (isLinkLost(e)) {
                // Not the tag's own refusals after all: what became of the refused pages is
                // unknown (like a page cut mid-write), and the write stopped there.
                aborted = e.code;
                failed = failed.map((f) => (f.error === 'ACCESS_DENIED' ? { unit: f.unit, error: e.code } : f));
                deps.log(`write "${reader}": the tag did not answer after a refused page (${e.code})`);
              } else {
                deps.log(`write "${reader}": could not reconnect after a refused page (${errorCodeOf(e, 'READ_FAILED')}); not verified`);
              }
            }
          }
          if (req.verify) {
            const keys = isMifare(req.kind) ? deps.resolveKeys(keyIds(req.mifareKeyIds)) : [];
            for (const w of aborted === null && !noReadBack ? req.writes : []) {
              if (!out.written.includes(w.unit)) continue;
              if (unverifiable(req.kind, w.unit)) continue;
              try {
                const back = isType2(req.kind)
                  ? await readNtagPage(vio, w.unit)
                  : isFelica(req.kind)
                    ? await readFelicaBlock(vio, req.kind, uidBytes, w.unit)
                    : await readMifareBlock(vio, w.unit, keys);
                if (back === null) {
                  // unreadable (e.g. a write-only / protected FeliCa block) - skip verify
                  continue;
                }
                // A MIFARE sector trailer never reads its Key A back (and may hide
                // Key B): compare against what the card can actually return, so a
                // correct trailer write is not reported as a mismatch (I4: keys are
                // not read back / exposed anyway).
                const expected = isMifare(req.kind) && mifareIsTrailer(w.unit) ? mifareTrailerReadbackMask(w.data) : w.data;
                if (!bytesEqual(back, expected)) {
                  mismatched.push(w.unit);
                  verified = false;
                }
              } catch (e) {
                if (isLinkLost(e)) {
                  // Left during the read-back: everything was written, but it is
                  // not confirmed (ISSUE-2 tells this apart from a failed write).
                  aborted = e.code;
                  verified = false;
                  break;
                }
                mismatched.push(w.unit);
                verified = false;
              }
            }
          }
          const result: WriteResult = { uid, written: out.written, failed, verified, mismatched, aborted, notAttempted: out.notAttempted };
          if (ntagAuth !== undefined) result.ntagAuth = ntagAuth;
          return result;
        } catch (e) {
          // A transport failure before / while writing is a write failure for the operator.
          if (e instanceof OpError && e.code === 'READ_FAILED') throw new OpError('WRITE_FAILED', e.detail);
          throw e;
        } finally {
          await conn.disconnect();
          if (conn.rawSession) markRawSession(reader);
          if (verifyConn) await verifyConn.disconnect();
        }
      });
    });
  }

  function transmitApdu(apdu: Uint8Array): Promise<Uint8Array> {
    if (!deps.isAdvancedMode()) return Promise.reject(new OpError('ADVANCED_REQUIRED', 'raw APDUs'));
    return mutex.run(async () => {
      refuseIfDisposed();
      const reader = requireActiveReader();
      // D16: never freeze a raw-session reader with a session frame on a shared connection.
      const refusal = sessionFrameRefusal(reader, readerInfo(reader), apdu);
      if (refusal) throw new OpError('INVALID_INPUT', refusal);
      const conn = await backendFor(reader).connect(reader);
      try {
        return await conn.transmit(apdu);
      } finally {
        await conn.disconnect();
      }
    });
  }

  // --- control ---------------------------------------------------------------

  /** Identify again the tags on candidate readers that ended in error / unsupported. */
  function retryFailed(): void {
    for (const [name, slot] of slots) {
      if ((slot.state === 'error' || slot.state === 'unsupported') && isCandidate(name)) {
        startDetection(name, slot, 0, slot.card?.uid ?? null);
      }
    }
  }

  /** Identify again (quietly) every identified tag, e.g. after the driver / kind setting changed. */
  function reidentifyAll(): void {
    for (const [name, slot] of slots) {
      if (slot.state === 'idle') continue;
      startDetection(name, slot, 0, slot.card?.uid ?? null);
    }
  }

  async function refreshReaders(): Promise<void> {
    await pcsc.refresh();
    await sim.refresh();
    // "Detect readers again" must also un-stick a tag whose identification failed (CARD-3).
    retryFailed();
    push();
  }

  async function forgetRefusedPasswords(uid: string): Promise<void> {
    const id = uid.toUpperCase();
    for (const byUid of refusedPasswords.values()) byUid.delete(id);
    await deps.refusedPasswords?.forget(id);
  }

  async function reidentify(): Promise<void> {
    await pcsc.refresh();
    const reader = requireActiveReader();
    let slot = slots.get(reader);
    if (!slot) {
      if (!readerInfo(reader)?.cardPresent) throw new OpError('NO_CARD');
      onInserted(reader);
      slot = slots.get(reader);
      if (!slot) return;
    }
    startDetection(reader, slot, 0, slot.card?.uid ?? null);
    push();
    await whenSettled(reader, slot);
  }

  async function selectReader(name: string | null): Promise<void> {
    selectedReader = name;
    // The newly selected reader may hold a tag nobody identified yet.
    reconcile();
    push();
  }

  async function setDriverMode(mode: ReaderDriverMode): Promise<void> {
    if (mode === driverMode) return;
    driverMode = mode;
    reidentifyAll(); // rawCommands / driver / kind may change
    push();
  }

  async function setManualKind(kind: TagKind | null): Promise<void> {
    const before = manual;
    const reader = activeReaderName();
    const slot = reader ? slots.get(reader) : undefined;
    manual = kind ? { kind, reader: slot ? reader : null, placement: slot ? slot.placement : null } : null;
    // Re-identify the tag the override was / is about (quietly: same tag, same placement).
    const affected = new Set<string>();
    if (slot && reader) affected.add(reader);
    if (before?.reader) affected.add(before.reader);
    for (const name of affected) {
      const s = slots.get(name);
      if (s && s.state !== 'idle') startDetection(name, s, 0, s.card?.uid ?? null);
    }
    push();
  }

  async function setSimulator(opts: { enabled: boolean; kind?: TagKind }): Promise<void> {
    sim.setEnabled(opts.enabled, opts.kind);
    reconcile();
    push();
  }

  async function simulatorTap(present: boolean): Promise<void> {
    sim.tap(present);
    push();
  }

  async function simulatorNewTag(kind: TagKind): Promise<void> {
    sim.newTag(kind);
    push();
  }

  function setBusy(op: 'issue' | null): void {
    issueBusy = op ? { op, startedAt: Date.now() } : null;
    push();
  }

  async function dispose(): Promise<void> {
    disposed = true; // queued identifications / operations not started yet now return at once
    for (const slot of slots.values()) clearTimer(slot);
    for (const w of settleWaiters.splice(0)) {
      clearTimeout(w.timer);
      w.resolve();
    }
    // R-MAIN-2: let the read / write in progress finish before the readers are
    // closed (closing the window mid-write must not leave a half-written tag).
    const cap: { timer?: ReturnType<typeof setTimeout> } = {};
    await Promise.race([
      mutex.run(async () => {}),
      new Promise<void>((resolve) => {
        cap.timer = setTimeout(() => {
          deps.log(`dispose: the operation in progress did not finish within ${DISPOSE_WAIT_MS} ms; closing the readers anyway`);
          resolve();
        }, DISPOSE_WAIT_MS);
      }),
    ]);
    clearTimeout(cap.timer);
    await pcsc.stop();
    await sim.stop();
    statusListeners.clear();
  }

  // Start both backends. Their start() sets the listener synchronously before the
  // first await, so events emitted by later control calls are not missed.
  void pcsc.start((e) => onBackendEvent('pcsc', e));
  void sim.start((e) => onBackendEvent('sim', e));

  return {
    getStatus: snapshot,
    onStatus(cb) {
      statusListeners.add(cb);
      return () => statusListeners.delete(cb);
    },
    refreshReaders,
    reidentify,
    forgetRefusedPasswords,
    selectReader,
    setDriverMode,
    setManualKind,
    setSimulator,
    simulatorTap,
    simulatorNewTag,
    readTag,
    writeTag,
    transmitApdu,
    waitForCard,
    waitForRemoval,
    setBusy,
    dispose,
  };
}
