import { describe, expect, it } from 'vitest';
import { VIRTUAL_READER_NAME } from '../src/shared/reader';
import { estimateDriver, ReaderIo, resolveDriver, supportsRawCommands, unwrapRawResponse, wrapRawCommand } from '../src/main/nfc/driver';
import { ntagGetVersion, ntagRead, ntagReadSig } from '../src/main/nfc/apdu';
import type { CardConnection } from '../src/main/nfc/backend';
import { hexToBytes } from '../src/shared/hex';

describe('driver estimation from reader name', () => {
  it('maps ACR122U-family readers to acr122', () => {
    expect(estimateDriver('ACS ACR122U PICC Interface')).toBe('acr122');
    expect(estimateDriver('ACS ACR122U 00 00')).toBe('acr122');
    expect(estimateDriver('Touchatag USB Reader')).toBe('acr122');
  });

  it('maps ACR1252/1255 and Identiv readers to transparent', () => {
    expect(estimateDriver('ACS ACR1252 1S CL Reader PICC 0')).toBe('transparent');
    expect(estimateDriver('ACS ACR1255U-J1 PICC Reader')).toBe('transparent');
    expect(estimateDriver('Identiv uTrust 3700 F CL Reader')).toBe('transparent');
  });

  it('maps the Sony PaSoRi to storage (raw commands unsupported; measured 2026-11-09)', () => {
    // A PaSoRi 3.0 rejects both the ACR122 and the transparent raw wrap for NTAG
    // commands but accepts storage-card commands. Kind is identified from the CC.
    expect(estimateDriver('Sony FeliCa Port/PaSoRi 3.0 0')).toBe('storage');
  });

  it('maps the Sony PaSoRi 4.0 to storage too (raw commands only through a raw session, D16)', () => {
    // 2026-11-22: a transparent exchange without a session answers C0 03 01 63 01,
    // and a session started over the shared handle jams the reader. The 4.0 gets
    // raw commands through ReaderInfo.rawSession instead of a raw driver.
    expect(estimateDriver('SONY FeliCa Port/PaSoRi 4.0 0')).toBe('storage');
  });

  it('falls back to storage for unknown readers', () => {
    expect(estimateDriver('Generic Smartcard Reader')).toBe('storage');
    expect(estimateDriver('Some Unknown PC/SC Device')).toBe('storage');
  });

  it('treats the built-in virtual reader as a full raw reader', () => {
    expect(estimateDriver(VIRTUAL_READER_NAME)).toBe('acr122');
  });

  it('honours an explicit (non-auto) driver mode', () => {
    expect(resolveDriver('ACS ACR122U', 'storage')).toBe('storage');
    expect(resolveDriver('Generic Reader', 'transparent')).toBe('transparent');
    expect(resolveDriver(VIRTUAL_READER_NAME, 'auto')).toBe('acr122');
  });

  it('reports which drivers can send raw NFC-A commands', () => {
    expect(supportsRawCommands('acr122')).toBe(true);
    expect(supportsRawCommands('transparent')).toBe(true);
    expect(supportsRawCommands('storage')).toBe(false);
  });
});

describe('raw command framing', () => {
  it('wraps an NTAG command for acr122 (FF 00 00 00 Lc D4 42 ...)', () => {
    expect(Array.from(wrapRawCommand('acr122', ntagGetVersion()))).toEqual([0xff, 0x00, 0x00, 0x00, 0x03, 0xd4, 0x42, 0x60]);
  });

  it('wraps an NTAG command for transparent (FF C2 00 01 Lc 95 len ...)', () => {
    expect(Array.from(wrapRawCommand('transparent', ntagGetVersion()))).toEqual([0xff, 0xc2, 0x00, 0x01, 0x03, 0x95, 0x01, 0x60]);
  });

  it('throws when the driver has no raw channel', () => {
    expect(() => wrapRawCommand('storage', ntagGetVersion())).toThrow();
  });

  it('unwraps an acr122 response frame (D5 43 status payload + SW)', () => {
    const resp = Uint8Array.from([0xd5, 0x43, 0x00, 0xaa, 0xbb, 0x90, 0x00]);
    expect(Array.from(unwrapRawResponse('acr122', resp))).toEqual([0xaa, 0xbb]);
  });

  it('unwraps a transparent response (C0 = 90 00, 92, 96, 97 payload)', () => {
    // PC/SC Part 3 form: C0 03 <failing object index> <SW1> <SW2>. Until
    // 2026-11-22 this test used a made-up C0 03 00 00 00 that no reader sends.
    const resp = hexToBytes('C00300900092010096020000' + '9702AABB' + '9000');
    expect(Array.from(unwrapRawResponse('transparent', resp))).toEqual([0xaa, 0xbb]);
  });

  it('throws on a PN532 error status', () => {
    expect(() => unwrapRawResponse('acr122', Uint8Array.from([0xd5, 0x43, 0x01, 0x90, 0x00]))).toThrow();
  });

  it('throws when the trailing SW is not 9000', () => {
    expect(() => unwrapRawResponse('acr122', Uint8Array.from([0xd5, 0x43, 0x00, 0x63, 0x00]))).toThrow();
  });
});

function thrownCode(fn: () => unknown): string | undefined {
  try {
    fn();
  } catch (e) {
    return (e as { code?: string }).code;
  }
  return undefined;
}

describe('raw NAK is classified as access-denied, not a read error', () => {
  // A NTAG answers a protected READ / failed PWD_AUTH with a 4-bit NAK (one byte,
  // not the 0x0A ACK). Real readers surface it with a NON-ZERO transport status;
  // it must still become ACCESS_DENIED so the page shows 'denied' (locked), not a
  // generic read 'error'. (reader-apdu.md §3, §7.)
  it('maps an acr122 NAK with a non-zero PN532 status to ACCESS_DENIED', () => {
    // D5 43 <status=01> <nak=00> + SW 9000
    const nak = Uint8Array.from([0xd5, 0x43, 0x01, 0x00, 0x90, 0x00]);
    expect(thrownCode(() => unwrapRawResponse('acr122', nak))).toBe('ACCESS_DENIED');
  });

  it('maps an acr122 NAK with a zero status to ACCESS_DENIED too (robust to either framing)', () => {
    const nak = Uint8Array.from([0xd5, 0x43, 0x00, 0x00, 0x90, 0x00]);
    expect(thrownCode(() => unwrapRawResponse('acr122', nak))).toBe('ACCESS_DENIED');
  });

  it('maps a transparent 4-bit NAK (92 = 4, 97 = one non-ACK byte) to ACCESS_DENIED', () => {
    const nak = hexToBytes('C00300900092010496020000' + '970100' + '9000');
    expect(thrownCode(() => unwrapRawResponse('transparent', nak))).toBe('ACCESS_DENIED');
  });

  it('reads a transparent 4-bit ACK (92 = 4, 97 = 0A) as the ACK', () => {
    const ack = unwrapRawResponse('transparent', hexToBytes('C00300900092010496020000' + '97010A' + '9000'));
    expect(Array.from(ack)).toEqual([0x0a]);
  });

  it('does not treat the single-byte WRITE ACK (0x0A) as a NAK', () => {
    const ack = unwrapRawResponse('acr122', Uint8Array.from([0xd5, 0x43, 0x00, 0x0a, 0x90, 0x00]));
    expect(Array.from(ack)).toEqual([0x0a]);
  });

  it('keeps a non-zero status with no tag answer as a transport READ_FAILED', () => {
    // No payload (e.g. a real timeout) must stay a read error, not 'denied'.
    expect(thrownCode(() => unwrapRawResponse('acr122', Uint8Array.from([0xd5, 0x43, 0x01, 0x90, 0x00])))).toBe('READ_FAILED');
  });
});

describe('transparent answers measured on a Sony PaSoRi 4.0 (2026-11-22, D16)', () => {
  // The measured bytes, as the reader returned them (no UID-bearing answers).
  const VERSION = [0x00, 0x04, 0x04, 0x02, 0x01, 0x00, 0x0f, 0x03];

  it('C0 03 00 90 00 is success: GET_VERSION gives the 8 version bytes (failed with the old C0 reading)', () => {
    const resp = hexToBytes('C00300900092010096020000' + '9708' + '0004040201000F03' + '9000');
    expect(Array.from(unwrapRawResponse('transparent', resp, ntagGetVersion()))).toEqual(VERSION);
  });

  it('drops the trailing CRC-A the session sometimes leaves on 97 (GET_VERSION 97 0A ... 80 91)', () => {
    const resp = hexToBytes('C00300900092010096020000' + '970A' + '0004040201000F03' + '8091' + '9000');
    expect(Array.from(unwrapRawResponse('transparent', resp, ntagGetVersion()))).toEqual(VERSION);
  });

  it('keeps 2 extra bytes that are NOT a CRC-A (only a matching CRC is dropped)', () => {
    const resp = hexToBytes('C00300900092010096020000' + '970A' + '0004040201000F03' + '8092' + '9000');
    expect(unwrapRawResponse('transparent', resp, ntagGetVersion())).toHaveLength(10);
  });

  it('does not drop anything when the command (expected length) is unknown', () => {
    const resp = hexToBytes('C00300900092010096020000' + '970A' + '0004040201000F03' + '8091' + '9000');
    expect(unwrapRawResponse('transparent', resp)).toHaveLength(10);
  });

  it('a READ_SIG answer with CRC (97 22) comes back as 32 bytes', () => {
    const sig = new Uint8Array(32).map((_, i) => (i * 13 + 7) & 0xff);
    // CRC-A of the 32 bytes from an independent bitwise implementation (it gives
    // 80 91 for the measured GET_VERSION answer too - checked below).
    const withCrc = Uint8Array.from([...sig, ...crcAForTest(sig)]);
    const resp = Uint8Array.from([...hexToBytes('C00300900092010096020000'), 0x97, 0x22, ...withCrc, 0x90, 0x00]);
    expect(Array.from(unwrapRawResponse('transparent', resp, ntagReadSig()))).toEqual(Array.from(sig));
    expect(crcAForTest(Uint8Array.from(VERSION))).toEqual([0x80, 0x91]);
  });

  it('no session (C0 03 01 63 01), no answer (64 01), NAK / ACK (63 00) and a refused object (6A 80) are READ_FAILED', () => {
    for (const hex of ['C0030163019000', 'C0030164019000', 'C0030264019000', 'C0030163009000', 'C003016A809000']) {
      expect(thrownCode(() => unwrapRawResponse('transparent', hexToBytes(hex)))).toBe('READ_FAILED');
    }
  });

  it('a response status other than 96 02 00 00 is a transmission error (READ_FAILED)', () => {
    const resp = hexToBytes('C00300900092010096020100' + '9708' + '0004040201000F03' + '9000');
    expect(thrownCode(() => unwrapRawResponse('transparent', resp))).toBe('READ_FAILED');
  });

  it('no C0 at all is READ_FAILED (never read as success)', () => {
    expect(thrownCode(() => unwrapRawResponse('transparent', hexToBytes('97020102' + '9000')))).toBe('READ_FAILED');
  });
});

/** Independent CRC-A (ISO/IEC 14443-3, reflected 0x8408, init 0x6363), bit by bit. */
function crcAForTest(data: Uint8Array): [number, number] {
  let crc = 0x6363;
  for (const byte of data) {
    crc ^= byte;
    for (let b = 0; b < 8; b++) crc = crc & 1 ? (crc >>> 1) ^ 0x8408 : crc >>> 1;
  }
  return [crc & 0xff, (crc >> 8) & 0xff];
}

describe('storage FF B0 retries with the Le the reader asks for (6C XX)', () => {
  // A Sony PaSoRi (3.0 measured 2026-11-09; the 4.0 too) reads only 16 bytes per
  // FF B0 and answers a 4-byte read with 6C 10. The default simulator accepts any
  // Le, so this test guards the retry (the identification reads the CC with Le 4).
  it('re-reads page 3 with Le 16 and returns the first 4 bytes', async () => {
    const sent: number[][] = [];
    const conn: CardConnection = {
      readerName: 'SONY FeliCa Port/PaSoRi 4.0 0',
      atr: new Uint8Array(0),
      async transmit(apdu) {
        sent.push(Array.from(apdu));
        if (apdu[4] !== 0x10) return Uint8Array.from([0x6c, 0x10]);
        return Uint8Array.from([0xe1, 0x10, 0x12, 0x00, ...new Array(12).fill(0), 0x90, 0x00]);
      },
      async disconnect() {},
    };
    const cc = await new ReaderIo(conn, 'storage').readBinary(3, 4);
    expect(Array.from(cc)).toEqual([0xe1, 0x10, 0x12, 0x00]);
    expect(sent).toEqual([
      [0xff, 0xb0, 0x00, 0x03, 0x04],
      [0xff, 0xb0, 0x00, 0x03, 0x10],
    ]);
  });
});

describe('the plain transparent exchange is unchanged', () => {
  it('READ is FF C2 00 01 04 95 02 30 <page>, no timer object', () => {
    expect(Array.from(wrapRawCommand('transparent', ntagRead(4)))).toEqual([0xff, 0xc2, 0x00, 0x01, 0x04, 0x95, 0x02, 0x30, 0x04]);
  });
});
