import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createNfcService } from '../src/main/nfc/service';
import { createSimulatorBackend, type SimulatorBackend } from '../src/main/nfc/simulator';
import type { NfcService, NfcServiceDeps, RefusedPasswordRecord, ResolvedKey } from '../src/main/nfc/contract';
import { createRefusedPasswordStore } from '../src/main/services/refused-passwords';
import type { ReaderStatus, UnitWrite, WriteRequest } from '../src/shared/types';
import { hexToBytes } from '../src/shared/hex';
import { mifareTrailerBlock, ntagPages, specFor } from '../src/shared/tags';
import { buildNtagPasswordWrites } from '../src/shared/tag';
import { VIRTUAL_READER_NAME } from '../src/shared/reader';

const KEYS: Record<string, string> = {
  factory: 'FFFFFFFFFFFF',
  mad: 'A0A1A2A3A4A5',
};

function makeDeps(over: Partial<NfcServiceDeps> = {}): NfcServiceDeps {
  return {
    resolveKeys(ids: string[]): ResolvedKey[] {
      return ids.filter((id) => KEYS[id]).map((id) => ({ id, label: id, key: hexToBytes(KEYS[id]) }));
    },
    // Built-in public keys first (keystore order). Here the MAD key comes first so
    // the factory key is found only by trying more than one key.
    allKeyIds: () => ['mad', 'factory'],
    log() {},
    isAdvancedMode: () => true,
    ...over,
  };
}

// PC/SC is never started in unit tests (init.pcsc = false): the dev PC has a real
// PaSoRi, USB tokens and user tags attached, and the tests must not depend on -
// or send a single APDU to - whatever hardware is plugged in.
function makeService(over: Partial<NfcServiceDeps> = {}): NfcService {
  return createNfcService(makeDeps(over), { pcsc: false });
}

/** Resolve when the status satisfies `pred` (checks the current status first). */
function statusWhere(svc: NfcService, pred: (s: ReaderStatus) => boolean, ms = 2000): Promise<ReaderStatus> {
  return new Promise((resolve, reject) => {
    const now = svc.getStatus();
    if (pred(now)) return resolve(now);
    const t = setTimeout(() => {
      off();
      reject(new Error(`status never matched; last: ${JSON.stringify({ cardState: svc.getStatus().cardState, active: svc.getStatus().activeReader })}`));
    }, ms);
    const off = svc.onStatus((s) => {
      if (!pred(s)) return;
      clearTimeout(t);
      off();
      resolve(s);
    });
  });
}

function u(unit: number, hex: string): UnitWrite {
  return { unit, data: hexToBytes(hex) };
}

describe('NTAG read/write round-trip', () => {
  it('reads a fresh NTAG215, writes a user page, verifies, and reads it back', async () => {
    const svc = makeService();
    await svc.simulatorNewTag('NTAG215');

    const first = await svc.readTag({});
    expect(first.kind).toBe('NTAG215');
    expect(first.uid).toHaveLength(14); // 7 bytes
    expect(first.unitStatus[4]).toBe('ok');
    expect(first.ntag?.version).toBeTruthy();

    const req: WriteRequest = {
      kind: 'NTAG215',
      expectedUid: first.uid,
      writes: [u(4, '01020304')],
      allowProtected: false,
      verify: true,
    };
    const res = await svc.writeTag(req);
    expect(res.written).toEqual([4]);
    expect(res.failed).toEqual([]);
    expect(res.verified).toBe(true);
    expect(res.mismatched).toEqual([]);

    const after = await svc.readTag({});
    expect(Array.from(after.data.subarray(16, 20))).toEqual([1, 2, 3, 4]);
    await svc.dispose();
  });

  it('rejects a write when the UID does not match', async () => {
    const svc = makeService();
    await svc.simulatorNewTag('NTAG213');
    const req: WriteRequest = {
      kind: 'NTAG213',
      expectedUid: 'AABBCCDDEEFF00',
      writes: [u(4, '01020304')],
      allowProtected: false,
      verify: false,
    };
    await expect(svc.writeTag(req)).rejects.toMatchObject({ code: 'UID_MISMATCH' });
    await svc.dispose();
  });

  it('refuses forbidden (UID) and protected (CC) pages, each with its own code (R-UX-11)', async () => {
    const svc = makeService();
    await svc.simulatorNewTag('NTAG213');
    // The UID is never writable, even with protected writes allowed: FORBIDDEN_UNIT,
    // never PROTECTED_UNIT (whose message names the switch that allows protected areas).
    const forbidden: WriteRequest = { kind: 'NTAG213', expectedUid: null, writes: [u(0, '00000000')], allowProtected: true, verify: false };
    await expect(svc.writeTag(forbidden)).rejects.toMatchObject({ code: 'FORBIDDEN_UNIT' });
    const forbiddenToo: WriteRequest = { kind: 'NTAG213', expectedUid: null, writes: [u(1, '00000000')], allowProtected: false, verify: false };
    await expect(svc.writeTag(forbiddenToo)).rejects.toMatchObject({ code: 'FORBIDDEN_UNIT' });

    const protectedCc: WriteRequest = { kind: 'NTAG213', expectedUid: null, writes: [u(3, 'E1103E00')], allowProtected: false, verify: false };
    await expect(svc.writeTag(protectedCc)).rejects.toMatchObject({ code: 'PROTECTED_UNIT' });
    await svc.dispose();
  });

  it('protects pages with a password: denied without it, ok with it', async () => {
    const svc = makeService();
    await svc.simulatorNewTag('NTAG215');
    const p = ntagPages('NTAG215');

    // Set PWD, enable read-protection (CFG1 PROT bit), and set AUTH0 = page 4.
    const setup: WriteRequest = {
      kind: 'NTAG215',
      expectedUid: null,
      allowProtected: true,
      verify: false,
      writes: [u(p.pwd, '12345678'), u(p.cfg1, '80050000'), u(p.cfg0, '04000004')],
    };
    const setupRes = await svc.writeTag(setup);
    expect(setupRes.written).toEqual([p.pwd, p.cfg1, p.cfg0]);

    const denied = await svc.readTag({});
    expect(denied.unitStatus[4]).toBe('denied');

    const opened = await svc.readTag({ ntagPassword: '12345678' });
    expect(opened.unitStatus[4]).toBe('ok');
    await svc.dispose();
  });
});

describe('NTAG password setup with verify (2026-11-12 review R-WRITE-2)', () => {
  // Real NTAG21x return 00 for PWD / PACK and latch AUTH0 / PROT only at the next
  // activation; the simulator does the same, so these tests stand for hardware.
  for (const protectRead of [false, true]) {
    it(`a verified password setup is "verified" (PWD/PACK are not compared), protectRead=${protectRead}`, async () => {
      const svc = makeService();
      await svc.simulatorNewTag('NTAG213');
      const img = await svc.readTag({});
      const p = ntagPages('NTAG213');
      const writes = buildNtagPasswordWrites('NTAG213', img.data, { password: '12345678', pack: 'ABCD', auth0: 4, protectRead, authLimit: 0 });
      const res = await svc.writeTag({ kind: 'NTAG213', expectedUid: img.uid, writes, allowProtected: true, verify: true });
      expect(res).toMatchObject({ written: [p.pwd, p.pack, p.cfg1, p.cfg0], failed: [], verified: true, mismatched: [], aborted: null });

      // Protection is in force from the next session on.
      const after = await svc.readTag({});
      expect(after.unitStatus[4]).toBe(protectRead ? 'denied' : 'ok');
      // PWD / PACK never read back, even with the password.
      const opened = await svc.readTag({ ntagPassword: '12345678' });
      expect(opened.unitStatus[4]).toBe('ok');
      expect(Array.from(opened.data.subarray(p.pwd * 4, p.pack * 4 + 4))).toEqual([0, 0, 0, 0, 0, 0, 0, 0]);
      // Writing with the password works; without it the protected pages are refused.
      const withPwd = await svc.writeTag({ kind: 'NTAG213', expectedUid: img.uid, writes: [u(4, '0A0B0C0D')], allowProtected: false, verify: true, ntagPassword: '12345678' });
      expect(withPwd).toMatchObject({ written: [4], verified: true });
      const noPwd = await svc.writeTag({ kind: 'NTAG213', expectedUid: img.uid, writes: [u(5, '0A0B0C0D')], allowProtected: false, verify: false });
      expect(noPwd).toMatchObject({ written: [], failed: [{ unit: 5, error: 'ACCESS_DENIED' }], aborted: null });
      await svc.dispose();
    });
  }
});

describe('AUTHLIM: a password a tag refused is not sent to that tag again (2026-11-22 review D16-RAW-1 / INV-3 / F3)', () => {
  // One click in the binary editor is several operations (read the target, write,
  // read back); each sent the same PWD_AUTH, so a wrong password used up 2-3 tries of
  // an AUTHLIM tag per click (AUTHLIM = 1 allows 2: locked out for good). The service
  // now remembers, per tag on the reader, the passwords it refused - forgotten when
  // the tag leaves - and the protected pages are then refused without sending one.
  const WRONG = 'DEADBEEF';
  const RIGHT = '12345678';
  const AUTH0 = 16;

  async function protectedTag(raw: 'pasori4' | 'acr122'): Promise<{ svc: NfcService; sim: SimulatorBackend; uid: string; logs: string[] }> {
    const logs: string[] = [];
    const sim = createSimulatorBackend();
    if (raw === 'pasori4') sim.setRawSession(true);
    // PaSoRi 4.0 look-alike: the virtual reader with the 'storage' transport (+ raw session).
    const svc = createNfcService(makeDeps({ log: (m: string) => logs.push(m) }), { pcsc: false, simulator: sim, driverMode: raw === 'pasori4' ? 'storage' : 'auto' });
    await svc.simulatorNewTag('NTAG213');
    await statusWhere(svc, (x) => x.cardState === 'ready');
    const img = await svc.readTag({});
    const writes = buildNtagPasswordWrites('NTAG213', img.data, { password: RIGHT, pack: 'ABCD', auth0: AUTH0, protectRead: true, authLimit: 0 });
    const armed = await svc.writeTag({ kind: 'NTAG213', expectedUid: img.uid, writes, allowProtected: true, verify: true });
    expect(armed.failed).toEqual([]);
    return { svc, sim, uid: img.uid, logs };
  }

  /** Passwords the service did not send because this tag refused them before. */
  const skipped = (logs: string[]) => logs.filter((l) => /refused that password before/.test(l)).length;

  it('PaSoRi 4.0: read target -> write -> read back with a wrong password sends ONE wrong PWD_AUTH; the right one still works', async () => {
    const { svc, sim, uid, logs } = await protectedTag('pasori4');
    const tries = () => sim.tag!.pwdAuthFailures;
    const t0 = tries();

    const target = await svc.readTag({ ntagPassword: WRONG });
    expect(target.unitStatus[AUTH0]).toBe('denied');
    expect(tries() - t0).toBe(1);
    const res = await svc.writeTag({ kind: 'NTAG213', expectedUid: uid, writes: [u(6, '01020304'), u(AUTH0, '0A0B0C0D')], allowProtected: false, verify: true, ntagPassword: WRONG });
    expect(res.written).toEqual([6]);
    expect(res.failed).toEqual([{ unit: AUTH0, error: 'ACCESS_DENIED' }]);
    const back = await svc.readTag({ ntagPassword: WRONG });
    expect(back.unitStatus[AUTH0]).toBe('denied');
    expect(tries() - t0, 'one click = one wrong try, not 3').toBe(1);
    expect(skipped(logs)).toBe(2);

    // the right password is not affected
    const opened = await svc.readTag({ ntagPassword: RIGHT });
    expect(opened.unitStatus.every((x) => x === 'ok')).toBe(true);
    expect(tries() - t0).toBe(1);
    // I4: neither password (nor anything derived from it) is logged
    expect(logs.join(' ')).not.toMatch(new RegExp(`${WRONG}|${RIGHT}`, 'i'));
    await svc.dispose();
  });

  it('a raw driver (ACR122U-like virtual reader) is spared the same way', async () => {
    const { svc, uid, logs } = await protectedTag('acr122');
    expect((await svc.readTag({ ntagPassword: WRONG })).unitStatus[AUTH0]).toBe('denied');
    expect(skipped(logs)).toBe(0); // sent once
    const res = await svc.writeTag({ kind: 'NTAG213', expectedUid: uid, writes: [u(AUTH0, '0A0B0C0D')], allowProtected: false, verify: true, ntagPassword: WRONG });
    expect(res.failed).toEqual([{ unit: AUTH0, error: 'ACCESS_DENIED' }]);
    expect((await svc.readTag({ ntagPassword: WRONG })).unitStatus[AUTH0]).toBe('denied');
    expect(skipped(logs)).toBe(2); // not sent by the write nor by the read back
    expect((await svc.readTag({ ntagPassword: RIGHT })).unitStatus.every((x) => x === 'ok')).toBe(true);
    await svc.dispose();
  });

  it('forgotten when the tag leaves the reader: placed again, the same password is sent once more', async () => {
    const { svc, sim } = await protectedTag('pasori4');
    const t0 = sim.tag!.pwdAuthFailures;
    await svc.readTag({ ntagPassword: WRONG });
    await svc.readTag({ ntagPassword: WRONG });
    expect(sim.tag!.pwdAuthFailures - t0).toBe(1);
    await svc.simulatorTap(false);
    await statusWhere(svc, (x) => x.cardState === 'absent');
    await svc.simulatorTap(true);
    await statusWhere(svc, (x) => x.cardState === 'ready');
    await svc.readTag({ ntagPassword: WRONG });
    expect(sim.tag!.pwdAuthFailures - t0).toBe(2);
    await svc.dispose();
  });

  it('a write that changes the password: the old one is not sent again (RAW-1), the new one opens the tag', async () => {
    const { svc, sim, uid } = await protectedTag('pasori4');
    const p = ntagPages('NTAG213');
    const t0 = sim.tag!.pwdAuthFailures;
    const changed = await svc.writeTag({ kind: 'NTAG213', expectedUid: uid, writes: [u(p.pwd, 'A1B2C3D4'), u(p.pack, '12340000')], allowProtected: true, verify: true, ntagPassword: RIGHT });
    expect(changed.written).toEqual([p.pwd, p.pack]);
    // e.g. the binary editor's re-read with the password the operator typed before
    const old = await svc.readTag({ ntagPassword: RIGHT });
    expect(old.unitStatus[AUTH0]).toBe('denied');
    expect(sim.tag!.pwdAuthFailures - t0, 'the replaced password is not sent').toBe(0);
    const opened = await svc.readTag({ ntagPassword: 'A1B2C3D4' });
    expect(opened.unitStatus.every((x) => x === 'ok')).toBe(true);
    expect(sim.tag!.pwdAuthFailures - t0).toBe(0);
    await svc.dispose();
  });
});

describe('CLI review (2026-11-22): the tag answer to the password, and the record kept across processes (deps.refusedPasswords)', () => {
  // (1) The service now reports what the tag answered to the PWD_AUTH it sent
  //     (TagImage.ntag.auth / WriteResult.ntagAuth): a caller never has to guess it from
  //     the pages - which said nothing for a tag with write protection only (PROT = 0)
  //     or AUTH0 = FF, so a wrong password to such a tag was never recorded.
  // (2) The record of refused passwords in userData (refused-passwords.json) is looked
  //     at / written by the service itself, so the window's own reads and writes (IPC)
  //     and the commands share it: the window used to keep only its memory, which a
  //     re-placement or a restart forgets.
  const WRONG = 'DEADBEEF';
  const RIGHT = '12345678';
  const NEW = 'A1B2C3D4';
  const AUTH0 = 16;
  /** Stand-in safeStorage (reversible, never the plain text). */
  const secure = {
    isEncryptionAvailable: () => true,
    encryptString: (t: string) => Buffer.from(`E:${Buffer.from(t).toString('base64').split('').reverse().join('')}`),
    decryptString: (b: Buffer) => Buffer.from(b.toString().slice(2).split('').reverse().join(''), 'base64').toString(),
  };
  let dir = '';
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'nfcts-svc-refused-'));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  const fileStore = () => createRefusedPasswordStore({ filePath: join(dir, 'refused-passwords.json'), secure });

  /** A PaSoRi 4.0 look-alike (raw session: PWD_AUTH tries are counted) with an NTAG213 protected from AUTH0. */
  async function armed(opts: { protectRead: boolean; record?: RefusedPasswordRecord | null; sim?: SimulatorBackend }) {
    const logs: string[] = [];
    const sim = opts.sim ?? createSimulatorBackend();
    sim.setRawSession(true);
    const record = opts.record === undefined ? await fileStore() : opts.record;
    const svc = createNfcService(makeDeps({ log: (m: string) => logs.push(m), ...(record ? { refusedPasswords: record } : {}) }), {
      pcsc: false,
      simulator: sim,
      driverMode: 'storage',
    });
    if (!opts.sim) await svc.simulatorNewTag('NTAG213');
    else await svc.setSimulator({ enabled: true });
    await statusWhere(svc, (x) => x.cardState === 'ready');
    const img = await svc.readTag({});
    if (!opts.sim) {
      const writes = buildNtagPasswordWrites('NTAG213', img.data, { password: RIGHT, pack: 'ABCD', auth0: AUTH0, protectRead: opts.protectRead, authLimit: 0 });
      expect((await svc.writeTag({ kind: 'NTAG213', expectedUid: img.uid, writes, allowProtected: true, verify: true })).failed).toEqual([]);
    }
    return { svc, sim, uid: img.uid, logs, record, tries: () => sim.tag!.pwdAuthFailures };
  }

  for (const protectRead of [false, true]) {
    it(`read (PROT = ${protectRead ? 1 : 0}): auth 'rejected' / 'accepted' / null as the tag answered; absent without a password`, async () => {
      const { svc, tries } = await armed({ protectRead, record: null });
      const t0 = tries();
      const wrong = await svc.readTag({ ntagPassword: WRONG });
      expect(wrong.ntag?.auth).toBe('rejected');
      expect(tries() - t0).toBe(1);
      // write protection only: the pages read all the same - they never told the answer
      expect(wrong.unitStatus[AUTH0]).toBe(protectRead ? 'denied' : 'ok');
      // not sent again (memory): null = no PWD_AUTH went out
      const again = await svc.readTag({ ntagPassword: WRONG });
      expect(again.ntag?.auth).toBeNull();
      expect(tries() - t0).toBe(1);
      expect((await svc.readTag({ ntagPassword: RIGHT })).ntag?.auth).toBe('accepted');
      const none = await svc.readTag({});
      expect(none.ntag).toBeDefined();
      expect('auth' in none.ntag!).toBe(false);
      await svc.dispose();
    });
  }

  it("write: ntagAuth 'rejected' / 'accepted' as the tag answered, also where the pages written do not show it (a page before AUTH0); absent without a password", async () => {
    const { svc, uid } = await armed({ protectRead: false, record: null });
    const wrong = await svc.writeTag({ kind: 'NTAG213', expectedUid: uid, writes: [u(6, '01020304')], allowProtected: false, verify: true, ntagPassword: WRONG });
    expect(wrong).toMatchObject({ written: [6], failed: [], ntagAuth: 'rejected' });
    const skipped = await svc.writeTag({ kind: 'NTAG213', expectedUid: uid, writes: [u(6, '05060708')], allowProtected: false, verify: true, ntagPassword: WRONG });
    expect(skipped.ntagAuth).toBeNull();
    const right = await svc.writeTag({ kind: 'NTAG213', expectedUid: uid, writes: [u(AUTH0, '0A0B0C0D')], allowProtected: false, verify: true, ntagPassword: RIGHT });
    expect(right).toMatchObject({ written: [AUTH0], ntagAuth: 'accepted' });
    const none = await svc.writeTag({ kind: 'NTAG213', expectedUid: uid, writes: [u(6, '01020304')], allowProtected: false, verify: true });
    expect('ntagAuth' in none).toBe(false);
    await svc.dispose();
  });

  it('a refusal is on file before the read resolves; the next process (and a re-placement) does not send it; a password taken forgets the tag', async () => {
    const { svc, sim, uid, record, tries, logs } = await armed({ protectRead: false });
    const t0 = tries();
    await svc.readTag({ ntagPassword: WRONG });
    expect(tries() - t0).toBe(1);
    expect(record!.has(uid, WRONG)).toBe(true);
    expect(record!.has(uid, RIGHT)).toBe(false);

    // the tag lifted and placed again: the memory forgets, the file does not
    await svc.simulatorTap(false);
    await statusWhere(svc, (x) => x.cardState === 'absent');
    await svc.simulatorTap(true);
    await statusWhere(svc, (x) => x.cardState === 'ready');
    expect((await svc.readTag({ ntagPassword: WRONG })).ntag?.auth).toBeNull();
    expect(tries() - t0, 'not sent after a re-placement').toBe(1);
    await svc.dispose();

    // another process: a new service and a new store on the same file
    const next = await armed({ protectRead: false, record: await fileStore(), sim });
    expect((await next.svc.readTag({ ntagPassword: WRONG })).ntag?.auth).toBeNull();
    const w = await next.svc.writeTag({ kind: 'NTAG213', expectedUid: uid, writes: [u(AUTH0, '0A0B0C0D')], allowProtected: false, verify: false, ntagPassword: WRONG });
    expect(w).toMatchObject({ written: [], failed: [{ unit: AUTH0, error: 'ACCESS_DENIED' }], ntagAuth: null });
    expect(tries() - t0, 'not sent by another process either').toBe(1);
    expect(next.logs.filter((l) => /refused that password before/.test(l)).length).toBe(2);

    // the right password is taken: the tag's records are forgotten
    expect((await next.svc.readTag({ ntagPassword: RIGHT })).ntag?.auth).toBe('accepted');
    expect(next.record!.has(uid, WRONG)).toBe(false);
    // I4: neither password is in a log line
    expect([...logs, ...next.logs].join(' ')).not.toMatch(new RegExp(`${WRONG}|${RIGHT}`, 'i'));
    await next.svc.dispose();
  });

  it('forgetRefusedPasswords (the binary editor button 記録を消す): memory and file forgotten, the password goes out again', async () => {
    const { svc, uid, record, tries } = await armed({ protectRead: false });
    const t0 = tries();
    await svc.readTag({ ntagPassword: WRONG });
    expect(record!.has(uid, WRONG)).toBe(true);
    expect((await svc.readTag({ ntagPassword: WRONG })).ntag?.auth).toBeNull(); // kept: not sent
    expect(tries() - t0).toBe(1);
    await svc.forgetRefusedPasswords(uid.toLowerCase());
    expect(record!.has(uid, WRONG)).toBe(false);
    expect((await svc.readTag({ ntagPassword: WRONG })).ntag?.auth).toBe('rejected'); // sent again
    expect(tries() - t0).toBe(2);
    await svc.dispose();
  });

  it('the window (IPC) does not send a password a command recorded; a write refusal is recorded too', async () => {
    const { svc, uid, record, tries } = await armed({ protectRead: true });
    const t0 = tries();
    // `nfcts read --request` (another process) recorded it while the window was closed
    await record!.add(uid, WRONG);
    const img = await svc.readTag({ ntagPassword: WRONG });
    expect(img.unitStatus[AUTH0]).toBe('denied');
    expect(img.ntag?.auth).toBeNull();
    expect(tries() - t0).toBe(0);

    const other = 'CAFEF00D';
    const w = await svc.writeTag({ kind: 'NTAG213', expectedUid: uid, writes: [u(AUTH0, '0A0B0C0D')], allowProtected: false, verify: false, ntagPassword: other });
    expect(w).toMatchObject({ failed: [{ unit: AUTH0, error: 'ACCESS_DENIED' }], ntagAuth: 'rejected' });
    expect(record!.has(uid, other)).toBe(true);
    expect(tries() - t0).toBe(1);
    await svc.dispose();
  });

  it('a write that changes the PWD: the tag is forgotten on file and the old password recorded (the new one opens it)', async () => {
    const { svc, uid, record, tries } = await armed({ protectRead: true });
    await record!.add(uid, NEW); // refused once, long ago
    const p = ntagPages('NTAG213');
    const t0 = tries();
    const changed = await svc.writeTag({ kind: 'NTAG213', expectedUid: uid, writes: [u(p.pwd, NEW), u(p.pack, '12340000')], allowProtected: true, verify: true, ntagPassword: RIGHT });
    expect(changed).toMatchObject({ written: [p.pwd, p.pack], ntagAuth: 'accepted' });
    expect(record!.has(uid, NEW)).toBe(false);
    expect(record!.has(uid, RIGHT)).toBe(true);
    expect((await svc.readTag({ ntagPassword: NEW })).unitStatus.every((x) => x === 'ok')).toBe(true);
    expect(tries() - t0).toBe(0);
    await svc.dispose();
  });

  it('the read / write resolves only after the record is written (the next command must see it)', async () => {
    const set = new Set<string>();
    const slow: RefusedPasswordRecord = {
      has: (uid, pw) => set.has(`${uid}|${pw}`),
      add: (uid, pw) => new Promise((resolve) => setTimeout(() => resolve(void set.add(`${uid}|${pw}`)), 30)),
      forget: (uid) =>
        new Promise((resolve) =>
          setTimeout(() => {
            for (const k of [...set]) if (k.startsWith(`${uid}|`)) set.delete(k);
            resolve();
          }, 30),
        ),
    };
    const { svc, uid } = await armed({ protectRead: true, record: slow });
    await svc.readTag({ ntagPassword: WRONG });
    expect(slow.has(uid, WRONG), 'read').toBe(true);
    await svc.writeTag({ kind: 'NTAG213', expectedUid: uid, writes: [u(AUTH0, '0A0B0C0D')], allowProtected: false, verify: false, ntagPassword: 'CAFEF00D' });
    expect(slow.has(uid, 'CAFEF00D'), 'write').toBe(true);
    await svc.dispose();
  });

  it('a record that cannot be written: the read still resolves, the failure is logged without the password or the UID', async () => {
    const failing: RefusedPasswordRecord = {
      has: () => false,
      add: () => Promise.reject(new Error('disk full')),
      forget: () => Promise.resolve(),
    };
    const { svc, uid, logs } = await armed({ protectRead: true, record: failing });
    const img = await svc.readTag({ ntagPassword: WRONG });
    expect(img.ntag?.auth).toBe('rejected');
    const line = logs.find((l) => /record of refused passwords could not be updated/.test(l));
    expect(line).toBeDefined();
    expect(logs.join(' ')).not.toMatch(new RegExp(`${WRONG}|${uid}`, 'i'));
    // the memory still spares the tag in this process
    expect((await svc.readTag({ ntagPassword: WRONG })).ntag?.auth).toBeNull();
    await svc.dispose();
  });
});

describe('MIFARE Classic read/write', () => {
  it('opens every sector with the factory key and round-trips a data block', async () => {
    const svc = makeService();
    await svc.simulatorNewTag('MIFARE_CLASSIC_1K');

    const first = await svc.readTag({ mifareKeyIds: ['factory'] });
    expect(first.kind).toBe('MIFARE_CLASSIC_1K');
    expect(first.uid).toHaveLength(8); // 4 bytes
    expect(first.unitStatus.every((s) => s === 'ok')).toBe(true);
    expect(first.mifare?.sectors.every((s) => s.keyType !== null)).toBe(true);

    const payload = '00112233445566778899AABBCCDDEEFF';
    const req: WriteRequest = {
      kind: 'MIFARE_CLASSIC_1K',
      expectedUid: first.uid,
      writes: [u(1, payload)],
      allowProtected: false,
      verify: true,
      mifareKeyIds: ['factory'],
    };
    const res = await svc.writeTag(req);
    expect(res.written).toEqual([1]);
    expect(res.verified).toBe(true);

    const after = await svc.readTag({ mifareKeyIds: ['factory'] });
    expect(Array.from(after.data.subarray(16, 32))).toEqual(Array.from(hexToBytes(payload)));
    await svc.dispose();
  });

  it('marks sectors denied when no provided key opens them', async () => {
    const svc = makeService();
    await svc.simulatorNewTag('MIFARE_CLASSIC_1K');
    const img = await svc.readTag({ mifareKeyIds: ['mad'] }); // MAD key != factory FF
    expect(img.unitStatus.every((s) => s === 'denied')).toBe(true);
    expect(img.mifare?.sectors.every((s) => s.keyType === null && s.keyLabel === null)).toBe(true);
    await svc.dispose();
  });

  it('refuses a trailer whose access bits are invalid (INVALID_ACCESS_BITS)', async () => {
    const svc = makeService();
    await svc.simulatorNewTag('MIFARE_CLASSIC_1K');
    const trailer = mifareTrailerBlock(0); // block 3
    const bad: WriteRequest = {
      kind: 'MIFARE_CLASSIC_1K',
      expectedUid: null,
      writes: [u(trailer, '00000000000000000000000000000000')],
      allowProtected: true,
      verify: false,
      mifareKeyIds: ['factory'],
    };
    await expect(svc.writeTag(bad)).rejects.toMatchObject({ code: 'INVALID_ACCESS_BITS' });
    await svc.dispose();
  });

  it('verifies a trailer write even though Key A always reads back as 00', async () => {
    const svc = makeService();
    await svc.simulatorNewTag('MIFARE_CLASSIC_1K');
    const first = await svc.readTag({ mifareKeyIds: ['factory'] });
    const trailer = mifareTrailerBlock(0);
    // Keep Key A = factory FF (so the verify re-auth works) + valid transport
    // access bits (FF 07 80 69) + Key B. On real hardware Key A reads back as 00,
    // so an all-16-byte compare would always mismatch; verify must still pass.
    const data = 'FFFFFFFFFFFF' + 'FF078069' + 'FFFFFFFFFFFF';
    const req: WriteRequest = {
      kind: 'MIFARE_CLASSIC_1K',
      expectedUid: first.uid,
      writes: [u(trailer, data)],
      allowProtected: true,
      verify: true,
      mifareKeyIds: ['factory'],
    };
    const res = await svc.writeTag(req);
    expect(res.written).toEqual([trailer]);
    expect(res.verified).toBe(true);
    expect(res.mismatched).toEqual([]);
    await svc.dispose();
  });

  it('refuses a valid trailer when protected writes are not allowed (PROTECTED_UNIT)', async () => {
    const svc = makeService();
    await svc.simulatorNewTag('MIFARE_CLASSIC_1K');
    const trailer = mifareTrailerBlock(0);
    // 6 bytes Key A + FF 07 80 69 (valid transport access bits) + 6 bytes Key B.
    const validTrailer = 'FFFFFFFFFFFF' + 'FF078069' + 'FFFFFFFFFFFF';
    const req: WriteRequest = {
      kind: 'MIFARE_CLASSIC_1K',
      expectedUid: null,
      writes: [u(trailer, validTrailer)],
      allowProtected: false,
      verify: false,
      mifareKeyIds: ['factory'],
    };
    await expect(svc.writeTag(req)).rejects.toMatchObject({ code: 'PROTECTED_UNIT' });
    await svc.dispose();
  });
});

describe('status, identification and waiters', () => {
  it('surfaces the simulator reader and identified card in the status', async () => {
    const svc = makeService();
    const ac = new AbortController();
    const cardP = svc.waitForCard(ac.signal);
    await svc.simulatorNewTag('NTAG216');
    const card = await cardP;
    expect(card.kind).toBe('NTAG216');
    expect(card.rawCommands).toBe(true);
    expect(card.driver).toBe('acr122');

    const status = svc.getStatus();
    expect(status.readers.some((r) => r.virtual)).toBe(true);
    expect(status.simulator.enabled).toBe(true);
    expect(status.card?.kind).toBe('NTAG216');
    await svc.dispose();
  });

  it('rejects waitForCard when aborted', async () => {
    const svc = makeService();
    const ac = new AbortController();
    ac.abort();
    await expect(svc.waitForCard(ac.signal)).rejects.toMatchObject({ code: 'CANCELLED' });
    await svc.dispose();
  });

  it('reports NO_READER when nothing is connected', async () => {
    const svc = makeService();
    await expect(svc.readTag({})).rejects.toMatchObject({ code: 'NO_READER' });
    expect(svc.getStatus()).toMatchObject({ service: 'no-readers', cardState: 'no-reader' });
    await svc.dispose();
  });

  it('refuses transmitApdu outside advanced mode with ADVANCED_REQUIRED (FIRST-9)', async () => {
    const svc = makeService({ isAdvancedMode: () => false });
    await svc.simulatorNewTag('NTAG213');
    await expect(svc.transmitApdu(hexToBytes('FFCA000000'))).rejects.toMatchObject({ code: 'ADVANCED_REQUIRED' });
    await svc.dispose();
  });
});

describe('active reader, card state and the virtual reader', () => {
  it('reports the active reader, why it is active, and the tag state', async () => {
    const svc = makeService();
    expect(svc.getStatus()).toMatchObject({ activeReader: null, activeReason: 'none', cardState: 'no-reader', card: null });

    await svc.setSimulator({ enabled: true, kind: 'NTAG213' });
    expect(svc.getStatus()).toMatchObject({ activeReader: VIRTUAL_READER_NAME, activeReason: 'auto-first', cardState: 'absent' });

    await svc.simulatorTap(true);
    const s = await statusWhere(svc, (x) => x.cardState === 'ready');
    expect(s).toMatchObject({ activeReader: VIRTUAL_READER_NAME, activeReason: 'auto-virtual', cardError: null, ignoredRealReader: null });
    expect(s.card?.kind).toBe('NTAG213');
    await svc.dispose();
  });

  it('turning the virtual reader off removes its tag and ends removal waits (CARD-5)', async () => {
    const svc = makeService();
    await svc.simulatorNewTag('NTAG213');
    await statusWhere(svc, (x) => x.card?.kind === 'NTAG213');
    const removed = svc.waitForRemoval(new AbortController().signal);

    await svc.setSimulator({ enabled: false });
    const outcome = await Promise.race([removed.then(() => 'removed'), new Promise((r) => setTimeout(() => r('still waiting'), 200))]);
    expect(outcome).toBe('removed');
    const s = svc.getStatus();
    expect(s.card).toBeNull();
    expect(s.cardState).toBe('no-reader');
    expect(s.readers.some((r) => r.virtual)).toBe(false);
    // A card waiter must not be satisfied by the stale virtual tag either.
    const ac = new AbortController();
    const waiting = svc.waitForCard(ac.signal);
    let resolved = false;
    void waiting.then(() => (resolved = true), () => undefined);
    await new Promise((r) => setTimeout(r, 20));
    expect(resolved).toBe(false);
    ac.abort();
    await svc.dispose();
  });

  it('a selected reader that is not connected is reported, never silently replaced (D1, CARD-14)', async () => {
    const svc = makeService();
    await svc.simulatorNewTag('NTAG215');
    await statusWhere(svc, (x) => x.cardState === 'ready');
    await svc.selectReader('ACS ACR122U PICC Interface 0');
    expect(svc.getStatus()).toMatchObject({ activeReader: null, activeReason: 'selected-missing', cardState: 'no-reader', card: null });
    await expect(svc.readTag({})).rejects.toMatchObject({ code: 'NO_READER' });
    await svc.selectReader(null);
    expect(svc.getStatus().activeReason).toBe('auto-virtual');
    await svc.dispose();
  });

  it('applies init.preferredReader before the first identification', async () => {
    const svc = createNfcService(makeDeps(), { pcsc: false, preferredReader: VIRTUAL_READER_NAME, driverMode: 'storage' });
    expect(svc.getStatus()).toMatchObject({ selectedReader: VIRTUAL_READER_NAME, driverMode: 'storage', activeReason: 'selected-missing' });
    await svc.simulatorNewTag('NTAG215');
    const s = await statusWhere(svc, (x) => x.cardState === 'ready');
    expect(s.activeReason).toBe('selected');
    // storage driver: identified from the CC, no raw commands
    expect(s.card).toMatchObject({ kind: 'NTAG215', kindSource: 'cc', rawCommands: false, driver: 'storage' });
    await svc.dispose();
  });
});

describe('reads and writes stay honest', () => {
  it('reads a factory MIFARE with every stored key when no keys are named (FLOW-2 / WRITE-3)', async () => {
    const svc = makeService();
    await svc.simulatorNewTag('MIFARE_CLASSIC_1K');
    const img = await svc.readTag({});
    expect(img.unitStatus.every((s) => s === 'ok')).toBe(true);
    expect(img.mifare?.sectors.every((s) => s.keyLabel === 'factory')).toBe(true);

    const res = await svc.writeTag({
      kind: 'MIFARE_CLASSIC_1K',
      expectedUid: img.uid,
      writes: [u(1, '00112233445566778899AABBCCDDEEFF')],
      allowProtected: false,
      verify: true,
    });
    expect(res).toMatchObject({ written: [1], failed: [], verified: true, aborted: null, notAttempted: [] });
    await svc.dispose();
  });

  it('an explicit empty key list still means "no keys" (sectors denied)', async () => {
    const svc = makeService();
    await svc.simulatorNewTag('MIFARE_CLASSIC_1K');
    const img = await svc.readTag({ mifareKeyIds: [] });
    expect(img.unitStatus.every((s) => s === 'denied')).toBe(true);
    await svc.dispose();
  });

  it('refuses to write data of another tag kind (KIND_MISMATCH, WRITE-8)', async () => {
    const svc = makeService();
    await svc.simulatorNewTag('NTAG213');
    const img = await svc.readTag({});
    // NTAG215 user page 41 is NTAG213's CFG0: must never be written there.
    const req: WriteRequest = { kind: 'NTAG215', expectedUid: img.uid, writes: [u(41, '01020304')], allowProtected: false, verify: false };
    await expect(svc.writeTag(req)).rejects.toMatchObject({ code: 'KIND_MISMATCH' });
    const after = await svc.readTag({});
    expect(Array.from(after.data.subarray(41 * 4, 41 * 4 + 4))).toEqual(Array.from(img.data.subarray(41 * 4, 41 * 4 + 4)));
    await svc.dispose();
  });

  it('reports failed units with an ErrorCode and the new result fields', async () => {
    const svc = makeService();
    await svc.simulatorNewTag('MIFARE_CLASSIC_1K');
    const res = await svc.writeTag({
      kind: 'MIFARE_CLASSIC_1K',
      expectedUid: null,
      writes: [u(1, '00112233445566778899AABBCCDDEEFF')],
      allowProtected: false,
      verify: false,
      mifareKeyIds: ['mad'],
    });
    expect(res).toMatchObject({ written: [], failed: [{ unit: 1, error: 'ACCESS_DENIED' }], aborted: null, notAttempted: [] });
    await svc.dispose();
  });

  it('a successful read makes the status show the tag that was read (CARD-10)', async () => {
    const svc = makeService();
    await svc.simulatorNewTag('NTAG213');
    await statusWhere(svc, (x) => x.cardState === 'ready');
    const img = await svc.readTag({});
    expect(svc.getStatus().card?.uid).toBe(img.uid);
    await svc.dispose();
  });
});

describe('waitForCard(detectedAfter) (ISSUE-5)', () => {
  it('ignores a tag that was already on the reader and resolves for the next one', async () => {
    const svc = makeService();
    await svc.simulatorNewTag('NTAG213');
    const first = (await statusWhere(svc, (x) => x.cardState === 'ready')).card!;
    await new Promise((r) => setTimeout(r, 5));
    const start = Date.now();

    const ac = new AbortController();
    let got: string | null = null;
    const p = svc.waitForCard(ac.signal, { detectedAfter: start }).then((c) => (got = c.uid));
    await new Promise((r) => setTimeout(r, 20));
    expect(got).toBeNull(); // the tag left on the reader does not count

    await svc.simulatorNewTag('NTAG213');
    await p;
    expect(got).not.toBeNull();
    expect(got).not.toBe(first.uid);
    await svc.dispose();
  });

  it('without detectedAfter resolves immediately for the tag already identified', async () => {
    const svc = makeService();
    await svc.simulatorNewTag('NTAG215');
    const ready = await statusWhere(svc, (x) => x.cardState === 'ready');
    const card = await svc.waitForCard(new AbortController().signal);
    expect(card.uid).toBe(ready.card!.uid);
    await svc.dispose();
  });
});

describe('manual kind override', () => {
  it('uses the manually set kind as the identification source', async () => {
    const svc = makeService();
    await svc.setManualKind('NTAG216');
    await svc.simulatorNewTag('NTAG216');
    const ac = new AbortController();
    const card = await svc.waitForCard(ac.signal);
    expect(card.kindSource).toBe('manual');
    await svc.dispose();
  });

  it('applies to the tag on the reader only and ends when that tag leaves (WRITE-8)', async () => {
    const svc = makeService();
    await svc.simulatorNewTag('NTAG215');
    await statusWhere(svc, (x) => x.card?.kind === 'NTAG215');
    await svc.setManualKind('NTAG213');
    const forced = await statusWhere(svc, (x) => x.card?.kindSource === 'manual');
    expect(forced.card?.kind).toBe('NTAG213');

    // A different tag must not inherit the forced layout.
    await svc.simulatorNewTag('NTAG216');
    const next = await statusWhere(svc, (x) => x.cardState === 'ready' && x.card?.uid !== forced.card?.uid);
    expect(next.card).toMatchObject({ kind: 'NTAG216', kindSource: 'version' });
    await svc.dispose();
  });
});

describe('spec sanity used by tests', () => {
  it('NTAG215 user memory starts at page 4', () => {
    expect(specFor('NTAG215').userStartUnit).toBe(4);
  });
});
