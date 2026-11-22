// D16 (2026-11-22): the whole main path for a Sony PaSoRi 4.0 - service -> ReaderIo
// (raw session) -> the simulator posing as a PaSoRi 4.0 (setRawSession). The three
// parts were written by separate agents against fakes; this test runs them together.
// The simulator models what was measured on the real reader: storage pseudo-APDUs
// refused in a session (69 85), WRITE ACK and NAK both answered 63 00, the tag IDLE
// after a NAK until re-selected, a wrong PWD_AUTH answered with no response.
import { describe, expect, it } from 'vitest';
import { createNfcService } from '../src/main/nfc/service';
import { createSimulatorBackend } from '../src/main/nfc/simulator';
import type { NfcService, NfcServiceDeps } from '../src/main/nfc/contract';
import type { ReaderStatus, UnitWrite } from '../src/shared/types';
import { hexToBytes } from '../src/shared/hex';
import { ntagPages, specFor } from '../src/shared/tags';
import { buildNtagPasswordWrites } from '../src/shared/tag';

function deps(): NfcServiceDeps {
  return { resolveKeys: () => [], allKeyIds: () => [], log() {}, isAdvancedMode: () => true };
}

function statusWhere(svc: NfcService, pred: (s: ReaderStatus) => boolean, ms = 3000): Promise<ReaderStatus> {
  return new Promise((resolve, reject) => {
    const now = svc.getStatus();
    if (pred(now)) return resolve(now);
    const t = setTimeout(() => {
      off();
      reject(new Error(`status never matched; last: ${JSON.stringify({ state: svc.getStatus().cardState })}`));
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

async function pasori4(kind: 'NTAG213' | 'NTAG215' = 'NTAG213') {
  const sim = createSimulatorBackend();
  sim.setRawSession(true);
  // The virtual reader's name resolves to 'acr122' in auto: force the PaSoRi's 'storage'.
  const svc = createNfcService(deps(), { pcsc: false, simulator: sim, driverMode: 'storage' });
  await svc.simulatorNewTag(kind);
  const s = await statusWhere(svc, (x) => x.cardState === 'ready');
  return { sim, svc, s };
}

describe('D16 raw session through the service (simulated PaSoRi 4.0)', () => {
  it('reports the capability but keeps the storage transport; plain reads open no session', async () => {
    const { sim, svc, s } = await pasori4();
    expect(s.activeDriver).toBe('storage');
    expect(s.activeRawSession).toBe(true);
    expect(s.card?.rawSession).toBe(true);
    expect(s.card?.rawCommands).toBe(false);
    const img = await svc.readTag({});
    expect(img.unitStatus.every((u) => u === 'ok')).toBe(true);
    expect(img.ntag?.version ?? null).toBeNull();
    expect(sim.rawSessionsOpened).toBe(0);
  });

  it('details: one session, model + signature, the session is closed and the tag stays placed', async () => {
    const { sim, svc } = await pasori4();
    const plain = await svc.readTag({});
    const det = await svc.readTag({ details: true });
    expect(sim.rawSessionsOpened).toBe(1);
    expect(sim.rawSessionsOpen).toBe(0);
    expect(det.ntag?.version).toBe('0004040201000F03');
    expect(det.ntag?.signature).toMatch(/^[0-9A-F]{64}$/);
    expect(Array.from(det.data)).toEqual(Array.from(plain.data));
    const after = svc.getStatus();
    expect(after.cardState).toBe('ready');
    // The details read must not flip the shown capability (the button stays offered).
    expect(after.card?.rawCommands).toBe(false);
    expect(after.card?.rawSession).toBe(true);
  });

  it('a password-protected NTAG: denied without the password, read + written with it, one try for a wrong one', async () => {
    const { sim, svc } = await pasori4();
    const p = ntagPages('NTAG213');
    const auth0 = specFor('NTAG213').userStartUnit + 12;
    const first = await svc.readTag({});
    const uid = first.uid;
    const cfg0 = Array.from(first.data.subarray(p.cfg0 * 4, p.cfg0 * 4 + 4));
    const cfg1 = Array.from(first.data.subarray(p.cfg1 * 4, p.cfg1 * 4 + 4));
    const hex = (b: number[]) => b.map((x) => x.toString(16).padStart(2, '0')).join('');

    // Arm over the storage transport (no password needed yet): PROT = read + write.
    const arm = await svc.writeTag({
      kind: 'NTAG213',
      expectedUid: uid,
      writes: [w(p.pwd, '12345678'), w(p.pack, 'ABCD0000'), w(p.cfg1, hex([cfg1[0] | 0x80, cfg1[1], cfg1[2], cfg1[3]])), w(p.cfg0, hex([cfg0[0], cfg0[1], cfg0[2], auth0]))],
      allowProtected: true,
      verify: true,
    });
    expect(arm.failed).toEqual([]);
    expect(sim.rawSessionsOpened).toBe(0);

    const noPw = await svc.readTag({});
    expect(noPw.unitStatus[auth0]).toBe('denied');
    expect(noPw.unitStatus[0]).toBe('ok');

    const withPw = await svc.readTag({ ntagPassword: '12345678' });
    expect(sim.rawSessionsOpened).toBe(1);
    for (let u = 0; u < specFor('NTAG213').unitCount; u++) expect(withPw.unitStatus[u], `page ${u}`).toBe('ok');

    const wr = await svc.writeTag({ kind: 'NTAG213', expectedUid: uid, writes: [w(auth0, 'A55AC33C')], allowProtected: false, verify: true, ntagPassword: '12345678' });
    expect(wr.written).toEqual([auth0]);
    expect(wr.verified).toBe(true);
    expect(sim.rawSessionsOpened).toBe(2);

    // Without the password the protected page is refused (storage transport, no session).
    const refused = await svc.writeTag({ kind: 'NTAG213', expectedUid: uid, writes: [w(auth0, '00000000')], allowProtected: false, verify: true });
    expect(refused.written).toEqual([]);
    // PaSoRi 4.0 storage: the refusal is 6A 82 and leaves the tag IDLE - it must read as
    // "protected", not as a tag that left (2026-11-22 on the real reader: CARD_UNRESPONSIVE).
    expect(refused.failed).toEqual([{ unit: auth0, error: 'ACCESS_DENIED' }]);
    expect(refused.aborted).toBeNull();
    expect(sim.rawSessionsOpened).toBe(2);

    // An open page and a protected page in one write: the open page is read back over a
    // new connection (the refusal idled the tag on the first one) and verifies.
    const mixed = await svc.writeTag({ kind: 'NTAG213', expectedUid: uid, writes: [w(8, '11223344'), w(auth0, '00000000')], allowProtected: false, verify: true });
    expect(mixed.written).toEqual([8]);
    expect(mixed.failed).toEqual([{ unit: auth0, error: 'ACCESS_DENIED' }]);
    expect(mixed.mismatched).toEqual([]);
    expect(mixed.verified).toBe(true);
    expect(svc.getStatus().cardState).toBe('ready');

    const before = sim.tag!.pwdAuthFailures;
    const wrong = await svc.readTag({ ntagPassword: 'DEADBEEF' });
    expect(wrong.unitStatus[auth0]).toBe('denied');
    expect(wrong.unitStatus[0]).toBe('ok');
    expect(sim.tag!.pwdAuthFailures - before, 'a wrong password is tried exactly once').toBe(1);

    // Back to the factory protection with the password, AUTH0 first.
    const off = await svc.writeTag({
      kind: 'NTAG213',
      expectedUid: uid,
      writes: [w(p.cfg0, hex(cfg0)), w(p.cfg1, hex(cfg1)), w(p.pwd, 'FFFFFFFF'), w(p.pack, '00000000')],
      allowProtected: true,
      verify: true,
      ntagPassword: '12345678',
    });
    expect(off.failed).toEqual([]);
    const plain = await svc.readTag({});
    expect(plain.unitStatus.every((u) => u === 'ok')).toBe(true);
    expect(Array.from(plain.data.subarray(auth0 * 4, auth0 * 4 + 4))).toEqual([0xa5, 0x5a, 0xc3, 0x3c]);
    expect(sim.rawSessionsOpen).toBe(0);
    expect(svc.getStatus().cardState).toBe('ready');
  });

  it('a PaSoRi 3.0-like storage reader still refuses a password (READER_NO_AUTH), with no session', async () => {
    const sim = createSimulatorBackend(); // no setRawSession: plain storage under driverMode 'storage'
    const svc = createNfcService(deps(), { pcsc: false, simulator: sim, driverMode: 'storage' });
    await svc.simulatorNewTag('NTAG213');
    await statusWhere(svc, (x) => x.cardState === 'ready');
    expect(svc.getStatus().activeRawSession ?? false).toBe(false);
    await expect(svc.readTag({ ntagPassword: '12345678' })).rejects.toMatchObject({ code: 'READER_NO_AUTH' });
    expect(sim.rawSessionsOpened).toBe(0);
  });
});

describe('second review D16 B-5: the refusal check of a PaSoRi 4.0 read (storage) tells a passing miss from protection', () => {
  // A 6A 82 leaves the tag IDLE for the rest of the connection, so one FF B0 that the
  // tag did not answer (the edge of the field) made every later group "protected".
  // The check over a new connection (F5) reads the first refused group again: a real
  // protection refuses it there too (it runs from AUTH0 to the end of the memory).
  it('a one-off 6A 82 (loseStorageFrames): the groups after it are read again - the whole image, no "password needed"', async () => {
    const { sim, svc } = await pasori4();
    const uid = svc.getStatus().card!.uid;
    await svc.writeTag({ kind: 'NTAG213', expectedUid: uid, writes: [w(8, '11111111'), w(20, '22222222'), w(39, '33333333')], allowProtected: false, verify: false });
    const truth = Array.from(sim.tag!.image);
    sim.loseStorageFrames(1, 8);
    const r = await svc.readTag({});
    expect(r.unitStatus.every((x) => x === 'ok')).toBe(true);
    // PWD / PACK read back as 00 (datasheet; the simulator does the same)
    const p = ntagPages('NTAG213');
    expect(Array.from(r.data.subarray(0, p.pwd * 4))).toEqual(truth.slice(0, p.pwd * 4));
    expect(sim.rawSessionsOpened).toBe(0);
  });

  for (const auth0 of [0x0e, 0x10]) {
    it(`a real protection (AUTH0 = 0x${auth0.toString(16)}, PROT = 1) stays "denied", zero-filled`, async () => {
      const { sim, svc } = await pasori4();
      const img = await svc.readTag({});
      const writes = buildNtagPasswordWrites('NTAG213', img.data, { password: '12345678', pack: 'ABCD', auth0, protectRead: true, authLimit: 0 });
      expect((await svc.writeTag({ kind: 'NTAG213', expectedUid: img.uid, writes, allowProtected: true, verify: true })).failed).toEqual([]);
      const truth = sim.tag!.image;
      const r = await svc.readTag({});
      // Pages of the group that holds AUTH0, before it: what a 4.0 answers for a storage
      // FF B0 across AUTH0 is not measured (the look-alike refuses the group; a session
      // READ wraps) - 'ok' with the tag's own bytes, or 'denied' and zero, never a UID copy.
      const from = auth0 - (auth0 % 4);
      expect(r.unitStatus.slice(0, from).every((x) => x === 'ok')).toBe(true);
      for (let q = from; q < auth0; q++) {
        const bytes = Array.from(r.data.subarray(q * 4, q * 4 + 4));
        expect(bytes, `page ${q}`).toEqual(r.unitStatus[q] === 'ok' ? Array.from(truth.subarray(q * 4, q * 4 + 4)) : [0, 0, 0, 0]);
      }
      expect(r.unitStatus.slice(auth0).every((x) => x === 'denied')).toBe(true);
      expect(Array.from(r.data.subarray(auth0 * 4)).every((b) => b === 0)).toBe(true);
      expect(svc.getStatus().cardState).toBe('ready');
    });
  }
});

describe('Sony PaSoRi 4.0 storage refusal (by reader name)', () => {
  it('only the PaSoRi 4.0 leaves the tag IDLE after a refusal', async () => {
    const { storageRefusalIdlesTag } = await import('../src/main/nfc/driver');
    expect(storageRefusalIdlesTag('SONY FeliCa Port/PaSoRi 4.0 0')).toBe(true);
    expect(storageRefusalIdlesTag('Sony FeliCa Port/PaSoRi 3.0 0')).toBe(false);
    expect(storageRefusalIdlesTag('ACS ACR122 0')).toBe(false);
    expect(storageRefusalIdlesTag('FS USB Token 0')).toBe(false);
  });
});

describe('Sony PaSoRi 4.0 + FeliCa Lite-S over storage: the FeliCa service the reader has selected (measured 2026-11-22)', () => {
  async function felica4(opts: { rawSession?: boolean; staleService?: number } = {}) {
    const sim = createSimulatorBackend();
    sim.setRawSession(opts.rawSession ?? true);
    if (opts.staleService !== undefined) sim.felicaService = opts.staleService;
    const svc = createNfcService(deps(), { pcsc: false, simulator: sim, driverMode: 'storage' });
    await svc.simulatorNewTag('FELICA_LITE_S');
    const s = await statusWhere(svc, (x) => x.cardState === 'ready');
    return { sim, svc, s };
  }
  const block = (n: number) => w(n, Array.from({ length: 16 }, (_, i) => (0xa0 + i + n).toString(16).padStart(2, '0')).join(''));

  it('a write selects the read/write service, is verified, and puts the reader back on the read-only service', async () => {
    const { sim, svc, s } = await felica4();
    expect(s.card?.kind).toBe('FELICA_LITE_S');
    expect(s.card?.rawSession).not.toBe(true); // FeliCa never gets a raw session (D16)
    const r = await svc.writeTag({ kind: 'FELICA_LITE_S', expectedUid: s.card!.uid, writes: [block(1), block(13)], allowProtected: false, verify: true });
    expect(r).toMatchObject({ written: [1, 13], failed: [], verified: true, aborted: null });
    // 0x0009 for the writes (once), then 0x000B again: the reader keeps a selection for every app.
    expect(sim.felicaSelects).toBe(2);
    expect(sim.felicaService).toBe(0x000b);
    const again = await svc.writeTag({ kind: 'FELICA_LITE_S', expectedUid: s.card!.uid, writes: [block(2)], allowProtected: false, verify: true });
    expect(again).toMatchObject({ written: [2], failed: [], verified: true });
    expect(sim.felicaSelects).toBe(4);
    expect(sim.felicaService).toBe(0x000b);
    const img = await svc.readTag({});
    expect(img.unitStatus.every((u) => u === 'ok')).toBe(true);
    expect(Array.from(img.data.subarray(16, 32))).toEqual(Array.from(block(1).data));
    expect(sim.rawSessionsOpened).toBe(0);
  });

  it('a service another app left selected: identified and read in full (the read-only service is selected again)', async () => {
    const { sim, svc, s } = await felica4({ staleService: 0x090f });
    expect(s.card?.kind).toBe('FELICA_LITE_S');
    expect(sim.felicaService).toBe(0x000b);
    const img = await svc.readTag({});
    expect(img.unitStatus.every((u) => u === 'ok')).toBe(true);
  });

  it('a block the card refuses (MC write-protect): WRITE_FAILED as on other readers, one SELECT FILE at most', async () => {
    const { sim, svc, s } = await felica4();
    const mc = 15 * 16; // MC[8:10] = MC[10:12] = write-protect mask, bit 13 = S_PAD13
    sim.tag!.image.set([0x00, 0x20, 0x00, 0x20], mc + 8);
    const r = await svc.writeTag({ kind: 'FELICA_LITE_S', expectedUid: s.card!.uid, writes: [block(13)], allowProtected: false, verify: true });
    expect(r.written).toEqual([]);
    expect(r.failed).toEqual([{ unit: 13, error: 'WRITE_FAILED' }]);
    expect(sim.felicaSelects).toBe(2); // 0x0009 once (A8 is not retried), then 0x000B back
    expect(sim.felicaService).toBe(0x000b);
    expect(svc.getStatus().cardState).toBe('ready');
  });

  it('a PaSoRi 3.0-like storage reader: written with no SELECT FILE at all', async () => {
    const { sim, svc, s } = await felica4({ rawSession: false });
    const r = await svc.writeTag({ kind: 'FELICA_LITE_S', expectedUid: s.card!.uid, writes: [block(1)], allowProtected: false, verify: true });
    expect(r).toMatchObject({ written: [1], failed: [], verified: true });
    expect(sim.felicaSelects).toBe(0);
  });
});

describe('2026-11-22 review: a FeliCa write lifted midway on a PaSoRi 4.0 does not leave 0x0009 behind for good', () => {
  it('the next write puts the reader back on 0x000B even though it needed no SELECT FILE', async () => {
    const sim = createSimulatorBackend();
    sim.setRawSession(true);
    const svc = createNfcService(deps(), { pcsc: false, simulator: sim, driverMode: 'storage' });
    await svc.simulatorNewTag('FELICA_LITE_S');
    const s = await statusWhere(svc, (x) => x.cardState === 'ready');
    // Lift the card right after the first FF D6 that goes through.
    const origConnect = sim.connect.bind(sim);
    let liftArmed = true;
    (sim as unknown as { connect: typeof sim.connect }).connect = async (name, opts) => {
      const c = await origConnect(name, opts);
      const origTx = c.transmit.bind(c);
      c.transmit = async (apdu: Uint8Array) => {
        const r = await origTx(apdu);
        if (liftArmed && apdu[0] === 0xff && apdu[1] === 0xd6 && r[r.length - 2] === 0x90) {
          liftArmed = false;
          void sim.tap(false);
        }
        return r;
      };
      return c;
    };
    const blk = (n: number) => w(n, Array.from({ length: 16 }, (_, i) => (0xb0 + i).toString(16)).join(''));
    const r = await svc.writeTag({ kind: 'FELICA_LITE_S', expectedUid: s.card!.uid, writes: [blk(1), blk(2), blk(3)], allowProtected: false, verify: true });
    expect(r.aborted).toBe('CARD_REMOVED');
    expect(sim.felicaService).toBe(0x0009); // the SELECT FILE back could not reach the reader
    await sim.tap(true);
    await statusWhere(svc, (x) => x.cardState === 'ready');
    const r2 = await svc.writeTag({ kind: 'FELICA_LITE_S', expectedUid: s.card!.uid, writes: [blk(4)], allowProtected: false, verify: true });
    expect(r2).toMatchObject({ written: [4], failed: [], verified: true });
    expect(sim.felicaService).toBe(0x000b);
  });
});
