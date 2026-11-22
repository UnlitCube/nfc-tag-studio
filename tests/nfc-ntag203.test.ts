// NTAG203 in main (2026-11-22): the virtual NTAG203, the NTAG203 / NTAG213 probe, the
// service's identification (CC E1 10 12 00 is shared with the NTAG213), reads and writes
// (42 pages, no password, no GET_VERSION / READ_CNT / READ_SIG, the one-way counter) and
// the Sony PaSoRi 4.0 look-alike (a refused probe idles the tag). Measured on a real
// NTAG203 + PaSoRi 4.0: CC E1 10 12 00, FF B0 00 28 10 -> pages 40 41 + 0 1, FF B0 00 2C
// -> 6A 82, GET_VERSION -> no answer (C0 .. 63 00).
// No PC/SC is started (init.pcsc = false): no APDU reaches a real reader.
// Run: node scripts/run-vitest.cjs run tests/nfc-ntag203.test.ts
import { afterEach, describe, expect, it } from 'vitest';
import { createSimulatorBackend, type SimulatorBackend } from '../src/main/nfc/simulator';
import { createNfcService } from '../src/main/nfc/service';
import type { NfcService, NfcServiceDeps } from '../src/main/nfc/contract';
import type { CardConnection } from '../src/main/nfc/backend';
import { ReaderIo } from '../src/main/nfc/driver';
import { ntagGetVersionBytes, probeNtag203 } from '../src/main/nfc/ntag';
import { apduReadBinary, apduUpdateBinary, NTAG_CMD, ntagFastRead, ntagGetVersion, ntagPwdAuth, ntagRead, ntagReadCnt, ntagReadSig, ntagWrite, splitResponse, swHex } from '../src/main/nfc/apdu';
import { OpError } from '../src/main/errors';
import { factoryImage, kindHintFromAtr, ntagPages, specFor, type TagKind } from '../src/shared/tags';
import type { ReaderStatus, UnitWrite } from '../src/shared/types';
import { bytesToHex, hexToBytes } from '../src/shared/hex';
import { VIRTUAL_READER_NAME } from '../src/shared/reader';

function deps(): NfcServiceDeps {
  return { resolveKeys: () => [], allKeyIds: () => [], log() {}, isAdvancedMode: () => true };
}

function statusWhere(svc: NfcService, pred: (s: ReaderStatus) => boolean, ms = 3000): Promise<ReaderStatus> {
  return new Promise((resolve, reject) => {
    const now = svc.getStatus();
    if (pred(now)) return resolve(now);
    const t = setTimeout(() => {
      off();
      reject(new Error(`status never matched; last: ${JSON.stringify({ state: svc.getStatus().cardState, kind: svc.getStatus().card?.kind })}`));
    }, ms);
    const off = svc.onStatus((s) => {
      if (!pred(s)) return;
      clearTimeout(t);
      off();
      resolve(s);
    });
  });
}

const w = (unit: number, hex: string): UnitWrite => ({ unit, data: hexToBytes(hex) });
const pageHex = (img: Uint8Array, p: number) => bytesToHex(img.subarray(p * 4, p * 4 + 4));

async function codeOf(p: Promise<unknown>): Promise<string> {
  try {
    await p;
    return 'resolved';
  } catch (e) {
    return e instanceof OpError ? e.code : String(e);
  }
}

/** The simulator with a tag of `kind` placed (image edited by `edit` before the first connection). */
async function simWith(kind: TagKind, opts: { pasori4?: boolean; edit?: (img: Uint8Array) => void } = {}): Promise<SimulatorBackend> {
  const sim = createSimulatorBackend();
  await sim.start(() => {});
  if (opts.pasori4) sim.setRawSession(true);
  sim.setEnabled(true, kind);
  opts.edit?.(sim.tag!.image);
  sim.tap(true);
  return sim;
}

/** NTAG213 read + write protection from `auth0` on (PROT = 1), no password needed to set it in the image. */
function protect213(auth0: number) {
  return (img: Uint8Array): void => {
    const p = ntagPages('NTAG213');
    img[p.cfg0 * 4 + 3] = auth0;
    img[p.cfg1 * 4] |= 0x80;
  };
}

/** The 7-byte UID + BCC0 as pages 0-1 (what an NTAG203's READ 28 returns after page 41). */
function header(uid: Uint8Array): string {
  return bytesToHex(Uint8Array.from([uid[0], uid[1], uid[2], 0x88 ^ uid[0] ^ uid[1] ^ uid[2], uid[3], uid[4], uid[5], uid[6]]));
}

// ---------------------------------------------------------------------------
// the virtual NTAG203
// ---------------------------------------------------------------------------

describe('virtual NTAG203 (simulator)', () => {
  it('42 pages, a 7-byte UID, CC E1 10 12 00, Lock Control TLV 01 03 A0 10 44, the storage ATR of an NTAG213', async () => {
    const sim = await simWith('NTAG203');
    const tag = sim.tag!;
    expect(tag.uid).toHaveLength(7);
    expect(tag.image).toHaveLength(42 * 4);
    expect(Array.from(tag.image)).toEqual(Array.from(factoryImage('NTAG203', tag.uid)));
    expect(pageHex(tag.image, 3)).toBe('E1101200');
    expect(bytesToHex(tag.image.subarray(16, 24))).toBe('0103A0104403' + '00FE');
    expect(pageHex(tag.image, 40)).toBe('00000000');
    expect(pageHex(tag.image, 41)).toBe('00000000');
    const conn = await sim.connect(VIRTUAL_READER_NAME);
    expect(kindHintFromAtr(conn.atr)).toBe('TYPE2');
    const ntag213 = await simWith('NTAG213');
    expect(bytesToHex(conn.atr)).toBe(bytesToHex((await ntag213.connect(VIRTUAL_READER_NAME)).atr));
  });

  it('a READ / FF B0 from page 40 returns pages 40, 41 and then pages 0, 1 (measured); one from page 42 on is refused', async () => {
    const sim = await simWith('NTAG203');
    const uid = sim.tag!.uid;
    const raw = new ReaderIo(await sim.connect(VIRTUAL_READER_NAME), 'acr122');
    expect(bytesToHex(await raw.raw(ntagRead(0x28)))).toBe('0000000000000000' + header(uid));
    expect(bytesToHex(await raw.raw(ntagRead(0x29)))).toBe('00000000' + header(uid) + pageHex(sim.tag!.image, 2));
    expect(await codeOf(raw.raw(ntagRead(0x2a)))).toBe('ACCESS_DENIED');
    const storage = await sim.connect(VIRTUAL_READER_NAME);
    const r = splitResponse(await storage.transmit(apduReadBinary(0x28, 16)));
    expect(swHex(r.sw)).toBe('9000');
    expect(bytesToHex(r.data)).toBe('0000000000000000' + header(uid));
    expect(swHex(splitResponse(await storage.transmit(apduReadBinary(0x2c, 16))).sw)).toBe('6982');
  });

  it('PaSoRi 4.0 look-alike: FF B0 00 2C 10 -> 6A 82 (measured) and the tag stays IDLE on that connection', async () => {
    const sim = await simWith('NTAG203', { pasori4: true });
    const conn = await sim.connect(VIRTUAL_READER_NAME);
    expect(swHex(splitResponse(await conn.transmit(apduReadBinary(0x28, 16))).sw)).toBe('9000');
    expect(swHex(splitResponse(await conn.transmit(apduReadBinary(0x2c, 16))).sw)).toBe('6A82');
    expect(swHex(splitResponse(await conn.transmit(apduReadBinary(0x04, 16))).sw)).toBe('6A82');
    const again = await sim.connect(VIRTUAL_READER_NAME);
    expect(swHex(splitResponse(await again.transmit(apduReadBinary(0x04, 16))).sw)).toBe('9000');
  });

  it('knows READ and WRITE only: GET_VERSION, FAST_READ, PWD_AUTH, READ_CNT, READ_SIG are NAKed', async () => {
    const sim = await simWith('NTAG203');
    const io = new ReaderIo(await sim.connect(VIRTUAL_READER_NAME), 'acr122');
    expect(await ntagGetVersionBytes(io)).toBeNull();
    for (const cmd of [ntagGetVersion(), ntagFastRead(4, 7), ntagPwdAuth(hexToBytes('FFFFFFFF')), ntagReadCnt(0x02), ntagReadSig()]) {
      expect(await codeOf(io.raw(cmd)), bytesToHex(cmd)).toBe('ACCESS_DENIED');
    }
    expect(bytesToHex(await io.raw(ntagWrite(4, hexToBytes('11223344'))))).toBe('0A');
    expect(pageHex(sim.tag!.image, 4)).toBe('11223344');
  });

  it('raw session (PaSoRi 4.0 look-alike): GET_VERSION is refused, READ 28 wraps, READ 2A is refused', async () => {
    const sim = await simWith('NTAG203', { pasori4: true });
    const io = new ReaderIo(await sim.connect(VIRTUAL_READER_NAME, { rawSession: true }), 'storage');
    const uid = await io.getUid();
    expect(bytesToHex(uid)).toBe(sim.tag!.uidHex);
    expect(await ntagGetVersionBytes(io)).toBeNull();
    const r = await io.readBinarySw(0x28, 16);
    expect(bytesToHex(r.data)).toBe('0000000000000000' + header(uid));
    expect(swHex((await io.readBinarySw(0x2a, 16)).sw)).toBe('6982');
  });

  it('the counter (page 41) is one-way: the first WRITE sets it, later ones only add 1-15; it never goes back', async () => {
    const sim = await simWith('NTAG203');
    const conn = await sim.connect(VIRTUAL_READER_NAME);
    const put = async (hex: string) => swHex(splitResponse(await conn.transmit(apduUpdateBinary(41, hexToBytes(hex)))).sw);
    expect(await put('00000000')).toBe('6982'); // a start value of 0 is not one
    expect(await put('05000000')).toBe('9000');
    expect(pageHex(sim.tag!.image, 41)).toBe('05000000');
    expect(await put('03000000')).toBe('9000'); // + 3
    expect(pageHex(sim.tag!.image, 41)).toBe('08000000');
    expect(await put('10000000')).toBe('6982'); // a step above 15
    expect(await put('00000000')).toBe('6982'); // back to 0: never
    expect(pageHex(sim.tag!.image, 41)).toBe('08000000');
    const io = new ReaderIo(await sim.connect(VIRTUAL_READER_NAME), 'acr122');
    expect(await codeOf(io.raw(ntagWrite(41, hexToBytes('01000000'))))).toBe('resolved');
    expect(pageHex(sim.tag!.image, 41)).toBe('09000000');
  });
});

// ---------------------------------------------------------------------------
// probeNtag203
// ---------------------------------------------------------------------------

/** A connection that answers FF CA with `uid` and FF B0 00 28 with `answer` (or throws it). */
function fakeConn(uid: Uint8Array, answer: Uint8Array | OpError): CardConnection {
  return {
    readerName: 'Fake Reader 0',
    atr: new Uint8Array(0),
    async transmit(apdu) {
      if (apdu[1] === 0xca) return Uint8Array.from([...uid, 0x90, 0x00]);
      if (answer instanceof OpError) throw answer;
      return answer;
    },
    async disconnect() {},
  };
}

describe('probeNtag203: NTAG203 or NTAG213 (the same CC and ATR)', () => {
  it.each(['storage', 'acr122'] as const)('%s: an NTAG203 (the read wraps to pages 0-1) / a factory NTAG213 (pages 40-43)', async (driver) => {
    const n203 = await simWith('NTAG203');
    expect(await probeNtag203(new ReaderIo(await n203.connect(VIRTUAL_READER_NAME), driver), n203.tag!.uid)).toBe('NTAG203');
    const n213 = await simWith('NTAG213');
    expect(await probeNtag203(new ReaderIo(await n213.connect(VIRTUAL_READER_NAME), driver), n213.tag!.uid)).toBe('NTAG213');
  });

  it('an NTAG213 that refuses the read (PROT = 1, AUTH0 = 0x10): NTAG213 - an NTAG203 never refuses one; on a PaSoRi 4.0 the tag is IDLE after it', async () => {
    const sim = await simWith('NTAG213', { edit: protect213(0x10) });
    expect(await probeNtag203(new ReaderIo(await sim.connect(VIRTUAL_READER_NAME), 'storage'), sim.tag!.uid)).toBe('NTAG213');
    const p4 = await simWith('NTAG213', { pasori4: true, edit: protect213(0x10) });
    // The service tells ReaderIo so for a reader with ReaderInfo.rawSession (the look-alike keeps the virtual name).
    const io = new ReaderIo(await p4.connect(VIRTUAL_READER_NAME), 'storage', { refusalIdlesTag: true });
    expect(await probeNtag203(io, p4.tag!.uid)).toBe('NTAG213');
    expect(io.refusalIdled).toBe(true);
  });

  it('an NTAG213 with PROT = 1 and AUTH0 = 0x2A wraps after page 41 like an NTAG203 - its CFG0 (AUTH0 0x2A) tells it apart', async () => {
    const sim = await simWith('NTAG213', { edit: protect213(0x2a) });
    const io = new ReaderIo(await sim.connect(VIRTUAL_READER_NAME), 'storage');
    const r = await io.readBinarySw(0x28, 16);
    expect(bytesToHex(r.data.subarray(8, 16))).toBe(header(sim.tag!.uid)); // the same wrap as an NTAG203's
    expect(await probeNtag203(io, sim.tag!.uid)).toBe('NTAG213');
  });

  it("'unknown' when nothing decides (another status word, a short answer, a transport error); the tag gone is thrown", async () => {
    const uid = hexToBytes('04112233445566');
    expect(await probeNtag203(new ReaderIo(fakeConn(uid, hexToBytes('6F00')), 'storage'), uid)).toBe('unknown');
    expect(await probeNtag203(new ReaderIo(fakeConn(uid, hexToBytes('00000000000000009000')), 'storage'), uid)).toBe('unknown');
    expect(await probeNtag203(new ReaderIo(fakeConn(uid, new OpError('READ_FAILED', 'x')), 'storage'), uid)).toBe('unknown');
    expect(await codeOf(probeNtag203(new ReaderIo(fakeConn(uid, new OpError('CARD_REMOVED', 'x')), 'storage'), uid))).toBe('CARD_REMOVED');
    // A refusal (63 00, PaSoRi 3.0 style): NTAG213.
    expect(await probeNtag203(new ReaderIo(fakeConn(uid, hexToBytes('6300')), 'storage'), uid)).toBe('NTAG213');
    // A UID that is not 7 bytes cannot be compared: NTAG213 (the old behaviour).
    expect(await probeNtag203(new ReaderIo(fakeConn(uid, hexToBytes('9000')), 'storage'), hexToBytes('04112233'))).toBe('NTAG213');
  });
});

// ---------------------------------------------------------------------------
// the service
// ---------------------------------------------------------------------------

let svc: NfcService | null = null;
afterEach(async () => {
  await svc?.dispose();
  svc = null;
});

async function serviceOn(sim: SimulatorBackend, driverMode: 'auto' | 'storage' = 'auto'): Promise<NfcService> {
  svc = createNfcService(deps(), { pcsc: false, simulator: sim, driverMode });
  return svc;
}

async function placed(kind: TagKind, opts: { driverMode?: 'auto' | 'storage'; pasori4?: boolean; edit?: (img: Uint8Array) => void } = {}) {
  const sim = createSimulatorBackend();
  if (opts.pasori4) sim.setRawSession(true);
  const s = await serviceOn(sim, opts.driverMode ?? (opts.pasori4 ? 'storage' : 'auto'));
  await s.setSimulator({ enabled: true, kind });
  if (opts.edit) {
    await s.simulatorTap(false);
    opts.edit(sim.tag!.image);
  }
  await s.simulatorTap(true);
  const st = await statusWhere(s, (x) => x.cardState === 'ready' || x.cardState === 'error' || x.cardState === 'unsupported');
  return { sim, svc: s, st };
}

describe('service: the NTAG203 is told apart from the NTAG213', () => {
  it.each(['auto', 'storage'] as const)('driver %s: an NTAG203 is an NTAG203 (source cc, no GET_VERSION answer)', async (driverMode) => {
    const { st } = await placed('NTAG203', { driverMode });
    expect(st.cardState).toBe('ready');
    expect(st.card).toMatchObject({ kind: 'NTAG203', kindSource: 'cc', version: null });
  });

  it('an NTAG213 stays an NTAG213: GET_VERSION on a raw driver, the probe on a storage reader, a read-protected one too', async () => {
    expect((await placed('NTAG213')).st.card).toMatchObject({ kind: 'NTAG213', kindSource: 'version' });
    await svc!.dispose();
    expect((await placed('NTAG213', { driverMode: 'storage' })).st.card).toMatchObject({ kind: 'NTAG213', kindSource: 'cc' });
    await svc!.dispose();
    expect((await placed('NTAG213', { driverMode: 'storage', edit: protect213(0x10) })).st.card).toMatchObject({ kind: 'NTAG213', kindSource: 'cc' });
  });

  it('a probe that cannot decide is retried - the tag is not guessed (here: one 6F 00, then the real answer)', async () => {
    const sim = createSimulatorBackend();
    let spoil = 1;
    const connect = sim.connect.bind(sim);
    sim.connect = async (name, o) => {
      const c = await connect(name, o);
      const transmit = c.transmit.bind(c);
      c.transmit = async (apdu) => {
        if (apdu[1] === 0xb0 && apdu[3] === 0x28 && spoil > 0) {
          spoil--;
          return hexToBytes('6F00');
        }
        return transmit(apdu);
      };
      return c;
    };
    const s = await serviceOn(sim, 'storage');
    const seen: string[] = [];
    s.onStatus((x) => seen.push(`${x.cardState}:${x.card?.kind ?? '-'}:${x.cardRetrying ? 'retry' : ''}`));
    await s.setSimulator({ enabled: true, kind: 'NTAG203' });
    await s.simulatorTap(true);
    const st = await statusWhere(s, (x) => x.cardState === 'ready');
    expect(st.card?.kind).toBe('NTAG203');
    expect(seen.some((x) => x.startsWith('ready:NTAG213'))).toBe(false);
    expect(seen).toContain('detecting:-:retry');
  });
});

describe('service: reading and writing an NTAG203', () => {
  it('reads 42 pages, all ok, the bytes on the tag; no NTAG21x extras; no GET_VERSION in the read beyond the identification, no READ_CNT / READ_SIG / PWD_AUTH, also with details', async () => {
    const { sim, svc: s } = await placed('NTAG203');
    sim.tag!.rawOpcodes.length = 0;
    const img = await s.readTag({});
    expect(img.kind).toBe('NTAG203');
    expect(img.unitStatus).toHaveLength(42);
    expect(img.unitStatus.every((u) => u === 'ok')).toBe(true);
    expect(Array.from(img.data)).toEqual(Array.from(sim.tag!.image));
    expect(img.ntag).toBeUndefined();
    const det = await s.readTag({ details: true });
    expect(det.ntag).toBeUndefined();
    // The identification of each read sends GET_VERSION (raw driver: an NTAG213 answers it); nothing else is.
    const ops = sim.tag!.rawOpcodes;
    expect(ops.filter((o) => o === NTAG_CMD.GET_VERSION)).toHaveLength(2);
    for (const o of [NTAG_CMD.READ_CNT, NTAG_CMD.READ_SIG, NTAG_CMD.PWD_AUTH, NTAG_CMD.FAST_READ]) expect(ops).not.toContain(o);
  });

  it('a password: refused (INVALID_INPUT) and never sent - read and write', async () => {
    const { sim, svc: s, st } = await placed('NTAG203');
    const before = Array.from(sim.tag!.image);
    sim.tag!.rawOpcodes.length = 0;
    expect(await codeOf(s.readTag({ ntagPassword: 'FFFFFFFF' }))).toBe('INVALID_INPUT');
    expect(sim.tag!.rawOpcodes).not.toContain(NTAG_CMD.PWD_AUTH);
    const n = sim.tag!.rawOpcodes.length;
    expect(await codeOf(s.writeTag({ kind: 'NTAG203', expectedUid: st.card!.uid, writes: [w(4, '11223344')], allowProtected: false, verify: true, ntagPassword: 'FFFFFFFF' }))).toBe(
      'INVALID_INPUT',
    );
    expect(sim.tag!.rawOpcodes).toHaveLength(n); // the write sent nothing at all
    expect(Array.from(sim.tag!.image)).toEqual(before);
    expect(s.getStatus().cardState).toBe('ready');
  });

  it('writes user pages 4-39 and verifies; 40 / 41 are protected, 0 / 1 forbidden, 42 outside the tag', async () => {
    const { sim, svc: s, st } = await placed('NTAG203');
    const uid = st.card!.uid;
    const ok = await s.writeTag({ kind: 'NTAG203', expectedUid: uid, writes: [w(4, 'CAFEBABE'), w(39, '01020304')], allowProtected: false, verify: true });
    expect(ok).toMatchObject({ written: [4, 39], failed: [], verified: true, mismatched: [] });
    expect(pageHex(sim.tag!.image, 39)).toBe('01020304');
    const req = (unit: number, allowProtected = false) => s.writeTag({ kind: 'NTAG203', expectedUid: uid, writes: [w(unit, '01000000')], allowProtected, verify: true });
    for (const p of [2, 3, 40, 41]) expect(await codeOf(req(p)), `page ${p}`).toBe('PROTECTED_UNIT');
    for (const p of [0, 1]) expect(await codeOf(req(p, true)), `page ${p}`).toBe('FORBIDDEN_UNIT');
    expect(await codeOf(req(42, true))).toBe('INVALID_INPUT');
    expect(pageHex(sim.tag!.image, 41)).toBe('00000000');
  });

  it('the counter with allowProtected: the start value is written (not compared: a counter adds), a step the tag refuses fails, it never goes back', async () => {
    const { sim, svc: s, st } = await placed('NTAG203');
    const uid = st.card!.uid;
    const first = await s.writeTag({ kind: 'NTAG203', expectedUid: uid, writes: [w(41, '07000000')], allowProtected: true, verify: true });
    expect(first).toMatchObject({ written: [41], failed: [], verified: true });
    expect(pageHex(sim.tag!.image, 41)).toBe('07000000');
    const big = await s.writeTag({ kind: 'NTAG203', expectedUid: uid, writes: [w(41, '00010000')], allowProtected: true, verify: true });
    expect(big.written).toEqual([]);
    expect(big.failed).toEqual([{ unit: 41, error: 'ACCESS_DENIED' }]);
    expect(pageHex(sim.tag!.image, 41)).toBe('07000000');
  });

  it('data of the other kind is refused (KIND_MISMATCH, WRITE-8) both ways', async () => {
    const { st, svc: s } = await placed('NTAG203');
    expect(await codeOf(s.writeTag({ kind: 'NTAG213', expectedUid: st.card!.uid, writes: [w(4, '11223344')], allowProtected: false, verify: true }))).toBe('KIND_MISMATCH');
    await s.dispose();
    const b = await placed('NTAG213', { driverMode: 'storage' });
    expect(await codeOf(b.svc.writeTag({ kind: 'NTAG203', expectedUid: b.st.card!.uid, writes: [w(4, '11223344')], allowProtected: false, verify: true }))).toBe('KIND_MISMATCH');
  });

  it('the virtual reader can be switched to an NTAG203 (simulatorNewTag / setSimulator)', async () => {
    const s = await serviceOn(createSimulatorBackend());
    await s.simulatorNewTag('NTAG203');
    const st = await statusWhere(s, (x) => x.cardState === 'ready');
    expect(st.card?.kind).toBe('NTAG203');
    expect(st.simulator.kind).toBe('NTAG203');
    expect(st.card?.uid).toHaveLength(14);
  });
});

// ---------------------------------------------------------------------------
// Sony PaSoRi 4.0 look-alike (storage + raw session capability)
// ---------------------------------------------------------------------------

describe('service on a Sony PaSoRi 4.0 look-alike', () => {
  it('an NTAG203: identified, read whole; details and a password open no raw session (it has neither)', async () => {
    const { sim, svc: s, st } = await placed('NTAG203', { pasori4: true });
    expect(st.card).toMatchObject({ kind: 'NTAG203', kindSource: 'cc' });
    const img = await s.readTag({});
    expect(img.unitStatus.every((u) => u === 'ok')).toBe(true);
    expect(Array.from(img.data)).toEqual(Array.from(sim.tag!.image));
    await s.readTag({ details: true });
    expect(await codeOf(s.readTag({ ntagPassword: '12345678' }))).toBe('INVALID_INPUT');
    expect(sim.rawSessionsOpened).toBe(0);
    const wr = await s.writeTag({ kind: 'NTAG203', expectedUid: st.card!.uid, writes: [w(20, 'A5A5A5A5')], allowProtected: false, verify: true });
    expect(wr).toMatchObject({ written: [20], failed: [], verified: true });
    expect(sim.rawSessionsOpen).toBe(0);
  });

  it('an NTAG203 not identified yet, read with details: the raw session that opens tells it apart too (GET_VERSION refused) and reads all 42 pages, nothing but READ', async () => {
    const sim = createSimulatorBackend();
    sim.setRawSession(true);
    const s = await serviceOn(sim, 'storage');
    await s.setSimulator({ enabled: true, kind: 'NTAG203' });
    await s.simulatorTap(false);
    await s.simulatorTap(true);
    sim.tag!.rawOpcodes.length = 0;
    // At once: before the identification's turn, so the slot does not know the kind yet.
    const img = await s.readTag({ details: true });
    expect(sim.rawSessionsOpened).toBe(1);
    expect(sim.rawSessionsOpen).toBe(0);
    expect(img.kind).toBe('NTAG203');
    expect(img.unitStatus.every((u) => u === 'ok')).toBe(true);
    expect(Array.from(img.data)).toEqual(Array.from(sim.tag!.image));
    expect(img.ntag).toBeUndefined();
    const ops = new Set(sim.tag!.rawOpcodes);
    expect([...ops].sort()).toEqual([NTAG_CMD.READ, NTAG_CMD.GET_VERSION].sort());
    // The identification's GET_VERSION only (sent, refused, sent once more after the re-selection - D16-RAW-4).
    expect(sim.tag!.rawOpcodes.filter((o) => o === NTAG_CMD.GET_VERSION)).toHaveLength(2);
    expect((await statusWhere(s, (x) => x.cardState === 'ready')).card?.kind).toBe('NTAG203');
  });

  it('a read-protected NTAG213 (AUTH0 = 0x10): the refused probe idles the tag - the identification holds on, so the read right after it finds the tag awake', async () => {
    const sim = createSimulatorBackend();
    sim.setRawSession(true);
    sim.setIdleWake(50); // the real 4.0: a connection opened < 50 ms after the refused one still finds the tag IDLE
    const s = await serviceOn(sim, 'storage');
    await s.setSimulator({ enabled: true, kind: 'NTAG213' });
    await s.simulatorTap(false);
    protect213(0x10)(sim.tag!.image);
    await s.simulatorTap(true);
    const st = await statusWhere(s, (x) => x.cardState === 'ready');
    expect(st.card?.kind).toBe('NTAG213');
    // The automatic read follows at once.
    const img = await s.readTag({});
    expect(img.kind).toBe('NTAG213');
    expect(img.unitStatus.slice(0, 16).every((u) => u === 'ok')).toBe(true);
    expect(img.unitStatus.slice(16).every((u) => u === 'denied')).toBe(true);
  });

  it('a read-protected NTAG213 written before the slot knows it: the refused probe is followed by a new connection, so an open page is written (not "protected")', async () => {
    const sim = createSimulatorBackend();
    sim.setRawSession(true);
    const s = await serviceOn(sim, 'storage');
    await s.setSimulator({ enabled: true, kind: 'NTAG213' });
    await s.simulatorTap(false);
    protect213(0x10)(sim.tag!.image);
    const uid = sim.tag!.uidHex;
    await s.simulatorTap(true);
    // At once: the write's mutex turn comes before the identification's (scheduled with a timer).
    const wr = await s.writeTag({ kind: 'NTAG213', expectedUid: uid, writes: [w(8, '11223344')], allowProtected: false, verify: true });
    expect(wr).toMatchObject({ written: [8], failed: [], verified: true, aborted: null });
    expect(pageHex(sim.tag!.image, 8)).toBe('11223344');
    // A read the same way: every open page 'ok'.
    await s.simulatorTap(false);
    await s.simulatorTap(true);
    const img = await s.readTag({});
    expect(img.unitStatus.slice(0, 16).every((u) => u === 'ok')).toBe(true);
    expect(pageHex(img.data, 8)).toBe('11223344');
  });

  it('a read / write of a tag the identification already told apart does not probe again', async () => {
    const { sim, svc: s, st } = await placed('NTAG213', { pasori4: true, edit: protect213(0x10) });
    expect(st.card?.kind).toBe('NTAG213');
    let probes = 0;
    const connect = sim.connect.bind(sim);
    sim.connect = async (name, o) => {
      const c = await connect(name, o);
      const transmit = c.transmit.bind(c);
      c.transmit = async (apdu) => {
        if (apdu[1] === 0xb0 && apdu[3] === 0x28) probes++;
        return transmit(apdu);
      };
      return c;
    };
    const wr = await s.writeTag({ kind: 'NTAG213', expectedUid: st.card!.uid, writes: [w(9, '55667788')], allowProtected: false, verify: true });
    expect(wr).toMatchObject({ written: [9], failed: [], verified: true });
    expect(probes).toBe(0);
  });
});

describe('spec used here', () => {
  it('NTAG203: 42 pages of 4 bytes, user 4-39', () => {
    expect(specFor('NTAG203')).toMatchObject({ unitCount: 42, unitSize: 4, userStartUnit: 4, userBytes: 144 });
  });
});
