// D16 (2026-11-22, Sony PaSoRi 4.0): which operations open a raw session.
//
// The PaSoRi 4.0 keeps the storage transport for everything; a raw session
// (ConnectOptions.rawSession) is opened only for an explicit operator action that
// needs raw NFC-A commands on an NFC Forum Type 2 tag: a read / write with an NTAG
// password and a read with ReadOptions.details. Identification, the automatic
// read, writes without a password and transmitApdu() never ask for one, and
// transmitApdu() refuses the frames that freeze the reader over a shared
// connection (measured 2026-11-22: Start Session over SCardTransmit -> the next
// transmit SCARD_W_REMOVED_CARD, then EMPTY until an End on a DIRECT handle).
//
// No hardware and no dependency on the raw-session ReaderIo / backend (owned by
// other agents, integrated later): the fake backend only RECORDS what connect()
// was asked for, and answers a raw-session request either with NO_CARD (the
// backend's "no NFC-A tag answered the switch") or with an ordinary shared
// connection (a backend that could not give a session). The tags behind the
// readers are simulator tags (storage APDUs), like tests/nfc-service-readers.test.ts.
//
// Also T9 (2026-11-22 audit): a card whose ATR says MIFARE Classic gets no
// GET_VERSION (0x60 = MIFARE AUTH key A) on a raw driver.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BackendEvent, CardConnection, ConnectOptions, ReaderBackend } from '../src/main/nfc/backend';
import type { NfcService, NfcServiceDeps, ResolvedKey } from '../src/main/nfc/contract';
import type { ReaderInfo, ResolvedDriver, UnitWrite } from '../src/shared/types';
import type { TagKind } from '../src/shared/tags';
import { OpError } from '../src/main/errors';
import { createSimulatorBackend, type SimulatorBackend } from '../src/main/nfc/simulator';
import { isLikelyContactlessReader, VIRTUAL_READER_NAME } from '../src/shared/reader';
import { bytesToHex, hexToBytes } from '../src/shared/hex';
import { buildNtagPasswordWrites } from '../src/shared/tag';

const hoist = vi.hoisted(() => ({ backend: null as unknown }));

vi.mock('../src/main/nfc/pcsc', () => ({
  createPcscBackend: () => {
    if (!hoist.backend) throw new Error('fake PC/SC backend not configured');
    return hoist.backend;
  },
}));

// Imported after the mock is registered (vi.mock is hoisted).
import { createNfcService, IDENTIFY_SETTLE_MS, ntagWrappedTail, rawSessionForTag, sessionFrameRefusal, wantsRawSession } from '../src/main/nfc/service';

const P4 = 'SONY FeliCa Port/PaSoRi 4.0 0';
const P3 = 'Sony FeliCa Port/PaSoRi 3.0 0';
const ACR = 'ACS ACR122U PICC Interface 0';
const ACR1252 = 'ACS ACR1252 1S CL Reader PICC 0';

/** PC/SC part 3 storage ATRs (the simulator's, = measured PaSoRi 4.0 + NTAG213 for TYPE2). */
const ATR_TYPE2 = hexToBytes('3B8F8001804F0CA0000003060300030000000068');
const ATR_MIFARE_1K = hexToBytes('3B8F8001804F0CA000000306030001000000006A');
const ATR_FELICA = hexToBytes('3B8F8001804F0CA0000003061100000000000000');

/** Measured 2026-11-22 (design-d16 §1). */
const START_SESSION = hexToBytes('FFC20000028100');
const END_SESSION = hexToBytes('FFC20000028200');
const SWITCH_A3 = hexToBytes('FFC2000204 8F020003');
const EXCHANGE_GET_VERSION = hexToBytes('FFC2000103950160');

interface FakeReader {
  present: boolean;
  atr: Uint8Array | null;
  tag: SimulatorBackend | null;
  rawSession: boolean;
}

/** PC/SC backend that records connect() options; a raw session is answered per `sessionMode`. */
class FakePcsc implements ReaderBackend {
  readonly id = 'pcsc' as const;
  listener: ((e: BackendEvent) => void) | null = null;
  readonly order: string[] = [];
  readonly map = new Map<string, FakeReader>();
  readonly connects: { reader: string; rawSession: boolean }[] = [];
  readonly apdus: { reader: string; apdu: string; rawSession: boolean }[] = [];
  /**
   * 'no-card': reject like a session whose Switch Protocol found no tag; 'shared': hand out a shared connection;
   * 'session': a real raw session of the simulator posing as a PaSoRi 4.0 (setRawSession).
   */
  sessionMode: 'no-card' | 'shared' | 'session' = 'no-card';
  /** Answer an APDU instead of the tag (null = pass it on). `conn` = index of the connect() call. */
  transmitHook: ((reader: string, apdu: Uint8Array, conn: number) => Uint8Array | null) | null = null;
  /** Make a connect() fail (null = connect). `conn` = index of this connect() call. */
  connectHook: ((reader: string, conn: number) => OpError | null) | null = null;

  add(name: string, rawSession = false): void {
    this.order.push(name);
    this.map.set(name, { present: false, atr: null, tag: null, rawSession });
  }

  async start(l: (e: BackendEvent) => void): Promise<void> {
    this.listener = l;
    l({ type: 'service', state: 'ok', message: null });
    l({ type: 'readers', readers: this.readers() });
  }
  async stop(): Promise<void> {
    this.listener = null;
  }
  async refresh(): Promise<void> {}

  readers(): ReaderInfo[] {
    return this.order.map((name) => {
      const r = this.map.get(name)!;
      const atr = r.present ? r.atr : null;
      return {
        name,
        likelyContactless: isLikelyContactlessReader(name, atr),
        cardPresent: r.present,
        inUse: false,
        atr: atr ? bytesToHex(atr) : null,
        virtual: false,
        ...(r.rawSession ? { rawSession: true } : {}),
      };
    });
  }

  async connect(name: string, opts?: ConnectOptions): Promise<CardConnection> {
    const session = opts?.rawSession === true;
    const index = this.connects.length;
    this.connects.push({ reader: name, rawSession: session });
    const r = this.map.get(name);
    if (!r) throw new OpError('NO_READER');
    const refused = this.connectHook?.(name, index) ?? null;
    if (refused) throw refused;
    if (!r.present) throw new OpError('NO_CARD');
    if (session && this.sessionMode === 'no-card') throw new OpError('NO_CARD', 'fake: no NFC-A tag answered the switch');
    const asSession = session && this.sessionMode === 'session';
    const inner = r.tag ? await r.tag.connect(VIRTUAL_READER_NAME, asSession ? { rawSession: true } : undefined) : null;
    const fake = this;
    return {
      readerName: name,
      atr: r.atr ?? new Uint8Array(0),
      ...(asSession ? { rawSession: true } : {}),
      async transmit(apdu: Uint8Array): Promise<Uint8Array> {
        fake.apdus.push({ reader: name, apdu: bytesToHex(apdu), rawSession: session });
        const hooked = fake.transmitHook?.(name, apdu, index) ?? null;
        if (hooked) return hooked;
        if (!inner) return Uint8Array.from([0x6a, 0x81]);
        return inner.transmit(apdu);
      },
      async disconnect(): Promise<void> {
        await inner?.disconnect();
      },
    };
  }

  async place(reader: string, kind: TagKind): Promise<void> {
    const r = this.map.get(reader)!;
    const sim = createSimulatorBackend();
    if (this.sessionMode === 'session') sim.setRawSession(true);
    sim.setEnabled(true, kind);
    sim.present = true;
    const c = await sim.connect(VIRTUAL_READER_NAME);
    r.atr = c.atr;
    await c.disconnect();
    r.tag = sim;
    r.present = true;
    this.listener?.({ type: 'readers', readers: this.readers() });
    this.listener?.({ type: 'card-inserted', reader, atr: r.atr });
  }

  sessions(reader: string): number {
    return this.connects.filter((c) => c.reader === reader && c.rawSession).length;
  }
  sentTo(reader: string): string[] {
    return this.apdus.filter((a) => a.reader === reader).map((a) => a.apdu);
  }
}

let advanced = false;
function deps(): NfcServiceDeps {
  const keys: Record<string, string> = { factory: 'FFFFFFFFFFFF' };
  return {
    resolveKeys: (ids: string[]): ResolvedKey[] => ids.filter((id) => keys[id]).map((id) => ({ id, label: id, key: hexToBytes(keys[id]) })),
    allKeyIds: () => ['factory'],
    log: () => {},
    isAdvancedMode: () => advanced,
  };
}

function u(unit: number, hex: string): UnitWrite {
  return { unit, data: hexToBytes(hex) };
}

let fake: FakePcsc;
let svc: NfcService;

async function startWith(setup: (f: FakePcsc) => Promise<void> | void): Promise<FakePcsc> {
  const f = new FakePcsc();
  await setup(f);
  fake = f;
  hoist.backend = f;
  // fake timers: no real-time wait before the check after a 4.0 refusal (measured on hardware)
  svc = createNfcService(deps(), { reopenAfterRefusalMs: 0 });
  await vi.advanceTimersByTimeAsync(0);
  return f;
}

async function settle(ms = IDENTIFY_SETTLE_MS + 50): Promise<void> {
  await vi.advanceTimersByTimeAsync(ms);
}

beforeEach(() => {
  vi.useFakeTimers();
  advanced = false;
});

afterEach(async () => {
  await svc?.dispose();
  hoist.backend = null;
  vi.useRealTimers();
});

// ---------------------------------------------------------------------------
// pure decisions
// ---------------------------------------------------------------------------

describe('rawSessionForTag / wantsRawSession (D16)', () => {
  const cap = { rawSession: true };
  const none = {};

  it('a raw-session reader + NFC Forum Type 2 ATR only', () => {
    expect(rawSessionForTag(cap, ATR_TYPE2)).toBe(true);
    expect(rawSessionForTag(none, ATR_TYPE2)).toBe(false);
    expect(rawSessionForTag({ rawSession: false }, ATR_TYPE2)).toBe(false);
    expect(rawSessionForTag(undefined, ATR_TYPE2)).toBe(false);
    expect(rawSessionForTag(cap, ATR_MIFARE_1K)).toBe(false);
    expect(rawSessionForTag(cap, ATR_FELICA)).toBe(false);
    expect(rawSessionForTag(cap, null)).toBe(false);
    expect(rawSessionForTag(cap, new Uint8Array(0))).toBe(false);
  });

  it('only a password or the details ask for a session, on a storage transport', () => {
    const storage: ResolvedDriver = 'storage';
    expect(wantsRawSession(storage, cap, ATR_TYPE2, { ntagPassword: '12345678' })).toBe(true);
    expect(wantsRawSession(storage, cap, ATR_TYPE2, { details: true })).toBe(true);
    expect(wantsRawSession(storage, cap, ATR_TYPE2, { ntagPassword: '12345678', kind: 'NTAG213' })).toBe(true);
    // nothing asked: identification / the automatic read / a write without a password
    expect(wantsRawSession(storage, cap, ATR_TYPE2, {})).toBe(false);
    expect(wantsRawSession(storage, cap, ATR_TYPE2, { ntagPassword: '' })).toBe(false);
    expect(wantsRawSession(storage, cap, ATR_TYPE2, { details: false })).toBe(false);
    // a password for data that is not an NTAG
    expect(wantsRawSession(storage, cap, ATR_TYPE2, { ntagPassword: '12345678', kind: 'MIFARE_CLASSIC_1K' })).toBe(false);
    // a raw transport sends raw commands on the shared connection
    for (const d of ['acr122', 'transparent'] as const) expect(wantsRawSession(d, cap, ATR_TYPE2, { ntagPassword: '12345678', details: true })).toBe(false);
    // no session on this reader / not a Type 2 tag
    expect(wantsRawSession(storage, none, ATR_TYPE2, { ntagPassword: '12345678', details: true })).toBe(false);
    expect(wantsRawSession(storage, cap, ATR_MIFARE_1K, { details: true })).toBe(false);
    expect(wantsRawSession(storage, cap, ATR_FELICA, { details: true })).toBe(false);
    expect(wantsRawSession(storage, cap, null, { ntagPassword: '12345678' })).toBe(false);
  });
});

describe('ntagWrappedTail: the pages of a group that came back as pages 0.. (READ past AUTH0, measured 2026-11-22)', () => {
  const pg = (n: number) => [n, n, n, n];
  const img = { data: Uint8Array.from([...pg(0xa0), ...pg(0xa1), ...pg(0xa2), ...pg(0xa3)]), unitStatus: ['ok', 'ok', 'ok', 'ok'] as const };
  it('k = 1..3 by the pages it ends with; 0 when none; the largest that matches', () => {
    expect(ntagWrappedTail(Uint8Array.from([...pg(8), ...pg(9), ...pg(10), ...pg(11)]), 4, img)).toBe(0);
    expect(ntagWrappedTail(Uint8Array.from([...pg(8), ...pg(9), ...pg(10), ...pg(0xa0)]), 4, img)).toBe(1); // READ 0D, AUTH0 = 0x10
    expect(ntagWrappedTail(Uint8Array.from([...pg(8), ...pg(9), ...pg(0xa0), ...pg(0xa1)]), 4, img)).toBe(2); // READ 0E
    expect(ntagWrappedTail(Uint8Array.from([...pg(8), ...pg(0xa0), ...pg(0xa1), ...pg(0xa2)]), 4, img)).toBe(3);
    // the last group of a tag (fewer than 4 pages)
    expect(ntagWrappedTail(Uint8Array.from([...pg(8), ...pg(0xa0)]), 2, img)).toBe(1);
    // pages 0.. not read: nothing to compare with
    expect(ntagWrappedTail(Uint8Array.from([...pg(8), ...pg(9), ...pg(10), ...pg(0xa0)]), 4, { ...img, unitStatus: ['denied', 'ok', 'ok', 'ok'] })).toBe(0);
    // a chance match of more pages wins (safe side: 'denied', never wrong data)
    const same = { data: Uint8Array.from([...pg(1), ...pg(1), ...pg(1), ...pg(1)]), unitStatus: img.unitStatus };
    expect(ntagWrappedTail(Uint8Array.from([...pg(8), ...pg(1), ...pg(1), ...pg(1)]), 4, same)).toBe(3);
  });
});

describe('sessionFrameRefusal: frames that freeze a PaSoRi 4.0 over a shared connection (D16)', () => {
  it('refuses Start / End Session and Switch Protocol on a raw-session reader', () => {
    expect(sessionFrameRefusal(P4, { rawSession: true }, START_SESSION)).toMatch(/D16/);
    expect(sessionFrameRefusal(P4, { rawSession: true }, END_SESSION)).toMatch(/D16/);
    expect(sessionFrameRefusal(P4, { rawSession: true }, SWITCH_A3)).toMatch(/D16/);
    // reserved part 3 P1/P2 values too
    expect(sessionFrameRefusal(P4, { rawSession: true }, hexToBytes('FFC2000300'))).toMatch(/D16/);
    expect(sessionFrameRefusal(P4, { rawSession: true }, hexToBytes('FFC2010000'))).toMatch(/D16/);
  });

  it('a PaSoRi 4.0 by name is protected even when it does not report rawSession (e.g. not Windows)', () => {
    expect(sessionFrameRefusal(P4, {}, START_SESSION)).toMatch(/D16/);
    expect(sessionFrameRefusal('Sony RC-S300/P 0', undefined, START_SESSION)).toMatch(/D16/);
  });

  it('lets through the transparent exchange and every non-part-3 APDU, and other readers', () => {
    expect(sessionFrameRefusal(P4, { rawSession: true }, EXCHANGE_GET_VERSION)).toBeNull();
    expect(sessionFrameRefusal(P4, { rawSession: true }, hexToBytes('FFCA000000'))).toBeNull();
    expect(sessionFrameRefusal(P4, { rawSession: true }, hexToBytes('FFB0000010'))).toBeNull();
    expect(sessionFrameRefusal(P4, { rawSession: true }, hexToBytes('FFC2'))).toBeNull();
    // ACS / Identiv readers open their sessions this way: not ours to refuse
    expect(sessionFrameRefusal(ACR1252, {}, START_SESSION)).toBeNull();
    expect(sessionFrameRefusal(P3, {}, START_SESSION)).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// the service against a PaSoRi 4.0
// ---------------------------------------------------------------------------

async function pasori4With(kind: TagKind): Promise<FakePcsc> {
  const f = await startWith((x) => {
    x.add(P4, true);
  });
  await f.place(P4, kind);
  await settle();
  return f;
}

describe('a PaSoRi 4.0: only an explicit operator action opens a raw session (D16)', () => {
  it('identification and the automatic read stay on the storage transport', async () => {
    const f = await pasori4With('NTAG213');
    expect(svc.getStatus()).toMatchObject({ activeReader: P4, cardState: 'ready', activeDriver: 'storage', activeRawSession: true });
    expect(svc.getStatus().card).toMatchObject({ kind: 'NTAG213', driver: 'storage', rawCommands: false, rawSession: true, kindSource: 'cc' });
    expect(f.connects.length).toBeGreaterThan(0);
    expect(f.sessions(P4)).toBe(0);

    // what the renderer's automatic read sends (no password, no details)
    await expect(svc.readTag({})).resolves.toMatchObject({ kind: 'NTAG213' });
    await expect(svc.readTag({ ntagPassword: '' })).resolves.toMatchObject({ kind: 'NTAG213' });
    await expect(svc.readTag({ details: false })).resolves.toMatchObject({ kind: 'NTAG213' });
    expect(f.sessions(P4)).toBe(0);
  });

  it('a read with a password or with the details asks for a raw session (and the error of that connect is the result)', async () => {
    const f = await pasori4With('NTAG213');
    const before = f.apdus.length;
    await expect(svc.readTag({ ntagPassword: '12345678' })).rejects.toMatchObject({ code: 'NO_CARD' });
    expect(f.connects.at(-1)).toEqual({ reader: P4, rawSession: true });
    await expect(svc.readTag({ details: true })).rejects.toMatchObject({ code: 'NO_CARD' });
    expect(f.connects.at(-1)).toEqual({ reader: P4, rawSession: true });
    expect(f.sessions(P4)).toBe(2);
    // the failed session sent nothing over storage instead
    expect(f.apdus.length).toBe(before);
  });

  it('a write without a password does not open a session; a write with one does (not READER_NO_AUTH)', async () => {
    const f = await pasori4With('NTAG213');
    const uid = svc.getStatus().card!.uid;
    const res = await svc.writeTag({ kind: 'NTAG213', expectedUid: uid, writes: [u(6, '01020304')], allowProtected: false, verify: true });
    expect(res).toMatchObject({ written: [6], failed: [], verified: true });
    expect(f.sessions(P4)).toBe(0);

    await expect(
      svc.writeTag({ kind: 'NTAG213', expectedUid: uid, writes: [u(6, '05060708')], allowProtected: false, verify: true, ntagPassword: '12345678' }),
    ).rejects.toMatchObject({ code: 'NO_CARD' });
    expect(f.connects.at(-1)).toEqual({ reader: P4, rawSession: true });
  });

  it('a backend that gives a shared connection instead: the password is refused before any APDU (never skipped)', async () => {
    const f = await pasori4With('NTAG213');
    f.sessionMode = 'shared';
    const uid = svc.getStatus().card!.uid;
    const before = f.apdus.length;
    await expect(
      svc.writeTag({ kind: 'NTAG213', expectedUid: uid, writes: [u(6, '05060708')], allowProtected: false, verify: true, ntagPassword: '12345678' }),
    ).rejects.toMatchObject({ code: 'READER_NO_AUTH' });
    expect(f.connects.at(-1)).toEqual({ reader: P4, rawSession: true });
    expect(f.apdus.length).toBe(before);
    await expect(svc.readTag({ ntagPassword: '12345678' })).rejects.toMatchObject({ code: 'READER_NO_AUTH' });
  });

  it('a FeliCa tag on a PaSoRi 4.0: the details read stays on storage, card.rawSession is false', async () => {
    const f = await pasori4With('FELICA_LITE_S');
    expect(svc.getStatus().card).toMatchObject({ kind: 'FELICA_LITE_S', rawSession: false });
    expect(svc.getStatus().activeRawSession).toBe(true);
    await expect(svc.readTag({ details: true })).resolves.toMatchObject({ kind: 'FELICA_LITE_S' });
    expect(f.sessions(P4)).toBe(0);
  });

  it('activeRawSession is known with no tag on the reader', async () => {
    await startWith((x) => {
      x.add(P4, true);
    });
    expect(svc.getStatus()).toMatchObject({ activeReader: P4, cardState: 'absent', card: null, activeDriver: 'storage', activeRawSession: true });
  });
});

describe('a PaSoRi 3.0 (no raw session): unchanged (D11)', () => {
  async function pasori3(): Promise<FakePcsc> {
    const f = await startWith((x) => {
      x.add(P3);
    });
    await f.place(P3, 'NTAG213');
    await settle();
    return f;
  }

  it('a password read / write is READER_NO_AUTH and never asks for a session', async () => {
    const f = await pasori3();
    expect(svc.getStatus()).toMatchObject({ activeRawSession: false, card: { rawSession: false, rawCommands: false } });
    await expect(svc.readTag({ ntagPassword: '12345678' })).rejects.toMatchObject({ code: 'READER_NO_AUTH' });
    const connects = f.connects.length;
    const uid = svc.getStatus().card!.uid;
    await expect(
      svc.writeTag({ kind: 'NTAG213', expectedUid: uid, writes: [u(6, '05060708')], allowProtected: false, verify: true, ntagPassword: '12345678' }),
    ).rejects.toMatchObject({ code: 'READER_NO_AUTH' });
    expect(f.connects.length).toBe(connects); // refused before connecting
    expect(f.sessions(P3)).toBe(0);
  });

  it('a details read is an ordinary storage read: no model / counter / signature', async () => {
    const f = await pasori3();
    const img = await svc.readTag({ details: true });
    expect(img.ntag).toEqual({ version: null, counter: null, signature: null });
    expect(f.sessions(P3)).toBe(0);
  });
});

describe('transmitApdu never sends a session frame to a PaSoRi 4.0 (D16)', () => {
  it('Start Session / Switch Protocol: INVALID_INPUT before connecting; the exchange is sent', async () => {
    const f = await pasori4With('NTAG213');
    advanced = true;
    const connects = f.connects.length;
    await expect(svc.transmitApdu(START_SESSION)).rejects.toMatchObject({ code: 'INVALID_INPUT' });
    await expect(svc.transmitApdu(SWITCH_A3)).rejects.toMatchObject({ code: 'INVALID_INPUT' });
    expect(f.connects.length).toBe(connects);
    expect(f.sentTo(P4).filter((a) => a.startsWith('FFC20000') || a.startsWith('FFC20002'))).toEqual([]);

    await svc.transmitApdu(hexToBytes('FFCA000000'));
    expect(f.sentTo(P4).at(-1)).toBe('FFCA000000');
    expect(f.connects.at(-1)).toEqual({ reader: P4, rawSession: false });
  });

  it('another reader may receive them (its sessions are opened this way)', async () => {
    const f = await startWith((x) => {
      x.add(ACR1252);
    });
    await f.place(ACR1252, 'NTAG213');
    await settle();
    advanced = true;
    await svc.transmitApdu(START_SESSION);
    expect(f.sentTo(ACR1252).at(-1)).toBe('FFC20000028100');
  });
});

describe('T9: no GET_VERSION (0x60 = MIFARE AUTH) to a card whose ATR says MIFARE Classic', () => {
  /** Raw frames carrying GET_VERSION: ACR122 Direct Transmit (D4 42 60) / part 3 exchange (95 01 60). */
  const getVersionFrames = (apdus: string[]) => apdus.filter((a) => a.includes('D44260') || /^FFC20001.*950160/.test(a));

  for (const reader of [ACR, ACR1252]) {
    it(`${reader}: identifying a MIFARE Classic 1K sends no GET_VERSION`, async () => {
      const f = await startWith((x) => {
        x.add(reader);
      });
      await f.place(reader, 'MIFARE_CLASSIC_1K');
      await settle();
      expect(svc.getStatus().card).toMatchObject({ kind: 'MIFARE_CLASSIC_1K' });
      expect(f.sentTo(reader).length).toBeGreaterThan(0);
      expect(getVersionFrames(f.sentTo(reader))).toEqual([]);
    });

    it(`${reader}: an NTAG still gets GET_VERSION (the filter above can fail)`, async () => {
      const f = await startWith((x) => {
        x.add(reader);
      });
      await f.place(reader, 'NTAG213');
      await settle();
      expect(getVersionFrames(f.sentTo(reader)).length).toBeGreaterThan(0);
    });
  }
});

// ---------------------------------------------------------------------------
// 2026-11-22 review of D16: F5 (R-MAIN-3 on a PaSoRi 4.0), F4 (the verify
// reconnect), INV-6 (units outside the tag)
// ---------------------------------------------------------------------------

/** FF B0 (read binary) / FF D6 (update binary) of `block`. */
const isRead = (apdu: Uint8Array) => apdu[0] === 0xff && apdu[1] === 0xb0;
const isUpdate = (apdu: Uint8Array) => apdu[0] === 0xff && apdu[1] === 0xd6;
const SW_6A82 = Uint8Array.from([0x6a, 0x82]);

/**
 * What a PaSoRi 4.0 does over storage (measured 2026-11-22): a protected page
 * answers 6A 82, and every FF B0 after it on that connection is 6A 82 too (the tag
 * is IDLE). `from`: the first protected page. Only on connection `conn`.
 */
function idleAfterRefusal(conn: number, from: number, onRefusal?: () => void) {
  let idle = false;
  return (_reader: string, apdu: Uint8Array, c: number): Uint8Array | null => {
    if (c !== conn || !(isRead(apdu) || isUpdate(apdu))) return null;
    if (idle) return SW_6A82;
    if (apdu[3] >= from) {
      idle = true;
      onRefusal?.();
      return SW_6A82;
    }
    return null;
  };
}

/**
 * A tag read-protected from page `from` (PROT = 1, no password) as a PaSoRi 4.0
 * answers over storage, on EVERY connection: 6A 82 for a page from `from` on, and
 * that connection's tag is IDLE afterwards (every FF B0 / FF D6 6A 82).
 */
function protectedOn4(from: number, onRefusal?: () => void) {
  const idle = new Set<number>();
  return (_reader: string, apdu: Uint8Array, c: number): Uint8Array | null => {
    if (!(isRead(apdu) || isUpdate(apdu))) return null;
    if (idle.has(c)) return SW_6A82;
    if (apdu[3] >= from) {
      idle.add(c);
      onRefusal?.();
      return SW_6A82;
    }
    return null;
  };
}

/** The simulator tag behind the fake PaSoRi 4.0. */
const tagOn = (f: FakePcsc) => f.map.get(P4)!.tag!.tag!;

describe('F5: a PaSoRi 4.0 read with a refusal checks over a new connection that the tag is still there', () => {
  it('the tag answers again: the refusal stands (protected pages "denied"), read over storage only', async () => {
    const f = await pasori4With('NTAG213');
    const base = f.connects.length;
    f.transmitHook = protectedOn4(16);
    const img = await svc.readTag({});
    expect(img.unitStatus[4]).toBe('ok');
    expect(img.unitStatus[15]).toBe('ok');
    expect(img.unitStatus.slice(16).every((s) => s === 'denied')).toBe(true);
    expect(Array.from(img.data.subarray(16 * 4)).every((b) => b === 0)).toBe(true);
    // the read, then one new connection for the check (it read the CC page 3 again,
    // and the first refused group - B-5 - which is refused there as well)
    expect(f.connects.slice(base)).toEqual([
      { reader: P4, rawSession: false },
      { reader: P4, rawSession: false },
    ]);
    expect(f.sentTo(P4).filter((a) => a === 'FFB0001010').length, 'page 16 asked once per connection').toBe(2);
    expect(f.sessions(P4)).toBe(0);
  });

  it('B-5: a refusal that the new connection does not repeat was a passing error - the refused groups are read again', async () => {
    const f = await pasori4With('NTAG213');
    const uid = svc.getStatus().card!.uid;
    await svc.writeTag({ kind: 'NTAG213', expectedUid: uid, writes: [u(8, '11111111'), u(9, '22222222'), u(12, '33333333'), u(39, '44444444')], allowProtected: false, verify: false });
    const truth = new Uint8Array(tagOn(f).image);
    const base = f.connects.length;
    // page 8 does not answer once (the edge of the field): the tag is IDLE for the rest of that connection
    f.transmitHook = idleAfterRefusal(base, 8);
    const img = await svc.readTag({});
    expect(img.unitStatus.every((s) => s === 'ok')).toBe(true);
    expect(bytesToHex(img.data.subarray(8 * 4, 40 * 4))).toBe(bytesToHex(truth.subarray(8 * 4, 40 * 4)));
    expect(f.connects.length - base).toBe(2);
  });

  it('B-5: a group read again that runs past AUTH0 keeps the wrapped pages (the pages from page 0) "denied"', async () => {
    const f = await pasori4With('NTAG213');
    const uid = svc.getStatus().card!.uid;
    await svc.writeTag({ kind: 'NTAG213', expectedUid: uid, writes: [u(8, '11111111'), u(9, '22222222')], allowProtected: false, verify: false });
    const truth = new Uint8Array(tagOn(f).image);
    const base = f.connects.length;
    const first = idleAfterRefusal(base, 8);
    // over the new connection the tag is protected from page 10 (AUTH0 = 10, PROT = 1):
    // FF B0 08 answers pages 8, 9 and then pages 0, 1 (measured wrap), FF B0 from 10 on 6A 82
    f.transmitHook = (r, apdu, c) => {
      if (c === base) return first(r, apdu, c);
      if (c === base + 1 && isRead(apdu) && apdu[3] === 8) return Uint8Array.from([...truth.subarray(32, 40), ...truth.subarray(0, 8), 0x90, 0x00]);
      if (c === base + 1 && isRead(apdu) && apdu[3] >= 10) return SW_6A82;
      return null;
    };
    const img = await svc.readTag({});
    expect(img.unitStatus.slice(0, 10).every((s) => s === 'ok')).toBe(true);
    expect(bytesToHex(img.data.subarray(32, 40))).toBe('1111111122222222');
    expect(img.unitStatus.slice(10).every((s) => s === 'denied'), 'pages 10, 11 came back as pages 0, 1').toBe(true);
    expect(Array.from(img.data.subarray(40)).every((b) => b === 0)).toBe(true);
  });

  it('the tag is gone after the refusal: the whole read fails with CARD_REMOVED (CARD-4), not "protected" pages', async () => {
    const f = await pasori4With('NTAG213');
    const base = f.connects.length;
    f.transmitHook = idleAfterRefusal(base, 16, () => {
      f.map.get(P4)!.present = false; // lifted: what a 4.0 answers then is not measured - 6A 82 here
    });
    await expect(svc.readTag({})).rejects.toMatchObject({ code: 'CARD_REMOVED' });
  });

  it('another tag answers the new connection: CARD_REMOVED (the pages read are not of one tag)', async () => {
    const f = await pasori4With('NTAG213');
    const base = f.connects.length;
    f.transmitHook = idleAfterRefusal(base, 16, () => {
      const other = createSimulatorBackend();
      other.setEnabled(true, 'NTAG213');
      other.present = true;
      f.map.get(P4)!.tag = other;
    });
    await expect(svc.readTag({})).rejects.toMatchObject({ code: 'CARD_REMOVED' });
  });

  it('a PaSoRi 3.0 (63 00 refusals, no idling) keeps its in-read check and needs no new connection', async () => {
    const f = await startWith((x) => {
      x.add(P3);
    });
    await f.place(P3, 'NTAG213');
    await settle();
    const base = f.connects.length;
    f.transmitHook = (_r, apdu, c) => (c === base && isRead(apdu) && apdu[3] >= 16 ? Uint8Array.from([0x63, 0x00]) : null);
    const img = await svc.readTag({});
    expect(img.unitStatus[16]).toBe('denied');
    expect(f.connects.length - base).toBe(1);
  });
});

describe('F4: the verify read-back after a refusal cannot reconnect - writeTag resolves (contract: it rejects only before writing)', () => {
  // NO_CARD (the tag is gone): B-4 - the refused page was not the tag's own refusal, its result is unknown.
  for (const [code, aborted, refusedAs] of [
    ['READER_IN_USE', null, 'ACCESS_DENIED'],
    ['READ_FAILED', null, 'ACCESS_DENIED'],
    ['NO_CARD', 'CARD_REMOVED', 'CARD_REMOVED'],
  ] as const) {
    it(`reconnect fails with ${code}: written as it is, not verified${aborted ? `, aborted ${aborted}` : ''}`, async () => {
      const f = await pasori4With('NTAG213');
      const uid = svc.getStatus().card!.uid;
      const base = f.connects.length;
      f.transmitHook = idleAfterRefusal(base, 16);
      f.connectHook = (_r, c) => (c === base + 1 ? new OpError(code, 'fake') : null);
      const res = await svc.writeTag({ kind: 'NTAG213', expectedUid: uid, writes: [u(8, '11223344'), u(16, '55667788')], allowProtected: false, verify: true });
      expect(res).toMatchObject({ written: [8], failed: [{ unit: 16, error: refusedAs }], verified: false, mismatched: [], aborted, notAttempted: [] });
      expect(f.connects.length - base).toBe(2); // no other read-back was tried
    });
  }
});

describe('B-4 / N4: a PaSoRi 4.0 write with a refusal checks over a new connection that the same tag is still there', () => {
  const W = () => [u(8, '11223344'), u(16, '55667788')];

  it('the tag answers again (no verify asked): the refusal stands, checked over one new connection', async () => {
    const f = await pasori4With('NTAG213');
    const uid = svc.getStatus().card!.uid;
    const base = f.connects.length;
    const sent: { c: number; apdu: string }[] = [];
    const prot = protectedOn4(16);
    f.transmitHook = (r, apdu, c) => {
      sent.push({ c, apdu: bytesToHex(apdu) });
      return prot(r, apdu, c);
    };
    const res = await svc.writeTag({ kind: 'NTAG213', expectedUid: uid, writes: W(), allowProtected: false, verify: false });
    expect(res).toMatchObject({ written: [8], failed: [{ unit: 16, error: 'ACCESS_DENIED' }], verified: null, aborted: null, notAttempted: [] });
    expect(f.connects.slice(base)).toEqual([
      { reader: P4, rawSession: false },
      { reader: P4, rawSession: false },
    ]);
    // the check read the UID and the CC page over the new connection, nothing else
    expect(sent.filter((x) => x.c === base + 1).map((x) => x.apdu)).toEqual(['FFCA000000', 'FFB0000310']);
  });

  it('with verify: the check and the read-back share the new connection', async () => {
    const f = await pasori4With('NTAG213');
    const uid = svc.getStatus().card!.uid;
    const base = f.connects.length;
    f.transmitHook = protectedOn4(16);
    const res = await svc.writeTag({ kind: 'NTAG213', expectedUid: uid, writes: W(), allowProtected: false, verify: true });
    expect(res).toMatchObject({ written: [8], failed: [{ unit: 16, error: 'ACCESS_DENIED' }], verified: true, mismatched: [], aborted: null });
    expect(f.connects.length - base).toBe(2);
  });

  it('lifted at the refused page, no verify asked: CARD_REMOVED, and that page is "result unknown" (not "protected")', async () => {
    const f = await pasori4With('NTAG213');
    const uid = svc.getStatus().card!.uid;
    f.transmitHook = protectedOn4(16, () => {
      f.map.get(P4)!.present = false; // what a 4.0 answers for a tag that left is not measured - 6A 82 here
    });
    const res = await svc.writeTag({ kind: 'NTAG213', expectedUid: uid, writes: W(), allowProtected: false, verify: false });
    expect(res).toMatchObject({ written: [8], failed: [{ unit: 16, error: 'CARD_REMOVED' }], verified: null, aborted: 'CARD_REMOVED', notAttempted: [] });
  });

  it('lifted before the first page was written: CARD_REMOVED as well (not "nothing written: protected")', async () => {
    const f = await pasori4With('NTAG213');
    const uid = svc.getStatus().card!.uid;
    f.transmitHook = protectedOn4(16, () => {
      f.map.get(P4)!.present = false;
    });
    const res = await svc.writeTag({ kind: 'NTAG213', expectedUid: uid, writes: [u(16, '55667788'), u(17, '01020304')], allowProtected: false, verify: true });
    expect(res).toMatchObject({
      written: [],
      failed: [
        { unit: 16, error: 'CARD_REMOVED' },
        { unit: 17, error: 'CARD_REMOVED' },
      ],
      verified: false,
      aborted: 'CARD_REMOVED',
    });
  });

  it('N4: another tag answers the new connection - CARD_REMOVED, its pages are never compared (even when they happen to match)', async () => {
    const f = await pasori4With('NTAG213');
    const uid = svc.getStatus().card!.uid;
    f.transmitHook = protectedOn4(16, () => {
      const other = createSimulatorBackend();
      other.setEnabled(true, 'NTAG213');
      other.present = true;
      f.map.get(P4)!.tag = other; // page 8 of a fresh tag is 00 00 00 00, like what is written
    });
    const res = await svc.writeTag({ kind: 'NTAG213', expectedUid: uid, writes: [u(8, '00000000'), u(16, '55667788')], allowProtected: false, verify: true });
    expect(res).toMatchObject({ written: [8], failed: [{ unit: 16, error: 'CARD_REMOVED' }], verified: false, mismatched: [], aborted: 'CARD_REMOVED' });
  });
});

describe('INV-6: a unit outside the tag is refused before anything is sent (I1/I2)', () => {
  it('NTAG213: unit 256 (= page 0 in the storage / ACR122 framing), 45, -1, 4.5 -> INVALID_INPUT', async () => {
    const f = await pasori4With('NTAG213');
    advanced = true;
    const uid = svc.getStatus().card!.uid;
    const connects = f.connects.length;
    for (const unit of [256, 257, 45, -1, 4.5]) {
      await expect(
        svc.writeTag({ kind: 'NTAG213', expectedUid: uid, writes: [{ unit, data: hexToBytes('04112233') }], allowProtected: true, verify: false }),
        `unit ${unit}`,
      ).rejects.toMatchObject({ code: 'INVALID_INPUT' });
    }
    expect(f.connects.length).toBe(connects);
    // the last page of the tag is still writable as before
    await expect(
      svc.writeTag({ kind: 'NTAG213', expectedUid: uid, writes: [u(39, '00000000')], allowProtected: false, verify: false }),
    ).resolves.toMatchObject({ written: [39] });
  });

  it('MIFARE 1K: block 64 is outside the tag', async () => {
    const f = await startWith((x) => {
      x.add(ACR);
    });
    await f.place(ACR, 'MIFARE_CLASSIC_1K');
    await settle();
    await expect(
      svc.writeTag({ kind: 'MIFARE_CLASSIC_1K', writes: [{ unit: 64, data: new Uint8Array(16) }], allowProtected: true, verify: false }),
    ).rejects.toMatchObject({ code: 'INVALID_INPUT' });
  });
});

describe('D16-RAW-5: the service tells the ReaderIo the NTAG model before a read / write', () => {
  it('readTag / writeTag call setNtagKind with the identified model', async () => {
    const { ReaderIo } = await import('../src/main/nfc/driver');
    const spy = vi.spyOn(ReaderIo.prototype, 'setNtagKind');
    try {
      await pasori4With('NTAG215');
      const uid = svc.getStatus().card!.uid;
      spy.mockClear();
      await svc.readTag({});
      expect(spy).toHaveBeenCalledWith('NTAG215');
      spy.mockClear();
      await svc.writeTag({ kind: 'NTAG215', expectedUid: uid, writes: [u(6, '01020304')], allowProtected: false, verify: false });
      expect(spy).toHaveBeenCalledWith('NTAG215');
    } finally {
      spy.mockRestore();
    }
  });
});

describe('D16: the UID check after one of our raw sessions is quiet', () => {
  it('a card-changed right after a session re-checks without the identify busy flash; later ones are not quiet', async () => {
    const f = await startWith((x) => {
      x.add(P4, true);
      x.sessionMode = 'session';
    });
    await f.place(P4, 'NTAG213');
    await settle();
    expect(svc.getStatus().cardState).toBe('ready');
    const card = svc.getStatus().card;

    const busy: string[] = [];
    const off = svc.onStatus((st) => {
      if (st.busy) busy.push(st.busy.op);
    });
    const det = await svc.readTag({ details: true });
    expect(det.ntag?.version).toBe('0004040201000F03');
    expect(f.sessions(P4)).toBe(1);
    busy.length = 0;

    // the backend reports the tag back after the session (PCSC-1): checked quietly
    f.listener?.({ type: 'card-changed', reader: P4, atr: f.map.get(P4)!.atr! });
    await settle(1500);
    expect(busy).not.toContain('identify');
    expect(svc.getStatus()).toMatchObject({ cardState: 'ready' });
    expect(svc.getStatus().card?.uid).toBe(card?.uid);

    // long after the session, a card-changed is a real "was it swapped?" check: not quiet
    await settle(7000);
    busy.length = 0;
    f.listener?.({ type: 'card-changed', reader: P4, atr: f.map.get(P4)!.atr! });
    await settle(1500);
    expect(busy).toContain('identify');
    expect(svc.getStatus().cardState).toBe('ready');
    off();
  });

  it('N3: a session that could not be opened (Switch found no tag) - its card-changed is checked quietly too', async () => {
    await pasori4With('NTAG213'); // sessionMode 'no-card'
    await settle(7000);
    const busy: string[] = [];
    const off = svc.onStatus((st) => {
      if (st.busy) busy.push(st.busy.op);
    });
    // the backend started a session, the Switch found no tag; it ends the session and reports the tag back
    await expect(svc.readTag({ ntagPassword: '12345678' })).rejects.toMatchObject({ code: 'NO_CARD' });
    busy.length = 0;
    fake.listener?.({ type: 'card-changed', reader: P4, atr: fake.map.get(P4)!.atr! });
    await settle(1500);
    expect(busy).not.toContain('identify');
    expect(svc.getStatus().cardState).toBe('ready');
    off();
  });
});

describe('N2: the passwords a tag refused are forgotten on a card-changed that is not our own session', () => {
  const WRONG = 'DEADBEEF';

  it('kept on the card-changed right after our session; forgotten on a later one (a quick re-placement)', async () => {
    const f = await startWith((x) => {
      x.add(P4, true);
      x.sessionMode = 'session';
    });
    await f.place(P4, 'NTAG213');
    await settle();
    const img = await svc.readTag({});
    const writes = buildNtagPasswordWrites('NTAG213', img.data, { password: '12345678', pack: 'ABCD', auth0: 16, protectRead: true, authLimit: 0 });
    expect((await svc.writeTag({ kind: 'NTAG213', expectedUid: img.uid, writes, allowProtected: true, verify: false })).failed).toEqual([]);
    const tries = () => tagOn(f).pwdAuthFailures;
    const t0 = tries();

    expect((await svc.readTag({ ntagPassword: WRONG })).unitStatus[16]).toBe('denied');
    expect(tries() - t0).toBe(1);
    expect(f.sessions(P4)).toBe(1);

    // the backend reports the tag back after that session (PCSC-1): the memory is kept
    f.listener?.({ type: 'card-changed', reader: P4, atr: f.map.get(P4)!.atr! });
    await settle(1500);
    expect((await svc.readTag({ ntagPassword: WRONG })).unitStatus[16]).toBe('denied');
    expect(tries() - t0, 'not sent again after our own session').toBe(1);

    // long after any session: lifted and placed again faster than a poll -> sent again (as the texts say)
    await settle(7000);
    f.listener?.({ type: 'card-changed', reader: P4, atr: f.map.get(P4)!.atr! });
    await settle(1500);
    expect(svc.getStatus().cardState).toBe('ready');
    expect((await svc.readTag({ ntagPassword: WRONG })).unitStatus[16]).toBe('denied');
    expect(tries() - t0, 'sent again after the re-placement').toBe(2);
  });
});

