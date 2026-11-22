// D16 (2026-11-22): raw sessions on the PC/SC escape channel (Sony PaSoRi 4.0).
//
// Two layers, like tests/pcsc.test.ts + tests/pcsc-backend.test.ts:
//  1. The pure helpers in src/main/nfc/pcsc/pure.ts, fed with the byte strings
//     measured on the real PaSoRi 4.0 + NTAG213 (design D16 §1).
//  2. The backend state machine (src/main/nfc/pcsc/index.ts) over a fake Winscard
//     that behaves like the measured reader: during a session Windows reports the
//     reader EMPTY, after End it reports the tag again ~0.4 s later. koffi /
//     winscard.dll never load and no APDU reaches hardware. The native bindings
//     themselves (winscard.ts connectDirect / control) are verified on real
//     hardware by the integrator.

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BackendEvent, CardConnection, ReaderBackend } from '../src/main/nfc/backend';
import type { Handle, ReaderState, Winscard } from '../src/main/nfc/pcsc/winscard';
import { bytesToHex, hexToBytes } from '../src/shared/hex';
import { VIRTUAL_READER_NAME } from '../src/shared/reader';
import {
  c0Status,
  isEscapeUnsupportedRv,
  isRawRecoveryRetryRv,
  isRawSettleTransientRv,
  rawFrameOk,
  rawSessionFrameKind,
  rawSessionMaskDecision,
  noteRawReturnPresence,
  RAW_RETURN_STABLE_MS,
  type RawSessionPhase,
  readerInfoFrom,
  readerListEqual,
  scardCtlCode,
  statusWord,
  supportsRawSession,
  RAW_SESSION_END,
  RAW_SESSION_RETURN_MS,
  RAW_SESSION_START,
  RAW_SWITCH_A_LAYER3,
  SCARD_CTL_ESCAPE,
  SCARD_E_INVALID_HANDLE,
  SCARD_E_INVALID_PARAMETER,
  SCARD_E_NO_SERVICE,
  SCARD_E_NO_SMARTCARD,
  SCARD_E_NOT_TRANSACTED,
  SCARD_E_SHARING_VIOLATION,
  SCARD_E_UNSUPPORTED_FEATURE,
  SCARD_F_INTERNAL_ERROR,
  SCARD_S_SUCCESS,
  WIN32_ERROR_INVALID_FUNCTION,
  SCARD_STATE_CHANGED,
  SCARD_STATE_EMPTY,
  SCARD_STATE_INUSE,
  SCARD_STATE_PRESENT,
  SCARD_W_REMOVED_CARD,
  SCARD_W_RESET_CARD,
} from '../src/main/nfc/pcsc/pure';

const PASORI4 = 'SONY FeliCa Port/PaSoRi 4.0 0';
const PASORI3 = 'Sony FeliCa Port/PaSoRi 3.0 0';
const TOKEN = 'FS USB Token 0';
const ACR122 = 'ACS ACR122U PICC Interface 0';
// PC/SC part 3 storage ATR of an NFC Forum Type 2 tag (what the PaSoRi reports for an NTAG).
const TYPE2_ATR = hexToBytes('3B8F8001804F0CA0000003060300030000000068');
// Same header, another card name: what a different tag type would report.
const OTHER_ATR = hexToBytes('3B8F8001804F0CA0000003060300010000000000');

const h = (s: string): Uint8Array => hexToBytes(s.replace(/\s+/g, ''));

// Measured responses (design D16 §1, PaSoRi 4.0 + NTAG213, 2026-11-22).
const RESP_START = h('C0 03 00 90 00 90 00');
const RESP_SWITCH = h('C0 03 00 90 00 8F 01 00 90 00');
const RESP_GET_VERSION = h('C0 03 00 90 00 92 01 00 96 02 00 00 97 08 00 04 04 02 01 00 0F 03 90 00');
const RESP_NO_ANSWER = h('C0 03 01 64 01 90 00'); // wrong PWD_AUTH / tag IDLE
const RESP_ACK_OR_NAK = h('C0 03 01 63 00 90 00'); // WRITE ACK and NAK look the same
const RESP_TIMER_NAK = h('C0 03 02 63 00 90 00'); // with the 5F 46 timer DO in front
const RESP_CRC_OFF_REFUSED = h('C0 03 01 6A 80 90 00');
const RESP_NO_SESSION = h('C0 03 01 63 01 90 00');
// Fix2 N3: End sent over DIRECT to a PaSoRi 4.0 with NO session open (measured by the
// integrator 2026-11-22): the same answer as in a session - harmless, and "gone through".
const RESP_END_NO_SESSION = h('C0 03 00 90 00 90 00');
const RESP_STORAGE_IN_SESSION = h('69 85'); // FF CA / FF B0 inside a session
const READ00 = h('FF C2 00 01 03 95 02 30 00');
const RESP_READ00 = h('C0 03 00 90 00 92 01 00 96 02 00 00 97 10 04 11 22 B9 33 44 55 66 44 48 00 00 E1 10 12 00 90 00');

// ---------------------------------------------------------------------------
// 1. Pure helpers
// ---------------------------------------------------------------------------

describe('scardCtlCode (D16)', () => {
  it('SCARD_CTL_CODE(3500) is 0x3136B0 on Windows (the measured value) and 0x42000DAC on pcsc-lite', () => {
    expect(scardCtlCode(SCARD_CTL_ESCAPE, 'win32')).toBe(0x3136b0);
    expect(scardCtlCode(3500, 'linux')).toBe(0x42000dac);
    expect(scardCtlCode(3500, 'darwin')).toBe(0x42000dac);
    expect(scardCtlCode(1, 'win32')).toBe(0x310004);
  });
});

describe('supportsRawSession (D16, I6)', () => {
  it('is true for a PaSoRi 4.0 (RC-S300) on Windows only', () => {
    expect(supportsRawSession(PASORI4, 'win32')).toBe(true);
    expect(supportsRawSession('SONY FeliCa Port/PaSoRi 4.0 1', 'win32')).toBe(true);
    expect(supportsRawSession('Sony RC-S300/P 0', 'win32')).toBe(true);
    expect(supportsRawSession(PASORI4, 'linux')).toBe(false);
    expect(supportsRawSession(PASORI4, 'darwin')).toBe(false);
  });

  it('is false for a PaSoRi 3.0, other NFC readers, tokens, YubiKeys and the virtual reader', () => {
    for (const name of [
      PASORI3,
      'Sony FeliCa Port/PaSoRi 3.0 RC-S380 0',
      ACR122,
      TOKEN,
      'Yubico YubiKey OTP+FIDO+CCID 0',
      VIRTUAL_READER_NAME,
      // the name must also look like an NFC reader (never an SCardControl to a token)
      'PaSoRi 4.0 token',
    ]) {
      expect(supportsRawSession(name, 'win32'), name).toBe(false);
    }
  });
});

describe('readerInfoFrom / readerListEqual: rawSession (D16)', () => {
  it('flags the PaSoRi 4.0 with or without a tag, and leaves every other reader as before', () => {
    expect(readerInfoFrom(PASORI4, SCARD_STATE_EMPTY, null, 'win32').rawSession).toBe(true);
    expect(readerInfoFrom(PASORI4, SCARD_STATE_PRESENT, TYPE2_ATR, 'win32').rawSession).toBe(true);
    const linux = readerInfoFrom(PASORI4, SCARD_STATE_PRESENT, TYPE2_ATR, 'linux');
    expect('rawSession' in linux).toBe(false);
    const p3 = readerInfoFrom(PASORI3, SCARD_STATE_PRESENT, TYPE2_ATR, 'win32');
    expect('rawSession' in p3).toBe(false);
    const token = readerInfoFrom(TOKEN, SCARD_STATE_PRESENT, null, 'win32');
    expect('rawSession' in token).toBe(false);
  });

  it('a change of the capability is a change of the list', () => {
    const a = readerInfoFrom(PASORI4, SCARD_STATE_EMPTY, null, 'win32');
    const b = readerInfoFrom(PASORI4, SCARD_STATE_EMPTY, null, 'linux');
    expect(readerListEqual([a], [a])).toBe(true);
    expect(readerListEqual([a], [b])).toBe(false);
  });
});

describe('c0Status / rawFrameOk (PC/SC part 3 responses, measured bytes)', () => {
  it('reads the generic error status C0 03 <pos> <SW1> <SW2>', () => {
    expect(c0Status(RESP_START)).toEqual({ pos: 0, sw: 0x9000 });
    expect(c0Status(RESP_SWITCH)).toEqual({ pos: 0, sw: 0x9000 });
    expect(c0Status(RESP_GET_VERSION)).toEqual({ pos: 0, sw: 0x9000 });
    expect(c0Status(RESP_READ00)).toEqual({ pos: 0, sw: 0x9000 });
    expect(c0Status(RESP_NO_ANSWER)).toEqual({ pos: 1, sw: 0x6401 });
    expect(c0Status(RESP_ACK_OR_NAK)).toEqual({ pos: 1, sw: 0x6300 });
    expect(c0Status(RESP_TIMER_NAK)).toEqual({ pos: 2, sw: 0x6300 });
    expect(c0Status(RESP_CRC_OFF_REFUSED)).toEqual({ pos: 1, sw: 0x6a80 });
    expect(c0Status(RESP_NO_SESSION)).toEqual({ pos: 1, sw: 0x6301 });
    // fix2 N3: End with no session open (measured) reads as success, like End in a session
    expect(c0Status(RESP_END_NO_SESSION)).toEqual({ pos: 0, sw: 0x9000 });
    expect(rawFrameOk(RESP_END_NO_SESSION)).toBe(true);
  });

  it('the trailing SW is 90 00 even when C0 reports a failure: only both together are success', () => {
    expect(statusWord(RESP_NO_ANSWER)).toBe(0x9000);
    expect(rawFrameOk(RESP_START)).toBe(true);
    expect(rawFrameOk(RESP_SWITCH)).toBe(true);
    expect(rawFrameOk(RESP_NO_ANSWER)).toBe(false);
    expect(rawFrameOk(RESP_ACK_OR_NAK)).toBe(false);
    expect(rawFrameOk(RESP_STORAGE_IN_SESSION)).toBe(false);
    expect(rawFrameOk(h('C0 03 00 90 00 6A 81'))).toBe(false); // outer SW not 90 00
  });

  it('walks other data objects (multi-byte tag, long length) and rejects malformed ones', () => {
    expect(c0Status(h('5F 46 04 20 4E 00 00 C0 03 00 90 00 90 00'))).toEqual({ pos: 0, sw: 0x9000 });
    expect(c0Status(h('97 81 02 AA BB C0 03 01 64 01 90 00'))).toEqual({ pos: 1, sw: 0x6401 });
    expect(c0Status(RESP_STORAGE_IN_SESSION)).toBeNull();
    expect(c0Status(new Uint8Array(0))).toBeNull();
    expect(c0Status(h('C0 05 00 90 90 00'))).toBeNull(); // length past the end
    expect(c0Status(h('97 02 00 00 90 00'))).toBeNull(); // no C0 at all
  });
});

describe('rawSessionFrameKind / isRawSettleTransientRv', () => {
  it('names the session-management frames', () => {
    expect(rawSessionFrameKind(RAW_SESSION_START)).toBe('manage');
    expect(rawSessionFrameKind(RAW_SESSION_END)).toBe('manage');
    expect(rawSessionFrameKind(RAW_SWITCH_A_LAYER3)).toBe('switch');
    expect(rawSessionFrameKind(READ00)).toBeNull();
    expect(rawSessionFrameKind(h('FF CA 00 00 00'))).toBeNull();
    expect(rawSessionFrameKind(h('FF C2 00'))).toBeNull();
  });

  it('the frames are the measured ones', () => {
    expect(bytesToHex(RAW_SESSION_START)).toBe('FFC20000028100');
    expect(bytesToHex(RAW_SESSION_END)).toBe('FFC20000028200');
    expect(bytesToHex(RAW_SWITCH_A_LAYER3)).toBe('FFC20002048F020003');
  });

  it('retries only what Windows answers while it re-detects the tag', () => {
    for (const rv of [SCARD_E_SHARING_VIOLATION, SCARD_W_REMOVED_CARD, SCARD_W_RESET_CARD, SCARD_E_NO_SMARTCARD]) {
      expect(isRawSettleTransientRv(rv)).toBe(true);
      expect(isRawSettleTransientRv(rv | 0)).toBe(true); // signed LONG form
    }
    expect(isRawSettleTransientRv(SCARD_S_SUCCESS)).toBe(false);
    expect(isRawSettleTransientRv(SCARD_E_NO_SERVICE)).toBe(false);
  });

  it('isEscapeUnsupportedRv: only "this reader / driver does not take the escape" (D16-INV-7), never a passing state', () => {
    for (const rv of [SCARD_E_UNSUPPORTED_FEATURE, SCARD_E_INVALID_PARAMETER, SCARD_E_NOT_TRANSACTED, WIN32_ERROR_INVALID_FUNCTION]) {
      expect(isEscapeUnsupportedRv(rv), rv.toString(16)).toBe(true);
      expect(isEscapeUnsupportedRv(rv | 0)).toBe(true);
    }
    for (const rv of [SCARD_S_SUCCESS, SCARD_E_SHARING_VIOLATION, SCARD_W_REMOVED_CARD, SCARD_E_NO_SMARTCARD, SCARD_E_INVALID_HANDLE, SCARD_F_INTERNAL_ERROR]) {
      expect(isEscapeUnsupportedRv(rv), rv.toString(16)).toBe(false);
    }
  });

  it('isRawRecoveryRetryRv: the recovery DIRECT connect is tried again for a held / busy reader or a native fault (PCSC-2)', () => {
    for (const rv of [SCARD_E_SHARING_VIOLATION, SCARD_F_INTERNAL_ERROR]) expect(isRawRecoveryRetryRv(rv)).toBe(true);
    for (const rv of [SCARD_S_SUCCESS, SCARD_E_INVALID_HANDLE, SCARD_E_NO_SERVICE]) expect(isRawRecoveryRetryRv(rv)).toBe(false);
  });
});

describe('rawSessionMaskDecision (Windows reports EMPTY during the session and ~0.4 s after End)', () => {
  it('masks while the session is open, whatever the presence', () => {
    expect(rawSessionMaskDecision({ phase: 'open' }, false, 99_999)).toBe('mask');
    expect(rawSessionMaskDecision({ phase: 'open' }, true, 99_999)).toBe('mask');
  });

  it('after End: releases once the tag has been back for RAW_RETURN_STABLE_MS, masks until the limit, then expires', () => {
    const closing: RawSessionPhase = { phase: 'closing' as const, closedAt: 1000 };
    // A first PRESENT is not enough (2026-11-22: the tag was reported EMPTY once more right after).
    expect(rawSessionMaskDecision(closing, true, 1010)).toBe('mask');
    noteRawReturnPresence(closing, true, 1400);
    expect(rawSessionMaskDecision(closing, true, 1400 + RAW_RETURN_STABLE_MS - 1)).toBe('mask');
    expect(rawSessionMaskDecision(closing, true, 1400 + RAW_RETURN_STABLE_MS)).toBe('release');
    // EMPTY again breaks the run: it starts over
    noteRawReturnPresence(closing, false, 1600);
    expect(closing.presentSince).toBeUndefined();
    noteRawReturnPresence(closing, true, 1700);
    expect(rawSessionMaskDecision(closing, true, 1700 + RAW_RETURN_STABLE_MS - 1)).toBe('mask');
    // a present tag is released at the latest after the limit plus the window
    expect(rawSessionMaskDecision({ phase: 'closing', closedAt: 1000 }, true, 1000 + RAW_SESSION_RETURN_MS + RAW_RETURN_STABLE_MS)).toBe('release');
    expect(RAW_RETURN_STABLE_MS).toBe(800);
    expect(rawSessionMaskDecision(closing, false, 1400)).toBe('mask');
    expect(rawSessionMaskDecision(closing, false, 1000 + RAW_SESSION_RETURN_MS - 1)).toBe('mask');
    expect(rawSessionMaskDecision(closing, false, 1000 + RAW_SESSION_RETURN_MS)).toBe('expire');
    expect(rawSessionMaskDecision(closing, false, 1300, 300)).toBe('expire');
    expect(RAW_SESSION_RETURN_MS).toBe(2500);
  });
});

// ---------------------------------------------------------------------------
// 2. Backend over a fake PaSoRi 4.0
// ---------------------------------------------------------------------------

const hoist = vi.hoisted(() => ({ winscard: null as unknown }));
vi.mock('../src/main/nfc/pcsc/winscard', () => ({
  loadWinscard: () => {
    if (!hoist.winscard) throw new Error('fake winscard not configured');
    return hoist.winscard;
  },
}));

import { createPcscBackend } from '../src/main/nfc/pcsc';

/** index.ts RAW_PRESENT_WAIT_MS (not exported): how long connectRaw waits for an EMPTY reader to show its tag. */
const RAW_PRESENT_WAIT_MS_FOR_TEST = 1500;
const START_HEX = bytesToHex(RAW_SESSION_START);
const END_HEX = bytesToHex(RAW_SESSION_END);
const SWITCH_HEX = bytesToHex(RAW_SWITCH_A_LAYER3);

/**
 * A fake PaSoRi 4.0 with the measured session behaviour: Start puts the reader in
 * a session (reported EMPTY), End leaves it (the tag is reported again
 * `returnMs` later), Switch answers only when a tag is on it. SCardTransmit is
 * recorded separately: a raw session must never use it.
 */
class FakePasori4 implements Winscard {
  readerNames: string[] = [PASORI4];
  /** The tag physically on each reader (ATR), absent = none. */
  readonly tags = new Map<string, Uint8Array>([[PASORI4, TYPE2_ATR]]);
  /** Reader inside a session (Windows reports it EMPTY). */
  readonly inSession = new Set<string>();
  /** When the last End arrived, per reader. */
  readonly endedAt = new Map<string, number>();
  returnMs = 400;
  inUse = false;
  counter = 1;
  listRv: number = SCARD_S_SUCCESS;

  /** Every SCardControl: handle, code, frame (hex). */
  readonly frames: { h: Handle; code: number; hex: string }[] = [];
  readonly transmitted: string[] = [];
  readonly disconnected: Handle[] = [];
  readonly directOpened: Handle[] = [];
  directCalls = 0;
  sharedConnects = 0;
  /** rvs returned by the next connectDirect calls (then success). */
  directRvs: number[] = [];
  /** Every connectDirect fails with this (when set). */
  directAlways: number | null = null;
  /** rvs returned by the next shared connects while the tag is reported (then success). */
  sharedRvs: number[] = [];
  /** rvs for the next End frames (then success). */
  endRvs: number[] = [];
  exchangeThrows = false;
  /** rv of the next exchange frames (e.g. the reader went away), then success. */
  exchangeRvs: number[] = [];
  switchFails = false;
  /** connectDirect throws (a native fault, PCSC-3). */
  directThrows = false;
  /** connectDirect throws once this many more calls went through (null = never). */
  directOkBeforeThrow: number | null = null;
  /** Start answered with this rv / response (a reader or driver refusing the escape, D16-INV-7). */
  startRv: number = SCARD_S_SUCCESS;
  startResp: Uint8Array | null = null;
  /** Switch answered with this rv (then the measured behaviour). */
  switchRv: number = SCARD_S_SUCCESS;
  /** End's answer when no session is open (measured: RESP_END_NO_SESSION; a test may pretend otherwise). */
  endNoSessionResp: Uint8Array = RESP_END_NO_SESSION;
  private nextHandle = 100;
  private readonly handleReader = new Map<Handle, string>();

  reported(name: string): boolean {
    if (!this.tags.has(name) || this.inSession.has(name)) return false;
    const end = this.endedAt.get(name);
    return end === undefined || Date.now() >= end + this.returnMs;
  }

  endFrames(): { h: Handle; code: number; hex: string }[] {
    return this.frames.filter((f) => f.hex === END_HEX);
  }

  establishContext() {
    return { rv: SCARD_S_SUCCESS, ctx: 1 as Handle };
  }
  releaseContext() {
    return SCARD_S_SUCCESS;
  }
  cancel() {
    return SCARD_S_SUCCESS;
  }
  listReaders() {
    if (this.listRv !== SCARD_S_SUCCESS) return { rv: this.listRv, names: [] };
    return { rv: SCARD_S_SUCCESS, names: [...this.readerNames] };
  }
  getStatusChange(_ctx: Handle, _t: number, names: string[]) {
    const states: ReaderState[] = names.map((name) => {
      const present = this.reported(name);
      const eventState =
        ((present ? SCARD_STATE_PRESENT : SCARD_STATE_EMPTY) |
          SCARD_STATE_CHANGED |
          (this.inUse ? SCARD_STATE_INUSE : 0) |
          (this.counter << 16)) >>>
        0;
      return { name, eventState, atr: present ? (this.tags.get(name) as Uint8Array) : new Uint8Array(0) };
    });
    return { rv: SCARD_S_SUCCESS, states };
  }
  connect(_ctx: Handle, name: string) {
    this.sharedConnects++;
    if (this.reported(name) && this.sharedRvs.length > 0) {
      return { rv: this.sharedRvs.shift() as number, hCard: 0 as Handle, activeProtocol: 0 };
    }
    if (!this.reported(name)) return { rv: SCARD_E_NO_SMARTCARD, hCard: 0 as Handle, activeProtocol: 0 };
    return { rv: SCARD_S_SUCCESS, hCard: 1 as Handle, activeProtocol: 2 };
  }
  connectDirect(_ctx: Handle, name: string) {
    this.directCalls++;
    if (this.directThrows) throw new Error('native fault (connectDirect)');
    if (this.directOkBeforeThrow !== null) {
      if (this.directOkBeforeThrow === 0) throw new Error('native fault (connectDirect)');
      this.directOkBeforeThrow--;
    }
    const rv = this.directAlways ?? this.directRvs.shift() ?? SCARD_S_SUCCESS;
    if (rv !== SCARD_S_SUCCESS) return { rv, hCard: 0 as Handle, activeProtocol: 0 };
    const hCard = this.nextHandle++;
    this.handleReader.set(hCard, name);
    this.directOpened.push(hCard);
    return { rv: SCARD_S_SUCCESS, hCard, activeProtocol: 0 };
  }
  control(hCard: Handle, code: number, data: Uint8Array) {
    const hex = bytesToHex(data);
    this.frames.push({ h: hCard, code, hex });
    const name = this.handleReader.get(hCard) ?? '';
    if (hex === START_HEX) {
      if (this.startRv !== SCARD_S_SUCCESS) return { rv: this.startRv, resp: new Uint8Array(0) };
      if (this.startResp) return { rv: SCARD_S_SUCCESS, resp: this.startResp };
      this.inSession.add(name);
      this.counter++;
      return { rv: SCARD_S_SUCCESS, resp: RESP_START };
    }
    if (hex === END_HEX) {
      const rv = this.endRvs.shift() ?? SCARD_S_SUCCESS;
      if (rv !== SCARD_S_SUCCESS) return { rv, resp: new Uint8Array(0) };
      if (this.inSession.delete(name)) {
        this.endedAt.set(name, Date.now());
        this.counter++;
        return { rv: SCARD_S_SUCCESS, resp: RESP_START };
      }
      // Not in a session: measured on the real reader (fix2 N3), not assumed.
      return { rv: SCARD_S_SUCCESS, resp: this.endNoSessionResp };
    }
    if (hex === SWITCH_HEX) {
      if (this.switchRv !== SCARD_S_SUCCESS) return { rv: this.switchRv, resp: new Uint8Array(0) };
      if (!this.inSession.has(name) || !this.tags.has(name) || this.switchFails) return { rv: SCARD_S_SUCCESS, resp: RESP_NO_ANSWER };
      return { rv: SCARD_S_SUCCESS, resp: RESP_SWITCH };
    }
    if (this.exchangeThrows) throw new Error('native fault');
    const xrv = this.exchangeRvs.shift();
    if (xrv !== undefined) return { rv: xrv, resp: new Uint8Array(0) };
    if (!this.inSession.has(name)) return { rv: SCARD_S_SUCCESS, resp: RESP_NO_SESSION };
    return { rv: SCARD_S_SUCCESS, resp: RESP_READ00 };
  }
  transmit(_hCard: Handle, apdu: Uint8Array) {
    this.transmitted.push(bytesToHex(apdu));
    return { rv: SCARD_S_SUCCESS, resp: h('90 00') };
  }
  disconnect(hCard: Handle) {
    this.disconnected.push(hCard);
    return SCARD_S_SUCCESS;
  }
  unload() {
    // no-op
  }
}

function events<T extends BackendEvent['type']>(evs: BackendEvent[], type: T): Extract<BackendEvent, { type: T }>[] {
  return evs.filter((e): e is Extract<BackendEvent, { type: T }> => e.type === type);
}

/** Presence events only (what moves the service's slots). */
function presence(evs: BackendEvent[]): BackendEvent[] {
  return evs.filter((e) => e.type === 'card-inserted' || e.type === 'card-removed' || e.type === 'card-changed');
}

const realPlatform = Object.getOwnPropertyDescriptor(process, 'platform') as PropertyDescriptor;

describe('PC/SC backend raw session (fake PaSoRi 4.0)', () => {
  let backend: ReaderBackend;
  let fake: FakePasori4;
  let captured: BackendEvent[];

  // The capability is Windows-only; the CI runs on Linux.
  beforeAll(() => Object.defineProperty(process, 'platform', { value: 'win32', configurable: true }));
  afterAll(() => Object.defineProperty(process, 'platform', realPlatform));

  beforeEach(() => {
    vi.useFakeTimers();
    fake = new FakePasori4();
    hoist.winscard = fake;
    captured = [];
    backend = createPcscBackend(() => undefined);
  });

  afterEach(async () => {
    await backend.stop();
    hoist.winscard = null;
    vi.useRealTimers();
  });

  async function flush(): Promise<void> {
    for (let i = 0; i < 5; i++) await Promise.resolve();
  }

  async function begin(): Promise<void> {
    await backend.start((e) => captured.push(e));
    await flush();
  }

  async function poll(): Promise<void> {
    await backend.refresh();
    await flush();
  }

  /** Let `ms` of (fake) time pass; the poll loop runs on its own meanwhile. */
  async function elapse(ms: number): Promise<void> {
    await vi.advanceTimersByTimeAsync(ms);
  }

  async function openRaw(): Promise<CardConnection> {
    return backend.connect(PASORI4, { rawSession: true });
  }

  it('opens DIRECT, sends Start and Switch over SCardControl(0x3136B0), exchanges over it and ends with End', async () => {
    await begin();
    expect(backend.readers()[0]).toMatchObject({ name: PASORI4, rawSession: true, cardPresent: true });
    expect(fake.frames).toHaveLength(0); // a tag is on it: no recovery End

    const conn = await openRaw();
    expect(conn.rawSession).toBe(true);
    expect(Array.from(conn.atr)).toEqual(Array.from(TYPE2_ATR));
    expect(fake.frames.map((f) => f.hex)).toEqual([START_HEX, SWITCH_HEX]);
    expect(fake.frames.every((f) => f.code === 0x3136b0)).toBe(true);
    const hSession = fake.frames[0].h;

    expect(Array.from(await conn.transmit(READ00))).toEqual(Array.from(RESP_READ00));
    expect(fake.transmitted).toEqual([]); // never SCardTransmit inside a session

    await conn.disconnect();
    expect(fake.frames.at(-1)).toMatchObject({ h: hSession, hex: END_HEX });
    expect(fake.disconnected).toContain(hSession);
    await conn.disconnect(); // idempotent
    expect(fake.endFrames()).toHaveLength(1);
    await expect(conn.transmit(READ00)).rejects.toMatchObject({ code: 'CARD_REMOVED' });
  });

  it('the tag stays "placed" during the session and through the re-detection after End (no removed / inserted; one card-changed at the release)', async () => {
    await begin();
    expect(events(captured, 'card-inserted')).toHaveLength(1);
    captured.length = 0;

    const conn = await openRaw();
    fake.inUse = true; // Windows flags the reader meanwhile
    await poll();
    await poll();
    await elapse(900); // a long operation: three more polls of the loop
    expect(fake.reported(PASORI4)).toBe(false); // Windows: EMPTY
    expect(presence(captured)).toEqual([]);
    expect(backend.readers()[0]).toMatchObject({ cardPresent: true, inUse: false, atr: bytesToHex(TYPE2_ATR) });

    await conn.disconnect();
    await poll(); // still EMPTY right after End
    expect(presence(captured)).toEqual([]);
    expect(backend.readers()[0].cardPresent).toBe(true);

    await elapse(450); // reported again (~0.4 s), Windows probes it (INUSE)
    await poll();
    await poll();
    await elapse(600); // the probe flashes INUSE for ~0.4-0.7 s: still ours
    expect(fake.reported(PASORI4)).toBe(true);
    expect(presence(captured)).toEqual([]);
    expect(backend.readers()[0]).toMatchObject({ cardPresent: true, inUse: false });
    expect(events(captured, 'readers').every((e) => e.readers.every((r) => r.cardPresent && !r.inUse))).toBe(true);

    // afterwards the reader is judged normally again: a lasting INUSE is foreign...
    await elapse(3000);
    expect(backend.readers()[0].inUse).toBe(true);
    // ...the release was one card-changed (PCSC-1: the service checks the UID - the
    // session hid any lift-and-place, and NTAGs share one ATR)...
    expect(presence(captured)).toEqual([{ type: 'card-changed', reader: PASORI4, atr: TYPE2_ATR }]);
    captured.length = 0;
    await elapse(3000);
    expect(presence(captured)).toEqual([]); // once, not on every poll
    // ...and a removal is a removal
    fake.inUse = false;
    fake.tags.delete(PASORI4);
    await poll();
    expect(presence(captured)).toEqual([{ type: 'card-removed', reader: PASORI4 }]);
  });

  it('PCSC-1: a tag of the same type (same ATR) placed instead during the session is reported as card-changed', async () => {
    await begin();
    captured.length = 0;
    const conn = await openRaw();
    fake.tags.delete(PASORI4); // tag A lifted mid-session...
    await elapse(200);
    fake.tags.set(PASORI4, TYPE2_ATR); // ...tag B (another NTAG: the same storage ATR) placed
    await conn.disconnect();
    await elapse(450 + RAW_RETURN_STABLE_MS + 400);
    await poll();
    expect(presence(captured)).toEqual([{ type: 'card-changed', reader: PASORI4, atr: TYPE2_ATR }]);
    // the service's check is a storage connection: no session, so no loop
    expect(fake.frames.map((f) => f.hex)).toEqual([START_HEX, SWITCH_HEX, END_HEX]);
  });

  it('a tag that does not come back within 2.5 s of End is reported removed, once', async () => {
    await begin();
    captured.length = 0;
    const conn = await openRaw();
    fake.tags.delete(PASORI4); // lifted during the session
    await conn.disconnect();

    await elapse(RAW_SESSION_RETURN_MS - 300);
    expect(presence(captured)).toEqual([]);
    expect(backend.readers()[0].cardPresent).toBe(true);

    await elapse(400);
    await poll();
    expect(presence(captured)).toEqual([{ type: 'card-removed', reader: PASORI4 }]);
    expect(backend.readers()[0].cardPresent).toBe(false);
  });

  it('a different ATR after the session is reported as card-changed once (the service confirms by the UID)', async () => {
    await begin();
    captured.length = 0;
    const conn = await openRaw();
    fake.tags.set(PASORI4, OTHER_ATR); // swapped during the session
    await conn.disconnect();
    await elapse(450 + RAW_RETURN_STABLE_MS + 400);
    await poll();
    await poll();
    expect(presence(captured).map((e) => e.type)).toEqual(['card-changed']);
  });

  it('disconnect() sends End even when a transmit threw', async () => {
    await begin();
    const conn = await openRaw();
    fake.exchangeThrows = true;
    await expect(conn.transmit(READ00)).rejects.toMatchObject({ code: 'READ_FAILED' });
    await conn.disconnect();
    expect(fake.endFrames()).toHaveLength(1);
  });

  it('disconnect() sends End even after a transmit reported the card gone (no more APDUs, but the session must end)', async () => {
    await begin();
    const conn = await openRaw();
    fake.exchangeRvs = [SCARD_W_REMOVED_CARD];
    await expect(conn.transmit(READ00)).rejects.toMatchObject({ code: 'CARD_REMOVED' });
    await expect(conn.transmit(READ00)).rejects.toMatchObject({ code: 'CARD_REMOVED' });
    expect(fake.frames.filter((f) => f.hex === bytesToHex(READ00))).toHaveLength(1);
    await conn.disconnect();
    expect(fake.endFrames()).toHaveLength(1);
  });

  it('an End that does not go through is sent once more on a fresh DIRECT handle', async () => {
    await begin();
    const conn = await openRaw();
    fake.endRvs = [SCARD_E_INVALID_HANDLE];
    await conn.disconnect();
    const ends = fake.endFrames();
    expect(ends).toHaveLength(2);
    expect(ends[1].h).not.toBe(ends[0].h);
    expect(fake.disconnected).toEqual(expect.arrayContaining([ends[0].h, ends[1].h]));
    expect(fake.inSession.has(PASORI4)).toBe(false);
  });

  it('no NFC-A tag answers the switch: End, release the handle, NO_CARD', async () => {
    await begin();
    fake.switchFails = true;
    await expect(openRaw()).rejects.toMatchObject({ code: 'NO_CARD' });
    expect(fake.frames.map((f) => f.hex)).toEqual([START_HEX, SWITCH_HEX, END_HEX]);
    expect(fake.disconnected).toContain(fake.frames[0].h);
    expect(fake.inSession.has(PASORI4)).toBe(false);
  });

  it('refuses a raw session on a reader without the capability (and sends it nothing)', async () => {
    fake.readerNames = [PASORI3];
    fake.tags.set(PASORI3, TYPE2_ATR);
    await begin();
    await expect(backend.connect(PASORI3, { rawSession: true })).rejects.toMatchObject({
      code: 'READ_FAILED',
      detail: 'no raw session on this reader',
    });
    expect(fake.directCalls).toBe(0);
    expect(fake.frames).toHaveLength(0);
  });

  it('refuses a raw session on an empty reader without opening one', async () => {
    await begin();
    fake.frames.length = 0;
    fake.tags.delete(PASORI4);
    const done = openRaw().catch((e: unknown) => e);
    await elapse(1600); // a moment of EMPTY is given 1.5 s to show the tag again
    expect(await done).toMatchObject({ code: 'NO_CARD' });
    expect(fake.frames).toHaveLength(0);
    expect(fake.directCalls).toBe(0);
  });

  it('fix2 N4: a moment of EMPTY with no mask (Windows re-detecting the tag) is waited out: the session opens (RAW_PRESENT_WAIT_MS)', async () => {
    await begin();
    fake.tags.delete(PASORI4); // EMPTY for a moment (shorter than a poll: no event)...
    const p = openRaw().catch((e: unknown) => e);
    await elapse(200);
    fake.tags.set(PASORI4, TYPE2_ATR); // ...and back
    await elapse(200);
    const conn = (await p) as CardConnection;
    expect(conn).not.toBeInstanceOf(Error);
    expect(conn.rawSession).toBe(true);
    expect(fake.frames.map((f) => f.hex)).toEqual([START_HEX, SWITCH_HEX]);
    await conn.disconnect();
  });

  it('fix2 N5: two raw connects waiting for the tag together: one opens the session, the other is BUSY (the check after the wait is atomic)', async () => {
    await begin();
    fake.tags.delete(PASORI4);
    const a = openRaw().catch((e: unknown) => e);
    const b = openRaw().catch((e: unknown) => e);
    await elapse(200);
    // Windows probes the tag it re-detects: the first DIRECT waits out SHARING_VIOLATION,
    // so the other connect's next look sees the tag before any Start went out
    fake.directRvs = [SCARD_E_SHARING_VIOLATION, SCARD_E_SHARING_VIOLATION];
    fake.tags.set(PASORI4, TYPE2_ATR);
    await elapse(RAW_PRESENT_WAIT_MS_FOR_TEST + 200); // whatever happens, both settle
    const results = [await a, await b];
    const conns = results.filter((r): r is CardConnection => !(r instanceof Error));
    expect(conns).toHaveLength(1);
    expect(results.find((r) => r instanceof Error)).toMatchObject({ code: 'BUSY' });
    expect(fake.directCalls).toBe(3); // one connect: two refusals, then through
    expect(fake.frames.map((f) => f.hex)).toEqual([START_HEX, SWITCH_HEX]);
    // the session's mask is intact: the reader stays "placed" while it is open
    expect(backend.readers()[0].cardPresent).toBe(true);
    expect(events(captured, 'card-removed')).toHaveLength(0);
    await conns[0].disconnect();
    expect(fake.endFrames()).toHaveLength(1);
  });

  it('retries a DIRECT connect refused with SHARING_VIOLATION every 100 ms (Windows probing the tag)', async () => {
    await begin();
    fake.directRvs = [SCARD_E_SHARING_VIOLATION, SCARD_E_SHARING_VIOLATION, SCARD_E_SHARING_VIOLATION];
    const p = openRaw();
    await elapse(350);
    const conn = await p;
    expect(fake.directCalls).toBe(4);
    expect(fake.frames.map((f) => f.hex)).toEqual([START_HEX, SWITCH_HEX]);
    await conn.disconnect();
  });

  it('gives up after ~2 s of SHARING_VIOLATION with READER_IN_USE; nothing was started, nothing is masked', async () => {
    await begin();
    captured.length = 0;
    fake.directAlways = SCARD_E_SHARING_VIOLATION;
    const p = openRaw();
    const done = p.catch((e: unknown) => e);
    await elapse(2200);
    expect(await done).toMatchObject({ code: 'READER_IN_USE' });
    expect(fake.frames).toHaveLength(0);
    // the reader is judged normally right away (no 2.5 s mask)
    fake.tags.delete(PASORI4);
    await poll();
    expect(presence(captured)).toEqual([{ type: 'card-removed', reader: PASORI4 }]);
  });

  it('a shared connect right after a session waits for the tag to be reported again, and rides out the probe', async () => {
    await begin();
    const raw = await openRaw();
    await raw.disconnect();
    fake.sharedRvs = [SCARD_W_REMOVED_CARD, SCARD_E_SHARING_VIOLATION];
    const p = backend.connect(PASORI4);
    await flush();
    expect(fake.sharedConnects).toBe(0); // still EMPTY: not tried yet
    await elapse(450 + RAW_RETURN_STABLE_MS - 100);
    expect(fake.sharedConnects).toBe(0); // back, but not settled yet
    await elapse(400);
    const conn = await p;
    expect(fake.sharedConnects).toBe(3); // two transient refusals, then through
    expect(conn.rawSession).toBeFalsy();
    await conn.disconnect();
  });

  it('back-to-back sessions: the second waits for the first one\'s tag to come back; the tag never "leaves"', async () => {
    await begin();
    captured.length = 0;
    const first = await openRaw();
    await first.disconnect();
    const p = openRaw();
    await elapse(450 + RAW_RETURN_STABLE_MS + 100);
    const second = await p;
    expect(fake.frames.map((f) => f.hex)).toEqual([START_HEX, SWITCH_HEX, END_HEX, START_HEX, SWITCH_HEX]);
    await second.disconnect();
    await elapse(450 + RAW_RETURN_STABLE_MS + 400);
    await poll();
    // never removed / inserted; a release is a card-changed (PCSC-1), at most one per session
    const types = presence(captured).map((e) => e.type);
    expect(types.length).toBeGreaterThanOrEqual(1);
    expect(types.length).toBeLessThanOrEqual(2);
    expect(types.every((t) => t === 'card-changed')).toBe(true);
  });

  it('the tag is reported EMPTY once more right after it came back (2026-11-22 in the app): still no removal, and the next session waits it out', async () => {
    await begin();
    captured.length = 0;
    const first = await openRaw();
    await first.disconnect();
    await elapse(450); // back...
    await poll();
    fake.tags.delete(PASORI4); // ...EMPTY once more...
    await poll();
    await elapse(300);
    await poll();
    expect(presence(captured)).toEqual([]);
    expect(backend.readers()[0].cardPresent).toBe(true);
    fake.tags.set(PASORI4, TYPE2_ATR); // ...and back for good
    const p = openRaw();
    await elapse(RAW_RETURN_STABLE_MS + 400);
    const second = await p;
    expect(second.rawSession).toBe(true);
    await second.disconnect();
    await elapse(450 + RAW_RETURN_STABLE_MS + 400);
    await poll();
    // no removal / insertion; the releases are card-changed only (PCSC-1)
    const types = presence(captured).map((e) => e.type);
    expect(types.length).toBeGreaterThanOrEqual(1);
    expect(types.every((t) => t === 'card-changed')).toBe(true);
  });

  it('one connection at a time: no shared connect during a session, no session next to a shared connection', async () => {
    await begin();
    const shared = await backend.connect(PASORI4);
    await expect(openRaw()).rejects.toMatchObject({ code: 'BUSY' });
    await shared.disconnect();
    const raw = await openRaw();
    await expect(backend.connect(PASORI4)).rejects.toMatchObject({ code: 'BUSY' });
    await expect(openRaw()).rejects.toMatchObject({ code: 'BUSY' });
    await raw.disconnect();
  });

  it('stop() ends an open session', async () => {
    await begin();
    await openRaw();
    await backend.stop();
    expect(fake.endFrames()).toHaveLength(1);
    expect(fake.inSession.has(PASORI4)).toBe(false);
  });

  it('inside a session, Start / End from above are refused (the backend owns them); the switch passes', async () => {
    await begin();
    const conn = await openRaw();
    await expect(conn.transmit(RAW_SESSION_END)).rejects.toMatchObject({ code: 'INVALID_INPUT' });
    await expect(conn.transmit(RAW_SESSION_START)).rejects.toMatchObject({ code: 'INVALID_INPUT' });
    expect(fake.endFrames()).toHaveLength(0);
    await conn.transmit(RAW_SWITCH_A_LAYER3);
    expect(fake.frames.filter((f) => f.hex === SWITCH_HEX)).toHaveLength(2);
    await conn.disconnect();
  });

  it('a shared connection to the PaSoRi 4.0 never lets FF C2 00 00 / FF C2 00 02 reach the reader (it would lock up)', async () => {
    fake.readerNames = [PASORI4, ACR122];
    fake.tags.set(ACR122, TYPE2_ATR);
    await begin();
    const conn = await backend.connect(PASORI4);
    await expect(conn.transmit(RAW_SESSION_START)).rejects.toMatchObject({ code: 'INVALID_INPUT' });
    await expect(conn.transmit(RAW_SWITCH_A_LAYER3)).rejects.toMatchObject({ code: 'INVALID_INPUT' });
    expect(fake.transmitted).toEqual([]);
    await conn.transmit(READ00); // an exchange frame is fine (answers C0 03 01 63 01 there)
    expect(fake.transmitted).toEqual([bytesToHex(READ00)]);
    await conn.disconnect();
    // other readers are not affected
    const acr = await backend.connect(ACR122);
    await acr.transmit(RAW_SESSION_START);
    expect(fake.transmitted.at(-1)).toBe(START_HEX);
    await acr.disconnect();
  });

  it("PCSC-4: a second session that fails before Start keeps the first one's wait (one release: Windows' probe INUSE hidden, no removal)", async () => {
    // Back between two of the poll loop's 300 ms ticks, so the connect's 50 ms steps
    // see the tag settled before a poll releases the first wait (with 400 ms both
    // land on the same fake-timer tick and the poll, scheduled earlier, wins).
    fake.returnMs = 420;
    await begin();
    captured.length = 0;
    const first = await openRaw();
    await first.disconnect();
    // the second one waits for the tag to come back, then DIRECT is refused for 2 s
    fake.directAlways = SCARD_E_SHARING_VIOLATION;
    const p = openRaw().catch((e: unknown) => e);
    await elapse(450 + RAW_RETURN_STABLE_MS + 100 + 2100);
    expect(await p).toMatchObject({ code: 'READER_IN_USE' });
    expect(fake.frames.map((f) => f.hex)).toEqual([START_HEX, SWITCH_HEX, END_HEX]);
    fake.directAlways = null;
    fake.inUse = true; // Windows probes the tag it re-detected
    await poll();
    await poll();
    expect(backend.readers()[0]).toMatchObject({ cardPresent: true, inUse: false });
    expect(presence(captured)).toEqual([{ type: 'card-changed', reader: PASORI4, atr: TYPE2_ATR }]);
    fake.inUse = false;
  });

  describe('PCSC-2: a reader left in a session within one context is recovered', () => {
    it('both Ends of a session fail: the wait expires (card-removed), the next EMPTY poll sends End again, the tag comes back', async () => {
      await begin();
      captured.length = 0;
      const conn = await openRaw();
      fake.endRvs = [SCARD_E_INVALID_HANDLE, SCARD_E_INVALID_HANDLE];
      await conn.disconnect();
      expect(fake.endFrames()).toHaveLength(2);
      expect(fake.inSession.has(PASORI4)).toBe(true); // locked: Windows reports EMPTY
      await elapse(RAW_SESSION_RETURN_MS + 1000);
      expect(presence(captured)).toEqual([{ type: 'card-removed', reader: PASORI4 }]);
      expect(fake.endFrames()).toHaveLength(3);
      expect(fake.inSession.has(PASORI4)).toBe(false);
      await elapse(800);
      expect(presence(captured).map((e) => e.type)).toEqual(['card-removed', 'card-inserted']);
      expect(backend.readers()[0].cardPresent).toBe(true);
    });

    it('a recovery End that does not go through is tried again on the next polls, at most 3 times', async () => {
      await begin();
      const conn = await openRaw();
      fake.endRvs = Array.from({ length: 10 }, () => SCARD_E_INVALID_HANDLE);
      await conn.disconnect();
      await elapse(RAW_SESSION_RETURN_MS + 3000);
      expect(fake.endFrames()).toHaveLength(2 + 3);
      await elapse(3000);
      expect(fake.endFrames()).toHaveLength(5); // given up in this context
    });

    it('fix2 N2: the startup recovery refused with SHARING_VIOLATION (another process holds the reader, maybe in its own session) is given up after one try', async () => {
      fake.tags.delete(PASORI4);
      fake.directRvs = [SCARD_E_SHARING_VIOLATION, SCARD_E_SHARING_VIOLATION];
      await begin();
      expect(fake.directCalls).toBe(1);
      await elapse(3000);
      expect(fake.directCalls).toBe(1); // not tried again: its End could end the other process's session
      expect(fake.endFrames()).toHaveLength(0);
    });

    it('fix2 N2: after OUR session\'s End did not go through, a recovery refused with SHARING_VIOLATION is tried again on the next polls', async () => {
      await begin();
      const conn = await openRaw();
      // End on the session's handle fails; the fresh DIRECT for the second End is
      // refused; the recovery DIRECT is refused twice more, then goes through
      fake.endRvs = [SCARD_E_INVALID_HANDLE];
      fake.directRvs = [SCARD_E_SHARING_VIOLATION, SCARD_E_SHARING_VIOLATION, SCARD_E_SHARING_VIOLATION];
      await conn.disconnect();
      expect(fake.endFrames()).toHaveLength(1);
      expect(fake.inSession.has(PASORI4)).toBe(true); // locked in our session
      await elapse(RAW_SESSION_RETURN_MS + 1500);
      expect(fake.directCalls).toBe(1 + 1 + 3); // openDirect, End's fresh DIRECT, recovery x3
      expect(fake.endFrames()).toHaveLength(2);
      expect(fake.inSession.has(PASORI4)).toBe(false);
      await elapse(800);
      expect(backend.readers()[0].cardPresent).toBe(true);
    });

    it('...but not forever', async () => {
      await begin();
      const conn = await openRaw();
      fake.endRvs = [SCARD_E_INVALID_HANDLE];
      fake.directAlways = SCARD_E_SHARING_VIOLATION;
      await conn.disconnect();
      const before = fake.directCalls; // openDirect + End's fresh DIRECT
      await elapse(RAW_SESSION_RETURN_MS + 300 * 40);
      expect(fake.directCalls - before).toBe(20);
      expect(fake.endFrames()).toHaveLength(1);
    });

    it('fix2 N2: a tag lifted after a session whose End went through: the recovery after the wait expires is not retried on SHARING_VIOLATION', async () => {
      await begin();
      const conn = await openRaw();
      fake.tags.delete(PASORI4); // lifted
      await conn.disconnect(); // End went through
      fake.directAlways = SCARD_E_SHARING_VIOLATION; // another process takes the reader
      const before = fake.directCalls;
      await elapse(RAW_SESSION_RETURN_MS + 300 * 40);
      expect(fake.directCalls - before).toBe(1);
      expect(fake.endFrames()).toHaveLength(1);
    });

    it('fix2 N3: End on a reader with no session open answers C0 03 00 90 00 90 00 (measured): after a lifted tag the recovery End is sent once and counts as gone through', async () => {
      await begin();
      const conn = await openRaw();
      fake.tags.delete(PASORI4);
      await conn.disconnect();
      await elapse(RAW_SESSION_RETURN_MS + 3000);
      // the session's End + one recovery End (no "did not go through" retries)
      expect(fake.endFrames()).toHaveLength(2);
      expect(fake.inSession.has(PASORI4)).toBe(false);
    });

    it('(the same with a reader that answered "no session" C0 03 01 63 01 instead - NOT what the PaSoRi 4.0 does: the recovery would retry 3 times)', async () => {
      fake.endNoSessionResp = RESP_NO_SESSION;
      await begin();
      const conn = await openRaw();
      fake.tags.delete(PASORI4);
      await conn.disconnect();
      await elapse(RAW_SESSION_RETURN_MS + 3000);
      expect(fake.endFrames()).toHaveLength(1 + 3);
    });

    it('a DIRECT connect refused for good (not transient) is not retried', async () => {
      fake.tags.delete(PASORI4);
      fake.directAlways = SCARD_E_INVALID_HANDLE;
      await begin();
      await elapse(3000);
      expect(fake.directCalls).toBe(1);
    });
  });

  describe('PCSC-3: connectDirect throws (a native fault)', () => {
    it('in disconnect (End failed, the fresh DIRECT throws): disconnect resolves, the wait and openCount are released (no lasting BUSY)', async () => {
      await begin();
      const conn = await openRaw();
      fake.endRvs = [SCARD_E_INVALID_HANDLE];
      fake.directThrows = true;
      await expect(conn.disconnect()).resolves.toBeUndefined();
      expect(fake.endFrames()).toHaveLength(1);
      fake.directThrows = false;
      // locked (End did not arrive): the wait expires and the recovery End brings the tag back
      await elapse(RAW_SESSION_RETURN_MS + 1000 + 800);
      expect(fake.inSession.has(PASORI4)).toBe(false);
      expect(backend.readers()[0].cardPresent).toBe(true);
      const shared = await backend.connect(PASORI4); // not BUSY('a raw session is open on this reader')
      await shared.disconnect();
    });

    it('in a session that failed to open (End failed, the fresh DIRECT throws): the caller still gets the session\'s own error', async () => {
      await begin();
      fake.switchFails = true; // no NFC-A tag answers: NO_CARD, then End
      fake.endRvs = [SCARD_E_INVALID_HANDLE];
      fake.directOkBeforeThrow = 1; // openDirect goes through, End's fresh DIRECT throws
      await expect(openRaw()).rejects.toMatchObject({ code: 'NO_CARD' });
      fake.directOkBeforeThrow = null;
      fake.switchFails = false;
      await elapse(RAW_SESSION_RETURN_MS + 1000 + 800);
      expect(fake.inSession.has(PASORI4)).toBe(false);
      const shared = await backend.connect(PASORI4); // not BUSY
      await shared.disconnect();
    });

    it('whatever throws while ending a session, the wait and openCount are still released (the logger throwing, here)', async () => {
      await backend.stop();
      backend = createPcscBackend((line) => {
        if (/did not go through/.test(line)) throw new Error('logger fault');
      });
      await begin();
      const conn = await openRaw();
      fake.endRvs = [SCARD_E_INVALID_HANDLE, SCARD_E_INVALID_HANDLE];
      await expect(conn.disconnect()).resolves.toBeUndefined();
      await elapse(RAW_SESSION_RETURN_MS + 1000 + 800);
      expect(fake.inSession.has(PASORI4)).toBe(false); // the recovery End brought it back
      const shared = await backend.connect(PASORI4); // not BUSY
      await shared.disconnect();

      // the same while a session fails to open: its own error, and no lasting BUSY
      fake.switchFails = true;
      fake.endRvs = [SCARD_E_INVALID_HANDLE, SCARD_E_INVALID_HANDLE];
      await expect(openRaw()).rejects.toMatchObject({ code: 'NO_CARD' });
      fake.switchFails = false;
      await elapse(RAW_SESSION_RETURN_MS + 1000 + 800);
      expect(fake.inSession.has(PASORI4)).toBe(false);
      const again = await backend.connect(PASORI4);
      await again.disconnect();
    });

    it('whatever throws in the startup recovery stays inside it (the logger throwing, here): PC/SC stays available', async () => {
      await backend.stop();
      backend = createPcscBackend((line) => {
        if (/sent one End/.test(line)) throw new Error('logger fault');
      });
      fake.tags.delete(PASORI4);
      await begin();
      await poll();
      expect(fake.endFrames()).toHaveLength(1);
      expect(events(captured, 'service').map((e) => e.state)).toEqual(['ok']);
    });

    it('in the startup recovery: PC/SC stays available for every reader, and the recovery is tried again', async () => {
      fake.readerNames = [PASORI4, ACR122];
      fake.tags.delete(PASORI4);
      fake.tags.set(ACR122, TYPE2_ATR);
      fake.directThrows = true;
      await begin();
      await poll();
      const states = events(captured, 'service').map((e) => e.state);
      expect(states).not.toContain('unavailable');
      expect(states.at(-1)).toBe('ok');
      expect(backend.readers().map((r) => r.name)).toEqual([PASORI4, ACR122]);
      fake.directThrows = false;
      await poll();
      expect(fake.endFrames()).toHaveLength(1);
    });
  });

  describe('D16-INV-7: a reader that refuses the escape command itself', () => {
    const cases: [string, (f: FakePasori4) => void][] = [
      ['Start rv SCARD_E_UNSUPPORTED_FEATURE', (f) => (f.startRv = SCARD_E_UNSUPPORTED_FEATURE)],
      ['Start rv ERROR_INVALID_FUNCTION (escape disabled in the driver)', (f) => (f.startRv = WIN32_ERROR_INVALID_FUNCTION)],
      ['Start answered 6A 81', (f) => (f.startResp = h('6A 81'))],
      // (fix2 N1: a Switch rv is no longer one of these - see the test below)
    ];
    for (const [label, setup] of cases) {
      it(`${label}: rawSession is taken back for this context and the reader list is sent again`, async () => {
        await begin();
        expect(backend.readers()[0].rawSession).toBe(true);
        setup(fake);
        captured.length = 0;
        await expect(openRaw()).rejects.toBeInstanceOf(Error);
        expect(backend.readers()[0]).not.toHaveProperty('rawSession');
        expect(events(captured, 'readers').at(-1)?.readers[0]).not.toHaveProperty('rawSession');
        // the next session is refused before anything reaches the reader
        const calls = fake.directCalls;
        const frames = fake.frames.length;
        await expect(openRaw()).rejects.toMatchObject({ code: 'READ_FAILED', detail: 'no raw session on this reader' });
        expect(fake.directCalls).toBe(calls);
        expect(fake.frames).toHaveLength(frames);
        // the polls keep it off (also while the failed attempt's wait is masked)
        await elapse(3000);
        expect(backend.readers()[0]).not.toHaveProperty('rawSession');
        expect(events(captured, 'readers').every((e) => !('rawSession' in e.readers[0]))).toBe(true);
        expect(presence(captured).map((e) => e.type)).not.toContain('card-removed');
        // a shared connection is still kept from sending the session frames (by name)
        const shared = await backend.connect(PASORI4);
        await expect(shared.transmit(RAW_SESSION_START)).rejects.toMatchObject({ code: 'INVALID_INPUT' });
        await shared.disconnect();
      });
    }

    const switchRvs: [string, number, string][] = [
      ['SCARD_E_NOT_TRANSACTED', SCARD_E_NOT_TRANSACTED, 'READ_FAILED'],
      ['SCARD_E_INVALID_PARAMETER', SCARD_E_INVALID_PARAMETER, 'READ_FAILED'],
      ['SCARD_E_UNSUPPORTED_FEATURE', SCARD_E_UNSUPPORTED_FEATURE, 'READ_FAILED'],
      ['SCARD_W_REMOVED_CARD', SCARD_W_REMOVED_CARD, 'CARD_REMOVED'],
    ];
    for (const [label, rv, code] of switchRvs) {
      it(`fix2 N1: Switch rv ${label} after Start went through fails this attempt only (${code}): the capability stays, the next session opens`, async () => {
        await begin();
        captured.length = 0;
        fake.switchRv = rv;
        await expect(openRaw()).rejects.toMatchObject({ code });
        // the session that did start is ended
        expect(fake.frames.map((f) => f.hex)).toEqual([START_HEX, SWITCH_HEX, END_HEX]);
        expect(backend.readers()[0].rawSession).toBe(true);
        expect(events(captured, 'readers').every((e) => e.readers[0].rawSession === true)).toBe(true);
        fake.switchRv = SCARD_S_SUCCESS;
        await elapse(450 + RAW_RETURN_STABLE_MS + 400);
        expect(backend.readers()[0].rawSession).toBe(true);
        const conn = await openRaw();
        expect(conn.rawSession).toBe(true);
        await conn.disconnect();
      });
    }

    it('a passing failure (no NFC-A tag at the switch, SHARING_VIOLATION) keeps the capability; a context reset gives it back', async () => {
      await begin();
      fake.switchFails = true;
      await expect(openRaw()).rejects.toMatchObject({ code: 'NO_CARD' });
      fake.switchFails = false;
      await elapse(450 + RAW_RETURN_STABLE_MS + 400);
      expect(backend.readers()[0].rawSession).toBe(true);
      fake.directAlways = SCARD_E_SHARING_VIOLATION;
      const p = openRaw().catch((e: unknown) => e);
      await elapse(2200);
      expect(await p).toMatchObject({ code: 'READER_IN_USE' });
      fake.directAlways = null;
      expect(backend.readers()[0].rawSession).toBe(true);

      fake.startRv = SCARD_E_UNSUPPORTED_FEATURE;
      await expect(openRaw()).rejects.toBeInstanceOf(Error);
      expect(backend.readers()[0]).not.toHaveProperty('rawSession');
      fake.startRv = SCARD_S_SUCCESS;
      fake.listRv = SCARD_E_INVALID_HANDLE; // the context dies...
      await poll();
      fake.listRv = SCARD_S_SUCCESS; // ...and is rebuilt
      await poll();
      expect(backend.readers()[0].rawSession).toBe(true);
      const conn = await openRaw();
      expect(conn.rawSession).toBe(true);
      await conn.disconnect();
    });
  });

  describe('recovery End', () => {
    it('a PaSoRi 4.0 first seen EMPTY gets one End over DIRECT (a session may have been left open)', async () => {
      fake.tags.delete(PASORI4);
      await begin();
      expect(fake.frames.map((f) => f.hex)).toEqual([END_HEX]);
      expect(fake.frames[0].code).toBe(0x3136b0);
      expect(fake.disconnected).toContain(fake.frames[0].h);
      await poll();
      await poll();
      expect(fake.frames).toHaveLength(1); // once per context

      // a context reset: the new context checks once more
      fake.listRv = SCARD_E_INVALID_HANDLE;
      await poll();
      fake.listRv = SCARD_S_SUCCESS;
      await poll();
      expect(fake.endFrames()).toHaveLength(2);
    });

    it('nothing for a PaSoRi 4.0 with a tag, for other readers, or on another OS', async () => {
      fake.readerNames = [PASORI4, PASORI3, TOKEN, ACR122];
      await begin(); // PaSoRi 4.0 has its tag; the others are empty
      await poll();
      expect(fake.directCalls).toBe(0);
      expect(fake.frames).toHaveLength(0);
    });
  });
});

describe('PC/SC backend raw session on Linux', () => {
  let backend: ReaderBackend;
  let fake: FakePasori4;

  beforeAll(() => Object.defineProperty(process, 'platform', { value: 'linux', configurable: true }));
  afterAll(() => Object.defineProperty(process, 'platform', realPlatform));

  beforeEach(() => {
    vi.useFakeTimers();
    fake = new FakePasori4();
    hoist.winscard = fake;
    backend = createPcscBackend(() => undefined);
  });

  afterEach(async () => {
    await backend.stop();
    hoist.winscard = null;
    vi.useRealTimers();
  });

  it('the PaSoRi 4.0 has no raw session there: no capability, no recovery End, connect refused', async () => {
    fake.tags.delete(PASORI4);
    await backend.start(() => undefined);
    for (let i = 0; i < 5; i++) await Promise.resolve();
    expect(backend.readers()[0].rawSession).toBeUndefined();
    expect(fake.directCalls).toBe(0);
    await expect(backend.connect(PASORI4, { rawSession: true })).rejects.toMatchObject({ code: 'READ_FAILED' });
  });
});
