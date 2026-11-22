// `nfcts read` end to end in this process (argv -> request -> buildLocalContext ->
// executeCliRequest -> renderResult) on the virtual reader: every kind, the MIFARE
// default keys (public standard keys only, I3), --key-id / --key-label, --no-data,
// --sim-state across two "processes", and the NTAG password with the refused-password
// record (AUTHLIM across processes). No Electron, no PC/SC, no hardware.
// Run: node scripts/run-vitest.cjs run tests/cli-read.test.ts
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

vi.mock('electron', () => ({ app: { getPath: () => tmpdir() }, safeStorage: { isEncryptionAvailable: () => false } }));

import { parseArgv } from '../src/main/cli/argv';
import { buildCliRequest } from '../src/main/cli/request';
import { buildLocalContext } from '../src/main/cli/context';
import { executeCliRequest } from '../src/main/cli/execute';
import { renderResult } from '../src/main/cli/output';
import type { CliHistory, CliHistoryEntry, CliKeys } from '../src/main/cli/types';
import type { RefusedPasswordStore } from '../src/main/services/refused-passwords';
import { createSimulatorBackend, parseSimState, serializeSimState } from '../src/main/nfc/simulator';
import type { SimulatorBackend } from '../src/main/nfc/simulator';
import type { CliProgressEvent, CliResult } from '@shared/cli';
import { DEFAULT_SETTINGS } from '@shared/types';
import type { AppSettings, MifareKeyEntry } from '@shared/types';
import { TAG_KINDS, encodeAccessBits, mifareTrailerBlock, ntagPages, specFor } from '@shared/tags';
import type { TagKind } from '@shared/tags';
import { hexToBytes } from '@shared/hex';

let dir = '';
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'nfcts-cli-read-'));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const KEY_ENTRIES: (MifareKeyEntry & { hex: string })[] = [
  { id: 'builtin-default', label: '工場出荷時 (FFFFFFFFFFFF)', masked: 'FF••••••••FF', builtin: true, hex: 'FFFFFFFFFFFF' },
  { id: 'builtin-mad', label: 'NFC Forum MAD 鍵', masked: 'A0••••••••A5', builtin: true, hex: 'A0A1A2A3A4A5' },
  { id: 'builtin-ndef', label: 'NFC Forum NDEF 鍵', masked: 'D3••••••••F7', builtin: true, hex: 'D3F7D3F7D3F7' },
  { id: 'key-shop', label: 'shop', masked: '5A••••••••5F', builtin: false, hex: '5A5B5C5D5E5F' },
];
const KEYS: CliKeys = {
  list: () => KEY_ENTRIES.map(({ hex: _h, ...e }) => e),
  resolve: (ids) => ids.flatMap((id) => KEY_ENTRIES.filter((k) => k.id === id).map((k) => ({ id: k.id, label: k.label, key: hexToBytes(k.hex) }))),
};

/** An in-memory refused-password record (the contract of refused-passwords.ts). */
function memoryStore(): RefusedPasswordStore & { adds: number; forgets: number } {
  const m = new Map<string, Set<string>>();
  return {
    available: true,
    adds: 0,
    forgets: 0,
    has: (uid, pw) => m.get(uid.toUpperCase())?.has(pw.toUpperCase()) === true,
    async add(uid, pw) {
      this.adds++;
      const s = m.get(uid.toUpperCase()) ?? new Set<string>();
      s.add(pw.toUpperCase());
      m.set(uid.toUpperCase(), s);
    },
    async forget(uid) {
      this.forgets++;
      m.delete(uid.toUpperCase());
    },
  };
}

function memoryHistory(): CliHistory & { entries: CliHistoryEntry[] } {
  const entries: CliHistoryEntry[] = [];
  return { entries, append: async (e) => void entries.push(e) };
}

interface RunOpts {
  stdin?: string;
  settings?: Partial<AppSettings>;
  store?: RefusedPasswordStore;
  history?: CliHistory;
  simulator?: SimulatorBackend;
}

async function run(args: string[], o: RunOpts = {}): Promise<{ result: CliResult; progress: CliProgressEvent[] }> {
  const parsed = parseArgv(['NFC Tag Studio.exe', '--cli', '--', ...args], { isPackaged: true, defaultApp: false });
  const meta = { command: null, app: '0.0.0-test', lang: 'ja' as const, via: 'local' as const, elapsedMs: 0 };
  if (!parsed.ok) return { result: renderResult(parsed.outcome, meta), progress: [] };
  const built = buildCliRequest(parsed.args, { readStdin: () => o.stdin ?? '', readFile: (p) => readFileSync(p), cwd: dir });
  if (!built.ok) return { result: renderResult(built.outcome, meta), progress: [] };
  const progress: CliProgressEvent[] = [];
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
    progress: (e) => progress.push(e),
    log: () => undefined,
    testing: {
      settings: { ...DEFAULT_SETTINGS, ...o.settings },
      keys: KEYS,
      refusedPasswords: o.store ?? memoryStore(),
      history: o.history ?? memoryHistory(),
      ...(o.simulator ? { simulator: o.simulator } : {}),
    },
  });
  try {
    const outcome = await executeCliRequest(built.request, ctx);
    return { result: renderResult(outcome, { ...meta, command: built.request.command, lang: ctx.lang }), progress };
  } finally {
    await ctx.dispose();
  }
}

/** Count the PWD_AUTH frames (ACR122 framing D4 42 1B ...) the virtual reader receives. */
function countPwdAuth(sim: SimulatorBackend): { count: number } {
  const counter = { count: 0 };
  const connect = sim.connect.bind(sim);
  sim.connect = async (name, opts) => {
    const c = await connect(name, opts);
    const transmit = c.transmit.bind(c);
    c.transmit = async (apdu) => {
      if (Buffer.from(apdu).toString('hex').toUpperCase().includes('D4421B')) counter.count++;
      return transmit(apdu);
    };
    return c;
  };
  return counter;
}

/** A virtual tag of `kind`, edited by `edit` (its image), not yet on the reader. */
function simWith(kind: TagKind, edit: (img: Uint8Array) => void): SimulatorBackend {
  const sim = createSimulatorBackend();
  sim.setEnabled(true, kind);
  edit(sim.tag!.image);
  sim.setEnabled(false);
  return sim;
}

type ReadRes = { image: { kind: string; unitSize: number; unitCount: number; data?: string; unitStatus: string[]; redacted: number[] }; ndef: { state: string; records?: unknown[] } };

describe('read on the virtual reader', () => {
  it.each(TAG_KINDS)('%s: the whole image, the tag and the reader', async (kind) => {
    const { result, progress } = await run(['read', '--simulator', kind]);
    expect(result.ok, JSON.stringify(result.error)).toBe(true);
    expect(result.exitCode).toBe(0);
    const spec = specFor(kind);
    const r = result.result as ReadRes;
    expect(r.image).toMatchObject({ kind, unitSize: spec.unitSize, unitCount: spec.unitCount });
    expect(r.image.data).toHaveLength(spec.unitSize * spec.unitCount * 2);
    expect(result.tag).toMatchObject({ kind, uidStable: true });
    expect(result.tag?.uid).toMatch(/^[0-9A-F]+$/);
    expect(result.reader).toMatchObject({ name: 'NFC Tag Studio Virtual NFC Reader', virtual: true });
    expect(progress.map((p) => p.type)).toEqual(['waiting', 'tag', 'done']);
  });

  it('--no-data leaves the bytes out', async () => {
    const { result } = await run(['read', '--simulator', '--no-data']);
    const r = result.result as ReadRes;
    expect(result.ok).toBe(true);
    expect('data' in r.image).toBe(false);
    expect(r.image.unitStatus.length).toBe(specFor('NTAG215').unitCount);
  });

  it('MIFARE: only the public standard keys by default; an operator key only when named (I3)', async () => {
    // Sector 1 closed with an operator key.
    const make = () =>
      simWith('MIFARE_CLASSIC_1K', (img) => {
        const t = mifareTrailerBlock(1) * 16;
        // Key A and key B = the operator's key; trailer access 011 (key B is a key, never readable).
        img.set(hexToBytes('5A5B5C5D5E5F'), t);
        img.set(encodeAccessBits({ c: [[0, 0, 0], [0, 0, 0], [0, 0, 0], [0, 1, 1]], gpb: 0x69 }), t + 6);
        img.set(hexToBytes('5A5B5C5D5E5F'), t + 10);
      });
    const plain = await run(['read', '--simulator'], { simulator: make() });
    expect(plain.result.ok).toBe(true);
    const st = (plain.result.result as ReadRes).image.unitStatus;
    expect(st.slice(4, 8)).toEqual(['denied', 'denied', 'denied', 'denied']);
    expect(st.slice(0, 4).every((s) => s === 'ok')).toBe(true);
    expect(plain.result.warnings.map((w) => w.code)).toContain('UNITS_DENIED');

    const byId = await run(['read', '--simulator', '--key-id', 'key-shop'], { simulator: make() });
    expect((byId.result.result as ReadRes).image.unitStatus.slice(4, 8)).toEqual(['ok', 'ok', 'ok', 'ok']);
    const byLabel = await run(['read', '--simulator', '--key-label', 'shop'], { simulator: make() });
    expect((byLabel.result.result as ReadRes).image.unitStatus.slice(4, 8)).toEqual(['ok', 'ok', 'ok', 'ok']);
    // Key A never appears in the output (I4).
    const data = (byLabel.result.result as ReadRes).image.data!;
    expect(data.slice(mifareTrailerBlock(1) * 32, mifareTrailerBlock(1) * 32 + 12)).toBe('000000000000');
    expect(JSON.stringify(byLabel.result)).not.toContain('5A5B5C5D5E5F');
  });

  it('a key that is not in the list / a raw key in --key-id: USAGE, the raw key never echoed', async () => {
    const unknown = await run(['read', '--simulator', '--key-id', 'nope']);
    expect(unknown.result.error).toMatchObject({ code: 'USAGE', reason: 'unknown-key' });
    const raw = await run(['read', '--simulator', '--key-id', 'A1B2C3D4E5F6']);
    expect(raw.result.error).toMatchObject({ code: 'USAGE', reason: 'secret-in-argv' });
    expect(JSON.stringify(raw.result)).not.toContain('A1B2C3D4E5F6');
    const missing = await run(['read', '--simulator', '--key-label', 'other shop']);
    expect(missing.result.error).toMatchObject({ code: 'USAGE', reason: 'key-label-missing' });
  });

  it('--expect-uid of another tag: UID_MISMATCH (15)', async () => {
    const { result } = await run(['read', '--simulator', '--expect-uid', '04AAAAAAAAAAAA']);
    expect(result.exitCode).toBe(15);
    expect(result.error?.code).toBe('UID_MISMATCH');
  });

  it('--sim-state: the virtual tag outlives the process (write, then read in another call)', async () => {
    const state = join(dir, 'tag.json');
    const w = await run(['write-ndef', '--simulator', 'NTAG213', '--sim-state', state, '--url', 'https://example.com/m/1001']);
    expect(w.result.ok, JSON.stringify(w.result.error)).toBe(true);
    const saved = parseSimState(readFileSync(state, 'utf8'));
    expect(saved.ok && saved.state.kind).toBe('NTAG213');
    const r = await run(['read', '--simulator', '--sim-state', state]);
    expect(r.result.ok).toBe(true);
    expect(r.result.tag?.uid).toBe(w.result.tag?.uid);
    expect((r.result.result as ReadRes).ndef).toEqual({ state: 'records', records: [{ kind: 'uri', uri: 'https://example.com/m/1001' }] });
  });

  it('--sim-state of another kind than --simulator <kind>, or not valid: refused before anything runs', async () => {
    const state = join(dir, 'tag.json');
    const sim = createSimulatorBackend();
    sim.setEnabled(true, 'NTAG215');
    writeFileSync(state, serializeSimState(sim.exportTag()!));
    await expect(run(['read', '--simulator', 'NTAG213', '--sim-state', state])).rejects.toMatchObject({ code: 'INVALID_INPUT' });
    writeFileSync(state, '{"format":"x"}');
    await expect(run(['read', '--simulator', '--sim-state', state])).rejects.toMatchObject({ code: 'FILE_ERROR' });
  });
});

describe('the NTAG password (secrets.ntagPassword) and the refused-password record', () => {
  const PWD = '11223344';
  /** NTAG213 with AUTH0 = 4 and PROT = 1 (pages 4+ need the password to be read), PWD 11223344. */
  const protectedTag = (): SimulatorBackend =>
    simWith('NTAG213', (img) => {
      const p = ntagPages('NTAG213');
      img[p.cfg0 * 4 + 3] = 0x04;
      img[p.cfg1 * 4] |= 0x80;
      img.set(hexToBytes(PWD), p.pwd * 4);
    });
  const req = (pw: string, extra: Record<string, unknown> = {}) => JSON.stringify({ command: 'read', simulator: true, secrets: { ntagPassword: pw }, ...extra });

  it('without the password the protected pages are denied (0, a warning)', async () => {
    const { result } = await run(['read', '--simulator'], { simulator: protectedTag() });
    expect(result.ok).toBe(true);
    expect((result.result as ReadRes).image.unitStatus[4]).toBe('denied');
  });

  it('the right password opens them and forgets the tag\'s records; the password never appears in the result', async () => {
    const store = memoryStore();
    const sim = protectedTag();
    await store.add(sim.tag!.uidHex, '55555555'); // refused before; forgotten once a password works
    const { result } = await run(['--request', '-'], { stdin: req(PWD), simulator: sim, store });
    expect(result.ok, JSON.stringify(result.error)).toBe(true);
    expect((result.result as ReadRes).image.unitStatus.every((s) => s === 'ok')).toBe(true);
    // The service (deps.refusedPasswords, wired by the context) and the command both forget the tag.
    expect(store.forgets).toBeGreaterThanOrEqual(1);
    expect(store.adds).toBe(1);
    expect(store.has(sim.tag!.uidHex, '55555555')).toBe(false);
    expect(store.has(sim.tag!.uidHex, PWD)).toBe(false);
    expect(JSON.stringify(result)).not.toContain(PWD);
  });

  it('a wrong password is recorded, and the next call (another process) does not send it again', async () => {
    const store = memoryStore();
    const sim = protectedTag();
    const sent = countPwdAuth(sim);
    const first = await run(['--request', '-'], { stdin: req('99999999'), simulator: sim, store });
    expect(first.result.ok).toBe(true);
    expect((first.result.result as ReadRes).image.unitStatus[4]).toBe('denied');
    expect(store.has(sim.tag!.uidHex, '99999999')).toBe(true);
    expect(sent.count).toBe(1);

    const again = await run(['--request', '-'], { stdin: req('99999999'), simulator: sim, store });
    expect(again.result.error).toMatchObject({ code: 'AUTH_FAILED', reason: 'refused-before' });
    expect(again.result.exitCode).toBe(16);
    expect(sent.count).toBe(1); // not sent

    const forced = await run(['--request', '-'], { stdin: req('99999999', { forgetRefusedPassword: true }), simulator: sim, store });
    expect(forced.result.ok).toBe(true);
    expect(sent.count).toBe(2); // sent once more, only because asked
  });

  // The review's AUTHLIM case: with write protection only (PROT = 0) every page reads with or
  // without the password, so the pages cannot tell a wrong password; the tag's own answer
  // (TagImage.ntag.auth) does, and the record keeps it across processes.
  it('write protection only (PROT = 0): a wrong password is still recorded (the answer of the tag) and not sent again', async () => {
    const store = memoryStore();
    const sim = simWith('NTAG213', (img) => {
      const p = ntagPages('NTAG213');
      img[p.cfg0 * 4 + 3] = 0x04;
      img.set(hexToBytes(PWD), p.pwd * 4);
    });
    const sent = countPwdAuth(sim);
    const first = await run(['--request', '-'], { stdin: req('99999999'), simulator: sim, store });
    expect(first.result.ok, JSON.stringify(first.result.error)).toBe(true);
    expect((first.result.result as ReadRes).image.unitStatus.every((s) => s === 'ok')).toBe(true);
    expect(sent.count).toBe(1);
    expect(store.has(sim.tag!.uidHex, '99999999')).toBe(true);
    const again = await run(['--request', '-'], { stdin: req('99999999'), simulator: sim, store });
    expect(again.result.error).toMatchObject({ code: 'AUTH_FAILED', reason: 'refused-before' });
    expect(sent.count).toBe(1);
  });

  // contract.ts NfcServiceDeps.refusedPasswords: the command's NFC service looks at the same
  // record right before its PWD_AUTH (a refusal recorded by another process meanwhile is
  // honoured too), and records the answers it gets itself (also when a write is refused
  // before its first page and the command has no result to read the answer from).
  it("the command's NFC service is given the same record (it asks it too before sending)", async () => {
    const base = memoryStore();
    let asked = 0;
    const store: RefusedPasswordStore = { ...base, has: (uid, pw) => (asked++, base.has(uid, pw)), add: (u, p) => base.add(u, p), forget: (u) => base.forget(u) };
    const sim = protectedTag();
    const sent = countPwdAuth(sim);
    const { result } = await run(['--request', '-'], { stdin: req(PWD), simulator: sim, store });
    expect(result.ok, JSON.stringify(result.error)).toBe(true);
    expect(sent.count).toBe(1);
    expect(asked).toBeGreaterThanOrEqual(2); // the command's check, then the service's before PWD_AUTH
  });

  it('without a usable record (no safeStorage) nothing is sent: AUTH_FAILED no-secure-storage', async () => {
    const sim = protectedTag();
    const sent = countPwdAuth(sim);
    const store: RefusedPasswordStore = { available: false, has: () => false, add: async () => undefined, forget: async () => undefined };
    const { result } = await run(['--request', '-'], { stdin: req(PWD), simulator: sim, store });
    expect(result.error).toMatchObject({ code: 'AUTH_FAILED', reason: 'no-secure-storage' });
    expect(sent.count).toBe(0);
  });

  it('a password for a tag that is not an NTAG is not used (a warning)', async () => {
    const { result } = await run(['--request', '-'], { stdin: JSON.stringify({ command: 'read', simulator: 'MIFARE_CLASSIC_1K', secrets: { ntagPassword: PWD } }) });
    expect(result.ok).toBe(true);
    expect(result.warnings.map((w) => w.code)).toContain('PASSWORD_IGNORED');
  });
});

describe('--simulator and the reader saved in the settings', () => {
  // 2026-11-22 review: a real reader saved in the settings (SettingsView) was waited for
  // among the virtual reader only - NO_READER selected-missing for every --simulator call.
  it('--simulator never looks for settings.preferredReader: the virtual reader is used', async () => {
    const { result } = await run(['read', '--simulator'], { settings: { preferredReader: 'SONY FeliCa Port/PaSoRi 4.0 0' } });
    expect(result.ok, JSON.stringify(result.error)).toBe(true);
    expect(result.reader).toMatchObject({ name: 'NFC Tag Studio Virtual NFC Reader', virtual: true });
  });
});

describe('history', () => {
  it('one line per tag command, unit numbers only (never bytes)', async () => {
    const history = memoryHistory();
    await run(['read', '--simulator'], { history });
    await run(['help'], { history });
    expect(history.entries).toHaveLength(1);
    expect(history.entries[0]).toMatchObject({ command: 'read', via: 'local', ok: true, code: null, wrote: null, kind: 'NTAG215', readerName: 'NFC Tag Studio Virtual NFC Reader' });
  });
});

describe('waiting for the tag (tagWait)', () => {
  it('--new-tag: the tag already there is never used; after it is lifted, the next one is', async () => {
    const s = createSimulatorBackend();
    s.setEnabled(true, 'NTAG213');
    const firstUid = s.tag!.uidHex;
    s.setEnabled(false);
    setTimeout(() => s.tap(false), 300);
    setTimeout(() => s.newTag('NTAG215'), 1000);
    const { result, progress } = await run(['read', '--simulator', '--new-tag', '--wait', '5'], { simulator: s });
    expect(result.ok, JSON.stringify(result.error)).toBe(true);
    expect(result.tag?.kind).toBe('NTAG215');
    expect(result.tag?.uid).not.toBe(firstUid);
    expect(progress.map((p) => p.type)).toEqual(['remove-tag', 'waiting', 'tag', 'done']);
  });

  it('--wait N with no tag: NO_CARD (11) after about N seconds', async () => {
    const s = createSimulatorBackend();
    s.setEnabled(true, 'NTAG213');
    s.setEnabled(false);
    const t0 = Date.now();
    setTimeout(() => s.tap(false), 50);
    const { result } = await run(['read', '--simulator', '--new-tag', '--wait', '1'], { simulator: s });
    expect(result.exitCode).toBe(11);
    const took = Date.now() - t0;
    expect(took).toBeGreaterThanOrEqual(900);
    expect(took).toBeLessThan(3000);
  });

  it('--wait 0 with the tag lifted: NO_CARD (11) at once', async () => {
    const s = createSimulatorBackend();
    s.setEnabled(true, 'NTAG213');
    s.setEnabled(false);
    // Lift it before the command looks (the context puts it on the reader first).
    const orig = s.tap.bind(s);
    s.tap = (present: boolean) => orig(present && false);
    const t0 = Date.now();
    const { result } = await run(['read', '--simulator'], { simulator: s });
    expect(result.exitCode).toBe(11);
    expect(Date.now() - t0).toBeLessThan(1500);
  });
});
