// The command (`nfcts`) with an NTAG203 on the virtual reader (2026-11-22): read (42 pages,
// no NTAG21x extras, a password not used), write-ndef, write-units on user pages, and the
// protected pages 2 / 3 / 40 / 41 - every one of them irreversible (static / dynamic lock
// bits, the CC's OTP bits, the one-way counter) - behind advanced mode + --allow-protected
// + --expect-uid + --allow-irreversible. No Electron, no PC/SC, no hardware.
// Run: node scripts/run-vitest.cjs run tests/cli-ntag203.test.ts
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
import type { CliKeys } from '../src/main/cli/types';
import { createSimulatorBackend } from '../src/main/nfc/simulator';
import type { SimulatorBackend } from '../src/main/nfc/simulator';
import { createNfcService } from '../src/main/nfc/service';
import type { NfcService } from '../src/main/nfc/contract';
import type { RefusedPasswordStore } from '../src/main/services/refused-passwords';
import { NTAG_CMD } from '../src/main/nfc/apdu';
import type { CliResult } from '@shared/cli';
import { DEFAULT_SETTINGS } from '@shared/types';
import type { AppSettings, WriteRequest } from '@shared/types';
import { bytesToHex } from '@shared/hex';

let dir = '';
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'nfcts-cli-203-'));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const KEYS: CliKeys = { list: () => [], resolve: () => [] };

function memoryStore(): RefusedPasswordStore {
  const m = new Map<string, Set<string>>();
  return {
    available: true,
    has: (uid, pw) => m.get(uid.toUpperCase())?.has(pw.toUpperCase()) === true,
    async add(uid, pw) {
      const s = m.get(uid.toUpperCase()) ?? new Set<string>();
      s.add(pw.toUpperCase());
      m.set(uid.toUpperCase(), s);
    },
    async forget(uid) {
      m.delete(uid.toUpperCase());
    },
  };
}

/** A virtual NTAG203 (image edited by `edit`), not yet on the reader. */
function sim203(edit?: (img: Uint8Array) => void): SimulatorBackend {
  const s = createSimulatorBackend();
  s.setEnabled(true, 'NTAG203');
  edit?.(s.tag!.image);
  s.setEnabled(false);
  return s;
}

async function run(args: string[], s: SimulatorBackend, o: { stdin?: string; settings?: Partial<AppSettings> } = {}): Promise<{ result: CliResult; calls: WriteRequest[] }> {
  const parsed = parseArgv(['NFC Tag Studio.exe', '--cli', '--', ...args], { isPackaged: true, defaultApp: false });
  const meta = { command: null, app: '0.0.0-test', lang: 'ja' as const, via: 'local' as const, elapsedMs: 0 };
  if (!parsed.ok) return { result: renderResult(parsed.outcome, meta), calls: [] };
  const built = buildCliRequest(parsed.args, { readStdin: () => o.stdin ?? '', readFile: (p) => readFileSync(p), cwd: dir });
  if (!built.ok) return { result: renderResult(built.outcome, meta), calls: [] };
  const nfc = createNfcService({ resolveKeys: () => [], allKeyIds: () => [], log: () => undefined, isAdvancedMode: () => false }, { pcsc: false, simulator: s, preferredReader: CLI_PENDING_READER });
  await nfc.setSimulator({ enabled: true, kind: s.tag!.kind });
  await nfc.simulatorTap(true);
  const calls: WriteRequest[] = [];
  const wrapped: NfcService = { ...nfc, writeTag: async (req) => (calls.push(req), nfc.writeTag(req)) };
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
    testing: { settings: { ...DEFAULT_SETTINGS, ...o.settings }, keys: KEYS, refusedPasswords: memoryStore(), history: { append: async () => undefined }, nfc: wrapped, simulator: s },
  });
  try {
    const outcome = await executeCliRequest(built.request, ctx);
    return { result: renderResult(outcome, { ...meta, command: built.request.command }), calls };
  } finally {
    await ctx.dispose();
    await nfc.dispose();
  }
}

const page = (s: SimulatorBackend, p: number) => bytesToHex(s.tag!.image.subarray(p * 4, p * 4 + 4));
const ADV = { settings: { advancedMode: true } };

type ReadRes = { image: { kind: string; unitCount: number; data?: string; unitStatus: string[] }; ndef: { state: string }; ntag?: unknown };

describe('read: an NTAG203', () => {
  it('--simulator NTAG203: 42 pages, all read, the kind NTAG203, no NTAG21x extras (model / counter / signature)', async () => {
    const s = sim203();
    const { result } = await run(['read', '--simulator', 'NTAG203', '--details'], s);
    expect(result.ok, JSON.stringify(result.error)).toBe(true);
    const r = result.result as ReadRes;
    expect(r.image).toMatchObject({ kind: 'NTAG203', unitCount: 42 });
    expect(r.image.unitStatus.every((u) => u === 'ok')).toBe(true);
    expect(r.image.data).toBe(bytesToHex(s.tag!.image));
    expect(r.ntag).toBeUndefined();
    expect(result.tag).toMatchObject({ kind: 'NTAG203' });
    const codes = result.warnings.map((w) => w.code);
    expect(codes).not.toContain('UNITS_DENIED');
    expect(codes).toContain('DETAILS_UNAVAILABLE');
    // Without --details: no such warning.
    const plain = await run(['read', '--simulator', 'NTAG203'], s);
    expect(plain.result.warnings.map((w) => w.code)).not.toContain('DETAILS_UNAVAILABLE');
  });

  it('a password (secrets.ntagPassword) is not used on an NTAG203 (a warning) and never reaches the tag', async () => {
    const s = sim203();
    const { result } = await run(['--request', '-'], s, { stdin: JSON.stringify({ command: 'read', simulator: 'NTAG203', secrets: { ntagPassword: '12345678' } }) });
    expect(result.ok, JSON.stringify(result.error)).toBe(true);
    expect(result.warnings.map((w) => w.code)).toContain('PASSWORD_IGNORED');
    expect(s.tag!.rawOpcodes).not.toContain(NTAG_CMD.PWD_AUTH);
  });

  it('--kind NTAG203 is a kind the command knows (an identified tag: USAGE kind-identified, not bad-value)', async () => {
    const s = sim203();
    const { result } = await run(['read', '--simulator', 'NTAG203', '--kind', 'NTAG203'], s);
    expect(result.error).toMatchObject({ code: 'USAGE', reason: 'kind-identified' });
  });
});

describe('write-ndef / write-units: an NTAG203', () => {
  it('write-ndef --url: written from page 4, read back as one record', async () => {
    const s = sim203();
    const w = await run(['write-ndef', '--simulator', 'NTAG203', '--url', 'https://example.com/n203'], s);
    expect(w.result.ok, JSON.stringify(w.result.error)).toBe(true);
    expect(w.calls[0]?.writes.every((x) => x.unit >= 4 && x.unit <= 39)).toBe(true);
    expect(w.calls[0]?.allowProtected).toBe(false);
    const r = await run(['read', '--simulator', 'NTAG203'], s);
    expect(JSON.stringify((r.result.result as ReadRes).ndef)).toContain('example.com/n203');
  });

  it('a user page: written and verified; --kind NTAG213 on it: KIND_MISMATCH, nothing sent', async () => {
    const s = sim203();
    const ok = await run(['write-units', '--simulator', 'NTAG203', '--kind', 'NTAG203', '--unit', '39=CAFEBABE', '--any-tag'], s);
    expect(ok.result.ok, JSON.stringify(ok.result.error)).toBe(true);
    expect(ok.result.write).toMatchObject({ planned: [39], written: [39], verified: true });
    expect(page(s, 39)).toBe('CAFEBABE');
    const other = await run(['write-units', '--simulator', 'NTAG203', '--kind', 'NTAG213', '--unit', '4=01020304', '--any-tag'], s);
    expect(other.result.error?.code).toBe('KIND_MISMATCH');
    expect(other.calls).toHaveLength(0);
  });

  it('a unit past page 41 is not a unit of an NTAG203 (USAGE), the UID pages are never written (FORBIDDEN_UNIT)', async () => {
    const s = sim203();
    const past = await run(['write-units', '--simulator', 'NTAG203', '--kind', 'NTAG203', '--unit', '42=00000000', '--any-tag'], s);
    expect(past.result.error?.code).toBe('USAGE');
    const uid = s.tag!.uidHex;
    const forbidden = await run(['write-units', '--simulator', 'NTAG203', '--kind', 'NTAG203', '--unit', '1=00000000', '--expect-uid', uid, '--allow-protected', '--allow-irreversible'], s, ADV);
    expect(forbidden.result.error?.code).toBe('FORBIDDEN_UNIT');
    expect(forbidden.calls).toHaveLength(0);
  });

  it.each([
    [2, '00000800', 'LOCK_IRREVERSIBLE'], // static lock: page 4 (bytes 0-1 are taken from the tag)
    [3, 'E1101208', 'CC_OTP'], // CC: an OTP bit
    [40, '01000000', 'LOCK_IRREVERSIBLE'], // dynamic lock
    [41, '07000000', 'COUNTER'], // the one-way counter's start value
  ])('page %i: protected and irreversible - needs every gate and --allow-irreversible', async (unit, hex, code) => {
    const s = sim203();
    const uid = s.tag!.uidHex;
    const before = page(s, unit);
    const args = ['write-units', '--simulator', 'NTAG203', '--kind', 'NTAG203', '--unit', `${unit}=${hex}`];
    const plain = await run([...args, '--any-tag'], s);
    expect(plain.result.error).toMatchObject({ code: 'PROTECTED_UNIT', reason: 'needs-allow-protected' });
    expect(plain.result.exitCode).toBe(17);
    const dry = await run([...args, '--expect-uid', uid, '--dry-run'], s);
    expect(dry.result.ok, JSON.stringify(dry.result.error)).toBe(true);
    expect((dry.result.result as { irreversible: { unit: number; code: string }[] }).irreversible).toContainEqual({ unit, code });
    const noIrr = await run([...args, '--expect-uid', uid, '--allow-protected'], s, ADV);
    expect(noIrr.result.error).toMatchObject({ code: 'IRREVERSIBLE', reason: 'needs-allow-irreversible' });
    for (const r of [plain, dry, noIrr]) expect(r.calls).toHaveLength(0);
    expect(page(s, unit)).toBe(before);

    const all = await run([...args, '--expect-uid', uid, '--allow-protected', '--allow-irreversible'], s, ADV);
    expect(all.result.ok, JSON.stringify(all.result.error)).toBe(true);
    expect(all.calls[0]).toMatchObject({ kind: 'NTAG203', allowProtected: true });
    expect(all.calls[0]?.writes.map((x) => x.unit)).toEqual([unit]);
  });

  it('a counter that already counts is never written (a WRITE would be ADDED): refused before anything is sent', async () => {
    const s = sim203((img) => img.set([0x05, 0x00, 0x00, 0x00], 41 * 4));
    const uid = s.tag!.uidHex;
    const r = await run(['write-units', '--simulator', 'NTAG203', '--kind', 'NTAG203', '--unit', '41=07000000', '--expect-uid', uid, '--allow-protected', '--allow-irreversible'], s, ADV);
    expect(r.result.ok).toBe(false);
    expect(r.calls).toHaveLength(0);
    expect(page(s, 41)).toBe('05000000');
  });
});
