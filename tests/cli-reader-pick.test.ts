// Choosing the reader of a command (src/main/cli/readerPick.ts, design-cli §2.5) and
// I6 from the very first poll: the local NFC service starts on the sentinel reader
// name, so a USB token / YubiKey - even one selected in the settings - and any reader
// the command did not choose get NO connect and NO APDU. A fake PC/SC backend lays out
// the dev PC's devices (FS USB Token 0, Sony PaSoRi, YubiKey; 2026-11-12). No hardware.
// Run: node scripts/run-vitest.cjs run tests/cli-reader-pick.test.ts
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BackendEvent, CardConnection, ReaderBackend } from '../src/main/nfc/backend';
import type { ReaderInfo } from '../src/shared/types';
import type { TagKind } from '../src/shared/tags';
import { OpError } from '../src/main/errors';
import { createSimulatorBackend, type SimulatorBackend } from '../src/main/nfc/simulator';
import { isLikelyContactlessReader, VIRTUAL_READER_NAME } from '../src/shared/reader';
import { bytesToHex, hexToBytes } from '../src/shared/hex';

const hoist = vi.hoisted(() => ({ backend: null as unknown }));
vi.mock('electron', () => ({ app: { getPath: () => tmpdir() }, safeStorage: { isEncryptionAvailable: () => false } }));
vi.mock('../src/main/nfc/pcsc', () => ({
  createPcscBackend: () => {
    if (!hoist.backend) throw new Error('fake PC/SC backend not configured');
    return hoist.backend;
  },
}));

import { parseArgv } from '../src/main/cli/argv';
import { buildCliRequest } from '../src/main/cli/request';
import { buildLocalContext } from '../src/main/cli/context';
import { executeCliRequest } from '../src/main/cli/execute';
import { renderResult } from '../src/main/cli/output';
import { autoPick, matchReader } from '../src/main/cli/readerPick';
import type { LocalCliContext } from '../src/main/cli/types';
import type { CliProgressEvent, CliResult } from '@shared/cli';
import type { ReaderStatus } from '@shared/types';
import type { NfcService } from '../src/main/nfc/contract';
import { buildGuiContext } from '../src/main/cli/context';
import { createNfcService } from '../src/main/nfc/service';
import type { CommandOutcome } from '../src/main/cli/types';
import { DEFAULT_SETTINGS } from '@shared/types';
import type { AppSettings } from '@shared/types';

const TOKEN = 'FS USB Token 0';
const PASORI = 'Sony FeliCa Port/PaSoRi 3.0 0';
const YUBI = 'Yubico YubiKey OTP+FIDO+CCID 0';
const ACR = 'ACS ACR122U PICC Interface 0';
const TOKEN_ATR = hexToBytes('3B9F958131FE9F006646530523002571DF000003900096');
const YUBI_ATR = hexToBytes('3BFD1300008131FE158073C021C057597562694B657940');
/** A My Number Card (measured 2026-11-14 on a PaSoRi). */
const MYNUMBER_ATR = hexToBytes('3B888001000005E0B381A1007F');

interface FakeReader {
  present: boolean;
  atr: Uint8Array | null;
  tag: SimulatorBackend | null;
  respond?: (apdu: Uint8Array) => Uint8Array;
}

class FakePcsc implements ReaderBackend {
  readonly id = 'pcsc' as const;
  listener: ((e: BackendEvent) => void) | null = null;
  readonly order: string[] = [];
  readonly map = new Map<string, FakeReader>();
  readonly apdus: { reader: string; apdu: string }[] = [];
  readonly connects: string[] = [];

  add(name: string, r: Partial<FakeReader> = {}): this {
    this.order.push(name);
    this.map.set(name, { present: false, atr: null, tag: null, ...r });
    return this;
  }
  async start(l: (e: BackendEvent) => void): Promise<void> {
    this.listener = l;
    l({ type: 'service', state: 'ok', message: null });
    l({ type: 'readers', readers: this.readers() });
    for (const name of this.order) {
      const r = this.map.get(name)!;
      if (r.present) l({ type: 'card-inserted', reader: name, atr: r.atr ?? new Uint8Array(0) });
    }
  }
  async stop(): Promise<void> {
    this.listener = null;
  }
  async refresh(): Promise<void> {}
  readers(): ReaderInfo[] {
    return this.order.map((name) => {
      const r = this.map.get(name)!;
      const atr = r.present ? r.atr : null;
      return { name, likelyContactless: isLikelyContactlessReader(name, atr), cardPresent: r.present, inUse: false, atr: atr ? bytesToHex(atr) : null, virtual: false };
    });
  }
  async connect(name: string): Promise<CardConnection> {
    this.connects.push(name);
    const r = this.map.get(name);
    if (!r) throw new OpError('NO_READER');
    if (!r.present) throw new OpError('NO_CARD');
    const inner = r.tag ? await r.tag.connect(VIRTUAL_READER_NAME) : null;
    const apdus = this.apdus;
    return {
      readerName: name,
      atr: r.atr ?? new Uint8Array(0),
      async transmit(apdu: Uint8Array): Promise<Uint8Array> {
        apdus.push({ reader: name, apdu: bytesToHex(apdu) });
        if (r.respond) return r.respond(apdu);
        if (!inner) return Uint8Array.from([0x6a, 0x81]);
        return inner.transmit(apdu);
      },
      async disconnect(): Promise<void> {
        await inner?.disconnect();
      },
    };
  }
  /** A simulator tag of `kind` on `reader` before the start (or placed now). */
  async place(reader: string, kind: TagKind): Promise<this> {
    const sim = createSimulatorBackend();
    sim.setEnabled(true, kind);
    sim.present = true;
    const c = await sim.connect(VIRTUAL_READER_NAME);
    const r = this.map.get(reader)!;
    r.tag = sim;
    r.atr = c.atr;
    r.present = true;
    await c.disconnect();
    this.listener?.({ type: 'readers', readers: this.readers() });
    this.listener?.({ type: 'card-inserted', reader, atr: r.atr });
    return this;
  }
  sentTo(reader: string): string[] {
    return this.apdus.filter((a) => a.reader === reader).map((a) => a.apdu);
  }
  /** The tag leaves the reader. */
  lift(reader: string): this {
    const r = this.map.get(reader)!;
    r.present = false;
    r.tag = null;
    r.respond = undefined;
    r.atr = null;
    this.listener?.({ type: 'readers', readers: this.readers() });
    this.listener?.({ type: 'card-removed', reader });
    return this;
  }
  /**
   * A tag the service cannot identify: an NTAG ATR, its UID, but a CC of 00 00 00 00
   * (cardState 'unsupported', kind null). Every page reads as 00.
   */
  async placeOdd(reader: string): Promise<this> {
    const probe = createSimulatorBackend();
    probe.setEnabled(true, 'NTAG213');
    probe.present = true;
    const c = await probe.connect(VIRTUAL_READER_NAME);
    const atr = c.atr;
    await c.disconnect();
    const r = this.map.get(reader)!;
    r.tag = null;
    r.atr = atr;
    r.present = true;
    r.respond = (apdu) => {
      if (apdu[0] === 0xff && apdu[1] === 0xca) return Uint8Array.from([...hexToBytes(ODD_UID), 0x90, 0x00]);
      if (apdu[0] === 0xff && apdu[1] === 0xb0) return Uint8Array.from([...new Uint8Array(apdu[4] || 256), 0x90, 0x00]);
      return Uint8Array.from([0x6a, 0x81]);
    };
    this.listener?.({ type: 'readers', readers: this.readers() });
    this.listener?.({ type: 'card-inserted', reader, atr });
    return this;
  }
  /** A My Number Card (FF CA answers a random 4-byte UID; anything else 6A 81). */
  placeMyNumber(reader: string): this {
    const r = this.map.get(reader)!;
    r.tag = null;
    r.present = true;
    r.atr = MYNUMBER_ATR;
    r.respond = (apdu) => (apdu[0] === 0xff && apdu[1] === 0xca ? Uint8Array.from([0x12, 0x34, 0x56, 0x78, 0x90, 0x00]) : Uint8Array.from([0x6a, 0x81]));
    this.listener?.({ type: 'readers', readers: this.readers() });
    this.listener?.({ type: 'card-inserted', reader, atr: MYNUMBER_ATR });
    return this;
  }
}

/** The UID of the tag placeOdd lays (fictional). */
const ODD_UID = '04A1B2C3D4E5F6';

function devPc(): FakePcsc {
  return new FakePcsc().add(TOKEN, { present: true, atr: TOKEN_ATR }).add(PASORI).add(YUBI, { present: true, atr: YUBI_ATR });
}

let dir = '';
let contexts: LocalCliContext[] = [];
let windows: NfcService[] = [];
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'nfcts-cli-pick-'));
  contexts = [];
});
afterEach(async () => {
  for (const c of contexts) await c.dispose();
  for (const w of windows) await w.dispose();
  windows = [];
  rmSync(dir, { recursive: true, force: true });
  hoist.backend = null;
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function context(fake: FakePcsc, args: string[], settings: Partial<AppSettings> = {}, progress: (e: CliProgressEvent) => void = () => undefined): Promise<LocalCliContext> {
  hoist.backend = fake;
  const parsed = parseArgv(['NFC Tag Studio.exe', '--cli', '--', ...args], { isPackaged: true, defaultApp: false });
  if (!parsed.ok) throw new Error(JSON.stringify(parsed.outcome));
  const built = buildCliRequest(parsed.args, { readStdin: () => '', readFile: () => new Uint8Array(), cwd: dir });
  if (!built.ok) throw new Error(JSON.stringify(built.outcome));
  const ctx = await buildLocalContext({
    request: built.request,
    io: { writeStdout: async () => undefined, writeStderr: () => undefined, readStdin: () => '' },
    userDataDir: dir,
    userDataIsDefault: false,
    owner: null,
    signal: new AbortController().signal,
    app: { version: '0.0.0-test', isPackaged: false },
    pcsc: true,
    secure: null,
    progress,
    log: () => undefined,
    testing: { settings: { ...DEFAULT_SETTINGS, ...settings }, keys: { list: () => [], resolve: () => [] }, history: { append: async () => undefined } },
  });
  contexts.push(ctx);
  return ctx;
}

async function exec(ctx: LocalCliContext): Promise<CliResult> {
  const outcome = await executeCliRequest(ctx.request, ctx);
  return renderResult(outcome, { command: ctx.request.command, app: '0.0.0-test', lang: 'ja', via: 'local', elapsedMs: 0 });
}

describe('the sentinel: no APDU before the command chose (I6)', () => {
  it('list-readers lists the devices with their ATR and sends nothing to anyone', async () => {
    const fake = devPc();
    const ctx = await context(fake, ['list-readers']);
    await sleep(400); // longer than the identification settle delay
    const r = await exec(ctx);
    expect(r.ok).toBe(true);
    const res = r.result as { readers: { name: string; likelyContactless: boolean; atr: string | null; cardType: { form: string } | null }[]; autoPick: string | null; service: string };
    expect(res.service).toBe('ok');
    expect(res.readers.map((x) => x.name)).toEqual([TOKEN, PASORI, YUBI]);
    expect(res.readers.map((x) => x.likelyContactless)).toEqual([false, true, false]);
    expect(res.readers[0].atr).toBe(bytesToHex(TOKEN_ATR));
    expect(res.autoPick).toBe(PASORI);
    expect(fake.connects).toEqual([]);
    expect(fake.apdus).toEqual([]);
  });

  it('a USB token selected in the settings gets no connect and no APDU, and the command refuses it', async () => {
    const fake = devPc();
    const ctx = await context(fake, ['read'], { preferredReader: TOKEN });
    await sleep(400);
    expect(fake.connects).toEqual([]);
    const r = await exec(ctx);
    expect(r.error).toMatchObject({ code: 'NO_READER', reason: 'not-contactless' });
    expect(r.exitCode).toBe(10);
    await sleep(300);
    expect(fake.connects).toEqual([]);
    expect(fake.apdus).toEqual([]);
  });

  it('naming the token with --reader: refused (10), still no connect', async () => {
    const fake = devPc();
    const r = await exec(await context(fake, ['read', '--reader', 'FS USB Token']));
    expect(r.error).toMatchObject({ code: 'NO_READER', reason: 'not-contactless' });
    expect(fake.connects).toEqual([]);
  });

  it('two NFC readers with tags: only the one named gets APDUs', async () => {
    const fake = new FakePcsc().add(PASORI).add(ACR);
    await fake.place(PASORI, 'NTAG215');
    await fake.place(ACR, 'NTAG213');
    const ctx = await context(fake, ['read', '--reader', 'acr122']);
    await sleep(400);
    expect(fake.apdus).toEqual([]);
    const r = await exec(ctx);
    expect(r.ok, JSON.stringify(r.error)).toBe(true);
    expect(r.tag?.kind).toBe('NTAG213');
    expect(r.reader).toMatchObject({ name: ACR, reason: 'selected' });
    expect(fake.sentTo(PASORI)).toEqual([]);
    expect(fake.sentTo(ACR).length).toBeGreaterThan(0);
  });
});

describe('--reader / settings / auto', () => {
  it('auto picks the NFC reader with a tag; the token and the YubiKey get nothing', async () => {
    const fake = devPc();
    await fake.place(PASORI, 'NTAG213');
    const r = await exec(await context(fake, ['read']));
    expect(r.ok, JSON.stringify(r.error)).toBe(true);
    expect(r.reader).toMatchObject({ name: PASORI, driver: 'storage', reason: 'auto-card' });
    expect(fake.sentTo(TOKEN)).toEqual([]);
    expect(fake.sentTo(YUBI)).toEqual([]);
    expect(fake.connects.every((c) => c === PASORI)).toBe(true);
  });

  it('a partial name matching exactly one reader; none -> reader-not-found; several -> reader-ambiguous', async () => {
    const fake = devPc();
    await fake.place(PASORI, 'NTAG213');
    expect((await exec(await context(fake, ['read', '--reader', 'pasori']))).ok).toBe(true);
    expect((await exec(await context(devPc(), ['read', '--reader', 'nothing-like-it']))).error).toMatchObject({ code: 'NO_READER', reason: 'reader-not-found' });
    expect((await exec(await context(devPc(), ['read', '--reader', ' 0']))).error).toMatchObject({ code: 'NO_READER', reason: 'reader-ambiguous' });
  });

  it('the reader selected in the settings is not connected: selected-missing; --wait waits for it', async () => {
    const r = await exec(await context(devPc(), ['read'], { preferredReader: ACR }));
    expect(r.error).toMatchObject({ code: 'NO_READER', reason: 'selected-missing' });

    const fake = devPc();
    const ctx = await context(fake, ['read', '--wait', '5'], { preferredReader: ACR });
    const pending = exec(ctx);
    await sleep(300);
    fake.add(ACR);
    await fake.place(ACR, 'NTAG213');
    const later = await pending;
    expect(later.ok, JSON.stringify(later.error)).toBe(true);
    expect(later.reader?.name).toBe(ACR);
  });

  it('matchReader / autoPick (pure)', () => {
    const rd = (name: string, o: Partial<ReaderInfo> = {}): ReaderInfo => ({ name, likelyContactless: true, cardPresent: false, inUse: false, atr: null, virtual: false, ...o });
    const list = [rd(TOKEN, { likelyContactless: false, cardPresent: true }), rd(PASORI), rd(ACR, { cardPresent: true })];
    expect(matchReader(list, PASORI)).toMatchObject({ ok: true, reader: { name: PASORI } });
    expect(matchReader(list, 'PASORI')).toMatchObject({ ok: true, reader: { name: PASORI } });
    expect(matchReader(list, 'interface')).toMatchObject({ ok: true, reader: { name: ACR } });
    expect(matchReader(list, 'x')).toMatchObject({ ok: false, reason: 'reader-not-found' });
    expect(autoPick(list)).toMatchObject({ reader: { name: ACR }, reason: 'auto-card' });
    expect(autoPick([rd(TOKEN, { likelyContactless: false, cardPresent: true })])).toBeNull();
  });
});

describe('IC cards', () => {
  it('a My Number Card: UNSUPPORTED_TAG (14), uid null, nothing but FF CA sent', async () => {
    const fake = new FakePcsc().add(PASORI);
    const ctx = await context(fake, ['read']);
    const r = fake.map.get(PASORI)!;
    r.present = true;
    r.atr = MYNUMBER_ATR;
    r.respond = (apdu) => (apdu[0] === 0xff && apdu[1] === 0xca ? Uint8Array.from([0x12, 0x34, 0x56, 0x78, 0x90, 0x00]) : Uint8Array.from([0x6a, 0x81]));
    fake.listener?.({ type: 'readers', readers: fake.readers() });
    fake.listener?.({ type: 'card-inserted', reader: PASORI, atr: MYNUMBER_ATR });
    const res = await exec(ctx);
    expect(res.exitCode).toBe(14);
    expect(res.error).toMatchObject({ code: 'UNSUPPORTED_TAG', reason: 'ic-card' });
    expect(res.tag).toMatchObject({ uid: null, uidStable: false });
    expect(res.tag?.cardType?.product).toBe('mynumber');
    expect(JSON.stringify(res)).not.toContain('12345678');
    expect(fake.sentTo(PASORI).every((a) => a.startsWith('FFCA'))).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// The app's window: its own NFC service (on the fake PC/SC, or the simulator), the
// request run by buildGuiContext + executeCliRequest as gui-server does.
// ---------------------------------------------------------------------------

function reqOf(args: string[]) {
  const p = parseArgv(['x', '--cli', '--', ...args], { isPackaged: true, defaultApp: false });
  if (!p.ok) throw new Error(JSON.stringify(p.outcome));
  const b = buildCliRequest(p.args, { readStdin: () => '', readFile: () => new Uint8Array(), cwd: dir });
  if (!b.ok) throw new Error(JSON.stringify(b.outcome));
  return b.request;
}

/** The first status that `pred` accepts (now or later), within `ms`. */
function until(nfc: NfcService, pred: (s: ReaderStatus) => boolean, ms = 4000): Promise<ReaderStatus> {
  return new Promise((resolve, reject) => {
    const now = nfc.getStatus();
    if (pred(now)) return resolve(now);
    const timer = setTimeout(() => {
      off();
      reject(new Error(`status not reached: ${JSON.stringify({ cardState: nfc.getStatus().cardState, card: nfc.getStatus().card })}`));
    }, ms);
    const off = nfc.onStatus((st) => {
      if (!pred(st)) return;
      clearTimeout(timer);
      off();
      resolve(st);
    });
  });
}

/** Run requests on a window's service, as gui-server does. */
function guiExec(nfc: NfcService) {
  const history: unknown[] = [];
  const services = {
    nfc,
    keys: { list: () => [], resolve: () => [] },
    issueLog: { append: async () => undefined, list: () => [], issuedUids: () => new Set<string>(), clear: async () => undefined },
    settings: { get: () => DEFAULT_SETTINGS },
    issue: null,
    refusedPasswords: { available: false, has: () => false, add: async () => undefined, forget: async () => undefined },
    history: { append: async (e: unknown) => void history.push(e) },
    userDataDir: dir,
    app: { version: '0.0.0-test', isPackaged: false },
    log: () => undefined,
  };
  return {
    nfc,
    history,
    exec: (args: string[], progress: (e: CliProgressEvent) => void = () => undefined): Promise<CommandOutcome> => {
      const ctx = buildGuiContext(services as never, { request: reqOf(args), lang: 'en', signal: new AbortController().signal, progress });
      return executeCliRequest(ctx.request, ctx);
    },
  };
}

/** The window's own service on the fake PC/SC (its auto rule picks the reader; nothing is selected). */
async function windowOn(fake: FakePcsc) {
  hoist.backend = fake;
  const nfc = createNfcService({ resolveKeys: () => [], allKeyIds: () => [], log: () => undefined, isAdvancedMode: () => false }, { pcsc: true });
  windows.push(nfc);
  await until(nfc, (s) => s.service === 'ok');
  return guiExec(nfc);
}

/** Records every setManualKind call (and still makes it). */
function spyManual(nfc: NfcService): (string | null)[] {
  const calls: (string | null)[] = [];
  const orig = nfc.setManualKind.bind(nfc);
  nfc.setManualKind = (k) => {
    calls.push(k);
    return orig(k);
  };
  return calls;
}

describe("in the app's window (buildGuiContext, design-cli-delta 変更 C)", () => {
  it("runs on the window's reader without selecting one; --reader must name the window's reader", async () => {
    const fake = new FakePcsc().add(PASORI);
    const w = await windowOn(fake);
    await fake.place(PASORI, 'NTAG213');
    await until(w.nfc, (s) => s.cardState === 'ready');
    const progress: string[] = [];
    const out = await w.exec(['read'], (e) => progress.push(e.type));
    expect(out.code, JSON.stringify(out)).toBeNull();
    expect(out.reader).toMatchObject({ name: PASORI, virtual: false, reason: 'auto-card' });
    expect(w.nfc.getStatus().selectedReader).toBeNull(); // the window's selection is untouched
    expect(progress).toEqual(['waiting', 'tag', 'done']);
    expect(w.history).toMatchObject([{ command: 'read', via: 'gui', ok: true }]);

    const refused = await w.exec(['read', '--reader', 'acr122']);
    expect(refused).toMatchObject({ code: 'NO_READER', reason: 'reader-not-found' });
  });

  // 2026-11-22 review: with the window's virtual reader on (and a virtual tag), a request
  // without --simulator read / wrote the virtual tag and answered 0; an issue put a virtual
  // UID into the real issue log.
  it("the window's virtual reader: NO_READER (gui-virtual-reader), nothing read or written", async () => {
    const sim = createSimulatorBackend();
    const nfc = createNfcService({ resolveKeys: () => [], allKeyIds: () => [], log: () => undefined, isAdvancedMode: () => false }, { pcsc: false, simulator: sim });
    windows.push(nfc);
    await nfc.setSimulator({ enabled: true, kind: 'NTAG213' });
    await nfc.simulatorTap(true);
    await until(nfc, (s) => s.cardState === 'ready');
    const w = guiExec(nfc);
    const before = bytesToHex(sim.tag!.image);
    const read = await w.exec(['read']);
    expect(read).toMatchObject({ code: 'NO_READER', reason: 'gui-virtual-reader' });
    const write = await w.exec(['write-ndef', '--url', 'https://example.com/real']);
    expect(write).toMatchObject({ code: 'NO_READER', reason: 'gui-virtual-reader', wrote: 'none' });
    expect(bytesToHex(sim.tag!.image)).toBe(before);
  });

  it('--new-tag with an IC card on the reader: the remove-tag progress never shows its UID', async () => {
    const fake = new FakePcsc().add(PASORI);
    const w = await windowOn(fake);
    fake.placeMyNumber(PASORI);
    await until(w.nfc, (s) => s.cardState === 'unsupported' && s.card !== null);
    expect(w.nfc.getStatus().card?.uid).toBe('12345678'); // the window knows it (FF CA) ...
    const events: CliProgressEvent[] = [];
    const out = await w.exec(['read', '--new-tag', '--wait', '1'], (e) => events.push(e));
    expect(out.code).toBe('NO_CARD');
    const remove = events.find((e) => e.type === 'remove-tag');
    expect(remove).toEqual({ type: 'remove-tag', uid: null }); // ... the command never prints it
    expect(JSON.stringify(events)).not.toContain('12345678');
  });
});

describe('read --kind: only a tag that cannot be identified, never left behind (2026-11-22 review)', () => {
  it('locally: the kind is forced on the unidentified tag for this read, then cleared', async () => {
    const fake = new FakePcsc().add(PASORI);
    await fake.placeOdd(PASORI);
    const ctx = await context(fake, ['read', '--kind', 'NTAG213']);
    const r = await exec(ctx);
    expect(r.ok, JSON.stringify(r.error)).toBe(true);
    expect(r.tag).toMatchObject({ uid: ODD_UID, kind: 'NTAG213', kindSource: 'manual' });
    expect((r.result as { image: { kind: string } }).image.kind).toBe('NTAG213');
    const after = await until(ctx.nfc, (s) => s.card !== null && s.card.kindSource !== 'manual' && s.cardState !== 'detecting');
    expect(after.card?.kind ?? null).toBeNull();
  });

  it('a tag whose CC cannot be read (identification ends in an error, UID known): the kind is forced too', async () => {
    const fake = new FakePcsc().add(PASORI);
    await fake.placeOdd(PASORI);
    const r0 = fake.map.get(PASORI)!;
    const odd = r0.respond!;
    // The CC page (3) is refused, as a read-protected NTAG's on a storage reader.
    r0.respond = (apdu) => (apdu[0] === 0xff && apdu[1] === 0xb0 && apdu[3] === 3 ? Uint8Array.from([0x63, 0x00]) : odd(apdu));
    const ctx = await context(fake, ['read', '--kind', 'NTAG213', '--wait', '6']);
    const r = await exec(ctx);
    expect(r.ok, JSON.stringify(r.error)).toBe(true);
    expect(r.tag).toMatchObject({ uid: ODD_UID, kind: 'NTAG213', kindSource: 'manual' });
  });

  it('an identified tag: USAGE kind-identified (2), its kind untouched, setManualKind never called', async () => {
    const fake = new FakePcsc().add(PASORI);
    await fake.place(PASORI, 'NTAG213');
    const ctx = await context(fake, ['read', '--kind', 'NTAG216']);
    const forced = spyManual(ctx.nfc);
    const r = await exec(ctx);
    expect(r.exitCode).toBe(2);
    expect(r.error).toMatchObject({ code: 'USAGE', reason: 'kind-identified' });
    expect(forced).toEqual([]);
    expect(ctx.nfc.getStatus().card).toMatchObject({ kind: 'NTAG213' });
    expect(ctx.nfc.getStatus().card?.kindSource).not.toBe('manual');
  });

  it('an IC card: UNSUPPORTED_TAG ic-card (14), nothing but FF CA, setManualKind never called', async () => {
    const fake = new FakePcsc().add(PASORI);
    fake.placeMyNumber(PASORI);
    const ctx = await context(fake, ['read', '--kind', 'NTAG213', '--wait', '1']);
    const forced = spyManual(ctx.nfc);
    const r = await exec(ctx);
    expect(r.exitCode).toBe(14);
    expect(r.error).toMatchObject({ code: 'UNSUPPORTED_TAG', reason: 'ic-card' });
    expect(forced).toEqual([]);
    expect(JSON.stringify(r)).not.toContain('12345678');
    expect(fake.sentTo(PASORI).every((a) => a.startsWith('FFCA'))).toBe(true);
  });

  it('--new-tag: the kind goes to the NEW tag (the one on the reader at the start is lifted)', async () => {
    const fake = new FakePcsc().add(PASORI);
    await fake.place(PASORI, 'NTAG215');
    const ctx = await context(fake, ['read', '--kind', 'NTAG213', '--new-tag', '--wait', '5']);
    setTimeout(() => fake.lift(PASORI), 300);
    setTimeout(() => void fake.placeOdd(PASORI), 1000);
    const r = await exec(ctx);
    expect(r.ok, JSON.stringify(r.error)).toBe(true);
    expect(r.tag).toMatchObject({ uid: ODD_UID, kind: 'NTAG213', kindSource: 'manual' });
  });

  it('in the window: the forced kind is cleared when the read ends (the window keeps running)', async () => {
    const fake = new FakePcsc().add(PASORI);
    const w = await windowOn(fake);
    await fake.placeOdd(PASORI);
    await until(w.nfc, (s) => s.cardState === 'unsupported');
    const out = await w.exec(['read', '--kind', 'NTAG213']);
    expect(out.code, JSON.stringify(out)).toBeNull();
    expect(out.tag).toMatchObject({ kind: 'NTAG213', kindSource: 'manual' });
    const after = await until(w.nfc, (s) => s.cardState === 'unsupported');
    expect(after.card?.kindSource ?? null).not.toBe('manual');
  });

  it('in the window with no tag: NO_CARD, and the next tag the operator places is identified as itself', async () => {
    const fake = new FakePcsc().add(PASORI);
    const w = await windowOn(fake);
    await until(w.nfc, (s) => s.activeReader === PASORI);
    const out = await w.exec(['read', '--kind', 'NTAG216', '--wait', '0']);
    expect(out.code).toBe('NO_CARD');
    await fake.place(PASORI, 'NTAG213');
    const s = await until(w.nfc, (st) => st.cardState === 'ready');
    expect(s.card).toMatchObject({ kind: 'NTAG213' });
    expect(s.card?.kindSource).not.toBe('manual');
  });

  it('in the window, an identified NTAG213: read --kind NTAG216 is refused, so write-units never treats page 40 (its dynamic lock) as a user page', async () => {
    const fake = new FakePcsc().add(PASORI);
    const w = await windowOn(fake);
    await fake.place(PASORI, 'NTAG213');
    await until(w.nfc, (s) => s.cardState === 'ready');
    const read = await w.exec(['read', '--kind', 'NTAG216']);
    expect(read).toMatchObject({ code: 'USAGE', reason: 'kind-identified' });
    expect(w.nfc.getStatus().card).toMatchObject({ kind: 'NTAG213' });
    const write = await w.exec(['write-units', '--kind', 'NTAG216', '--unit', '40=01000000', '--any-tag']);
    expect(write.code).toBe('KIND_MISMATCH');
    expect(fake.sentTo(PASORI).some((a) => a.startsWith('FFD6'))).toBe(false);
  });
});

describe('a tag whose kind was set by hand: a command never writes to it (2026-11-22 review)', () => {
  it('write-ndef / write-units: KIND_MISMATCH manual-kind (14), nothing written; read still reads it', async () => {
    const fake = new FakePcsc().add(PASORI);
    const w = await windowOn(fake);
    await fake.placeOdd(PASORI);
    await until(w.nfc, (s) => s.cardState === 'unsupported');
    // The operator sets the kind by hand in the window (HomeView's ManualKind).
    await w.nfc.setManualKind('NTAG213');
    await until(w.nfc, (s) => s.cardState === 'ready' && s.card?.kindSource === 'manual');
    const ndef = await w.exec(['write-ndef', '--url', 'https://example.com/m/1001']);
    expect(ndef).toMatchObject({ code: 'KIND_MISMATCH', reason: 'manual-kind', wrote: 'none' });
    const units = await w.exec(['write-units', '--kind', 'NTAG213', '--unit', '4=01020304', '--any-tag']);
    expect(units).toMatchObject({ code: 'KIND_MISMATCH', reason: 'manual-kind', wrote: 'none' });
    expect(fake.sentTo(PASORI).some((a) => a.startsWith('FFD6'))).toBe(false);
    const read = await w.exec(['read']);
    expect(read.code).toBeNull();
    // The operator's own choice stays (the command did not set it, so it does not clear it).
    expect(w.nfc.getStatus().card?.kindSource).toBe('manual');
  });
});

describe('PC/SC only for the commands that use the reader', () => {
  it('list-keys / help / version / check-template / issue --preview never start PC/SC', async () => {
    for (const args of [['list-keys'], ['help'], ['version'], ['check-template', 't.nfcissue'], ['issue', '--template', 't.nfcissue', '--preview']]) {
      const fake = devPc();
      await context(fake, args);
      await sleep(10);
      expect(fake.listener, args.join(' ')).toBeNull();
    }
    const used = devPc();
    await context(used, ['read']);
    await sleep(10);
    expect(used.listener).not.toBeNull();
  });
});
