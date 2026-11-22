// NTAG passwords a tag refused, kept across processes (src/main/services/refused-passwords.ts,
// design-cli-delta 変更 A): an NTAG counts wrong PWD_AUTH attempts (AUTHLIM), so a command
// called in a loop must not send the same wrong password to the same tag again.
// Electron's safeStorage is mocked (the main-issuelog.test.ts way) and handed to the store
// as the app does after ready; the store itself never imports electron.
// Run: node scripts/run-vitest.cjs run tests/cli-refused-passwords.test.ts
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/** A stand-in for safeStorage: "encrypts" with a per-user secret, never stores the text as is. */
const fake = vi.hoisted(() => {
  const state = { available: true, user: 'user-a', encrypted: [] as string[] };
  const xor = (b: Buffer, user: string): Buffer => {
    const k = Buffer.from(user.padEnd(16, '#'));
    return Buffer.from(b.map((x, i) => x ^ k[i % k.length] ^ 0x5a));
  };
  const safeStorage = {
    isEncryptionAvailable: () => state.available,
    encryptString(text: string): Buffer {
      if (!state.available) throw new Error('encryption is not available');
      state.encrypted.push(text);
      return Buffer.concat([Buffer.from(`ENC1:${state.user}:`), xor(Buffer.from(text, 'utf8'), state.user)]);
    },
    decryptString(data: Buffer): string {
      const head = `ENC1:${state.user}:`;
      if (!data.subarray(0, head.length).equals(Buffer.from(head))) throw new Error('cannot decrypt (another user / PC)');
      return xor(data.subarray(head.length), state.user).toString('utf8');
    },
  };
  return { state, safeStorage };
});
vi.mock('electron', () => ({ safeStorage: fake.safeStorage, app: { getPath: () => tmpdir() } }));

const { safeStorage } = await import('electron');
const { createRefusedPasswordStore, REFUSED_PASSWORDS_FILE, REFUSED_PASSWORDS_VERSION } = await import('../src/main/services/refused-passwords');

const UID = '04A1B2C3D4E5F6';
const UID2 = '04112233445566';
const PW = '1A2B3C4D';
const PW2 = 'DEADBEEF';

let dir = '';
let file = '';
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'nfcts-refused-'));
  file = join(dir, REFUSED_PASSWORDS_FILE);
  fake.state.available = true;
  fake.state.user = 'user-a';
  fake.state.encrypted = [];
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const open = (over: { now?: () => number; maxEntries?: number } = {}) =>
  createRefusedPasswordStore({ filePath: file, secure: safeStorage, ...over });

/** Nudge the file's mtime so a store that has it open sees "another process changed it". */
function touch(path: string): void {
  const t = statSync(path).mtimeMs / 1000 + 5;
  utimesSync(path, t, t);
}

describe('refused passwords: the record', () => {
  it('a new store is available and empty, and creates no file until something is recorded', async () => {
    const s = await open();
    expect(s.available).toBe(true);
    expect(s.problem ?? null).toBe(null);
    expect(s.has(UID, PW)).toBe(false);
    await s.forget(UID);
    expect(existsSync(file)).toBe(false);
  });

  it('records a refusal per tag and password; the UID and password forms are normalised', async () => {
    const s = await open();
    await s.add(UID, PW);
    expect(s.has(UID, PW)).toBe(true);
    expect(s.has('04:a1:b2:c3:d4:e5:f6', '1a2b3c4d')).toBe(true);
    expect(s.has('04 A1 B2 C3 D4 E5 F6', '1A 2B 3C 4D')).toBe(true);
    expect(s.has(UID, PW2)).toBe(false); // another password
    expect(s.has(UID2, PW)).toBe(false); // another tag
  });

  it('survives the process: a new store on the same file knows the refusal (the CLI is called in a loop)', async () => {
    const first = await open();
    await first.add(UID, PW);
    const next = await open(); // the next `nfcts` process
    expect(next.has(UID, PW)).toBe(true);
    expect(next.has(UID, PW2)).toBe(false);
  });

  it('a store kept open (the window) sees what another process recorded or forgot', async () => {
    const window = await open();
    const command = await open();
    await command.add(UID, PW);
    touch(file);
    expect(window.has(UID, PW)).toBe(true);
    await command.forget(UID);
    touch(file);
    expect(window.has(UID, PW)).toBe(false);
  });

  it('forget(uid) drops that tag only, and is persisted', async () => {
    const s = await open();
    await s.add(UID, PW);
    await s.add(UID, PW2);
    await s.add(UID2, PW);
    await s.forget('04a1b2c3d4e5f6');
    expect(s.has(UID, PW)).toBe(false);
    expect(s.has(UID, PW2)).toBe(false);
    expect(s.has(UID2, PW)).toBe(true);
    const again = await open();
    expect(again.has(UID, PW)).toBe(false);
    expect(again.has(UID2, PW)).toBe(true);
  });

  it('the same refusal twice is one entry; the oldest entries go beyond the limit', async () => {
    let t = 1000;
    const s = await open({ now: () => (t += 10), maxEntries: 3 });
    await s.add(UID, PW);
    await s.add(UID, PW);
    expect(JSON.parse(readFileSync(file, 'utf8')).entries).toHaveLength(1);
    await s.add(UID, '00000001');
    await s.add(UID, '00000002');
    await s.add(UID, '00000003'); // 4 entries -> the oldest (PW) goes
    expect(JSON.parse(readFileSync(file, 'utf8')).entries).toHaveLength(3);
    expect(s.has(UID, PW)).toBe(false);
    expect(s.has(UID, '00000003')).toBe(true);
  });

  it('a deleted file starts over (the operator may delete it), and the next refusal writes it again', async () => {
    const s = await open();
    await s.add(UID, PW);
    rmSync(file);
    expect(s.has(UID, PW)).toBe(false);
    await s.add(UID2, PW2);
    expect(existsSync(file)).toBe(true);
    expect((await open()).has(UID2, PW2)).toBe(true);
  });

  it('a password that is not 8 hex digits is never matched, and add refuses it without echoing it', async () => {
    const s = await open();
    expect(s.has(UID, '1234')).toBe(false);
    const err = await s.add(UID, 'S3CRETPW').then(
      () => null,
      (e: unknown) => e as Error & { code?: string },
    );
    expect(err?.code).toBe('INVALID_INPUT');
    expect(String(err?.message)).not.toContain('S3CRETPW');
    expect(existsSync(file)).toBe(false);
  });
});

describe('refused passwords: nothing in plain text (I4)', () => {
  it('the file holds neither the UID nor the password nor the HMAC key, only HMAC digests', async () => {
    let now = 1763800000000;
    const s = await open({ now: () => now++ });
    await s.add(UID, PW);
    await s.add(UID2, PW2);
    const text = readFileSync(file, 'utf8');
    for (const secret of [UID, UID2, PW, PW2, '04:A1:B2', 'A1B2C3D4E5F6', '1A2B3C4D', 'DEADBEEF']) {
      expect(text.toUpperCase()).not.toContain(secret.toUpperCase());
    }
    expect(fake.state.encrypted).toHaveLength(1); // the key, once
    const keyHex = fake.state.encrypted[0];
    expect(keyHex).toMatch(/^[0-9a-f]{64}$/);
    expect(text.toLowerCase()).not.toContain(keyHex);
    const f = JSON.parse(text);
    expect(f.version).toBe(REFUSED_PASSWORDS_VERSION);
    expect(typeof f.key).toBe('string');
    expect(Object.keys(f).sort()).toEqual(['entries', 'key', 'version']);
    expect(f.entries).toHaveLength(2);
    for (const e of f.entries) {
      expect(Object.keys(e).sort()).toEqual(['at', 'pwHash', 'uidHash']);
      expect(e.uidHash).toMatch(/^[0-9a-f]{64}$/);
      expect(e.pwHash).toMatch(/^[0-9a-f]{64}$/);
      expect(e.at).toBeGreaterThanOrEqual(1763800000000);
    }
  });

  it('the password digest is bound to the tag: the same password on two tags gives two different digests', async () => {
    const s = await open();
    await s.add(UID, PW);
    await s.add(UID2, PW);
    const [a, b] = JSON.parse(readFileSync(file, 'utf8')).entries;
    expect(a.uidHash).not.toBe(b.uidHash);
    expect(a.pwHash).not.toBe(b.pwHash);
  });

  it('two installations (two keys) give different digests for the same tag and password', async () => {
    const s = await open();
    await s.add(UID, PW);
    const one = JSON.parse(readFileSync(file, 'utf8')).entries[0];
    const otherFile = join(dir, 'other.json');
    const t = await createRefusedPasswordStore({ filePath: otherFile, secure: safeStorage });
    await t.add(UID, PW);
    const two = JSON.parse(readFileSync(otherFile, 'utf8')).entries[0];
    expect(one.uidHash).not.toBe(two.uidHash);
  });

  it('the store module does not import electron (safeStorage is handed in)', () => {
    const src = readFileSync(join(__dirname, '../src/main/services/refused-passwords.ts'), 'utf8');
    expect(src).not.toMatch(/from ['"]electron['"]/);
    expect(src).not.toMatch(/require\(['"]electron['"]\)/);
  });
});

describe('refused passwords: without safeStorage the store refuses (no plain-text fallback)', () => {
  it('isEncryptionAvailable() false -> not available (no-secure-storage); nothing is written', async () => {
    fake.state.available = false;
    const s = await open();
    expect(s.available).toBe(false);
    expect(s.problem).toBe('no-secure-storage');
    await s.add(UID, PW);
    expect(s.has(UID, PW)).toBe(false);
    expect(existsSync(file)).toBe(false);
  });

  it('no safeStorage at all (null) -> not available', async () => {
    const s = await createRefusedPasswordStore({ filePath: file, secure: null });
    expect(s.available).toBe(false);
    expect(s.problem).toBe('no-secure-storage');
  });

  it('an existing record is not read without safeStorage either (cannot check the key)', async () => {
    await (await open()).add(UID, PW);
    fake.state.available = false;
    const s = await open();
    expect(s.available).toBe(false);
    expect(s.has(UID, PW)).toBe(false);
  });
});

describe('refused passwords: a file that cannot be used is kept as it is and refuses', () => {
  async function expectUnreadable(before: string): Promise<void> {
    const s = await open();
    expect(s.available).toBe(false);
    expect(s.problem).toBe('unreadable');
    expect(s.has(UID, PW)).toBe(false);
    await s.add(UID, PW);
    await s.forget(UID);
    expect(readFileSync(file, 'utf8')).toBe(before); // never overwritten: the operator decides
  }

  it('not JSON', async () => {
    writeFileSync(file, '{not json', 'utf8');
    await expectUnreadable('{not json');
  });

  it('an unknown version (a newer app)', async () => {
    const body = JSON.stringify({ version: 2, key: 'x', entries: [] });
    writeFileSync(file, body, 'utf8');
    await expectUnreadable(body);
  });

  it('a key safeStorage cannot decrypt (the folder was copied from another user or PC)', async () => {
    await (await open()).add(UID, PW);
    const before = readFileSync(file, 'utf8');
    fake.state.user = 'user-b';
    await expectUnreadable(before);
  });

  it('a store that was fine becomes unavailable when the file turns unreadable under it', async () => {
    const s = await open();
    await s.add(UID, PW);
    writeFileSync(file, 'garbage', 'utf8');
    touch(file);
    expect(s.has(UID, PW)).toBe(false);
    expect(s.available).toBe(false);
    expect(s.problem).toBe('unreadable');
  });
});
