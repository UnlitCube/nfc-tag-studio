// `nfcts write-ndef` end to end in this process on the virtual reader: URL / text /
// --clear, nothing to write (changed:false), too large / not formatted (19), password
// protected (16), --dry-run, --expect-uid (15), and a storage reader (PaSoRi) that
// always verifies (--no-verify has no effect). No Electron, no PC/SC, no hardware.
// Run: node scripts/run-vitest.cjs run tests/cli-write-ndef.test.ts
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

vi.mock('electron', () => ({ app: { getPath: () => tmpdir() }, safeStorage: { isEncryptionAvailable: () => false } }));

import { parseArgv } from '../src/main/cli/argv';
import { buildCliRequest } from '../src/main/cli/request';
import { buildLocalContext } from '../src/main/cli/context';
import { executeCliRequest } from '../src/main/cli/execute';
import { renderResult } from '../src/main/cli/output';
import { CLI_PENDING_READER } from '../src/main/cli/types';
import type { CliHistory, CliHistoryEntry, CliKeys } from '../src/main/cli/types';
import type { RefusedPasswordStore } from '../src/main/services/refused-passwords';
import { createSimulatorBackend } from '../src/main/nfc/simulator';
import type { SimulatorBackend } from '../src/main/nfc/simulator';
import { createNfcService } from '../src/main/nfc/service';
import type { NfcService } from '../src/main/nfc/contract';
import type { CliResult } from '@shared/cli';
import { DEFAULT_SETTINGS } from '@shared/types';
import type { AppSettings } from '@shared/types';
import { ntagPages } from '@shared/tags';
import type { TagKind } from '@shared/tags';
import { bytesToHex, hexToBytes } from '@shared/hex';
import { readImageNdef } from '@shared/ndef';

let dir = '';
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'nfcts-cli-ndef-'));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const KEYS: CliKeys = {
  list: () => [{ id: 'builtin-default', label: 'factory', masked: 'FF••••••••FF', builtin: true }],
  resolve: (ids) => (ids.includes('builtin-default') ? [{ id: 'builtin-default', label: 'factory', key: hexToBytes('FFFFFFFFFFFF') }] : []),
};

function memoryHistory(): CliHistory & { entries: CliHistoryEntry[] } {
  const entries: CliHistoryEntry[] = [];
  return { entries, append: async (e) => void entries.push(e) };
}

/** An in-memory refused-password record (the contract of refused-passwords.ts). */
function memoryStore(): RefusedPasswordStore {
  const m = new Map<string, Set<string>>();
  return {
    available: true,
    has: (uid, pw) => m.get(uid.toUpperCase())?.has(pw.toUpperCase()) === true,
    async add(uid, pw) {
      const set = m.get(uid.toUpperCase()) ?? new Set<string>();
      set.add(pw.toUpperCase());
      m.set(uid.toUpperCase(), set);
    },
    async forget(uid) {
      m.delete(uid.toUpperCase());
    },
  };
}

async function run(
  args: string[],
  o: { stdin?: string; settings?: Partial<AppSettings>; simulator?: SimulatorBackend; nfc?: NfcService; history?: CliHistory; store?: RefusedPasswordStore } = {},
): Promise<CliResult> {
  const parsed = parseArgv(['NFC Tag Studio.exe', '--cli', '--', ...args], { isPackaged: true, defaultApp: false });
  const meta = { command: null, app: '0.0.0-test', lang: 'ja' as const, via: 'local' as const, elapsedMs: 0 };
  if (!parsed.ok) return renderResult(parsed.outcome, meta);
  const built = buildCliRequest(parsed.args, { readStdin: () => o.stdin ?? '', readFile: (p) => readFileSync(p), cwd: dir });
  if (!built.ok) return renderResult(built.outcome, meta);
  const ctx = await buildLocalContext({
    request: built.request,
    io: { writeStdout: async () => undefined, writeStderr: () => undefined, readStdin: () => '' },
    userDataDir: dir,
    userDataIsDefault: false,
    owner: null,
    signal: new AbortController().signal,
    app: { version: '0.0.0-test', isPackaged: false },
    pcsc: false,
    secure: null,
    progress: () => undefined,
    log: () => undefined,
    testing: {
      settings: { ...DEFAULT_SETTINGS, ...o.settings },
      keys: KEYS,
      history: o.history ?? memoryHistory(),
      ...(o.store ? { refusedPasswords: o.store } : {}),
      ...(o.simulator ? { simulator: o.simulator } : {}),
      ...(o.nfc ? { nfc: o.nfc } : {}),
    },
  });
  try {
    const outcome = await executeCliRequest(built.request, ctx);
    return renderResult(outcome, { ...meta, command: built.request.command });
  } finally {
    await ctx.dispose();
  }
}

/** A virtual tag kept by the test (so its memory can be checked after the command). */
function sim(kind: TagKind, edit?: (img: Uint8Array) => void): SimulatorBackend {
  const s = createSimulatorBackend();
  s.setEnabled(true, kind);
  edit?.(s.tag!.image);
  s.setEnabled(false);
  return s;
}

function ndefOf(s: SimulatorBackend) {
  const t = s.tag!;
  return readImageNdef({ kind: t.kind, uid: t.uidHex, data: t.image, unitStatus: Array(t.image.length / (t.kind.startsWith('NTAG') ? 4 : 16)).fill('ok'), readAt: 0 });
}

describe('write-ndef on the virtual reader', () => {
  it('a URL: written, verified, and the tag holds it', async () => {
    const s = sim('NTAG215');
    const history = memoryHistory();
    const r = await run(['write-ndef', '--simulator', '--url', 'https://example.com/m/1001'], { simulator: s, history });
    expect(r.ok, JSON.stringify(r.error)).toBe(true);
    expect(r.wrote).toBe('all');
    expect(r.write).toMatchObject({ verified: true, failed: [], notAttempted: [], aborted: null });
    expect(r.write?.planned).toEqual(r.write?.written);
    // A factory NTAG holds an empty NDEF message (03 00 FE).
    expect(r.result).toMatchObject({ changed: true, previous: { state: 'empty', count: 0 } });
    expect(ndefOf(s)).toEqual({ state: 'records', drafts: [{ kind: 'uri', uri: 'https://example.com/m/1001' }] });
    // History: unit numbers, never the URL.
    expect(history.entries).toHaveLength(1);
    expect(history.entries[0]).toMatchObject({ command: 'write-ndef', ok: true, wrote: 'all', units: r.write?.written });
    expect(JSON.stringify(history.entries)).not.toContain('example.com');
  });

  it('a text record, then --clear empties the NDEF', async () => {
    const s = sim('NTAG213');
    const t = await run(['write-ndef', '--simulator', '--text-record', 'こんにちは', '--text-lang', 'ja'], { simulator: s });
    expect(t.ok).toBe(true);
    expect(ndefOf(s)).toEqual({ state: 'records', drafts: [{ kind: 'text', text: 'こんにちは', lang: 'ja', encoding: 'utf8' }] });
    const c = await run(['write-ndef', '--simulator', '--clear'], { simulator: s });
    expect(c.ok).toBe(true);
    expect(ndefOf(s).state).toBe('empty');
    expect(c.result).toMatchObject({ previous: { state: 'records', count: 1 } });
  });

  it('the same NDEF again: nothing to write (0, changed:false, wrote none)', async () => {
    const s = sim('NTAG213');
    await run(['write-ndef', '--simulator', '--url', 'https://example.com/a'], { simulator: s });
    const again = await run(['write-ndef', '--simulator', '--url', 'https://example.com/a'], { simulator: s });
    expect(again.exitCode).toBe(0);
    expect(again.wrote).toBe('none');
    expect(again.result).toMatchObject({ changed: false });
  });

  it('too large for the tag: NDEF_TOO_LARGE (19) with the capacity, nothing written', async () => {
    const s = sim('NTAG213');
    const before = bytesToHex(s.tag!.image);
    const r = await run(['write-ndef', '--simulator', '--url', `https://example.com/${'x'.repeat(200)}`], { simulator: s });
    expect(r.exitCode).toBe(19);
    expect(r.error?.code).toBe('NDEF_TOO_LARGE');
    expect(r.wrote).toBe('none');
    expect(r.result).toMatchObject({ capacity: expect.any(Number), messageBytes: expect.any(Number) });
    expect(bytesToHex(s.tag!.image)).toBe(before);
  });

  it('no NDEF CC: NDEF_NOT_FORMATTED (19)', async () => {
    const s = sim('NTAG213', (img) => img.fill(0, 12, 16));
    const r = await run(['write-ndef', '--simulator', '--url', 'https://example.com'], { simulator: s });
    expect(r.exitCode).toBe(19);
    expect(r.error?.code).toBe('NDEF_NOT_FORMATTED');
  });

  it('password protected pages without the password: 16, nothing written', async () => {
    const s = sim('NTAG213', (img) => {
      const p = ntagPages('NTAG213');
      img[p.cfg0 * 4 + 3] = 0x04;
      img[p.cfg1 * 4] |= 0x80;
      img.set(hexToBytes('11223344'), p.pwd * 4);
    });
    const r = await run(['write-ndef', '--simulator', '--url', 'https://example.com'], { simulator: s });
    expect(r.exitCode).toBe(16);
    expect(r.error?.code).toBe('ACCESS_DENIED');
    expect(r.wrote).toBe('none');
  });

  // 2026-11-22 review: the read with the password opened every page, then the plan refused
  // the pages from AUTH0 on ('password') whatever the password - a protected NDEF area
  // could never be written, and the message asked for the password that had been given.
  it.each([
    ['read and write protected (PROT=1)', true],
    ['write protected only (PROT=0)', false],
  ])('with the right password (secrets.ntagPassword): written and verified - %s', async (_name, prot) => {
    const s = sim('NTAG213', (img) => {
      const p = ntagPages('NTAG213');
      img[p.cfg0 * 4 + 3] = 0x04;
      if (prot) img[p.cfg1 * 4] |= 0x80;
      img.set(hexToBytes('11223344'), p.pwd * 4);
    });
    const url = 'https://example.com/pw';
    const r = await run(['--request', '-'], { simulator: s, store: memoryStore(), stdin: JSON.stringify({ command: 'write-ndef', simulator: true, url, secrets: { ntagPassword: '11223344' } }) });
    expect(r.ok, JSON.stringify(r.error)).toBe(true);
    expect(r.wrote).toBe('all');
    expect(r.write).toMatchObject({ verified: true });
    expect(ndefOf(s)).toEqual({ state: 'records', drafts: [{ kind: 'uri', uri: url }] });
    expect(JSON.stringify(r)).not.toContain('11223344');
  });

  it('with a wrong password: nothing written, and the password is not sent again', async () => {
    const s = sim('NTAG213', (img) => {
      const p = ntagPages('NTAG213');
      img[p.cfg0 * 4 + 3] = 0x04;
      img.set(hexToBytes('11223344'), p.pwd * 4);
    });
    const before = bytesToHex(s.tag!.image);
    const store = memoryStore();
    const stdin = JSON.stringify({ command: 'write-ndef', simulator: true, url: 'https://example.com/x', secrets: { ntagPassword: '99999999' } });
    const first = await run(['--request', '-'], { simulator: s, store, stdin });
    expect(first.ok).toBe(false);
    expect(first.wrote).toBe('none');
    expect(bytesToHex(s.tag!.image)).toBe(before);
    expect(store.has(s.tag!.uidHex, '99999999')).toBe(true);
    const again = await run(['--request', '-'], { simulator: s, store, stdin });
    expect(again.error).toMatchObject({ code: 'AUTH_FAILED', reason: 'refused-before' });
  });

  it('--dry-run: the plan only, the tag unchanged', async () => {
    const s = sim('NTAG215');
    const before = bytesToHex(s.tag!.image);
    const r = await run(['write-ndef', '--simulator', '--dry-run', '--url', 'https://example.com/d'], { simulator: s });
    expect(r.ok).toBe(true);
    expect(r.wrote).toBe('none');
    expect(r.write).toBeNull();
    expect(r.result).toMatchObject({ dryRun: true, changed: true });
    expect((r.result as { plan: unknown[] }).plan.length).toBeGreaterThan(0);
    expect(bytesToHex(s.tag!.image)).toBe(before);
  });

  it('--expect-uid of another tag: 15 before anything is written', async () => {
    const s = sim('NTAG215');
    const before = bytesToHex(s.tag!.image);
    const r = await run(['write-ndef', '--simulator', '--expect-uid', '04AAAAAAAAAAAA', '--url', 'https://example.com'], { simulator: s });
    expect(r.exitCode).toBe(15);
    expect(r.wrote).toBe('none');
    expect(bytesToHex(s.tag!.image)).toBe(before);
  });

  it('a storage reader (PaSoRi) always verifies: --no-verify has no effect there', async () => {
    const s = createSimulatorBackend();
    const nfc = createNfcService(
      { resolveKeys: () => [], allKeyIds: () => [], log: () => undefined, isAdvancedMode: () => false },
      { pcsc: false, simulator: s, driverMode: 'storage', preferredReader: CLI_PENDING_READER },
    );
    await nfc.setSimulator({ enabled: true, kind: 'NTAG213' });
    await nfc.simulatorTap(true);
    try {
      const r = await run(['write-ndef', '--simulator', '--no-verify', '--url', 'https://example.com/v'], { nfc, simulator: s });
      expect(r.ok, JSON.stringify(r.error)).toBe(true);
      expect(r.reader?.driver).toBe('storage');
      expect(r.write?.verified).toBe(true);
      expect(r.warnings.map((w) => w.code)).toContain('VERIFY_FORCED');
      // An ordinary reader honours --no-verify.
      const plain = await run(['write-ndef', '--simulator', '--no-verify', '--url', 'https://example.com/w']);
      expect(plain.write?.verified).toBeNull();
    } finally {
      await nfc.dispose();
    }
  });
});
