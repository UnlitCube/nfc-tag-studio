// `nfcts write-units` end to end in this process on the virtual reader: an ordinary
// page, the UID / block 0 (17, nothing sent), locked (19), a unit that could not be
// read (16), protected units and their gates (advanced mode + --allow-protected +
// --expect-uid), irreversible changes (--allow-irreversible), --dry-run, a tag lifted
// mid-write (20) / during the read-back (22) / a non-OpError (23), and a new PWD that
// never appears in the output. No Electron, no PC/SC, no hardware.
// Run: node scripts/run-vitest.cjs run tests/cli-write-units.test.ts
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
import type { CliResult } from '@shared/cli';
import { DEFAULT_SETTINGS } from '@shared/types';
import type { AppSettings, WriteRequest, WriteResult } from '@shared/types';
import { ntagPages } from '@shared/tags';
import type { TagKind } from '@shared/tags';
import { bytesToHex, hexToBytes } from '@shared/hex';

let dir = '';
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'nfcts-cli-units-'));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const KEYS: CliKeys = {
  list: () => [{ id: 'builtin-default', label: 'factory', masked: 'FF••••••••FF', builtin: true }],
  resolve: (ids) => (ids.includes('builtin-default') ? [{ id: 'builtin-default', label: 'factory', key: hexToBytes('FFFFFFFFFFFF') }] : []),
};

/** The real service on `sim`, with writeTag replaceable (and every call recorded). */
async function service(sim: SimulatorBackend, writeTag?: (orig: NfcService['writeTag'], req: WriteRequest) => Promise<WriteResult>) {
  const nfc = createNfcService({ resolveKeys: (ids) => KEYS.resolve(ids), allKeyIds: () => [], log: () => undefined, isAdvancedMode: () => false }, { pcsc: false, simulator: sim, preferredReader: CLI_PENDING_READER });
  await nfc.setSimulator({ enabled: true, kind: sim.tag!.kind });
  await nfc.simulatorTap(true);
  const calls: WriteRequest[] = [];
  const wrapped: NfcService = {
    ...nfc,
    writeTag: async (req) => {
      calls.push(req);
      return writeTag ? writeTag(nfc.writeTag, req) : nfc.writeTag(req);
    },
  };
  return { nfc: wrapped, calls, dispose: () => nfc.dispose() };
}

function sim(kind: TagKind, edit?: (img: Uint8Array) => void): SimulatorBackend {
  const s = createSimulatorBackend();
  s.setEnabled(true, kind);
  edit?.(s.tag!.image);
  s.setEnabled(false);
  return s;
}

async function run(args: string[], s: SimulatorBackend, o: { stdin?: string; settings?: Partial<AppSettings>; writeTag?: (orig: NfcService['writeTag'], req: WriteRequest) => Promise<WriteResult> } = {}): Promise<{ result: CliResult; calls: WriteRequest[] }> {
  const parsed = parseArgv(['NFC Tag Studio.exe', '--cli', '--', ...args], { isPackaged: true, defaultApp: false });
  const meta = { command: null, app: '0.0.0-test', lang: 'ja' as const, via: 'local' as const, elapsedMs: 0 };
  if (!parsed.ok) return { result: renderResult(parsed.outcome, meta), calls: [] };
  const built = buildCliRequest(parsed.args, { readStdin: () => o.stdin ?? '', readFile: (p) => readFileSync(p), cwd: dir });
  if (!built.ok) return { result: renderResult(built.outcome, meta), calls: [] };
  const svc = await service(s, o.writeTag);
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
    testing: { settings: { ...DEFAULT_SETTINGS, ...o.settings }, keys: KEYS, history: { append: async () => undefined }, nfc: svc.nfc, simulator: s },
  });
  try {
    const outcome = await executeCliRequest(built.request, ctx);
    return { result: renderResult(outcome, { ...meta, command: built.request.command }), calls: svc.calls };
  } finally {
    await ctx.dispose();
    await svc.dispose();
  }
}

const page = (s: SimulatorBackend, p: number) => bytesToHex(s.tag!.image.subarray(p * 4, p * 4 + 4));

describe('write-units: ordinary pages and blocks', () => {
  it('an NTAG user page: written and verified', async () => {
    const s = sim('NTAG213');
    const { result } = await run(['write-units', '--simulator', '--kind', 'NTAG213', '--unit', '4=CAFEBABE', '--any-tag'], s);
    expect(result.ok, JSON.stringify(result.error)).toBe(true);
    expect(result.wrote).toBe('all');
    expect(result.write).toMatchObject({ planned: [4], written: [4], verified: true });
    expect(page(s, 4)).toBe('CAFEBABE');
  });

  it('a MIFARE data block with --expect-uid', async () => {
    const s = sim('MIFARE_CLASSIC_1K');
    const uid = s.tag!.uidHex;
    const { result } = await run(['write-units', '--simulator', '--kind', 'MIFARE_CLASSIC_1K', '--start', '1', '--hex', '00112233445566778899AABBCCDDEEFF', '--expect-uid', uid], s);
    expect(result.ok, JSON.stringify(result.error)).toBe(true);
    expect(bytesToHex(s.tag!.image.subarray(16, 32))).toBe('00112233445566778899AABBCCDDEEFF');
  });

  it('--kind of another kind: KIND_MISMATCH (14), nothing sent', async () => {
    const s = sim('NTAG213');
    const { result, calls } = await run(['write-units', '--simulator', '--kind', 'NTAG215', '--unit', '4=CAFEBABE', '--any-tag'], s);
    expect(result.exitCode).toBe(14);
    expect(calls).toHaveLength(0);
  });

  it('--expect-uid of another tag: 15, nothing sent', async () => {
    const s = sim('NTAG213');
    const { result, calls } = await run(['write-units', '--simulator', '--kind', 'NTAG213', '--unit', '4=CAFEBABE', '--expect-uid', '04AAAAAAAAAAAA'], s);
    expect(result.exitCode).toBe(15);
    expect(calls).toHaveLength(0);
  });
});

describe('write-units: what is never written (I1 / I2)', () => {
  it('the UID pages: FORBIDDEN_UNIT (17), the whole write refused, nothing sent', async () => {
    const s = sim('NTAG213');
    const before = bytesToHex(s.tag!.image);
    const { result, calls } = await run(['write-units', '--simulator', '--kind', 'NTAG213', '--unit', '0=04000000', '--unit', '4=CAFEBABE', '--any-tag'], s);
    expect(result.exitCode).toBe(17);
    expect(result.error?.code).toBe('FORBIDDEN_UNIT');
    expect(result.wrote).toBe('none');
    expect(calls).toHaveLength(0);
    expect(bytesToHex(s.tag!.image)).toBe(before);
  });

  it('MIFARE block 0: FORBIDDEN_UNIT (17) even with every flag', async () => {
    const s = sim('MIFARE_CLASSIC_1K');
    const { result, calls } = await run(
      ['write-units', '--simulator', '--kind', 'MIFARE_CLASSIC_1K', '--start', '0', '--hex', '00'.repeat(16), '--expect-uid', s.tag!.uidHex, '--allow-protected', '--allow-irreversible'],
      s,
      { settings: { advancedMode: true } },
    );
    expect(result.exitCode).toBe(17);
    expect(calls).toHaveLength(0);
  });

  it('a page locked by the static lock bits: LOCKED (19)', async () => {
    const s = sim('NTAG213', (img) => {
      img[2 * 4 + 2] |= 0x10; // L4: page 4 locked
    });
    const { result, calls } = await run(['write-units', '--simulator', '--kind', 'NTAG213', '--unit', '4=CAFEBABE', '--any-tag'], s);
    expect(result.exitCode).toBe(19);
    expect(result.error?.code).toBe('LOCKED');
    expect(calls).toHaveLength(0);
  });

  it('a page that could not be read (password protected): ACCESS_DENIED unreadable (16)', async () => {
    const s = sim('NTAG213', (img) => {
      const p = ntagPages('NTAG213');
      img[p.cfg0 * 4 + 3] = 0x04;
      img[p.cfg1 * 4] |= 0x80;
      img.set(hexToBytes('11223344'), p.pwd * 4);
    });
    const { result, calls } = await run(['write-units', '--simulator', '--kind', 'NTAG213', '--unit', '5=CAFEBABE', '--any-tag'], s);
    expect(result.exitCode).toBe(16);
    expect(result.error).toMatchObject({ code: 'ACCESS_DENIED', reason: 'unreadable' });
    expect(calls).toHaveLength(0);
  });

  // 2026-11-22 review: a page that could not be read is 00 in the image, so writing 00 there
  // made no difference to the plan - exit 0, changed:false, and the tag kept AABBCCDD.
  it('the same value as the 00 of an unread page: still ACCESS_DENIED unreadable (16), --dry-run too, never "no change"', async () => {
    const s = sim('NTAG213', (img) => {
      const p = ntagPages('NTAG213');
      img[p.cfg0 * 4 + 3] = 0x04;
      img[p.cfg1 * 4] |= 0x80;
      img.set(hexToBytes('11223344'), p.pwd * 4);
      img.set(hexToBytes('AABBCCDD'), 10 * 4);
    });
    for (const extra of [[], ['--dry-run']]) {
      const { result, calls } = await run(['write-units', '--simulator', '--kind', 'NTAG213', '--unit', '10=00000000', '--any-tag', ...extra], s);
      expect(result.exitCode, extra.join(' ')).toBe(16);
      expect(result.error).toMatchObject({ code: 'ACCESS_DENIED', reason: 'unreadable', detail: 'units 10' });
      expect(result.wrote).toBe('none');
      expect(calls).toHaveLength(0);
    }
    // An edit over several pages: every unread page is named, the readable one is no excuse.
    const many = await run(['write-units', '--simulator', '--kind', 'NTAG213', '--start', '3', '--hex', 'E1101200' + '00000000'.repeat(2), '--any-tag'], s);
    expect(many.result.error).toMatchObject({ code: 'ACCESS_DENIED', reason: 'unreadable', detail: 'units 4,5' });
    expect(page(s, 10)).toBe('AABBCCDD');
  });
});

describe('write-units: protected units and irreversible changes (design-cli-delta 変更 A)', () => {
  const CFG0 = ntagPages('NTAG213').cfg0; // 41: AUTH0 in byte 3 (protected, can be changed back)

  it('a protected page needs --allow-protected, --expect-uid and advanced mode', async () => {
    const s = sim('NTAG213');
    const uid = s.tag!.uidHex;
    const edit = `${CFG0}=04000030`;
    const noFlag = await run(['write-units', '--simulator', '--kind', 'NTAG213', '--unit', edit, '--expect-uid', uid], s);
    expect(noFlag.result.error).toMatchObject({ code: 'PROTECTED_UNIT', reason: 'needs-allow-protected' });
    expect(noFlag.calls).toHaveLength(0);
    const noAdvanced = await run(['write-units', '--simulator', '--kind', 'NTAG213', '--unit', edit, '--expect-uid', uid, '--allow-protected'], s);
    expect(noAdvanced.result.error).toMatchObject({ code: 'PROTECTED_UNIT', reason: 'needs-advanced-mode' });
    expect(noAdvanced.calls).toHaveLength(0);
    const anyTag = await run(['write-units', '--simulator', '--kind', 'NTAG213', '--unit', edit, '--any-tag', '--allow-protected'], s, { settings: { advancedMode: true } });
    expect(anyTag.result.exitCode).toBe(2);
    expect(anyTag.calls).toHaveLength(0);
    expect(page(s, CFG0)).toBe('040000FF');

    const all = await run(['write-units', '--simulator', '--kind', 'NTAG213', '--unit', edit, '--expect-uid', uid, '--allow-protected'], s, { settings: { advancedMode: true } });
    expect(all.result.ok, JSON.stringify(all.result.error)).toBe(true);
    expect(all.calls[0]?.allowProtected).toBe(true);
    expect(page(s, CFG0)).toBe('04000030');
  });

  it('setting lock bits needs --allow-irreversible as well; --dry-run shows them whatever the flags', async () => {
    const s = sim('NTAG213');
    const uid = s.tag!.uidHex;
    const dyn = ntagPages('NTAG213').dynLock;
    const edit = `${dyn}=010000BD`; // dynamic lock bit 0 (pages 16-17), byte 3 as read
    const dry = await run(['write-units', '--simulator', '--kind', 'NTAG213', '--unit', edit, '--expect-uid', uid, '--dry-run'], s);
    expect(dry.result.ok, JSON.stringify(dry.result.error)).toBe(true);
    expect(dry.result.wrote).toBe('none');
    const res = dry.result.result as { irreversible: { unit: number; code: string }[]; gates: { code: string } | null; dryRun: boolean };
    expect(res.dryRun).toBe(true);
    expect(res.irreversible.map((x) => x.unit)).toContain(dyn);
    expect(res.gates?.code).toBe('PROTECTED_UNIT');
    expect(dry.calls).toHaveLength(0);

    const without = await run(['write-units', '--simulator', '--kind', 'NTAG213', '--unit', edit, '--expect-uid', uid, '--allow-protected'], s, { settings: { advancedMode: true } });
    expect(without.result.error).toMatchObject({ code: 'IRREVERSIBLE', reason: 'needs-allow-irreversible' });
    expect(without.result.exitCode).toBe(17);
    expect(without.calls).toHaveLength(0);
    expect(page(s, dyn).slice(0, 2)).toBe('00');
  });

  it('a new PWD (through --request): written with the flags, its bytes never in the output', async () => {
    const s = sim('NTAG213');
    const uid = s.tag!.uidHex;
    const pwd = ntagPages('NTAG213').pwd;
    const req = { command: 'write-units', simulator: true, kind: 'NTAG213', edits: [{ start: pwd, hex: '5EC12E70' }], expectUid: uid, allowProtected: true };
    const dry = await run(['--request', '-'], s, { stdin: JSON.stringify({ ...req, dryRun: true }), settings: { advancedMode: true } });
    expect(dry.result.ok, JSON.stringify(dry.result.error)).toBe(true);
    expect((dry.result.result as { plan: unknown[] }).plan).toEqual([{ unit: pwd, before: null, after: null, redacted: true }]);
    expect(JSON.stringify(dry.result)).not.toContain('5EC12E70');
    const real = await run(['--request', '-'], s, { stdin: JSON.stringify(req), settings: { advancedMode: true } });
    expect(real.result.ok, JSON.stringify(real.result.error)).toBe(true);
    expect(JSON.stringify(real.result)).not.toContain('5EC12E70');
    expect(page(s, pwd)).toBe('5EC12E70');
  });
});

describe('write-units: what reached the tag (exit codes 20-23)', () => {
  const base = { uid: '', failed: [], verified: null, mismatched: [], aborted: null, notAttempted: [] };

  it('lifted mid-write: WRITE_PARTIAL (20) with written / notAttempted', async () => {
    const s = sim('NTAG213');
    const { result } = await run(['write-units', '--simulator', '--kind', 'NTAG213', '--unit', '4=0102030405060708', '--any-tag'], s, {
      writeTag: async (_o, req) => ({ ...base, uid: req.expectedUid!, written: [4], notAttempted: [5], aborted: 'CARD_REMOVED', verified: false }),
    });
    expect(result.exitCode).toBe(20);
    expect(result.wrote).toBe('partial');
    expect(result.error).toMatchObject({ code: 'WRITE_PARTIAL', cause: 'CARD_REMOVED' });
    expect(result.write).toMatchObject({ planned: [4, 5], written: [4], notAttempted: [5] });
  });

  it('lifted during the read-back: NOT_VERIFIED (22), wrote all', async () => {
    const s = sim('NTAG213');
    const { result } = await run(['write-units', '--simulator', '--kind', 'NTAG213', '--unit', '4=01020304', '--any-tag'], s, {
      writeTag: async (_o, req) => ({ ...base, uid: req.expectedUid!, written: [4], aborted: 'CARD_REMOVED', verified: false }),
    });
    expect(result.exitCode).toBe(22);
    expect(result.wrote).toBe('all');
  });

  it('read back different: VERIFY_FAILED (21)', async () => {
    const s = sim('NTAG213');
    const { result } = await run(['write-units', '--simulator', '--kind', 'NTAG213', '--unit', '4=01020304', '--any-tag'], s, {
      writeTag: async (_o, req) => ({ ...base, uid: req.expectedUid!, written: [4], mismatched: [4], verified: false }),
    });
    expect(result.exitCode).toBe(21);
    expect(result.wrote).toBe('partial');
  });

  it('not an OpError while writing: WRITE_UNKNOWN (23), wrote unknown', async () => {
    const s = sim('NTAG213');
    const { result } = await run(['write-units', '--simulator', '--kind', 'NTAG213', '--unit', '4=01020304', '--any-tag'], s, {
      writeTag: async () => {
        throw new TypeError('boom');
      },
    });
    expect(result.exitCode).toBe(23);
    expect(result.wrote).toBe('unknown');
    expect(result.write).toBeNull();
  });

  it('refused before the first page (OpError): its own code, wrote none', async () => {
    const s = sim('NTAG213');
    const { OpError } = await import('../src/main/errors');
    const { result } = await run(['write-units', '--simulator', '--kind', 'NTAG213', '--unit', '4=01020304', '--any-tag'], s, {
      writeTag: async () => {
        throw new OpError('CARD_REMOVED', 'gone');
      },
    });
    expect(result.exitCode).toBe(12);
    expect(result.wrote).toBe('none');
  });
});
