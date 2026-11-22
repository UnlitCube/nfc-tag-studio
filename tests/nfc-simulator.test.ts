import { describe, expect, it } from 'vitest';
import { createSimulatorBackend } from '../src/main/nfc/simulator';
import type { BackendEvent, CardConnection } from '../src/main/nfc/backend';
import {
  apduAuthenticate,
  apduGetUid,
  apduLoadKey,
  apduReadBinary,
  apduUpdateBinary,
  isSuccessSw,
  splitResponse,
  swHex,
} from '../src/main/nfc/apdu';
import { ReaderIo, wrapRawCommand, unwrapRawResponse } from '../src/main/nfc/driver';
import { ntagFastRead, ntagGetVersion, ntagPwdAuth, ntagRead, ntagWrite } from '../src/main/nfc/apdu';
import { encodeAccessBits, kindFromVersion, kindHintFromAtr, mifareTrailerBlock, ntagPages } from '../src/shared/tags';
import { VIRTUAL_READER_NAME } from '../src/shared/reader';
import { hexToBytes } from '../src/shared/hex';

const FF6 = hexToBytes('FFFFFFFFFFFF');

async function connectTo(kind: Parameters<ReturnType<typeof createSimulatorBackend>['newTag']>[0]): Promise<{ conn: CardConnection; events: BackendEvent[] }> {
  const backend = createSimulatorBackend();
  const events: BackendEvent[] = [];
  await backend.start((e) => events.push(e));
  backend.newTag(kind);
  const conn = await backend.connect(VIRTUAL_READER_NAME);
  return { conn, events };
}

describe('simulator backend lifecycle', () => {
  it('advertises the virtual reader only when enabled, and emits card events', async () => {
    const backend = createSimulatorBackend();
    const events: BackendEvent[] = [];
    await backend.start((e) => events.push(e));
    expect(backend.readers()).toHaveLength(0);

    backend.newTag('NTAG215');
    expect(backend.readers()).toHaveLength(1);
    expect(backend.readers()[0].virtual).toBe(true);
    expect(backend.readers()[0].cardPresent).toBe(true);
    expect(events.some((e) => e.type === 'card-inserted')).toBe(true);

    backend.tap(false);
    expect(events.some((e) => e.type === 'card-removed')).toBe(true);
  });

  it('rejects connect when no tag is present', async () => {
    const backend = createSimulatorBackend();
    await backend.start(() => {});
    await expect(backend.connect(VIRTUAL_READER_NAME)).rejects.toMatchObject({ code: 'NO_CARD' });
  });
});

describe('simulator storage APDUs', () => {
  it('returns a 7-byte UID for NTAG via FF CA', async () => {
    const { conn } = await connectTo('NTAG213');
    const { data, sw } = splitResponse(await conn.transmit(apduGetUid()));
    expect(isSuccessSw(sw)).toBe(true);
    expect(data).toHaveLength(7);
    expect(data[0]).toBe(0x04);
  });

  it('presents a Type 2 pseudo-ATR for NTAG and a MIFARE ATR for Classic', async () => {
    const ntag = await connectTo('NTAG216');
    expect(kindHintFromAtr(ntag.conn.atr)).toBe('TYPE2');
    const mfc = await connectTo('MIFARE_CLASSIC_1K');
    expect(kindHintFromAtr(mfc.conn.atr)).toBe('MIFARE_CLASSIC_1K');
  });

  it('refuses writes to NTAG UID pages (0-1)', async () => {
    const { conn } = await connectTo('NTAG215');
    const { sw } = splitResponse(await conn.transmit(apduUpdateBinary(0, hexToBytes('00000000'))));
    expect(isSuccessSw(sw)).toBe(false);
  });

  it('requires MIFARE authentication before read/write', async () => {
    const { conn } = await connectTo('MIFARE_CLASSIC_1K');
    // Reading block 1 without auth fails.
    expect(isSuccessSw(splitResponse(await conn.transmit(apduReadBinary(1, 16))).sw)).toBe(false);
    // Load factory key, authenticate sector 0, then read block 1.
    expect(isSuccessSw(splitResponse(await conn.transmit(apduLoadKey(0, FF6))).sw)).toBe(true);
    expect(isSuccessSw(splitResponse(await conn.transmit(apduAuthenticate(0, 'A', 0))).sw)).toBe(true);
    const read = splitResponse(await conn.transmit(apduReadBinary(1, 16)));
    expect(isSuccessSw(read.sw)).toBe(true);
    expect(read.data).toHaveLength(16);
  });

  it('rejects a wrong MIFARE key', async () => {
    const { conn } = await connectTo('MIFARE_CLASSIC_1K');
    await conn.transmit(apduLoadKey(0, hexToBytes('A0A1A2A3A4A5')));
    expect(isSuccessSw(splitResponse(await conn.transmit(apduAuthenticate(0, 'A', 0))).sw)).toBe(false);
  });

  it('reads the sector-0 trailer after factory auth (factory keys are FF)', async () => {
    const { conn } = await connectTo('MIFARE_CLASSIC_1K');
    await conn.transmit(apduLoadKey(0, FF6));
    await conn.transmit(apduAuthenticate(0, 'A', 0));
    const trailer = splitResponse(await conn.transmit(apduReadBinary(mifareTrailerBlock(0), 16)));
    expect(isSuccessSw(trailer.sw)).toBe(true);
  });

  it('masks the trailer read-back like hardware: Key A always 00, Key B only when readable', async () => {
    const { conn } = await connectTo('MIFARE_CLASSIC_1K');
    await conn.transmit(apduLoadKey(0, FF6));
    await conn.transmit(apduAuthenticate(0, 'A', 0));
    const trailerBlk = mifareTrailerBlock(0);

    // Factory transport config (access FF 07 80, GPB 69): Key A is never readable
    // (00), the access bytes are readable, Key B is readable (reads back FF).
    const transport = splitResponse(await conn.transmit(apduReadBinary(trailerBlk, 16)));
    expect(Array.from(transport.data.subarray(0, 6))).toEqual([0, 0, 0, 0, 0, 0]);
    expect(Array.from(transport.data.subarray(6, 10))).toEqual([0xff, 0x07, 0x80, 0x69]);
    expect(Array.from(transport.data.subarray(10, 16))).toEqual([0xff, 0xff, 0xff, 0xff, 0xff, 0xff]);

    // Rewrite the trailer with an access config that forbids reading Key B
    // (trailer bits 1 0 0), keeping Key A = FF so re-reads still authenticate.
    const access = encodeAccessBits({ c: [[0, 0, 0], [0, 0, 0], [0, 0, 0], [1, 0, 0]], gpb: 0x00 });
    const newTrailer = Uint8Array.from([0xff, 0xff, 0xff, 0xff, 0xff, 0xff, ...access, 0xb1, 0xb2, 0xb3, 0xb4, 0xb5, 0xb6]);
    expect(isSuccessSw(splitResponse(await conn.transmit(apduUpdateBinary(trailerBlk, newTrailer))).sw)).toBe(true);

    const hidden = splitResponse(await conn.transmit(apduReadBinary(trailerBlk, 16)));
    expect(Array.from(hidden.data.subarray(0, 6))).toEqual([0, 0, 0, 0, 0, 0]); // Key A still hidden
    expect(Array.from(hidden.data.subarray(10, 16))).toEqual([0, 0, 0, 0, 0, 0]); // Key B now hidden
  });
});

describe('simulator raw NFC-A (acr122 framing)', () => {
  it('answers GET_VERSION with a model-correct 8-byte version', async () => {
    const { conn } = await connectTo('NTAG215');
    const resp = await conn.transmit(wrapRawCommand('acr122', ntagGetVersion()));
    const version = unwrapRawResponse('acr122', resp);
    expect(version).toHaveLength(8);
    expect(kindFromVersion(version)).toBe('NTAG215');
  });

  it('writes then reads a page back through raw commands', async () => {
    const { conn } = await connectTo('NTAG213');
    const data = hexToBytes('DEADBEEF');
    const ack = unwrapRawResponse('acr122', await conn.transmit(wrapRawCommand('acr122', ntagWrite(4, data))));
    expect(ack[0]).toBe(0x0a); // NTAG ACK
    const read = unwrapRawResponse('acr122', await conn.transmit(wrapRawCommand('acr122', ntagRead(4))));
    expect(Array.from(read.subarray(0, 4))).toEqual([0xde, 0xad, 0xbe, 0xef]);
  });

  it('reports a transport error for GET_VERSION on a MIFARE tag', async () => {
    const { conn } = await connectTo('MIFARE_CLASSIC_1K');
    const resp = await conn.transmit(wrapRawCommand('acr122', ntagGetVersion()));
    // The MIFARE virtual tag does not answer NTAG native commands -> PN532 error.
    expect(() => unwrapRawResponse('acr122', resp)).toThrow();
  });
});

describe('simulator raw NFC-A (transparent framing in the PC/SC Part 3 form, D16)', () => {
  // 2026-11-22: the simulator used to answer C0 03 00 <status> 00 - a form no
  // reader sends - and driver.ts read it the same wrong way, so both stayed green
  // while a real success (C0 03 00 90 00) was a READ_FAILED.
  it('answers GET_VERSION as C0 03 00 90 00 92 01 00 96 02 00 00 97 08 <version> 90 00', async () => {
    const { conn } = await connectTo('NTAG213');
    const resp = await conn.transmit(wrapRawCommand('transparent', ntagGetVersion()));
    expect(Array.from(resp.subarray(0, 14))).toEqual([0xc0, 0x03, 0x00, 0x90, 0x00, 0x92, 0x01, 0x00, 0x96, 0x02, 0x00, 0x00, 0x97, 0x08]);
    expect(kindFromVersion(unwrapRawResponse('transparent', resp))).toBe('NTAG213');
  });

  it('a WRITE ACK is a 4-bit answer (92 01 04, 97 01 0A); a NAK is ACCESS_DENIED', async () => {
    const { conn } = await connectTo('NTAG213');
    const ack = await conn.transmit(wrapRawCommand('transparent', ntagWrite(4, hexToBytes('DEADBEEF'))));
    expect(Array.from(ack.subarray(5, 8))).toEqual([0x92, 0x01, 0x04]);
    expect(Array.from(unwrapRawResponse('transparent', ack))).toEqual([0x0a]);
    const read = unwrapRawResponse('transparent', await conn.transmit(wrapRawCommand('transparent', ntagRead(4))));
    expect(Array.from(read.subarray(0, 4))).toEqual([0xde, 0xad, 0xbe, 0xef]);
    const nak = await conn.transmit(wrapRawCommand('transparent', ntagWrite(0, hexToBytes('00000000'))));
    expect(() => unwrapRawResponse('transparent', nak)).toThrow(expect.objectContaining({ code: 'ACCESS_DENIED' }));
  });

  it('no answer (a MIFARE tag and an NTAG command) is a C0 failure, not a short answer', async () => {
    const { conn } = await connectTo('MIFARE_CLASSIC_1K');
    const resp = await conn.transmit(wrapRawCommand('transparent', ntagGetVersion()));
    expect(Array.from(resp)).toEqual([0xc0, 0x03, 0x01, 0x64, 0x01, 0x90, 0x00]);
    expect(() => unwrapRawResponse('transparent', resp)).toThrow(expect.objectContaining({ code: 'READ_FAILED' }));
  });
});

describe('simulator NTAG password behaviour matches hardware (2026-11-12 review R-WRITE-2)', () => {
  it('PWD and PACK always read back as 00 (READ, FAST_READ and FF B0), PWD_AUTH still uses them', async () => {
    const backend = createSimulatorBackend();
    await backend.start(() => {});
    backend.newTag('NTAG213');
    const p = ntagPages('NTAG213');
    const conn = await backend.connect(VIRTUAL_READER_NAME);
    for (const [page, hex] of [
      [p.pwd, '12345678'],
      [p.pack, 'ABCD0000'],
    ] as const) {
      expect(isSuccessSw(splitResponse(await conn.transmit(apduUpdateBinary(page, hexToBytes(hex)))).sw)).toBe(true);
    }
    // READ from CFG1 covers CFG1, PWD, PACK and wraps to page 0
    const read = unwrapRawResponse('acr122', await conn.transmit(wrapRawCommand('acr122', ntagRead(p.cfg1))));
    expect(Array.from(read.subarray(4, 12))).toEqual([0, 0, 0, 0, 0, 0, 0, 0]);
    const fast = unwrapRawResponse('acr122', await conn.transmit(wrapRawCommand('acr122', ntagFastRead(p.pwd, p.pack))));
    expect(Array.from(fast)).toEqual([0, 0, 0, 0, 0, 0, 0, 0]);
    const bin = splitResponse(await conn.transmit(apduReadBinary(p.pwd, 16)));
    expect(Array.from(bin.data.subarray(0, 8))).toEqual([0, 0, 0, 0, 0, 0, 0, 0]);
    // the stored password still authenticates, and PWD_AUTH answers the stored PACK
    const pack = unwrapRawResponse('acr122', await conn.transmit(wrapRawCommand('acr122', ntagPwdAuth(hexToBytes('12345678')))));
    expect(Array.from(pack)).toEqual([0xab, 0xcd]);
  });

  it('AUTH0 / PROT written in a session take effect from the next session (re-activation)', async () => {
    const backend = createSimulatorBackend();
    await backend.start(() => {});
    backend.newTag('NTAG215');
    const p = ntagPages('NTAG215');
    const first = await backend.connect(VIRTUAL_READER_NAME);
    await first.transmit(apduUpdateBinary(p.cfg1, hexToBytes('80050000'))); // PROT
    await first.transmit(apduUpdateBinary(p.cfg0, hexToBytes('04000004'))); // AUTH0 = 4
    // same session: still open (the read-back of a password setup can verify)
    expect(isSuccessSw(splitResponse(await first.transmit(apduReadBinary(4, 16))).sw)).toBe(true);
    expect(isSuccessSw(splitResponse(await first.transmit(apduUpdateBinary(5, hexToBytes('01020304')))).sw)).toBe(true);
    await first.disconnect();
    // next session: read and write of pages >= AUTH0 refused
    const next = await backend.connect(VIRTUAL_READER_NAME);
    expect(isSuccessSw(splitResponse(await next.transmit(apduReadBinary(4, 16))).sw)).toBe(false);
    expect(isSuccessSw(splitResponse(await next.transmit(apduUpdateBinary(5, hexToBytes('01020304')))).sw)).toBe(false);
    expect(isSuccessSw(splitResponse(await next.transmit(apduReadBinary(3, 16))).sw)).toBe(true);
  });
});

describe('simulator: the PaSoRi 4.0 look-alike storage one-off miss (loseStorageFrames, tests only - second review D16 B-4 / B-5)', () => {
  const swOf = async (conn: CardConnection, apdu: Uint8Array): Promise<string> => swHex(splitResponse(await conn.transmit(apdu)).sw);

  it('the next FF B0 / FF D6 of that page answers 6A 82 and the tag stays IDLE for the connection; a new connection wakes it', async () => {
    const backend = createSimulatorBackend();
    await backend.start(() => {});
    backend.newTag('NTAG213');
    backend.setRawSession(true);
    backend.loseStorageFrames(1, 4);
    const conn = await backend.connect(VIRTUAL_READER_NAME);
    expect(await swOf(conn, apduReadBinary(3, 16))).toBe('9000'); // another page: answered
    expect(await swOf(conn, apduReadBinary(4, 16))).toBe('6A82'); // the planned miss
    expect(await swOf(conn, apduReadBinary(3, 16))).toBe('6A82'); // IDLE now, like after a refusal
    await conn.disconnect();
    const again = await backend.connect(VIRTUAL_READER_NAME);
    expect(await swOf(again, apduReadBinary(4, 16))).toBe('9000'); // used up, and the tag is awake
    const io = new ReaderIo(again, 'storage', { refusalIdlesTag: true });
    backend.loseStorageFrames(1); // any page; FF D6 writes nothing
    const page5 = Array.from(backend.tag!.image.subarray(20, 24));
    await expect(io.updateBinary(5, hexToBytes('01020304'))).rejects.toMatchObject({ code: 'ACCESS_DENIED' });
    expect(io.refusalIdled).toBe(true);
    expect(Array.from(backend.tag!.image.subarray(20, 24))).toEqual(page5);
    await again.disconnect();
  });

  it('only the PaSoRi 4.0 look-alike uses it (the default virtual reader answers as before)', async () => {
    const backend = createSimulatorBackend();
    await backend.start(() => {});
    backend.newTag('NTAG213');
    backend.loseStorageFrames(1);
    const conn = await backend.connect(VIRTUAL_READER_NAME);
    expect(await swOf(conn, apduReadBinary(4, 16))).toBe('9000');
    await conn.disconnect();
  });
});

describe('simulator: the PaSoRi 4.0 look-alike FeliCa service (SELECT FILE, measured 2026-11-22 with a FeliCa Lite-S)', () => {
  const answer = async (conn: CardConnection, apdu: Uint8Array): Promise<string> => {
    const r = splitResponse(await conn.transmit(apdu));
    return `${Array.from(r.data.subarray(0, 2), (b) => b.toString(16).padStart(2, '0').toUpperCase()).join('')}/${swHex(r.sw)}`;
  };
  const select = (code: number) => Uint8Array.of(0xff, 0xa4, 0x00, 0x01, 0x02, code & 0xff, code >> 8);
  const data = hexToBytes('A0A1A2A3A4A5A6A7A8A9AAABACADAEAF');

  it('FF D6 is refused (01 A6 63 8A) until 0x0009 is selected; the selection stays across connections', async () => {
    const backend = createSimulatorBackend();
    await backend.start(() => {});
    backend.newTag('FELICA_LITE_S');
    backend.setRawSession(true);
    const conn = await backend.connect(VIRTUAL_READER_NAME);
    expect(await answer(conn, apduReadBinary(0x01, 16))).toBe('0000/9000'); // reads with the read-only service
    expect(await answer(conn, apduUpdateBinary(0x01, data))).toBe('01A6/638A');
    expect(Array.from(backend.tag!.image.subarray(16, 32))).toEqual(new Array(16).fill(0));
    expect(await answer(conn, select(0x0009))).toBe('/9000');
    expect(await answer(conn, apduUpdateBinary(0x01, data))).toBe('/9000');
    expect(Array.from(backend.tag!.image.subarray(16, 32))).toEqual(Array.from(data));
    // A read-only / missing block with the read/write service: 01 A8.
    expect(await answer(conn, apduUpdateBinary(0x0f, data))).toBe('01A8/638A');
    expect(await answer(conn, apduReadBinary(0x0f, 16))).toBe('01A8/628A');
    await conn.disconnect();
    const again = await backend.connect(VIRTUAL_READER_NAME);
    expect(await answer(again, apduUpdateBinary(0x01, new Uint8Array(16)))).toBe('/9000'); // still 0x0009
    // A service the card does not have: the reader takes it, the card refuses everything.
    expect(await answer(again, select(0x1234))).toBe('/9000');
    expect(await answer(again, apduReadBinary(0x01, 16))).toBe('01A6/628A');
    expect(backend.felicaService).toBe(0x1234);
    expect(backend.felicaSelects).toBe(2);
    await again.disconnect();
  });

  it('the default virtual reader (PaSoRi 3.0-like) writes FeliCa with no SELECT FILE and refuses with 91 00', async () => {
    const backend = createSimulatorBackend();
    await backend.start(() => {});
    backend.newTag('FELICA_LITE_S');
    const conn = await backend.connect(VIRTUAL_READER_NAME);
    expect(await answer(conn, apduUpdateBinary(0x01, data))).toBe('/9000');
    expect(await answer(conn, apduUpdateBinary(0x0f, data))).toBe('/9100');
    await conn.disconnect();
  });
});

describe('simulator: FeliCa Lite-S system blocks as on a real card (2026-11-22)', () => {
  it('ID (0x82) starts with the IDm; on the PaSoRi 4.0 look-alike WCNT answers A8 with 0x0009 selected', async () => {
    const backend = createSimulatorBackend();
    await backend.start(() => {});
    backend.newTag('FELICA_LITE_S');
    backend.setRawSession(true);
    const conn = await backend.connect(VIRTUAL_READER_NAME);
    const id = splitResponse(await conn.transmit(apduReadBinary(0x82, 16)));
    expect(Array.from(id.data.subarray(0, 8))).toEqual(Array.from(backend.tag!.uid.subarray(0, 8)));
    expect(swHex(splitResponse(await conn.transmit(apduReadBinary(0x90, 16))).sw)).toBe('9000');
    await conn.transmit(Uint8Array.of(0xff, 0xa4, 0x00, 0x01, 0x02, 0x09, 0x00));
    const wcnt = splitResponse(await conn.transmit(apduReadBinary(0x90, 16)));
    expect([...wcnt.data, wcnt.sw.sw1, wcnt.sw.sw2]).toEqual([0x01, 0xa8, 0x62, 0x8a]);
    await conn.disconnect();
  });
});

// --- `nfcts --sim-state` (2026-11-22, agent cli-commands): the virtual tag kept across processes ---
import { parseSimState, serializeSimState, SIM_STATE_FORMAT } from '../src/main/nfc/simulator';
import { bytesToHex as hexOf } from '../src/shared/hex';
import { specFor as specOf } from '../src/shared/tags';

describe('simulator: sim-state (exportTag / loadTag)', () => {
  it('round-trips kind, UID and memory through the file text', async () => {
    const a = createSimulatorBackend();
    a.setEnabled(true, 'NTAG213');
    a.tag!.image.set([0xca, 0xfe, 0xba, 0xbe], 4 * 4);
    const text = serializeSimState(a.exportTag()!);
    const parsed = parseSimState(text);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.state).toMatchObject({ format: SIM_STATE_FORMAT, version: 1, kind: 'NTAG213', uid: a.tag!.uidHex });

    const b = createSimulatorBackend();
    b.loadTag(parsed.state);
    b.setEnabled(true, 'NTAG213'); // same kind: the loaded tag stays
    expect(b.tag!.uidHex).toBe(a.tag!.uidHex);
    expect(hexOf(b.tag!.image)).toBe(hexOf(a.tag!.image));
    // And it answers on the reader like the original.
    b.tap(true);
    const conn = await b.connect(VIRTUAL_READER_NAME);
    const page4 = splitResponse(await conn.transmit(apduReadBinary(4, 16)));
    expect(hexOf(page4.data.subarray(0, 4))).toBe('CAFEBABE');
    await conn.disconnect();
  });

  it('refuses a file that is not a sim-state (format / version / kind / sizes)', () => {
    const good = createSimulatorBackend();
    good.setEnabled(true, 'MIFARE_CLASSIC_1K');
    const st = good.exportTag()!;
    expect(parseSimState('not json')).toEqual({ ok: false, error: 'not JSON' });
    expect(parseSimState(JSON.stringify({ ...st, format: 'x' }))).toMatchObject({ ok: false, error: 'format' });
    expect(parseSimState(JSON.stringify({ ...st, version: 2 }))).toMatchObject({ ok: false, error: 'version' });
    expect(parseSimState(JSON.stringify({ ...st, kind: 'NTAG999' }))).toMatchObject({ ok: false, error: 'kind' });
    expect(parseSimState(JSON.stringify({ ...st, uid: '0102' }))).toMatchObject({ ok: false, error: 'uid' });
    expect(parseSimState(JSON.stringify({ ...st, data: 'AA' }))).toMatchObject({ ok: false, error: 'data' });
    expect(st.data).toHaveLength(specOf('MIFARE_CLASSIC_1K').unitCount * 32);
    expect(parseSimState(`﻿${serializeSimState(st)}`).ok).toBe(true);
  });

  it('loading while a tag is on the reader reports it as taken off and put back', async () => {
    const b = createSimulatorBackend();
    const events: BackendEvent[] = [];
    await b.start((e) => events.push(e));
    b.setEnabled(true, 'NTAG215');
    b.tap(true);
    const other = createSimulatorBackend();
    other.setEnabled(true, 'NTAG215');
    events.length = 0;
    b.loadTag(other.exportTag()!);
    expect(events.map((e) => e.type)).toEqual(['card-removed', 'readers', 'card-inserted']);
    expect(b.tag!.uidHex).toBe(other.tag!.uidHex);
  });
});
