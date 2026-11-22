// D16 (2026-11-22): ReaderIo inside a raw session (Sony PaSoRi 4.0) and the
// simulator's PaSoRi 4.0 look-alike. The scripted tests replay the answers
// measured on a real PaSoRi 4.0 + NTAG213 (design-d16 §1); UIDs are made up.

import { describe, expect, it } from 'vitest';
import { RAW_SESSION_TIMEOUT_US, ReaderIo } from '../src/main/nfc/driver';
import {
  apduReadBinary,
  apduUpdateBinary,
  crcA,
  isSuccessSw,
  NTAG_CMD,
  ntagGetVersion,
  ntagPwdAuth,
  ntagRead,
  ntagReadCnt,
  ntagReadSig,
  ntagUidFromHeader,
  ntagWrite,
  splitResponse,
  swMeansDenied,
  transparentExchange,
  TRANSPARENT_SWITCH_A3,
} from '../src/main/nfc/apdu';
import type { BackendEvent, CardConnection } from '../src/main/nfc/backend';
import { hideAuth0Wrap, ntagGetVersionBytes, readNtag, writeNtagPages } from '../src/main/nfc/ntag';
import { createSimulatorBackend, type SimulatorBackend } from '../src/main/nfc/simulator';
import { bytesToHex, hexToBytes } from '../src/shared/hex';
import { ntagBcc, ntagPages } from '../src/shared/tags';
import { VIRTUAL_READER_NAME } from '../src/shared/reader';

// --- scripted connection (measured answers) ----------------------------------

const OK_HEAD = 'C00300900092010096020000';
/** Answer with the tag's bytes (97). */
const ans = (hex: string): string => OK_HEAD + '97' + (hex.length / 2).toString(16).padStart(2, '0').toUpperCase() + hex + '9000';
/** WRITE ACK and every NAK, behind the timer object (index 02). */
const E6300 = 'C0030263009000';
/** No answer (IDLE tag / wrong PWD_AUTH). */
const E6401 = 'C0030264019000';
const SWITCH_OK = 'C0030090008F01009000';
/** Switch Protocol with no tag answering (not measured: assumed a C0 failure). */
const SWITCH_FAIL = 'C0030164019000';

/** The exchange frame ReaderIo sends for a command (with the 50 ms timer object). */
const ex = (cmd: Uint8Array): string => bytesToHex(transparentExchange(cmd, RAW_SESSION_TIMEOUT_US));
const SWITCH = bytesToHex(TRANSPARENT_SWITCH_A3);

/** A made-up NTAG213 UID and its pages 0-3. */
const UID = hexToBytes('04A1B2C3D4E5F6');
function header(uid = UID): string {
  const [b0, b1] = ntagBcc(uid);
  return bytesToHex(Uint8Array.from([uid[0], uid[1], uid[2], b0, uid[3], uid[4], uid[5], uid[6], b1, 0x48, 0x00, 0x00, 0xe1, 0x10, 0x12, 0x00]));
}
const PAGE16 = '0103A00C340300FE0000000000000000';

class Scripted implements CardConnection {
  readonly readerName = 'SONY FeliCa Port/PaSoRi 4.0 0';
  readonly atr = new Uint8Array(0);
  readonly rawSession = true;
  readonly sent: string[] = [];
  /** Frames that did not match the script (recorded, not thrown: ReaderIo may swallow a throw). */
  readonly mismatches: string[] = [];
  constructor(private readonly steps: [string, string][]) {}
  async transmit(apdu: Uint8Array): Promise<Uint8Array> {
    const frame = bytesToHex(apdu);
    this.sent.push(frame);
    const step = this.steps.shift();
    if (!step || frame !== step[0]) {
      this.mismatches.push(`sent ${frame}, script ${step?.[0] ?? '(end)'}`);
      return hexToBytes('6F00');
    }
    return hexToBytes(step[1]);
  }
  async disconnect(): Promise<void> {}
  /** Every scripted frame was sent, in order, and nothing else. */
  get done(): boolean {
    expect(this.mismatches).toEqual([]);
    return this.steps.length === 0;
  }
}

async function codeOf(p: Promise<unknown>): Promise<string | undefined> {
  try {
    await p;
  } catch (e) {
    return (e as { code?: string }).code;
  }
  return undefined;
}

const PWD = hexToBytes('12345678');
const PWD_HEX = '12345678';

describe('raw session: ACK and NAK of a WRITE (both answer C0 .. 63 00)', () => {
  it('a WRITE whose next READ answers is an ACK (the tag is still ACTIVE)', async () => {
    const conn = new Scripted([
      [ex(ntagWrite(4, hexToBytes('01020304'))), E6300],
      [ex(ntagRead(4)), ans(PAGE16)],
    ]);
    const io = new ReaderIo(conn, 'storage');
    expect(Array.from(await io.raw(ntagWrite(4, hexToBytes('01020304'))))).toEqual([0x0a]);
    expect(conn.done).toBe(true);
  });

  it('a WRITE whose next READ gets no answer is a NAK: select again, then ACCESS_DENIED; the next READ answers', async () => {
    const conn = new Scripted([
      [ex(ntagWrite(0x30, hexToBytes('01020304'))), E6300],
      [ex(ntagRead(0x30)), E6401],
      [SWITCH, SWITCH_OK],
      [ex(ntagRead(4)), ans(PAGE16)],
    ]);
    const io = new ReaderIo(conn, 'storage');
    expect(await codeOf(io.raw(ntagWrite(0x30, hexToBytes('01020304'))))).toBe('ACCESS_DENIED');
    expect(bytesToHex(await io.raw(ntagRead(4)))).toBe(PAGE16);
    expect(conn.done).toBe(true);
  });

  it('a NAK whose re-selection fails means the tag left: CARD_REMOVED', async () => {
    const conn = new Scripted([
      [ex(ntagRead(0x10)), E6300],
      [SWITCH, SWITCH_FAIL],
    ]);
    expect(await codeOf(new ReaderIo(conn, 'storage').raw(ntagRead(0x10)))).toBe('CARD_REMOVED');
    expect(conn.done).toBe(true);
  });

  it('updateBinary: a NAK is ACCESS_DENIED, an ACK returns', async () => {
    const conn = new Scripted([
      [ex(ntagWrite(5, hexToBytes('AABBCCDD'))), E6300],
      [ex(ntagRead(5)), ans(PAGE16)],
      [ex(ntagWrite(0x29, hexToBytes('04000000'))), E6300],
      [ex(ntagRead(0x29)), E6401],
      [SWITCH, SWITCH_OK],
    ]);
    const io = new ReaderIo(conn, 'storage');
    await io.updateBinary(5, hexToBytes('AABBCCDD'));
    expect(await codeOf(io.updateBinary(0x29, hexToBytes('04000000')))).toBe('ACCESS_DENIED');
    expect(conn.done).toBe(true);
  });
});

describe('raw session: PWD_AUTH is re-sent after a re-selection only when it succeeded', () => {
  it('a PWD_AUTH that succeeded is sent once more after a NAK (the selection dropped it)', async () => {
    const conn = new Scripted([
      [ex(ntagPwdAuth(PWD)), ans('0000')],
      [ex(ntagReadCnt(2)), E6300], // counter off: NAK
      [SWITCH, SWITCH_OK],
      [ex(ntagPwdAuth(PWD)), ans('0000')],
      [ex(ntagRead(0x10)), ans(PAGE16)],
    ]);
    const io = new ReaderIo(conn, 'storage');
    expect(bytesToHex(await io.raw(ntagPwdAuth(PWD)))).toBe('0000');
    expect(await codeOf(io.raw(ntagReadCnt(2)))).toBe('ACCESS_DENIED');
    expect(bytesToHex(await io.raw(ntagRead(0x10)))).toBe(PAGE16);
    expect(conn.done).toBe(true);
  });

  it('a wrong PWD_AUTH (no answer) is never sent again: select without it, later NAKs too', async () => {
    const conn = new Scripted([
      [ex(ntagPwdAuth(PWD)), E6401],
      [SWITCH, SWITCH_OK],
      [ex(ntagRead(0x10)), E6300],
      [SWITCH, SWITCH_OK],
      [ex(ntagRead(0x10)), E6300], // D16-RAW-4: a READ gets one more try
      [SWITCH, SWITCH_OK],
      [ex(ntagRead(4)), ans(PAGE16)],
    ]);
    const io = new ReaderIo(conn, 'storage');
    const err = await io.raw(ntagPwdAuth(PWD)).then(
      () => null,
      (e: unknown) => e as { code: string; message: string; detail?: string },
    );
    expect(err?.code).toBe('ACCESS_DENIED');
    // I4: the password never reaches an error.
    expect(`${err?.message} ${err?.detail ?? ''}`).not.toContain(PWD_HEX);
    expect(await codeOf(io.raw(ntagRead(0x10)))).toBe('ACCESS_DENIED');
    expect(bytesToHex(await io.raw(ntagRead(4)))).toBe(PAGE16);
    expect(conn.sent.filter((f) => f === ex(ntagPwdAuth(PWD)))).toHaveLength(1);
    expect(conn.done).toBe(true);
  });

  it('a re-sent PWD_AUTH that fails is forgotten: the tag is selected once more, and never authenticated again', async () => {
    const conn = new Scripted([
      [ex(ntagPwdAuth(PWD)), ans('0000')],
      [ex(ntagRead(0x30)), E6300],
      [SWITCH, SWITCH_OK],
      [ex(ntagPwdAuth(PWD)), E6401], // e.g. the password was changed meanwhile
      [SWITCH, SWITCH_OK],
      [ex(ntagRead(0x30)), E6300], // the one more try (D16-RAW-4), without a password now
      [SWITCH, SWITCH_OK],
      [ex(ntagRead(0x31)), E6300],
      [SWITCH, SWITCH_OK],
      [ex(ntagRead(0x31)), E6300],
      [SWITCH, SWITCH_OK],
    ]);
    const io = new ReaderIo(conn, 'storage');
    await io.raw(ntagPwdAuth(PWD));
    expect(await codeOf(io.raw(ntagRead(0x30)))).toBe('ACCESS_DENIED');
    expect(await codeOf(io.raw(ntagRead(0x31)))).toBe('ACCESS_DENIED');
    expect(conn.done).toBe(true);
  });

  it('writing the PWD page makes the remembered PWD_AUTH stale: not re-sent after a later NAK', async () => {
    const pwdPage = ntagPages('NTAG213').pwd;
    const conn = new Scripted([
      [ex(ntagPwdAuth(PWD)), ans('0000')],
      [ex(ntagWrite(pwdPage, hexToBytes('CAFEBABE'))), E6300],
      [ex(ntagRead(pwdPage)), ans('00000000000000000000000000000000')],
      [ex(ntagReadCnt(2)), E6300],
      [SWITCH, SWITCH_OK],
    ]);
    const io = new ReaderIo(conn, 'storage');
    await io.raw(ntagPwdAuth(PWD));
    expect(Array.from(await io.raw(ntagWrite(pwdPage, hexToBytes('CAFEBABE'))))).toEqual([0x0a]);
    expect(await codeOf(io.raw(ntagReadCnt(2)))).toBe('ACCESS_DENIED');
    expect(conn.done).toBe(true);
  });
});

describe('raw session: UID, storage primitives and CRC', () => {
  it('getUid reads pages 0-2 (READ 00), checks BCC0 / BCC1 and returns the 7-byte UID', async () => {
    const conn = new Scripted([[ex(ntagRead(0)), ans(header())]]);
    expect(bytesToHex(await new ReaderIo(conn, 'storage').getUid())).toBe(bytesToHex(UID));
    expect(conn.done).toBe(true);
  });

  it('a wrong BCC is READ_FAILED (never a UID made of other bytes)', async () => {
    const bad = hexToBytes(header());
    bad[3] ^= 0x01; // BCC0
    const conn = new Scripted([[ex(ntagRead(0)), ans(bytesToHex(bad))]]);
    expect(await codeOf(new ReaderIo(conn, 'storage').getUid())).toBe('READ_FAILED');
    const bad1 = hexToBytes(header());
    bad1[8] ^= 0x01; // BCC1
    const conn1 = new Scripted([[ex(ntagRead(0)), ans(bytesToHex(bad1))]]);
    expect(await codeOf(new ReaderIo(conn1, 'storage').getUid())).toBe('READ_FAILED');
    expect(conn.done && conn1.done).toBe(true);
    expect(ntagUidFromHeader(hexToBytes(header()))).not.toBeNull();
  });

  it('never sends a storage pseudo-APDU (FF CA / FF B0 / FF D6 answer 69 85 in a session); MIFARE primitives refuse', async () => {
    const conn = new Scripted([
      [ex(ntagRead(0)), ans(header())],
      [ex(ntagRead(3)), ans(header().slice(24) + PAGE16.slice(0, 24))],
      [ex(ntagRead(0x10)), E6300],
      [SWITCH, SWITCH_OK],
      [ex(ntagRead(0)), ans(header())], // the same tag? (D16-INV-1)
      [ex(ntagRead(0x10)), E6300], // one more try (D16-RAW-4)
      [SWITCH, SWITCH_OK],
      [ex(ntagRead(0)), ans(header())],
      [ex(ntagWrite(4, hexToBytes('01020304'))), E6300],
      [ex(ntagRead(4)), ans(PAGE16)],
    ]);
    const io = new ReaderIo(conn, 'storage');
    expect(io.rawSession).toBe(true);
    expect(io.rawCommands).toBe(true);
    await io.getUid();
    expect(bytesToHex(await io.readBinary(3, 4))).toBe('E1101200');
    const denied = await io.readBinarySw(0x10, 16);
    expect(swMeansDenied(denied.sw)).toBe(true);
    await io.updateBinary(4, hexToBytes('01020304'));
    expect(await codeOf(io.loadKey(0, hexToBytes('FFFFFFFFFFFF')))).toBe('READ_FAILED');
    expect(await codeOf(io.authenticate(4, 'A', 0))).toBe('READ_FAILED');
    expect(conn.done).toBe(true);
    for (const f of conn.sent) expect(f.startsWith('FFC2')).toBe(true);
    // every exchange carries the 50 ms timer object (5F 46 04 50 C3 00 00)
    for (const f of conn.sent.filter((x) => x.startsWith('FFC20001'))) expect(f.slice(10, 24)).toBe('5F460450C30000');
  });

  it('drops the CRC-A the reader may leave on 97 (READ 97 12, GET_VERSION 97 0A)', async () => {
    const page = hexToBytes(PAGE16);
    const version = hexToBytes('0004040201000F03');
    const conn = new Scripted([
      [ex(ntagRead(4)), ans(bytesToHex(Uint8Array.from([...page, ...crcA(page)])))],
      [ex(ntagGetVersion()), ans('0004040201000F03' + '8091')],
    ]);
    const io = new ReaderIo(conn, 'storage');
    expect(bytesToHex(await io.readBinary(4, 16))).toBe(PAGE16);
    expect(bytesToHex(await io.raw(ntagGetVersion()))).toBe(bytesToHex(version));
    expect(conn.done).toBe(true);
  });

  it('refuses a WRITE to the UID pages and a command outside the NTAG builders before sending anything', async () => {
    const conn = new Scripted([]);
    const io = new ReaderIo(conn, 'storage');
    expect(await codeOf(io.raw(ntagWrite(1, hexToBytes('00000000'))))).toBe('FORBIDDEN_UNIT');
    expect(await codeOf(io.raw(Uint8Array.from([0x40])))).toBe('INTERNAL'); // magic-card backdoor opcode (I2)
    expect(conn.sent).toHaveLength(0);
  });

  it('an outer SW other than 90 00 (the escape refused the frame) is READ_FAILED, not a NAK', async () => {
    const conn = new Scripted([[ex(ntagRead(4)), '6985']]);
    expect(await codeOf(new ReaderIo(conn, 'storage').raw(ntagRead(4)))).toBe('READ_FAILED');
    expect(conn.done).toBe(true);
  });
});

// --- review D16 (2026-11-22): the fixes of RAW-2 / 3 / 4 / 5 and INV-1 / 2 -----

const OTHER_UID = hexToBytes('04112233445566');

describe('review D16: the PWD page, by model (RAW-5) and forgotten before the WRITE (RAW-2)', () => {
  it('RAW-2: the PWD page WRITE forgets the password BEFORE it is sent - an ACK that cannot be told re-sends nothing', async () => {
    const pwdPage = ntagPages('NTAG213').pwd;
    const conn = new Scripted([
      [ex(ntagPwdAuth(PWD)), ans('0000')],
      [ex(ntagWrite(pwdPage, hexToBytes('CAFEBABE'))), E6300],
      [ex(ntagRead(pwdPage)), E6401], // ACK + a lost READ, or a NAK: cannot be told
      [SWITCH, SWITCH_OK], // and no PWD_AUTH with the (maybe overwritten) old password
    ]);
    const io = new ReaderIo(conn, 'storage');
    await io.raw(ntagPwdAuth(PWD));
    expect(await codeOf(io.raw(ntagWrite(pwdPage, hexToBytes('CAFEBABE'))))).toBe('ACCESS_DENIED');
    expect(conn.sent.filter((f) => f === ex(ntagPwdAuth(PWD)))).toHaveLength(1);
    expect(conn.done).toBe(true);
  });

  it('B-3: setNtagKind(NTAG215) alone (a model given by hand, no GET_VERSION) does not make 0x2B user memory - the password is forgotten there, not re-sent', async () => {
    // Second review D16 B-3: a hand-picked NTAG215 on a real NTAG213 kept the password
    // over the real PWD page 0x2B and re-sent it after the overwrite (an AUTHLIM try).
    // Only GET_VERSION's model narrows the PWD page (the test below with GET_VERSION).
    const page = ntagPages('NTAG213').pwd; // 0x2B
    const conn = new Scripted([
      [ex(ntagPwdAuth(PWD)), ans('0000')],
      [ex(ntagWrite(page, hexToBytes('01020304'))), E6300],
      [ex(ntagRead(page)), ans(PAGE16)],
      [ex(ntagReadCnt(2)), E6300],
      [SWITCH, SWITCH_OK], // and no PWD_AUTH
    ]);
    const io = new ReaderIo(conn, 'storage');
    io.setNtagKind('NTAG215');
    await io.raw(ntagPwdAuth(PWD));
    expect(Array.from(await io.raw(ntagWrite(page, hexToBytes('01020304'))))).toEqual([0x0a]);
    expect(await codeOf(io.raw(ntagReadCnt(2)))).toBe('ACCESS_DENIED');
    expect(conn.sent.filter((f) => f === ex(ntagPwdAuth(PWD)))).toHaveLength(1);
    expect(conn.done).toBe(true);
  });

  it('the same PWD_AUTH sent again and refused this time: it is stale - the re-selection does not send it a third time', async () => {
    const conn = new Scripted([
      [ex(ntagPwdAuth(PWD)), ans('0000')],
      [ex(ntagPwdAuth(PWD)), E6401],
      [SWITCH, SWITCH_OK],
    ]);
    const io = new ReaderIo(conn, 'storage');
    await io.raw(ntagPwdAuth(PWD));
    expect(await codeOf(io.raw(ntagPwdAuth(PWD)))).toBe('ACCESS_DENIED');
    expect(conn.sent.filter((f) => f === ex(ntagPwdAuth(PWD)))).toHaveLength(2);
    expect(conn.done).toBe(true);
  });

  it("RAW-5: the model's own PWD page (NTAG215: 0x85) still forgets it", async () => {
    const page = ntagPages('NTAG215').pwd;
    const conn = new Scripted([
      [ex(ntagPwdAuth(PWD)), ans('0000')],
      [ex(ntagWrite(page, hexToBytes('CAFEBABE'))), E6300],
      [ex(ntagRead(page)), ans('00000000000000000000000000000000')],
      [ex(ntagReadCnt(2)), E6300],
      [SWITCH, SWITCH_OK],
    ]);
    const io = new ReaderIo(conn, 'storage');
    io.setNtagKind('NTAG215');
    await io.raw(ntagPwdAuth(PWD));
    await io.raw(ntagWrite(page, hexToBytes('CAFEBABE')));
    expect(await codeOf(io.raw(ntagReadCnt(2)))).toBe('ACCESS_DENIED');
    expect(conn.done).toBe(true);
  });

  it('RAW-5: GET_VERSION on the session names the model too (an NTAG215 answer keeps the password over 0x2B)', async () => {
    const page = ntagPages('NTAG213').pwd;
    const conn = new Scripted([
      [ex(ntagGetVersion()), ans('0004040201001103')], // NTAG215
      [ex(ntagPwdAuth(PWD)), ans('0000')],
      [ex(ntagWrite(page, hexToBytes('01020304'))), E6300],
      [ex(ntagRead(page)), ans(PAGE16)],
      [ex(ntagReadCnt(2)), E6300],
      [SWITCH, SWITCH_OK],
      [ex(ntagPwdAuth(PWD)), ans('0000')],
    ]);
    const io = new ReaderIo(conn, 'storage');
    await io.raw(ntagGetVersion());
    await io.raw(ntagPwdAuth(PWD));
    await io.raw(ntagWrite(page, hexToBytes('01020304')));
    expect(await codeOf(io.raw(ntagReadCnt(2)))).toBe('ACCESS_DENIED');
    expect(conn.done).toBe(true);
  });
});

describe('review D16: a WRITE with no answer (64 01) is not an ACK (INV-2)', () => {
  const DATA = hexToBytes('11223344');

  it('64 01 and the tag still ACTIVE: the WRITE is sent once more, and that ACK counts', async () => {
    const conn = new Scripted([
      [ex(ntagWrite(8, DATA)), E6401],
      [ex(ntagRead(8)), ans(PAGE16)],
      [ex(ntagWrite(8, DATA)), E6300],
      [ex(ntagRead(8)), ans(PAGE16)],
    ]);
    expect(Array.from(await new ReaderIo(conn, 'storage').raw(ntagWrite(8, DATA)))).toEqual([0x0a]);
    expect(conn.done).toBe(true);
  });

  it('64 01 twice: WRITE_FAILED, never an ACK (also through updateBinary)', async () => {
    const steps = (): [string, string][] => [
      [ex(ntagWrite(8, DATA)), E6401],
      [ex(ntagRead(8)), ans(PAGE16)],
      [ex(ntagWrite(8, DATA)), E6401],
      [ex(ntagRead(8)), ans(PAGE16)],
    ];
    const conn = new Scripted(steps());
    expect(await codeOf(new ReaderIo(conn, 'storage').raw(ntagWrite(8, DATA)))).toBe('WRITE_FAILED');
    expect(conn.done).toBe(true);
    const conn2 = new Scripted(steps());
    expect(await codeOf(new ReaderIo(conn2, 'storage').updateBinary(8, DATA))).toBe('WRITE_FAILED');
    expect(conn2.done).toBe(true);
  });

  it('64 01 and no READ either: selected again, WRITE_FAILED (written or not is unknown - not "protected")', async () => {
    const conn = new Scripted([
      [ex(ntagWrite(8, DATA)), E6401],
      [ex(ntagRead(8)), E6401],
      [SWITCH, SWITCH_OK],
    ]);
    expect(await codeOf(new ReaderIo(conn, 'storage').raw(ntagWrite(8, DATA)))).toBe('WRITE_FAILED');
    expect(conn.done).toBe(true);
  });
});

describe('review D16: the re-selection must find the same tag (INV-1 / RAW-3)', () => {
  it('another UID after the re-selection: CARD_REMOVED, and that tag gets no password', async () => {
    const conn = new Scripted([
      [ex(ntagRead(0)), ans(header())],
      [ex(ntagPwdAuth(PWD)), ans('0000')],
      [ex(ntagWrite(0x10, hexToBytes('01020304'))), E6401],
      [ex(ntagRead(0x10)), E6401],
      [SWITCH, SWITCH_OK],
      [ex(ntagRead(0)), ans(header(OTHER_UID))],
    ]);
    const io = new ReaderIo(conn, 'storage');
    await io.getUid();
    await io.raw(ntagPwdAuth(PWD));
    expect(await codeOf(io.raw(ntagWrite(0x10, hexToBytes('01020304'))))).toBe('CARD_REMOVED');
    expect(conn.sent.filter((f) => f === ex(ntagPwdAuth(PWD)))).toHaveLength(1);
    expect(conn.done).toBe(true);
  });

  it('the same UID: the password is re-sent and the READ gets its one more try', async () => {
    const conn = new Scripted([
      [ex(ntagRead(0)), ans(header())],
      [ex(ntagPwdAuth(PWD)), ans('0000')],
      [ex(ntagRead(0x10)), E6300],
      [SWITCH, SWITCH_OK],
      [ex(ntagRead(0)), ans(header())],
      [ex(ntagPwdAuth(PWD)), ans('0000')],
      [ex(ntagRead(0x10)), ans(PAGE16)],
    ]);
    const io = new ReaderIo(conn, 'storage');
    await io.getUid();
    await io.raw(ntagPwdAuth(PWD));
    expect(bytesToHex(await io.raw(ntagRead(0x10)))).toBe(PAGE16);
    expect(conn.done).toBe(true);
  });

  it('B-2: READ 00 gives no UID twice after a WRITE to CFG0 on this connection (AUTH0 <= 2, PROT = 1 written): selected once more, going on unconfirmed', async () => {
    const cfg0 = ntagPages('NTAG213').cfg0;
    const conn = new Scripted([
      [ex(ntagRead(0)), ans(header())],
      [ex(ntagPwdAuth(PWD)), ans('0000')],
      [ex(ntagWrite(cfg0, hexToBytes('04000002'))), E6300], // AUTH0 = 2 from the next selection
      [ex(ntagRead(cfg0)), ans(PAGE16)], // ACK
      [ex(ntagRead(0x10)), E6300],
      [SWITCH, SWITCH_OK],
      [ex(ntagRead(0)), E6300],
      [SWITCH, SWITCH_OK],
      [ex(ntagRead(0)), E6300],
      [SWITCH, SWITCH_OK],
      [ex(ntagPwdAuth(PWD)), ans('0000')],
      [ex(ntagRead(0x10)), ans(PAGE16)],
    ]);
    const io = new ReaderIo(conn, 'storage');
    await io.getUid();
    io.setNtagKind('NTAG213');
    await io.raw(ntagPwdAuth(PWD));
    await io.raw(ntagWrite(cfg0, hexToBytes('04000002')));
    expect(bytesToHex(await io.raw(ntagRead(0x10)))).toBe(PAGE16);
    expect(io.tagLost).toBe(false);
    expect(conn.done).toBe(true);
  });

  it('B-2: READ 00 gives no UID twice and no CFG page was written (e.g. the Switch answers with no tag there): CARD_REMOVED, no password, nothing more sent', async () => {
    const conn = new Scripted([
      [ex(ntagRead(0)), ans(header())],
      [ex(ntagPwdAuth(PWD)), ans('0000')],
      [ex(ntagRead(0x10)), E6401],
      [SWITCH, SWITCH_OK],
      [ex(ntagRead(0)), E6401],
      [SWITCH, SWITCH_OK],
      [ex(ntagRead(0)), E6401],
    ]);
    const io = new ReaderIo(conn, 'storage');
    await io.getUid();
    await io.raw(ntagPwdAuth(PWD));
    expect(await codeOf(io.raw(ntagRead(0x10)))).toBe('CARD_REMOVED');
    expect(conn.sent.filter((f) => f === ex(ntagPwdAuth(PWD)))).toHaveLength(1);
    expect(io.tagLost).toBe(true);
    expect(conn.done).toBe(true);
  });

  it('B-2: READ 00 lost once after the re-selection, then the same UID: the password is re-sent and the READ answers', async () => {
    const conn = new Scripted([
      [ex(ntagRead(0)), ans(header())],
      [ex(ntagPwdAuth(PWD)), ans('0000')],
      [ex(ntagRead(0x10)), E6401],
      [SWITCH, SWITCH_OK],
      [ex(ntagRead(0)), E6401],
      [SWITCH, SWITCH_OK],
      [ex(ntagRead(0)), ans(header())],
      [ex(ntagPwdAuth(PWD)), ans('0000')],
      [ex(ntagRead(0x10)), ans(PAGE16)],
    ]);
    const io = new ReaderIo(conn, 'storage');
    await io.getUid();
    await io.raw(ntagPwdAuth(PWD));
    expect(bytesToHex(await io.raw(ntagRead(0x10)))).toBe(PAGE16);
    expect(conn.done).toBe(true);
  });

  it('B-2: READ 00 lost once after the re-selection, then ANOTHER UID: CARD_REMOVED, that tag gets no password', async () => {
    const conn = new Scripted([
      [ex(ntagRead(0)), ans(header())],
      [ex(ntagPwdAuth(PWD)), ans('0000')],
      [ex(ntagWrite(0x10, hexToBytes('01020304'))), E6401],
      [ex(ntagRead(0x10)), E6401],
      [SWITCH, SWITCH_OK],
      [ex(ntagRead(0)), E6401],
      [SWITCH, SWITCH_OK],
      [ex(ntagRead(0)), ans(header(OTHER_UID))],
    ]);
    const io = new ReaderIo(conn, 'storage');
    await io.getUid();
    await io.raw(ntagPwdAuth(PWD));
    expect(await codeOf(io.raw(ntagWrite(0x10, hexToBytes('01020304'))))).toBe('CARD_REMOVED');
    expect(conn.sent.filter((f) => f === ex(ntagPwdAuth(PWD)))).toHaveLength(1);
    expect(conn.done).toBe(true);
  });

  it('B-2: a header with BCC1 off but a well-formed page 0 of another tag is another tag at once', async () => {
    const bad = hexToBytes(header(OTHER_UID));
    bad[8] ^= 0x01; // BCC1 off
    const conn = new Scripted([
      [ex(ntagRead(0)), ans(header())],
      [ex(ntagRead(0x10)), E6300],
      [SWITCH, SWITCH_OK],
      [ex(ntagRead(0)), ans(bytesToHex(bad))],
    ]);
    const io = new ReaderIo(conn, 'storage');
    await io.getUid();
    expect(await codeOf(io.raw(ntagRead(0x10)))).toBe('CARD_REMOVED');
    expect(conn.done).toBe(true);
  });

  it('B-2: a CFG0 WRITE that turns the protection OFF (AUTH0 = FF) cannot hide READ 00 - giving no UID twice is CARD_REMOVED', async () => {
    const cfg0 = ntagPages('NTAG213').cfg0;
    const conn = new Scripted([
      [ex(ntagRead(0)), ans(header())],
      [ex(ntagWrite(cfg0, hexToBytes('040000FF'))), E6300],
      [ex(ntagRead(cfg0)), ans(PAGE16)],
      [ex(ntagRead(0x10)), E6401],
      [SWITCH, SWITCH_OK],
      [ex(ntagRead(0)), E6300],
      [SWITCH, SWITCH_OK],
      [ex(ntagRead(0)), E6300],
    ]);
    const io = new ReaderIo(conn, 'storage');
    await io.getUid();
    io.setNtagKind('NTAG213');
    await io.raw(ntagWrite(cfg0, hexToBytes('040000FF')));
    expect(await codeOf(io.raw(ntagRead(0x10)))).toBe('CARD_REMOVED');
    expect(conn.done).toBe(true);
  });

  it('B-2: the CFG pages are the model\'s - on an NTAG215 (GET_VERSION) page 0x29 is user memory, so READ 00 giving no UID twice is CARD_REMOVED', async () => {
    const conn = new Scripted([
      [ex(ntagRead(0)), ans(header())],
      [ex(ntagGetVersion()), ans('0004040201001103')], // NTAG215
      [ex(ntagWrite(0x29, hexToBytes('04000002'))), E6300], // the CFG0 page of an NTAG213 only
      [ex(ntagRead(0x29)), ans(PAGE16)],
      [ex(ntagRead(0x10)), E6401],
      [SWITCH, SWITCH_OK],
      [ex(ntagRead(0)), E6300],
      [SWITCH, SWITCH_OK],
      [ex(ntagRead(0)), E6300],
    ]);
    const io = new ReaderIo(conn, 'storage');
    await io.getUid();
    await io.raw(ntagGetVersion());
    io.setNtagKind('NTAG215');
    await io.raw(ntagWrite(0x29, hexToBytes('04000002')));
    expect(await codeOf(io.raw(ntagRead(0x10)))).toBe('CARD_REMOVED');
    expect(conn.done).toBe(true);
  });

  it('getUid again on the connection (ensureTagPresent) and another tag answers: CARD_REMOVED, not "still there"', async () => {
    const conn = new Scripted([
      [ex(ntagRead(0)), ans(header())],
      [ex(ntagRead(0)), ans(header(OTHER_UID))],
    ]);
    const io = new ReaderIo(conn, 'storage');
    await io.getUid();
    expect(await codeOf(io.getUid())).toBe('CARD_REMOVED');
    // B-1: and the other tag gets nothing more on this connection
    expect(await codeOf(io.raw(ntagRead(4)))).toBe('CARD_REMOVED');
    expect(conn.sent).toHaveLength(2);
    expect(conn.done).toBe(true);
  });
});

describe('review D16: a read that fails once is sent once more (RAW-4)', () => {
  it('a READ with no answer once: selected again, password re-sent, read again - the data, not ACCESS_DENIED', async () => {
    const conn = new Scripted([
      [ex(ntagPwdAuth(PWD)), ans('0000')],
      [ex(ntagRead(0x10)), E6401],
      [SWITCH, SWITCH_OK],
      [ex(ntagPwdAuth(PWD)), ans('0000')],
      [ex(ntagRead(0x10)), ans(PAGE16)],
    ]);
    const io = new ReaderIo(conn, 'storage');
    await io.raw(ntagPwdAuth(PWD));
    expect(bytesToHex(await io.raw(ntagRead(0x10)))).toBe(PAGE16);
    expect(conn.done).toBe(true);
  });

  it('GET_VERSION and READ_SIG get the one more try too; getUid (READ 00) as well', async () => {
    const sig = '11'.repeat(32);
    const conn = new Scripted([
      [ex(ntagRead(0)), E6401],
      [SWITCH, SWITCH_OK],
      [ex(ntagRead(0)), ans(header())],
      [ex(ntagGetVersion()), E6300],
      [SWITCH, SWITCH_OK],
      [ex(ntagRead(0)), ans(header())],
      [ex(ntagGetVersion()), ans('0004040201000F03')],
      [ex(ntagReadSig()), E6401],
      [SWITCH, SWITCH_OK],
      [ex(ntagRead(0)), ans(header())],
      [ex(ntagReadSig()), ans(sig)],
    ]);
    const io = new ReaderIo(conn, 'storage');
    expect(bytesToHex(await io.getUid())).toBe(bytesToHex(UID));
    expect(bytesToHex(await io.raw(ntagGetVersion()))).toBe('0004040201000F03');
    expect(bytesToHex(await io.raw(ntagReadSig()))).toBe(sig);
    expect(conn.done).toBe(true);
  });

  it('a READ that fails twice is the NAK: ACCESS_DENIED (readBinarySw: 69 82)', async () => {
    const conn = new Scripted([
      [ex(ntagRead(0x10)), E6300],
      [SWITCH, SWITCH_OK],
      [ex(ntagRead(0x10)), E6300],
      [SWITCH, SWITCH_OK],
    ]);
    const r = await new ReaderIo(conn, 'storage').readBinarySw(0x10, 16);
    expect(swMeansDenied(r.sw)).toBe(true);
    expect(conn.done).toBe(true);
  });
});

// --- simulator: the PaSoRi 4.0 look-alike -------------------------------------

async function pasori4(kind: Parameters<SimulatorBackend['newTag']>[0] = 'NTAG213'): Promise<{ backend: SimulatorBackend; events: BackendEvent[] }> {
  const backend = createSimulatorBackend();
  const events: BackendEvent[] = [];
  await backend.start((e) => events.push(e));
  backend.newTag(kind);
  backend.setRawSession(true);
  return { backend, events };
}

const tx = async (conn: CardConnection, frameHex: string): Promise<string> => bytesToHex(await conn.transmit(hexToBytes(frameHex)));

/** Protect a virtual NTAG213 with PWD 12345678 from page 0x10 (PROT = 1: reads too). */
async function protect(backend: SimulatorBackend): Promise<void> {
  const p = ntagPages('NTAG213');
  const conn = await backend.connect(VIRTUAL_READER_NAME);
  for (const [page, hex] of [
    [p.pwd, PWD_HEX],
    [p.pack, 'ABCD0000'],
    [p.cfg1, '80050000'],
    [p.cfg0, '04000010'],
  ] as const) {
    expect(isSuccessSw(splitResponse(await conn.transmit(apduUpdateBinary(page, hexToBytes(hex)))).sw)).toBe(true);
  }
  await conn.disconnect();
}

describe('simulator: PaSoRi 4.0 look-alike (setRawSession)', () => {
  it('names the capability only when switched on; default stays the PN532-like reader', async () => {
    const backend = createSimulatorBackend();
    await backend.start(() => {});
    backend.newTag('NTAG213');
    expect(backend.readers()[0].rawSession).toBeUndefined();
    await expect(backend.connect(VIRTUAL_READER_NAME, { rawSession: true })).rejects.toMatchObject({ code: 'READ_FAILED' });
    backend.setRawSession(true);
    expect(backend.readers()[0].rawSession).toBe(true);
    const conn = await backend.connect(VIRTUAL_READER_NAME, { rawSession: true });
    expect(conn.rawSession).toBe(true);
    expect(backend.rawSessionsOpened).toBe(1);
    expect(backend.rawSessionsOpen).toBe(1);
    await conn.disconnect();
    await conn.disconnect(); // idempotent
    expect(backend.rawSessionsOpen).toBe(0);
  });

  it('a FeliCa card does not answer the switch to NFC-A: NO_CARD', async () => {
    const { backend } = await pasori4('FELICA_LITE_S');
    await expect(backend.connect(VIRTUAL_READER_NAME, { rawSession: true })).rejects.toMatchObject({ code: 'NO_CARD' });
  });

  it('answers in the measured form: GET_VERSION, FF CA = 69 85, ACK / NAK = 63 00, IDLE = 64 01, Switch recovers', async () => {
    const { backend } = await pasori4('NTAG213');
    const conn = await backend.connect(VIRTUAL_READER_NAME, { rawSession: true });
    // the measured GET_VERSION answer of an NTAG213 (no timer object)
    expect(await tx(conn, 'FFC2000103950160')).toBe('C00300900092010096020000' + '9708' + '0004040201000F03' + '9000');
    expect(await tx(conn, 'FFCA000000')).toBe('6985');
    expect(await tx(conn, bytesToHex(apduReadBinary(4, 16)))).toBe('6985');
    expect(await tx(conn, ex(ntagWrite(4, hexToBytes('01020304'))))).toBe(E6300); // ACK
    expect((await tx(conn, ex(ntagRead(4)))).startsWith(OK_HEAD + '9710' + '01020304')).toBe(true); // still ACTIVE
    expect(await tx(conn, ex(ntagWrite(0, hexToBytes('00000000'))))).toBe(E6300); // NAK (UID page)
    expect(await tx(conn, ex(ntagRead(4)))).toBe(E6401); // IDLE
    expect(await tx(conn, SWITCH)).toBe(SWITCH_OK);
    expect((await tx(conn, ex(ntagRead(4)))).startsWith(OK_HEAD)).toBe(true);
    // without the timer object the failing object is the 1st one
    expect(await tx(conn, bytesToHex(transparentExchange(ntagReadCnt(2))))).toBe('C0030163009000'); // counter off: NAK
    expect(await tx(conn, SWITCH)).toBe(SWITCH_OK);
    const plain = (cmd: Uint8Array): string => bytesToHex(transparentExchange(cmd));
    expect(await tx(conn, plain(ntagPwdAuth(hexToBytes('FFFFFFF0'))))).toBe('C0030164019000'); // wrong PWD_AUTH: no answer
    expect(backend.tag!.pwdAuthFailures).toBe(1);
    expect(await tx(conn, SWITCH)).toBe(SWITCH_OK);
    expect(await tx(conn, plain(ntagPwdAuth(hexToBytes('FFFFFFFF'))))).toBe(ans('0000')); // factory PWD -> PACK 00 00
    // the CRC flag object is refused; after End there is no session
    expect(await tx(conn, 'FFC2000108' + '90020200' + '95023004')).toBe('C003016A809000');
    expect(await tx(conn, 'FFC20000028200')).toBe('C0030090009000');
    expect(await tx(conn, ex(ntagRead(4)))).toBe('C0030263019000');
    await conn.disconnect();
  });

  it('a new AUTH0 / PROT applies from the next selection (Switch), without lifting the tag', async () => {
    const { backend } = await pasori4('NTAG213');
    const p = ntagPages('NTAG213');
    const conn = await backend.connect(VIRTUAL_READER_NAME, { rawSession: true });
    const io = new ReaderIo(conn, 'storage');
    await io.raw(ntagWrite(p.cfg0, hexToBytes('04000010'))); // AUTH0 = 0x10, PROT = 0
    expect(Array.from(await io.raw(ntagWrite(0x10, hexToBytes('01020304'))))).toEqual([0x0a]); // not yet
    expect(await tx(conn, SWITCH)).toBe(SWITCH_OK);
    expect(await codeOf(io.raw(ntagWrite(0x11, hexToBytes('01020304'))))).toBe('ACCESS_DENIED');
    expect(Array.from(await io.raw(ntagPwdAuth(hexToBytes('FFFFFFFF'))))).toEqual([0x00, 0x00]);
    expect(Array.from(await io.raw(ntagWrite(0x11, hexToBytes('01020304'))))).toEqual([0x0a]);
    await conn.disconnect();
  });

  it('the shared connection refuses raw frames like the 4.0; a session started over it jams the reader until a raw session ends', async () => {
    const { backend, events } = await pasori4('NTAG213');
    const shared = await backend.connect(VIRTUAL_READER_NAME);
    expect(await tx(shared, 'FFC2000103950160')).toBe('C0030163019000'); // exchange without a session
    expect(await tx(shared, 'FF00000003D44260')).toBe('6A81');
    // 4.0 storage reads are 16 bytes only
    expect(await tx(shared, bytesToHex(apduReadBinary(3, 4)))).toBe('6C10');
    events.length = 0;
    expect(await tx(shared, 'FFC20000028100')).toBe('C0030090009000'); // Start over the shared handle
    await expect(shared.transmit(hexToBytes('FFCA000000'))).rejects.toMatchObject({ code: 'CARD_REMOVED' });
    expect(backend.readers()[0].cardPresent).toBe(false);
    expect(events.some((e) => e.type === 'card-removed')).toBe(true);
    await expect(backend.connect(VIRTUAL_READER_NAME)).rejects.toMatchObject({ code: 'NO_CARD' });
    // End over a direct connection (a raw session's disconnect) brings the tag back
    const session = await backend.connect(VIRTUAL_READER_NAME, { rawSession: true });
    await session.disconnect();
    expect(backend.readers()[0].cardPresent).toBe(true);
    expect(events.some((e) => e.type === 'card-inserted')).toBe(true);
  });
});

describe('simulator raw session: readNtag / writeNtagPages through ReaderIo (storage driver + session)', () => {
  it('reads a PROT = 1 tag with the password: every page ok, model and signature read, counter off = null', async () => {
    const { backend } = await pasori4('NTAG213');
    await protect(backend);
    const conn = await backend.connect(VIRTUAL_READER_NAME, { rawSession: true });
    const io = new ReaderIo(conn, 'storage');
    const r = await readNtag(io, 'NTAG213', { password: PWD_HEX });
    expect(r.unitStatus.every((s) => s === 'ok')).toBe(true);
    expect(r.extras.version).toBe('0004040201000F03');
    expect(r.extras.signature).toHaveLength(64);
    expect(r.extras.counter).toBeNull(); // READ_CNT NAK (counter off) - the session carried on
    expect(backend.tag!.pwdAuthFailures).toBe(0);
    await conn.disconnect();
  });

  it('a wrong password is sent once: the protected pages are denied, the open ones still read', async () => {
    const { backend } = await pasori4('NTAG213');
    await protect(backend);
    const conn = await backend.connect(VIRTUAL_READER_NAME, { rawSession: true });
    const r = await readNtag(new ReaderIo(conn, 'storage'), 'NTAG213', { password: 'DEADBEEF' });
    expect(r.unitStatus.slice(0, 0x10).every((s) => s === 'ok')).toBe(true);
    expect(r.unitStatus.slice(0x10).every((s) => s === 'denied')).toBe(true);
    expect(r.extras.version).toBe('0004040201000F03');
    expect(r.extras.signature).not.toBeNull();
    expect(backend.tag!.pwdAuthFailures).toBe(1);
    await conn.disconnect();
  });

  it('writes protected pages with the password (ACK by the READ that follows) and reads them back', async () => {
    const { backend } = await pasori4('NTAG213');
    await protect(backend);
    const conn = await backend.connect(VIRTUAL_READER_NAME, { rawSession: true });
    const io = new ReaderIo(conn, 'storage');
    const writes = [
      { unit: 4, data: hexToBytes('11223344') },
      { unit: 0x10, data: hexToBytes('55667788') },
      { unit: 0x11, data: hexToBytes('99AABBCC') },
    ];
    const out = await writeNtagPages(io, writes, { password: PWD_HEX });
    expect(out).toMatchObject({ written: [4, 0x10, 0x11], failed: [], aborted: null });
    expect(bytesToHex((await io.raw(ntagRead(0x10))).subarray(0, 8))).toBe('5566778899AABBCC');
    await conn.disconnect();
  });

  it('without the password the protected pages fail (ACCESS_DENIED), the open page is written, nothing aborts', async () => {
    const { backend } = await pasori4('NTAG213');
    await protect(backend);
    const conn = await backend.connect(VIRTUAL_READER_NAME, { rawSession: true });
    const out = await writeNtagPages(
      new ReaderIo(conn, 'storage'),
      [
        { unit: 0x10, data: hexToBytes('55667788') },
        { unit: 5, data: hexToBytes('01020304') },
        { unit: 0x11, data: hexToBytes('99AABBCC') },
      ],
      {},
    );
    expect(out.written).toEqual([5]);
    expect(out.failed).toEqual([
      { unit: 0x10, error: 'ACCESS_DENIED' },
      { unit: 0x11, error: 'ACCESS_DENIED' },
    ]);
    expect(out.aborted).toBeNull();
    expect(bytesToHex(backend.tag!.image.subarray(0x10 * 4, 0x12 * 4))).toBe('0000000000000000');
    await conn.disconnect();
  });

  it('the tag lifted in the middle: the next NAK finds no tag to select -> the read fails with CARD_REMOVED', async () => {
    const { backend } = await pasori4('NTAG213');
    const conn = await backend.connect(VIRTUAL_READER_NAME, { rawSession: true });
    const io = new ReaderIo(conn, 'storage');
    await io.getUid();
    backend.tap(false);
    expect(await codeOf(readNtag(io, 'NTAG213', {}))).toBe('CARD_REMOVED');
    await conn.disconnect();
  });
});

/** A connection that records the frames it carried (hex). */
function recorded(conn: CardConnection): CardConnection & { sent: string[] } {
  const sent: string[] = [];
  return {
    readerName: conn.readerName,
    atr: conn.atr,
    rawSession: conn.rawSession,
    sent,
    async transmit(apdu: Uint8Array): Promise<Uint8Array> {
      sent.push(bytesToHex(apdu));
      return conn.transmit(apdu);
    },
    disconnect: () => conn.disconnect(),
  };
}

const pageHex = (backend: SimulatorBackend, page: number): string => bytesToHex(backend.tag!.image.subarray(page * 4, page * 4 + 4));

describe('simulator raw session: review D16 (INV-1 / INV-2 / RAW-4 / RAW-5)', () => {
  it('INV-1: the tag replaced in the middle by one with the SAME password: CARD_REMOVED, the new tag gets no PWD_AUTH and no page', async () => {
    const { backend } = await pasori4('NTAG213');
    await protect(backend);
    const conn = recorded(await backend.connect(VIRTUAL_READER_NAME, { rawSession: true }));
    const io = new ReaderIo(conn, 'storage');
    await io.getUid();
    expect(bytesToHex(await io.raw(ntagPwdAuth(PWD)))).toBe('ABCD');
    // A leaves, B (protected with the same password, as operators often do) is there.
    backend.newTag('NTAG213');
    await protect(backend);
    const before = conn.sent.length;
    const out = await writeNtagPages(
      io,
      [
        { unit: 0x10, data: hexToBytes('55667788') },
        { unit: 0x11, data: hexToBytes('99AABBCC') },
      ],
      {},
    );
    expect(out.aborted).toBe('CARD_REMOVED');
    expect(out.written).toEqual([]);
    expect(out.notAttempted).toEqual([0x11]);
    expect(conn.sent.slice(before).filter((f) => f === ex(ntagPwdAuth(PWD)))).toHaveLength(0);
    expect(pageHex(backend, 0x10) + pageHex(backend, 0x11)).toBe('0000000000000000');
    await conn.disconnect();
  });

  it('INV-1: a read whose tag is replaced in the middle fails (CARD_REMOVED), never an image mixing two tags', async () => {
    const { backend } = await pasori4('NTAG213');
    const conn = await backend.connect(VIRTUAL_READER_NAME, { rawSession: true });
    const io = new ReaderIo(conn, 'storage');
    await io.getUid();
    backend.newTag('NTAG213');
    expect(await codeOf(readNtag(io, 'NTAG213', {}))).toBe('CARD_REMOVED');
    await conn.disconnect();
  });

  it('INV-2: a WRITE lost on the air (64 01, the tag still ACTIVE) is sent once more and written; lost twice = WRITE_FAILED', async () => {
    const { backend } = await pasori4('NTAG213');
    const conn = await backend.connect(VIRTUAL_READER_NAME, { rawSession: true });
    const io = new ReaderIo(conn, 'storage');
    await io.getUid();
    backend.loseRawSessionFrames(NTAG_CMD.WRITE, 1, 'command');
    expect(await writeNtagPages(io, [{ unit: 8, data: hexToBytes('11223344') }], {})).toMatchObject({ written: [8], failed: [], aborted: null });
    expect(pageHex(backend, 8)).toBe('11223344');
    const page9 = pageHex(backend, 9);
    backend.loseRawSessionFrames(NTAG_CMD.WRITE, 2, 'command');
    expect(await writeNtagPages(io, [{ unit: 9, data: hexToBytes('55667788') }], {})).toMatchObject({
      written: [],
      failed: [{ unit: 9, error: 'WRITE_FAILED' }],
      aborted: null,
    });
    expect(pageHex(backend, 9)).toBe(page9); // reported as failed, and indeed not written
    await conn.disconnect();
  });

  it('INV-2: a new PWD whose ACK is lost is written once more - the new password then works, no wrong try', async () => {
    const { backend } = await pasori4('NTAG213');
    await protect(backend);
    const p = ntagPages('NTAG213');
    const conn = await backend.connect(VIRTUAL_READER_NAME, { rawSession: true });
    const io = new ReaderIo(conn, 'storage');
    await io.getUid();
    io.setNtagKind('NTAG213');
    backend.loseRawSessionFrames(NTAG_CMD.WRITE, 1, 'answer', p.pwd);
    const out = await writeNtagPages(io, [{ unit: p.pwd, data: hexToBytes('CAFEBABE') }], { password: PWD_HEX });
    expect(out).toMatchObject({ written: [p.pwd], failed: [], aborted: null });
    await conn.disconnect();
    const again = await backend.connect(VIRTUAL_READER_NAME, { rawSession: true });
    expect(bytesToHex(await new ReaderIo(again, 'storage').raw(ntagPwdAuth(hexToBytes('CAFEBABE'))))).toBe('ABCD');
    expect(backend.tag!.pwdAuthFailures).toBe(0);
    await again.disconnect();
  });

  it('RAW-4: a READ answer lost once at a protected page is read again - every page ok with the password, not "denied"', async () => {
    const { backend } = await pasori4('NTAG213');
    await protect(backend);
    const conn = await backend.connect(VIRTUAL_READER_NAME, { rawSession: true });
    const io = new ReaderIo(conn, 'storage');
    await io.getUid();
    backend.loseRawSessionFrames(NTAG_CMD.READ, 1, 'answer', 0x10);
    const r = await readNtag(io, 'NTAG213', { password: PWD_HEX });
    expect(r.unitStatus.every((s) => s === 'ok')).toBe(true);
    expect(backend.tag!.pwdAuthFailures).toBe(0);
    await conn.disconnect();
  });

  it('RAW-5: NTAG215 user data on page 0x2B keeps the password (GET_VERSION named the model); a later NAK re-selects with it and the protected page is written', async () => {
    const { backend } = await pasori4('NTAG215');
    const p = ntagPages('NTAG215');
    // PWD 12345678, AUTH0 = 0x10 (write protection only)
    const shared = await backend.connect(VIRTUAL_READER_NAME);
    for (const [page, hex] of [
      [p.pwd, PWD_HEX],
      [p.cfg0, '04000010'],
    ] as const) {
      expect(isSuccessSw(splitResponse(await shared.transmit(apduUpdateBinary(page, hexToBytes(hex)))).sw)).toBe(true);
    }
    await shared.disconnect();
    const conn = await backend.connect(VIRTUAL_READER_NAME, { rawSession: true });
    const io = new ReaderIo(conn, 'storage');
    await io.getUid();
    // What the identification sends on a session (B-3: only GET_VERSION's model narrows the PWD page).
    expect(bytesToHex((await ntagGetVersionBytes(io))!)).toBe('0004040201001103');
    io.setNtagKind('NTAG215');
    const out = await writeNtagPages(
      io,
      [
        { unit: 0x2b, data: hexToBytes('01020304') }, // user memory on an NTAG215 (the PWD page of an NTAG213)
        { unit: 0x2c, data: hexToBytes('05060708') },
      ],
      { password: PWD_HEX },
    );
    expect(out.written).toEqual([0x2b, 0x2c]);
    expect(await codeOf(io.raw(ntagReadCnt(2)))).toBe('ACCESS_DENIED'); // counter off: NAK -> re-selected
    expect(Array.from(await io.raw(ntagWrite(0x2d, hexToBytes('0A0B0C0D'))))).toEqual([0x0a]); // authenticated again
    expect(pageHex(backend, 0x2d)).toBe('0A0B0C0D');
    await conn.disconnect();
  });
});

describe('NtagOpOptions: onAuthResult / skipAuth (the service side of D16-RAW-1 / INV-3)', () => {
  it('a raw session: the right password reports ok, a wrong one rejected (once, sent once)', async () => {
    const { backend } = await pasori4('NTAG213');
    await protect(backend);
    for (const [pw, want] of [
      [PWD_HEX, 'ok'],
      ['DEADBEEF', 'rejected'],
    ] as const) {
      const conn = await backend.connect(VIRTUAL_READER_NAME, { rawSession: true });
      const results: string[] = [];
      await readNtag(new ReaderIo(conn, 'storage'), 'NTAG213', { password: pw, onAuthResult: (r) => results.push(r) });
      expect(results).toEqual([want]);
      await conn.disconnect();
    }
    expect(backend.tag!.pwdAuthFailures).toBe(1);
  });

  it('skipAuth: no PWD_AUTH at all, no callback; protected pages denied (read) / ACCESS_DENIED (write)', async () => {
    const { backend } = await pasori4('NTAG213');
    await protect(backend);
    const results: string[] = [];
    const opts = { password: 'DEADBEEF', skipAuth: true, onAuthResult: (r: string) => results.push(r) };
    const conn = recorded(await backend.connect(VIRTUAL_READER_NAME, { rawSession: true }));
    const io = new ReaderIo(conn, 'storage');
    const r = await readNtag(io, 'NTAG213', opts);
    expect(r.unitStatus.slice(0, 0x10).every((s) => s === 'ok')).toBe(true);
    expect(r.unitStatus.slice(0x10).every((s) => s === 'denied')).toBe(true);
    const w = await writeNtagPages(io, [{ unit: 0x10, data: hexToBytes('01020304') }], opts);
    expect(w.failed).toEqual([{ unit: 0x10, error: 'ACCESS_DENIED' }]);
    expect(conn.sent.some((f) => f.includes('95051B'))).toBe(false); // no PWD_AUTH frame
    expect(backend.tag!.pwdAuthFailures).toBe(0);
    expect(results).toEqual([]);
    await conn.disconnect();
  });

  it('no password: no callback; a storage reader without raw commands still refuses a password (READER_NO_AUTH), skipAuth or not', async () => {
    const { backend } = await pasori4('NTAG213');
    const results: string[] = [];
    const conn = await backend.connect(VIRTUAL_READER_NAME, { rawSession: true });
    await readNtag(new ReaderIo(conn, 'storage'), 'NTAG213', { onAuthResult: (r) => results.push(r) });
    await conn.disconnect();
    expect(results).toEqual([]);
    const shared = await backend.connect(VIRTUAL_READER_NAME);
    const storage = new ReaderIo(shared, 'storage');
    expect(await codeOf(readNtag(storage, 'NTAG213', { password: PWD_HEX, skipAuth: true }))).toBe('READER_NO_AUTH');
    await shared.disconnect();
  });

  it('a raw driver without a session (the PN532-like virtual reader): ok / rejected the same way', async () => {
    const backend = createSimulatorBackend();
    await backend.start(() => {});
    backend.newTag('NTAG213');
    await protect(backend);
    for (const [pw, want] of [
      [PWD_HEX, 'ok'],
      ['DEADBEEF', 'rejected'],
    ] as const) {
      const conn = await backend.connect(VIRTUAL_READER_NAME);
      const results: string[] = [];
      await readNtag(new ReaderIo(conn, 'acr122'), 'NTAG213', { password: pw, onAuthResult: (r) => results.push(r) });
      expect(results).toEqual([want]);
      await conn.disconnect();
    }
  });
});

// --- second review D16 (2026-11-22): B-1 / B-2 / B-3, the READ wrap at AUTH0 ----

/** Protect the CURRENT virtual tag in its image: PWD 12345678, PACK ABCD, PROT = 1, AUTH0 = `auth0` (latched at the next connect / Switch). */
function protectImage(backend: SimulatorBackend, auth0: number): void {
  const p = ntagPages(backend.tag!.kind);
  const img = backend.tag!.image;
  img.set(PWD, p.pwd * 4);
  img.set(hexToBytes('ABCD0000'), p.pack * 4);
  img[p.cfg1 * 4] |= 0x80;
  img[p.cfg0 * 4 + 3] = auth0;
}

/** recorded() that also runs `after(frame)` once the frame was answered. */
function watched(conn: CardConnection, after: (frame: string) => void): CardConnection & { sent: string[] } {
  const sent: string[] = [];
  return {
    readerName: conn.readerName,
    atr: conn.atr,
    rawSession: conn.rawSession,
    sent,
    async transmit(apdu: Uint8Array): Promise<Uint8Array> {
      const f = bytesToHex(apdu);
      sent.push(f);
      const r = await conn.transmit(apdu);
      after(f);
      return r;
    },
    disconnect: () => conn.disconnect(),
  };
}

describe('second review D16 B-1: a tag lost on the connection stays lost (nothing more is sent)', () => {
  it('scripted: a CARD_REMOVED the caller swallowed - every later call throws it again and sends nothing', async () => {
    const conn = new Scripted([
      [ex(ntagRead(0)), ans(header())],
      [ex(ntagRead(0x10)), E6401],
      [SWITCH, SWITCH_OK],
      [ex(ntagRead(0)), ans(header(OTHER_UID))],
    ]);
    const io = new ReaderIo(conn, 'storage');
    await io.getUid();
    expect(await codeOf(io.raw(ntagRead(0x10)))).toBe('CARD_REMOVED'); // a caller may swallow this
    expect(io.tagLost).toBe(true);
    const sent = conn.sent.length;
    expect(await codeOf(io.raw(ntagGetVersion()))).toBe('CARD_REMOVED');
    expect(await codeOf(io.getUid())).toBe('CARD_REMOVED');
    expect(await codeOf(io.readBinarySw(3, 16))).toBe('CARD_REMOVED');
    expect(await codeOf(io.updateBinary(4, hexToBytes('01020304')))).toBe('CARD_REMOVED');
    expect(await codeOf(io.raw(ntagPwdAuth(PWD)))).toBe('CARD_REMOVED');
    expect(conn.sent).toHaveLength(sent);
    expect(conn.done).toBe(true);
  });

  it('scripted: a re-selection that no tag answers loses the tag too', async () => {
    const conn = new Scripted([
      [ex(ntagRead(4)), E6401],
      [SWITCH, SWITCH_FAIL],
    ]);
    const io = new ReaderIo(conn, 'storage');
    expect(await codeOf(io.raw(ntagRead(4)))).toBe('CARD_REMOVED');
    expect(await codeOf(io.raw(ntagRead(4)))).toBe('CARD_REMOVED');
    expect(conn.sent).toHaveLength(2);
    expect(conn.done).toBe(true);
  });

  it('P1 (simulator): A answered READ 00, B replaced it - GET_VERSION throws CARD_REMOVED (not null), and B gets no frame, no password, no page', async () => {
    const { backend } = await pasori4('NTAG213');
    protectImage(backend, 0x10);
    const conn = recorded(await backend.connect(VIRTUAL_READER_NAME, { rawSession: true }));
    const io = new ReaderIo(conn, 'storage');
    await io.getUid();
    backend.newTag('NTAG213');
    protectImage(backend, 0x10); // B, the same password (operators often share one)
    const B = backend.tag!;
    // what identifyWith does in a session: before, the CARD_REMOVED was swallowed (null) and B was read
    expect(await codeOf(ntagGetVersionBytes(io))).toBe('CARD_REMOVED');
    const sent = conn.sent.length;
    expect(await codeOf(io.readBinary(3, 4))).toBe('CARD_REMOVED');
    const out = await writeNtagPages(io, [{ unit: 0x10, data: hexToBytes('55667788') }], { password: PWD_HEX });
    expect(out).toMatchObject({ written: [], aborted: 'CARD_REMOVED', notAttempted: [0x10] });
    expect(conn.sent).toHaveLength(sent);
    expect(bytesToHex(B.image.subarray(0x40, 0x44))).toBe('00000000');
    expect(B.pwdAuthFailures).toBe(0);
    await conn.disconnect();
  });

  it("the extras: the tag replaced after GET_VERSION - the read fails (CARD_REMOVED), never B's counter / signature in A's image", async () => {
    const { backend } = await pasori4('NTAG213');
    // swapped right after GET_VERSION: READ_CNT is the first command B gets no answer to
    let swapped = false;
    const conn = watched(await backend.connect(VIRTUAL_READER_NAME, { rawSession: true }), (f) => {
      if (!swapped && f === ex(ntagGetVersion())) {
        swapped = true;
        backend.newTag('NTAG213'); // B: its READ_SIG would answer after the re-selection
      }
    });
    const io = new ReaderIo(conn, 'storage');
    await io.getUid();
    const pagesRead = conn.sent.length;
    expect(await codeOf(readNtag(io, 'NTAG213', {}))).toBe('CARD_REMOVED');
    expect(swapped).toBe(true);
    expect(conn.sent.slice(pagesRead).some((f) => f === ex(ntagReadSig()))).toBe(false);
    await conn.disconnect();
  });
});

describe('second review D16 B-2 / B-3 (simulator)', () => {
  it("B-2 (P2): B selected, its READ 00 lost once - selected again, B's UID seen: CARD_REMOVED, no password and no page for B", async () => {
    const { backend } = await pasori4('NTAG213');
    protectImage(backend, 0x10);
    const conn = recorded(await backend.connect(VIRTUAL_READER_NAME, { rawSession: true }));
    const io = new ReaderIo(conn, 'storage');
    await io.getUid();
    expect(bytesToHex(await io.raw(ntagPwdAuth(PWD)))).toBe('ABCD');
    backend.newTag('NTAG213');
    protectImage(backend, 0x10);
    const B = backend.tag!;
    backend.loseRawSessionFrames(NTAG_CMD.READ, 1, 'command', 0); // the check READ 00 after the Switch
    const before = conn.sent.length;
    const out = await writeNtagPages(
      io,
      [
        { unit: 0x10, data: hexToBytes('55667788') },
        { unit: 0x11, data: hexToBytes('99AABBCC') },
      ],
      {},
    );
    expect(out).toMatchObject({ written: [], aborted: 'CARD_REMOVED', notAttempted: [0x11] });
    expect(bytesToHex(B.image.subarray(0x40, 0x48))).toBe('0000000000000000');
    expect(conn.sent.slice(before).filter((f) => f === ex(ntagPwdAuth(PWD)))).toHaveLength(0);
    await conn.disconnect();
  });

  it('B-2: AUTH0 = 2 / PROT = 1 written on this session - READ 00 then gives no UID (the wrap spoils BCC1): the session goes on with the password', async () => {
    const { backend } = await pasori4('NTAG213');
    const p = ntagPages('NTAG213');
    const conn = await backend.connect(VIRTUAL_READER_NAME, { rawSession: true });
    const io = new ReaderIo(conn, 'storage');
    await io.getUid();
    expect(bytesToHex((await ntagGetVersionBytes(io))!)).toBe('0004040201000F03');
    io.setNtagKind('NTAG213');
    const setup = await writeNtagPages(
      io,
      [
        { unit: p.pwd, data: PWD },
        { unit: p.pack, data: hexToBytes('ABCD0000') },
        { unit: p.cfg1, data: hexToBytes('80000000') }, // PROT = 1
        { unit: p.cfg0, data: hexToBytes('04000002') }, // AUTH0 = 2
      ],
      { password: 'FFFFFFFF' },
    );
    expect(setup).toMatchObject({ written: [p.pwd, p.pack, p.cfg1, p.cfg0], failed: [], aborted: null });
    expect(bytesToHex(await io.raw(ntagPwdAuth(PWD)))).toBe('ABCD'); // the new password, before any re-selection
    // A NAK now (READ of a page past the end) re-selects: AUTH0 = 2 applies, READ 00 wraps (0 1 0 1)
    expect(await codeOf(io.raw(ntagRead(0x2d)))).toBe('ACCESS_DENIED');
    expect(io.tagLost).toBe(false);
    // re-authenticated after the re-selection: a protected page reads
    expect((await io.raw(ntagRead(0x10))).length).toBe(16);
    expect(backend.tag!.pwdAuthFailures).toBe(0);
    await conn.disconnect();
  });

  it('B-3 (P3): a hand-picked NTAG215 on a real NTAG213 (no GET_VERSION) - the real PWD page 0x2B forgets the password: no wrong try (AUTHLIM)', async () => {
    const { backend } = await pasori4('NTAG213');
    protectImage(backend, 0x10);
    const conn = await backend.connect(VIRTUAL_READER_NAME, { rawSession: true });
    const io = new ReaderIo(conn, 'storage');
    await io.getUid();
    io.setNtagKind('NTAG215'); // identifyWith returns the manual kind without GET_VERSION
    const out = await writeNtagPages(
      io,
      [
        { unit: 0x2b, data: hexToBytes('CAFEBABE') }, // user memory for an NTAG215 = the PWD page of the NTAG213
        { unit: 0x2d, data: hexToBytes('01020304') }, // past the end of an NTAG213: NAK, re-selection
      ],
      { password: PWD_HEX },
    );
    expect(out.written).toEqual([0x2b]);
    expect(out.failed).toEqual([{ unit: 0x2d, error: 'ACCESS_DENIED' }]);
    expect(backend.tag!.pwdAuthFailures).toBe(0);
    await conn.disconnect();
  });
});

describe('second review D16: a READ that crosses AUTH0 wraps to page 0 (measured 2026-11-22)', () => {
  const pageOf = (backend: SimulatorBackend, page: number): string => bytesToHex(backend.tag!.image.subarray(page * 4, page * 4 + 4));

  it('the simulator answers like the PaSoRi 4.0 + NTAG213 did (AUTH0 = 0x10, PROT = 1, no PWD_AUTH): READ 0D = 0D 0E 0F + page 0, READ 0E = 0E 0F + pages 0 1, READ 10 = NAK', async () => {
    const { backend } = await pasori4('NTAG213');
    for (let pg = 4; pg < 0x12; pg++) backend.tag!.image.set([pg, 0xaa, 0x55, pg], pg * 4);
    protectImage(backend, 0x10);
    const conn = await backend.connect(VIRTUAL_READER_NAME, { rawSession: true });
    const io = new ReaderIo(conn, 'storage');
    const p0 = pageOf(backend, 0);
    const p1 = pageOf(backend, 1);
    expect(bytesToHex(await io.raw(ntagRead(0x0d)))).toBe(pageOf(backend, 0x0d) + pageOf(backend, 0x0e) + pageOf(backend, 0x0f) + p0);
    expect(bytesToHex(await io.raw(ntagRead(0x0e)))).toBe(pageOf(backend, 0x0e) + pageOf(backend, 0x0f) + p0 + p1);
    expect(await codeOf(io.raw(ntagRead(0x10)))).toBe('ACCESS_DENIED');
    // with the password: no wrap
    expect(bytesToHex(await io.raw(ntagPwdAuth(PWD)))).toBe('ABCD');
    expect(bytesToHex(await io.raw(ntagRead(0x0e)))).toBe(pageOf(backend, 0x0e) + pageOf(backend, 0x0f) + pageOf(backend, 0x10) + pageOf(backend, 0x11));
    await conn.disconnect();
    // the shared connection's raw READ and the storage FF B0 wrap the same way (not measured there)
    const shared = createSimulatorBackend();
    await shared.start(() => {});
    shared.newTag('NTAG213');
    for (let pg = 4; pg < 0x12; pg++) shared.tag!.image.set([pg, 0xaa, 0x55, pg], pg * 4);
    protectImage(shared, 0x0e);
    const s0 = pageOf(shared, 0);
    const s1 = pageOf(shared, 1);
    const c = await shared.connect(VIRTUAL_READER_NAME);
    expect(bytesToHex(await new ReaderIo(c, 'acr122').raw(ntagRead(0x0c)))).toBe(pageOf(shared, 0x0c) + pageOf(shared, 0x0d) + s0 + s1);
    expect(bytesToHex(await new ReaderIo(c, 'storage').readBinary(0x0c, 16))).toBe(pageOf(shared, 0x0c) + pageOf(shared, 0x0d) + s0 + s1);
    await c.disconnect();
  });

  it('B-6 does not happen: a WRITE two pages before AUTH0 (no password) is an ACK - its READ crosses AUTH0 and answers', async () => {
    const { backend } = await pasori4('NTAG213');
    protectImage(backend, 0x10);
    const conn = await backend.connect(VIRTUAL_READER_NAME, { rawSession: true });
    const io = new ReaderIo(conn, 'storage');
    await io.getUid();
    expect(await writeNtagPages(io, [{ unit: 0x0e, data: hexToBytes('11223344') }], {})).toMatchObject({ written: [0x0e], failed: [], aborted: null });
    expect(pageOf(backend, 0x0e)).toBe('11223344');
    await conn.disconnect();
  });

  for (const [label, driver, session] of [
    ['a raw session (PaSoRi 4.0)', 'storage', true],
    ['the storage FF B0 (PaSoRi 3.0 style)', 'storage', false],
    ['a raw driver (ACR122 style)', 'acr122', false],
  ] as const) {
    it(`readNtag without the password, AUTH0 = 0x0E, ${label}: pages 0E 0F are 'denied' and zero, never the UID pages; 0C 0D stay 'ok'`, async () => {
      const backend = createSimulatorBackend();
      await backend.start(() => {});
      backend.newTag('NTAG213');
      if (session) backend.setRawSession(true);
      backend.tag!.image.set(hexToBytes('0C0C0C0C0D0D0D0D0E0E0E0E0F0F0F0F'), 0x0c * 4);
      protectImage(backend, 0x0e);
      const conn = await backend.connect(VIRTUAL_READER_NAME, session ? { rawSession: true } : undefined);
      const r = await readNtag(new ReaderIo(conn, driver), 'NTAG213', {});
      expect(r.unitStatus.slice(0, 0x0e).every((s) => s === 'ok')).toBe(true);
      expect(r.unitStatus.slice(0x0e).every((s) => s === 'denied')).toBe(true);
      expect(bytesToHex(r.data.subarray(0x0c * 4, 0x10 * 4))).toBe('0C0C0C0C0D0D0D0D' + '0000000000000000');
      await conn.disconnect();
      if (driver === 'acr122' || session) {
        // with the password every page is the tag's own
        const again = await backend.connect(VIRTUAL_READER_NAME, session ? { rawSession: true } : undefined);
        const ok = await readNtag(new ReaderIo(again, driver), 'NTAG213', { password: PWD_HEX });
        expect(ok.unitStatus.every((s) => s === 'ok')).toBe(true);
        expect(bytesToHex(ok.data.subarray(0x0e * 4, 0x10 * 4))).toBe('0E0E0E0E0F0F0F0F');
        await again.disconnect();
      }
    });
  }

  it('hideAuth0Wrap: AUTH0 = 1 / 2 / 3 in the first chunk (the largest matching k), AUTH0 = 7, a multiple of 4, and no refusal', () => {
    const P0 = '04A1B2BF';
    const P1 = 'C3D4E5F6';
    const P2 = '91480000';
    const P3 = 'E1101200';
    /** `ok` pages as read, then denied (zero) pages up to 12; returns the image and o / d per page. */
    const run = (ok: string[]): { data: string; status: string } => {
      const data = hexToBytes(ok.join('') + '00000000'.repeat(12 - ok.length));
      const status = [...ok.map(() => 'ok' as const), ...new Array<'denied'>(12 - ok.length).fill('denied')];
      hideAuth0Wrap(data, status);
      return { data: bytesToHex(data), status: status.map((s) => (s === 'ok' ? 'o' : 'd')).join('') };
    };
    // AUTH0 = 1: P0 P0 P0 P0 -> pages 1-3 denied (k = 3; the smallest k = 1 would leave pages 1-2 'ok' holding page 0)
    expect(run([P0, P0, P0, P0])).toEqual({ data: P0 + '0'.repeat(88), status: 'o' + 'd'.repeat(11) });
    // AUTH0 = 2: P0 P1 P0 P1 -> k = 2
    expect(run([P0, P1, P0, P1])).toEqual({ data: P0 + P1 + '0'.repeat(80), status: 'oo' + 'd'.repeat(10) });
    // AUTH0 = 3: P0 P1 P2 P0 -> k = 1 (the CC page is denied)
    expect(run([P0, P1, P2, P0]).status).toBe('ooo' + 'd'.repeat(9));
    // AUTH0 = 7: chunk 4 = pages 4 5 6 + page 0
    expect(run([P0, P1, P2, P3, '44444444', '55555555', '66666666', P0])).toEqual({
      data: P0 + P1 + P2 + P3 + '444444445555555566666666' + '0'.repeat(40),
      status: 'ooooooo' + 'ddddd',
    });
    // AUTH0 = 6: chunk 4 = pages 4 5 + pages 0 1
    expect(run([P0, P1, P2, P3, '44444444', '55555555', P0, P1]).status).toBe('oooooo' + 'dddddd');
    // AUTH0 = 8 (a multiple of 4): nothing wrapped, nothing changed
    expect(run([P0, P1, P2, P3, '44444444', '55555555', '66666666', '77777777']).status).toBe('oooooooo' + 'dddd');
    // no refusal at all: nothing changed
    const all = hexToBytes((P0 + P1 + P2 + P0).repeat(2));
    const st = new Array<'ok'>(8).fill('ok');
    hideAuth0Wrap(all, st);
    expect(st.every((s) => s === 'ok')).toBe(true);
    expect(bytesToHex(all)).toBe((P0 + P1 + P2 + P0).repeat(2));
  });
});

describe('second review D16 B-1 through the service (P1b)', () => {
  it('writeTag (expectedUid = A) with A replaced by B right after its READ 00: CARD_REMOVED - B gets no page and no PWD_AUTH', async () => {
    const { createNfcService } = await import('../src/main/nfc/service');
    const sim = createSimulatorBackend();
    sim.setRawSession(true);
    const svc = createNfcService({ resolveKeys: () => [], allKeyIds: () => [], log() {}, isAdvancedMode: () => true }, { pcsc: false, simulator: sim, driverMode: 'storage' });
    await svc.simulatorNewTag('NTAG213');
    await new Promise<void>((resolve, reject) => {
      const ready = (): boolean => svc.getStatus().cardState === 'ready';
      if (ready()) return resolve();
      const t = setTimeout(() => reject(new Error('never ready')), 3000);
      const off = svc.onStatus(() => {
        if (!ready()) return;
        clearTimeout(t);
        off();
        resolve();
      });
    });
    protectImage(sim, 0x10);
    const uidA = sim.tag!.uidHex;
    let B: SimulatorBackend['tag'] = null;
    const sentAfterSwap: string[] = [];
    const orig = sim.connect.bind(sim);
    (sim as unknown as { connect: typeof sim.connect }).connect = async (name, opts) => {
      const c = await orig(name, opts);
      if (!opts?.rawSession) return c;
      return watched(c, (f) => {
        if (B) sentAfterSwap.push(f);
        else if (f === ex(ntagRead(0))) {
          sim.newTag('NTAG213'); // A leaves right after its READ 00; B is on the reader
          protectImage(sim, 0x10);
          B = sim.tag;
        }
      });
    };
    const r = await svc
      .writeTag({ kind: 'NTAG213', expectedUid: uidA, writes: [{ unit: 0x10, data: hexToBytes('55667788') }], allowProtected: false, verify: true, ntagPassword: PWD_HEX })
      .then(
        (v) => ({ resolved: v as unknown }),
        (e: unknown) => ({ code: (e as { code?: string }).code }),
      );
    expect(B).not.toBeNull();
    expect(r).toEqual({ code: 'CARD_REMOVED' });
    expect(bytesToHex(B!.image.subarray(0x40, 0x44))).toBe('00000000');
    expect(sentAfterSwap.some((f) => f === ex(ntagPwdAuth(PWD)))).toBe(false);
    expect(sentAfterSwap.some((f) => f === ex(ntagWrite(0x10, hexToBytes('55667788'))))).toBe(false);
    await svc.dispose();
  });
});
