// The gates of `nfcts` writes with protected units / irreversible changes / an NTAG
// password, in one place (src/main/cli/protect.ts, design-cli-delta 変更 A):
//   protected units: advanced mode + --allow-protected + --expect-uid (never --any-tag)
//   irreversible changes: also --allow-irreversible
//   NTAG password: never sent to a tag that refused it before (across processes), never
//   without safeStorage, never echoed (I4).
// No reader; the refused-password store is the real one on a temp file with a stand-in
// safeStorage. Run: node scripts/run-vitest.cjs run tests/cli-protect.test.ts
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { blankImage } from '@shared/tag';
import { encodeAccessBits, mifareTrailerBlock, ntagPages } from '@shared/tags';
import { cliMessage } from '@shared/cli';
import type { TagImage, WriteResult } from '@shared/types';

// protect.ts must not need Electron (it runs in the command and in the window alike).
vi.mock('electron', () => {
  throw new Error('protect.ts / refused-passwords.ts must not import electron');
});

const {
  checkPasswordUse,
  checkProtectedWrite,
  noteWritePassword,
  notePasswordResult,
  passwordAnswerOfRead,
  passwordAnswerOfWrite,
} = await import('../src/main/cli/protect');
type ProtectedWriteInput = import('../src/main/cli/protect').ProtectedWriteInput;
const { createRefusedPasswordStore } = await import('../src/main/services/refused-passwords');
type RefusedPasswordStore = import('../src/main/services/refused-passwords').RefusedPasswordStore;

const UID = '04A1B2C3D4E5F6';
const MF_UID = 'A1B2C3D4';
const P = ntagPages('NTAG213'); // dynLock 40, CFG0 41, CFG1 42, PWD 43, PACK 44

/** Stand-in safeStorage (reversible, never the plain text). */
const secure = {
  isEncryptionAvailable: () => true,
  encryptString: (t: string) => Buffer.from(`E:${Buffer.from(t).toString('base64').split('').reverse().join('')}`),
  decryptString: (b: Buffer) => Buffer.from(b.toString().slice(2).split('').reverse().join(''), 'base64').toString(),
};

let dir = '';
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'nfcts-protect-'));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});
const storeAt = (name = 'refused-passwords.json') => createRefusedPasswordStore({ filePath: join(dir, name), secure });

function ntag(): TagImage {
  return blankImage('NTAG213', UID);
}
function edited(base: TagImage, changes: [unit: number, offset: number, bytes: number[]][]): Uint8Array {
  const size = base.kind.startsWith('NTAG') ? 4 : 16;
  const out = new Uint8Array(base.data);
  for (const [u, o, b] of changes) out.set(b, u * size + o);
  return out;
}
/** Every gate open; override per test. */
function input(base: TagImage, ed: Uint8Array, over: Partial<ProtectedWriteInput> = {}): ProtectedWriteInput {
  return {
    kind: base.kind,
    base,
    edited: ed,
    advancedMode: true,
    allowProtected: true,
    allowIrreversible: false,
    expectUid: base.uid,
    anyTag: false,
    ...over,
  };
}
function res(p: Partial<WriteResult>): WriteResult {
  return { uid: UID, written: [], failed: [], verified: true, mismatched: [], aborted: null, notAttempted: [], ...p };
}

const BANNED_JA = [/読み込/u, /かざ/u, /タグ(を|が)外/u, /単位/u, /(?<!スマート|IC |マイナンバー|住民基本台帳|クレジット)カード/u, /\.\.\./u, /�/u];

describe('checkProtectedWrite: no protected unit', () => {
  it('a user-area edit needs none of the gates (and writeTag gets allowProtected false)', () => {
    const base = ntag();
    const d = checkProtectedWrite(
      input(base, edited(base, [[4, 0, [0x11]]]), { advancedMode: false, allowProtected: false, expectUid: null, anyTag: true }),
    );
    expect(d.ok).toBe(true);
    if (!d.ok) return;
    expect(d.allowProtected).toBe(false);
    expect(d.risk).toEqual({ protectedUnits: [], irreversible: [] });
    expect(d.plan.writes.map((w) => w.unit)).toEqual([4]);
  });

  it('--expect-uid still has to match the tag read (any write); separators and case do not matter', () => {
    const base = ntag();
    const ed = edited(base, [[4, 0, [0x11]]]);
    const d = checkProtectedWrite(input(base, ed, { expectUid: '04112233445566' }));
    expect(d.ok).toBe(false);
    if (!d.ok) expect(d.outcome).toMatchObject({ code: 'UID_MISMATCH', wrote: 'none' });
    expect(checkProtectedWrite(input(base, ed, { expectUid: '04:a1:b2:c3:d4:e5:f6' })).ok).toBe(true);
    expect(checkProtectedWrite(input(base, ed, { expectUid: '04-A1-B2 C3D4E5F6' })).ok).toBe(true);
  });
});

describe('checkProtectedWrite: the three gates of a protected unit', () => {
  const base = ntag();
  const auth0 = edited(base, [[P.cfg0, 3, [0x10]]]); // AUTH0 = 0x10: protected, reversible

  it('all of them: written, and writeTag gets allowProtected true', () => {
    const d = checkProtectedWrite(input(base, auth0));
    expect(d.ok).toBe(true);
    if (d.ok) {
      expect(d.allowProtected).toBe(true);
      expect(d.plan.writes.map((w) => w.unit)).toEqual([P.cfg0]);
    }
  });

  const gates: [string, Partial<ProtectedWriteInput>, string, string, string][] = [
    ['no --allow-protected', { allowProtected: false }, 'PROTECTED_UNIT', 'needs-allow-protected', 'allow-protected'],
    ['--any-tag', { anyTag: true }, 'USAGE', 'conflict', 'not-any-tag'],
    ['no --expect-uid', { expectUid: null }, 'PROTECTED_UNIT', 'needs-expect-uid', 'expect-uid'],
    ['advanced mode off', { advancedMode: false }, 'PROTECTED_UNIT', 'needs-advanced-mode', 'advanced-mode'],
  ];
  for (const [name, over, code, reason, gate] of gates) {
    it(`${name} -> ${code} (${reason}), nothing written`, () => {
      const d = checkProtectedWrite(input(base, auth0, over));
      expect(d.ok).toBe(false);
      if (d.ok) return;
      expect(d.outcome).toMatchObject({ code, reason, wrote: 'none' });
      expect(d.outcome.result).toEqual({ protectedUnits: [P.cfg0], irreversible: [], missing: [gate] });
      expect(d.outcome.detail).toContain(`protected units ${P.cfg0}`);
      expect(d.risk.protectedUnits).toEqual([P.cfg0]); // --dry-run still shows the plan and the risk
      expect(d.plan.writes.map((w) => w.unit)).toEqual([P.cfg0]);
    });
  }

  it('several missing: the first names the reason, `missing` and the detail list every one (one more try is enough)', () => {
    const d = checkProtectedWrite(input(base, auth0, { allowProtected: false, anyTag: true, expectUid: null, advancedMode: false }));
    expect(d.ok).toBe(false);
    if (d.ok) return;
    expect(d.outcome).toMatchObject({ code: 'PROTECTED_UNIT', reason: 'needs-allow-protected' });
    expect(d.outcome.result?.missing).toEqual(['allow-protected', 'not-any-tag', 'expect-uid', 'advanced-mode']);
    for (const s of ['--allow-protected', '--any-tag', '--expect-uid', 'advanced mode']) expect(d.outcome.detail).toContain(s);
  });
});

describe('checkProtectedWrite: irreversible changes', () => {
  it('need --allow-irreversible on top of the three gates (IRREVERSIBLE, irreversible[] in the result)', () => {
    const base = ntag();
    const lock = edited(base, [[2, 2, [0x10]], [P.cfg1, 0, [0x40]]]); // static lock bit + CFGLCK
    const d = checkProtectedWrite(input(base, lock));
    expect(d.ok).toBe(false);
    if (!d.ok) {
      expect(d.outcome).toMatchObject({ code: 'IRREVERSIBLE', reason: 'needs-allow-irreversible', wrote: 'none' });
      expect(d.outcome.result?.irreversible).toEqual([
        { unit: 2, code: 'LOCK_IRREVERSIBLE' },
        { unit: P.cfg1, code: 'CONFIG' },
      ]);
      expect(d.outcome.result?.missing).toEqual(['allow-irreversible']);
      expect(d.outcome.detail).toContain('LOCK_IRREVERSIBLE');
    }
    const ok = checkProtectedWrite(input(base, lock, { allowIrreversible: true }));
    expect(ok.ok).toBe(true);
    if (ok.ok) expect(ok.allowProtected).toBe(true);
  });

  it('--allow-irreversible alone opens nothing: the three gates still apply', () => {
    const base = ntag();
    const lock = edited(base, [[2, 2, [0x10]]]);
    const d = checkProtectedWrite(input(base, lock, { allowIrreversible: true, advancedMode: false }));
    expect(d.ok).toBe(false);
    if (!d.ok) expect(d.outcome.reason).toBe('needs-advanced-mode');
  });

  it('MIFARE: a trailer that closes the sector for good is irreversible; FeliCa: an MC protection bit', () => {
    const mf = blankImage('MIFARE_CLASSIC_1K', MF_UID);
    const t = mifareTrailerBlock(1);
    const close = edited(mf, [[t, 6, Array.from(encodeAccessBits({ c: [[0, 0, 0], [0, 0, 0], [0, 0, 0], [1, 1, 1]], gpb: 0x69 }))]]);
    const d = checkProtectedWrite(input(mf, close));
    expect(d.ok).toBe(false);
    if (!d.ok) expect(d.outcome.result?.irreversible).toEqual([{ unit: t, code: 'TRAILER' }]);

    const fe = blankImage('FELICA_LITE_S', '0102030405060708');
    const wp = edited(fe, [[15, 8, [0x01]], [15, 10, [0x01]]]);
    const f = checkProtectedWrite(input(fe, wp));
    expect(f.ok).toBe(false);
    if (!f.ok) expect(f.outcome).toMatchObject({ code: 'IRREVERSIBLE', result: { irreversible: [{ unit: 15, code: 'FELICA_MC' }] } });
  });

  it('MIFARE (CLI review): data read-only + trailer 000 / 100 needs --allow-irreversible (the datasheet freezes their access bits)', () => {
    const mf = blankImage('MIFARE_CLASSIC_1K', MF_UID);
    const t = mifareTrailerBlock(1);
    for (const c of [[0, 0, 0], [1, 0, 0]] as [number, number, number][]) {
      const ro = edited(mf, [[t, 6, Array.from(encodeAccessBits({ c: [[0, 1, 0], [0, 1, 0], [0, 1, 0], c], gpb: 0x69 }))]]);
      const d = checkProtectedWrite({ ...input(mf, ro), lang: 'ja' });
      expect(d.ok, c.join('')).toBe(false);
      if (!d.ok) {
        expect(d.outcome).toMatchObject({ code: 'IRREVERSIBLE', reason: 'needs-allow-irreversible', wrote: 'none', result: { irreversible: [{ unit: t, code: 'TRAILER' }] } });
        expect(d.outcome.message).toMatch(/ブロック 7 のアクセス条件を二度と変えられなくする設定.*--allow-irreversible/u);
      }
      const en = checkProtectedWrite({ ...input(mf, ro), lang: 'en' });
      if (!en.ok) expect(en.outcome.message).toMatch(/access conditions that can never be changed again \(block 7\)/);
      expect(checkProtectedWrite(input(mf, ro, { allowIrreversible: true })).ok, `${c.join('')} with the flag`).toBe(true);
    }
  });

  it('FeliCa REG is a protected unit for the command (gates apply, allowProtected true when they pass)', () => {
    const fe = blankImage('FELICA_LITE_S', '0102030405060708');
    const reg = edited(fe, [[14, 0, [0x01]]]);
    const refused = checkProtectedWrite(input(fe, reg, { allowProtected: false }));
    expect(refused.ok).toBe(false);
    const ok = checkProtectedWrite(input(fe, reg));
    expect(ok.ok && ok.allowProtected).toBe(true);
  });
});

describe('checkProtectedWrite: the plan to write', () => {
  it('NTAG password pages are written in the safe order PWD, PACK, CFG1, CFG0 (AUTH0 last)', () => {
    const base = ntag();
    const ed = edited(base, [
      [P.cfg0, 3, [0x04]],
      [P.cfg1, 0, [0x80]],
      [P.pack, 0, [0x12, 0x34]],
      [P.pwd, 0, [0x1a, 0x2b, 0x3c, 0x4d]],
      [5, 0, [0x01]],
    ]);
    const d = checkProtectedWrite(input(base, ed));
    expect(d.ok).toBe(true);
    if (d.ok) expect(d.plan.writes.map((w) => w.unit)).toEqual([5, P.pwd, P.pack, P.cfg1, P.cfg0]);
  });

  it('nothing in the outcome carries the bytes of the edit (a new PWD is a secret, I4)', () => {
    const base = ntag();
    const ed = edited(base, [[P.pwd, 0, [0x1a, 0x2b, 0x3c, 0x4d]]]);
    for (const over of [{ allowProtected: false }, { advancedMode: false }, { expectUid: null }, { anyTag: true }]) {
      const d = checkProtectedWrite(input(base, ed, { ...over, lang: 'ja' }));
      expect(d.ok).toBe(false);
      if (!d.ok) expect(JSON.stringify(d.outcome).toUpperCase()).not.toContain('1A2B3C4D');
    }
  });
});

describe('checkProtectedWrite: the sentences', () => {
  it('without a language: no message (the renderer uses cliMessage(code))', () => {
    const base = ntag();
    const d = checkProtectedWrite(input(base, edited(base, [[P.cfg0, 3, [0x10]]]), { advancedMode: false }));
    expect(!d.ok && d.outcome.message).toBe(null);
    expect(cliMessage('IRREVERSIBLE', 'ja')).toContain('--allow-irreversible');
  });

  it('ja / en per gate name the pages or blocks and what to add; ja keeps the screen wording rules', () => {
    const base = ntag();
    const lock = edited(base, [[2, 2, [0x10]], [P.cfg0, 3, [0x10]]]);
    const mf = blankImage('MIFARE_CLASSIC_1K', MF_UID);
    const t = mifareTrailerBlock(1);
    const trailer = edited(mf, [[t, 10, [1, 2, 3, 4, 5, 6]]]);
    const cases: [ProtectedWriteInput, RegExp, RegExp][] = [
      [input(base, lock, { allowProtected: false }), /保護されたページ（2、41）.*--allow-protected/u, /protected pages \(2, 41\).*--allow-protected/],
      [input(base, lock, { anyTag: true }), /--any-tag は使えません/u, /--any-tag cannot be used/],
      [input(base, lock, { expectUid: null }), /--expect-uid <UID>/u, /--expect-uid <UID>/],
      [input(base, lock, { advancedMode: false }), /上級者モード/u, /advanced mode/],
      [input(base, lock), /ページ 2 のロックビット.*--allow-irreversible/u, /lock bits \(page 2\).*--allow-irreversible/],
      [input(mf, trailer, { allowProtected: false }), /保護されたブロック（7）/u, /protected blocks \(7\)/],
    ];
    for (const [inp, ja, en] of cases) {
      const dja = checkProtectedWrite({ ...inp, lang: 'ja' });
      const den = checkProtectedWrite({ ...inp, lang: 'en' });
      expect(dja.ok || den.ok).toBe(false);
      if (dja.ok || den.ok) continue;
      expect(dja.outcome.message).toMatch(ja);
      expect(den.outcome.message).toMatch(en);
      for (const re of BANNED_JA) expect(re.test(String(dja.outcome.message)), `${re.source}: ${dja.outcome.message}`).toBe(false);
      expect(String(den.outcome.message)).not.toMatch(/\bunwritten\b/i);
    }
  });
});

// ---------------------------------------------------------------------------
// NTAG passwords
// ---------------------------------------------------------------------------

const PW = '1A2B3C4D';

describe('checkPasswordUse / notePasswordResult: never the same wrong password twice (AUTHLIM)', () => {
  it('the loop: a refusal recorded by one `nfcts` process stops the next one before it sends anything', async () => {
    const first = await storeAt();
    expect(await checkPasswordUse({ uid: UID, password: PW, store: first, forget: false })).toEqual({ ok: true });
    await notePasswordResult({ uid: UID, password: PW, store: first, refused: true }); // the tag said NAK
    const next = await storeAt(); // the next process
    const r = await checkPasswordUse({ uid: UID, password: PW, store: next, forget: false, lang: 'ja' });
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.outcome).toMatchObject({ code: 'AUTH_FAILED', reason: 'refused-before', wrote: 'none' });
      expect(r.outcome.message).toContain('--forget-refused-password');
    }
    // another password, or another tag, may be tried
    expect((await checkPasswordUse({ uid: UID, password: 'DEADBEEF', store: next, forget: false })).ok).toBe(true);
    expect((await checkPasswordUse({ uid: '04112233445566', password: PW, store: next, forget: false })).ok).toBe(true);
  });

  it('--forget-refused-password forgets the tag first, then the password may be sent again', async () => {
    const s = await storeAt();
    await notePasswordResult({ uid: UID, password: PW, store: s, refused: true });
    expect((await checkPasswordUse({ uid: UID, password: PW, store: s, forget: true })).ok).toBe(true);
    expect(s.has(UID, PW)).toBe(false);
  });

  it('a password the tag accepted forgets every refusal of that tag', async () => {
    const s = await storeAt();
    await notePasswordResult({ uid: UID, password: PW, store: s, refused: true });
    await notePasswordResult({ uid: UID, password: '00000000', store: s, refused: true });
    await notePasswordResult({ uid: UID, password: 'CAFEF00D', store: s, refused: false });
    expect(s.has(UID, PW)).toBe(false);
    expect(s.has(UID, '00000000')).toBe(false);
  });

  it('without safeStorage: AUTH_FAILED (no-secure-storage) and nothing recorded; an unusable file says so', async () => {
    const off = await createRefusedPasswordStore({ filePath: join(dir, 'x.json'), secure: null });
    const r = await checkPasswordUse({ uid: UID, password: PW, store: off, forget: true, lang: 'en' });
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.outcome).toMatchObject({ code: 'AUTH_FAILED', reason: 'no-secure-storage' });
      expect(r.outcome.message).toMatch(/OS encryption is not available/);
    }
    await notePasswordResult({ uid: UID, password: PW, store: off, refused: true }); // no throw, nothing written
    const unreadable: RefusedPasswordStore = { available: false, problem: 'unreadable', has: () => false, add: async () => {}, forget: async () => {} };
    const u = await checkPasswordUse({ uid: UID, password: PW, store: unreadable, forget: false, lang: 'ja' });
    expect(u.ok).toBe(false);
    if (!u.ok) {
      expect(u.outcome.reason).toBe('no-secure-storage');
      expect(u.outcome.detail).toContain('refused-passwords.json');
      expect(u.outcome.message).toContain('refused-passwords.json');
      for (const re of BANNED_JA) expect(re.test(String(u.outcome.message)), re.source).toBe(false);
    }
  });

  it('a password that is not 8 hex digits is USAGE; no UID is INTERNAL; the password is never in an outcome (I4)', async () => {
    const s = await storeAt();
    const bad = await checkPasswordUse({ uid: UID, password: 'S3CRET', store: s, forget: false });
    expect(!bad.ok && bad.outcome).toMatchObject({ code: 'USAGE', reason: 'bad-value' });
    const noUid = await checkPasswordUse({ uid: '', password: PW, store: s, forget: false });
    expect(!noUid.ok && noUid.outcome.code).toBe('INTERNAL');
    await notePasswordResult({ uid: UID, password: PW, store: s, refused: true });
    const before = await checkPasswordUse({ uid: UID, password: PW, store: s, forget: false, lang: 'ja' });
    for (const r of [bad, noUid, before]) {
      expect(r.ok).toBe(false);
      const text = JSON.stringify(r).toUpperCase();
      expect(text).not.toContain(PW);
      expect(text).not.toContain('S3CRET');
    }
  });
});

describe('passwordAnswerOfRead / passwordAnswerOfWrite: what the result says about the password', () => {
  /** NTAG213 with read protection from page 0x10 (AUTH0 = 16, PROT = 1). */
  function protectedTag(): TagImage {
    const img = ntag();
    img.data[P.cfg0 * 4 + 3] = 0x10;
    img.data[P.cfg1 * 4] = 0x80;
    return img;
  }

  it('read: a page left denied = refused; read protection on and every page read = accepted; else unknown', () => {
    const denied = protectedTag();
    for (let u = 0x10; u <= P.pack; u++) denied.unitStatus[u] = 'denied';
    expect(passwordAnswerOfRead(denied)).toBe('refused');
    expect(passwordAnswerOfRead(protectedTag())).toBe('accepted');
    expect(passwordAnswerOfRead(ntag())).toBe('unknown'); // AUTH0 = FF: pages read anyway
    const writeOnly = protectedTag();
    writeOnly.data[P.cfg1 * 4] = 0x00; // PROT = 0
    expect(passwordAnswerOfRead(writeOnly)).toBe('unknown');
    const cfgError = protectedTag();
    cfgError.unitStatus[P.cfg0] = 'error';
    expect(passwordAnswerOfRead(cfgError)).toBe('unknown');
    expect(passwordAnswerOfRead(blankImage('MIFARE_CLASSIC_1K', MF_UID))).toBe('unknown');
  });

  // CLI review (2026-11-22): the guess from the pages says 'unknown' for write protection
  // only (PROT = 0) and AUTH0 = FF, so a wrong password to such a tag was never recorded
  // and every call sent it again (AUTHLIM). The service now reports the tag's answer.
  it("the service's answer (ntag.auth) wins: write protection only / AUTH0 = FF are recorded too; null (none sent) is unknown", () => {
    const writeOnly = (auth: 'accepted' | 'rejected' | null): TagImage => {
      const img = protectedTag();
      img.data[P.cfg1 * 4] = 0x00; // PROT = 0: every page reads with or without the password
      img.ntag = { version: null, counter: null, signature: null, auth };
      return img;
    };
    expect(passwordAnswerOfRead(writeOnly('rejected'))).toBe('refused');
    expect(passwordAnswerOfRead(writeOnly('accepted'))).toBe('accepted');
    expect(passwordAnswerOfRead(writeOnly(null))).toBe('unknown');
    const factory = ntag(); // AUTH0 = FF
    factory.ntag = { version: null, counter: null, signature: null, auth: 'rejected' };
    expect(passwordAnswerOfRead(factory)).toBe('refused');
    // a denied page with the password taken (e.g. a page that failed): the answer, not the guess
    const denied = protectedTag();
    denied.unitStatus[0x20] = 'denied';
    denied.ntag = { version: null, counter: null, signature: null, auth: 'accepted' };
    expect(passwordAnswerOfRead(denied)).toBe('accepted');
    // not sent (refused before): unknown, even with denied pages (nothing to record)
    denied.ntag = { version: null, counter: null, signature: null, auth: null };
    expect(passwordAnswerOfRead(denied)).toBe('unknown');
  });

  it("write: the service's answer (ntagAuth) wins over the pages (a user page before AUTH0, AUTH0 = FF)", () => {
    const base = protectedTag();
    expect(passwordAnswerOfWrite(base, res({ written: [4], ntagAuth: 'rejected' }))).toBe('refused');
    expect(passwordAnswerOfWrite(ntag(), res({ written: [4], ntagAuth: 'rejected' }))).toBe('refused');
    expect(passwordAnswerOfWrite(ntag(), res({ written: [4], ntagAuth: 'accepted' }))).toBe('accepted');
    expect(passwordAnswerOfWrite(base, res({ failed: [{ unit: 0x10, error: 'ACCESS_DENIED' }], ntagAuth: null }))).toBe('unknown');
  });

  it('noteWritePassword records the refusal the service reported on a tag whose pages do not show it (AUTH0 = FF)', async () => {
    const s = await storeAt();
    await noteWritePassword({ kind: 'NTAG213', uid: UID, store: s, base: ntag(), writes: [{ unit: 4, data: Uint8Array.from([1, 2, 3, 4]) }], result: res({ written: [4], ntagAuth: 'rejected' }), password: PW });
    expect(s.has(UID, PW)).toBe(true);
    await noteWritePassword({ kind: 'NTAG213', uid: UID, store: s, base: ntag(), writes: [{ unit: 4, data: Uint8Array.from([1, 2, 3, 4]) }], result: res({ written: [4], ntagAuth: 'accepted' }), password: '0A0B0C0D' });
    expect(s.has(UID, PW)).toBe(false);
  });

  it('write: a page refused for want of it = refused; a page from AUTH0 on written = accepted; else unknown', () => {
    const base = protectedTag();
    expect(passwordAnswerOfWrite(base, res({ written: [4], failed: [{ unit: 0x10, error: 'ACCESS_DENIED' }]}))).toBe('refused');
    expect(passwordAnswerOfWrite(base, res({ written: [0x10] }))).toBe('accepted');
    expect(passwordAnswerOfWrite(base, res({ written: [4] }))).toBe('unknown');
    expect(passwordAnswerOfWrite(ntag(), res({ written: [0x10] }))).toBe('unknown'); // AUTH0 = FF
    expect(passwordAnswerOfWrite(base, null)).toBe('unknown');
  });
});

describe('noteWritePassword: a write that changed the PWD page', () => {
  const NEW = '11223344';
  const pwdWrite = { unit: P.pwd, data: Uint8Array.from([0x11, 0x22, 0x33, 0x44]) };
  /** AUTH0 = 4: every user page needs the password. */
  function base(): TagImage {
    const img = ntag();
    img.data[P.cfg0 * 4 + 3] = 0x04;
    return img;
  }

  it('written: the tag is forgotten (the new password may be one it refused before), the old one is now wrong', async () => {
    const s = await storeAt();
    await s.add(UID, NEW); // refused once, long ago
    await s.add(UID, '00000000');
    await noteWritePassword({ kind: 'NTAG213', uid: UID, store: s, base: base(), writes: [pwdWrite], result: res({ written: [P.pwd] }), password: PW });
    expect(s.has(UID, NEW)).toBe(false);
    expect(s.has(UID, PW)).toBe(true);
  });

  it('the same password written again is not recorded as refused', async () => {
    const s = await storeAt();
    const same = { unit: P.pwd, data: Uint8Array.from([0x1a, 0x2b, 0x3c, 0x4d]) };
    await noteWritePassword({ kind: 'NTAG213', uid: UID, store: s, base: base(), writes: [same], result: res({ written: [P.pwd] }), password: PW });
    expect(s.has(UID, PW)).toBe(false);
  });

  it('a PWD page refused for want of the password changed nothing: the old records stay, the password is recorded', async () => {
    const s = await storeAt();
    await s.add(UID, '00000000');
    await noteWritePassword({
      kind: 'NTAG213',
      uid: UID,
      store: s,
      base: base(),
      writes: [pwdWrite],
      result: res({ written: [], failed: [{ unit: P.pwd, error: 'ACCESS_DENIED' }] }),
      password: PW,
    });
    expect(s.has(UID, '00000000')).toBe(true);
    expect(s.has(UID, PW)).toBe(true);
  });

  it('a PWD page whose answer was lost (WRITE_FAILED) counts as tried, as in the service', async () => {
    const s = await storeAt();
    await s.add(UID, NEW);
    await noteWritePassword({
      kind: 'NTAG213',
      uid: UID,
      store: s,
      base: base(),
      writes: [pwdWrite],
      result: res({ written: [], failed: [{ unit: P.pwd, error: 'WRITE_FAILED' }] }),
      password: PW,
    });
    expect(s.has(UID, NEW)).toBe(false);
    expect(s.has(UID, PW)).toBe(true);
  });

  it('no result (rejected before the first page / not an OpError), another kind, no store: nothing changes, nothing throws', async () => {
    const s = await storeAt();
    await s.add(UID, NEW);
    await noteWritePassword({ kind: 'NTAG213', uid: UID, store: s, base: base(), writes: [pwdWrite], result: null, password: PW });
    expect(s.has(UID, NEW)).toBe(true);
    expect(s.has(UID, PW)).toBe(false);
    const mf = blankImage('MIFARE_CLASSIC_1K', MF_UID);
    await noteWritePassword({ kind: 'MIFARE_CLASSIC_1K', uid: MF_UID, store: s, base: mf, writes: [], result: res({ written: [4] }), password: null });
    const off = await createRefusedPasswordStore({ filePath: join(dir, 'off.json'), secure: null });
    await noteWritePassword({ kind: 'NTAG213', uid: UID, store: off, base: base(), writes: [pwdWrite], result: res({ written: [P.pwd] }), password: PW });
  });
});
