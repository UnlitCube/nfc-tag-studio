// AUTHLIM across `nfcts` processes for an NTAG whose pages do not show the password's
// answer (2026-11-22 CLI review, safety): write protection only (PROT = 0) or AUTH0 = FF.
// Every page reads with or without the password, so the old guess from the pages
// (protect.ts passwordAnswerOfRead) said 'unknown', nothing was recorded, and each call
// of the command - each a new process with an empty in-memory record - sent the same
// wrong PWD_AUTH again (AUTHLIM = 1: the second call locks the tag's protection for
// good). The NFC service now reports the tag's answer (TagImage.ntag.auth /
// WriteResult.ntagAuth) and the command records it; the service also records it on the
// file itself (NfcServiceDeps.refusedPasswords, which cli/context.ts passes). Either
// layer alone keeps these tests green; removing both (the state the review found) fails
// them (checked 2026-11-22). Each layer has its own guard: tests/nfc-service.test.ts
// ("CLI review") and tests/cli-protect.test.ts ("the service's answer ... wins").
// The whole command path on the virtual reader (ACR122-like: raw PWD_AUTH frames are
// counted). A new context per call = a new process. No hardware.
// Run: node scripts/run-vitest.cjs run tests/cli-authlim.test.ts
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

vi.mock('electron', () => ({ app: { getPath: () => tmpdir() }, safeStorage: { isEncryptionAvailable: () => false } }));

import { parseArgv } from '../src/main/cli/argv';
import { buildCliRequest } from '../src/main/cli/request';
import { buildLocalContext } from '../src/main/cli/context';
import { executeCliRequest } from '../src/main/cli/execute';
import { renderResult } from '../src/main/cli/output';
import { createRefusedPasswordStore, type RefusedPasswordStore } from '../src/main/services/refused-passwords';
import { createSimulatorBackend, type SimulatorBackend } from '../src/main/nfc/simulator';
import { DEFAULT_SETTINGS } from '@shared/types';
import { ntagPages, type TagKind } from '@shared/tags';
import { hexToBytes } from '@shared/hex';

/** Stand-in safeStorage (reversible, never the plain text). */
const secure = {
  isEncryptionAvailable: () => true,
  encryptString: (t: string) => Buffer.from(`E:${Buffer.from(t).toString('base64').split('').reverse().join('')}`),
  decryptString: (b: Buffer) => Buffer.from(b.toString().slice(2).split('').reverse().join(''), 'base64').toString(),
};

let dir = '';
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'nfcts-authlim-'));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

/** The store a new process opens (the same file each time). */
const storeOf = (): Promise<RefusedPasswordStore> => createRefusedPasswordStore({ filePath: join(dir, 'refused-passwords.json'), secure });

async function run(request: Record<string, unknown>, simulator: SimulatorBackend) {
  const stdin = JSON.stringify(request);
  const parsed = parseArgv(['NFC Tag Studio.exe', '--cli', '--', '--request', '-'], { isPackaged: true, defaultApp: false });
  if (!parsed.ok) throw new Error('argv');
  const built = buildCliRequest(parsed.args, { readStdin: () => stdin, readFile: () => new Uint8Array(), cwd: dir });
  if (!built.ok) throw new Error(JSON.stringify(built.outcome));
  const ctx = await buildLocalContext({
    request: built.request,
    io: { writeStdout: async () => undefined, writeStderr: () => undefined, readStdin: () => '' },
    userDataDir: dir,
    userDataIsDefault: false,
    owner: null,
    signal: new AbortController().signal,
    app: { version: '0.0.0-test', isPackaged: false },
    pcsc: false,
    secure,
    progress: () => undefined,
    log: () => undefined,
    testing: {
      settings: { ...DEFAULT_SETTINGS },
      keys: { list: () => [], resolve: () => [] },
      refusedPasswords: await storeOf(),
      history: { append: async () => undefined },
      simulator,
    },
  });
  try {
    const outcome = await executeCliRequest(built.request, ctx);
    return renderResult(outcome, { command: built.request.command, app: 't', lang: 'ja', via: 'local', elapsedMs: 0 });
  } finally {
    await ctx.dispose();
  }
}

/** Counts the raw PWD_AUTH frames (0x1B) the virtual ACR122 receives. */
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

function simWith(kind: TagKind, edit: (img: Uint8Array) => void): SimulatorBackend {
  const sim = createSimulatorBackend();
  sim.setEnabled(true, kind);
  edit(sim.tag!.image);
  sim.setEnabled(false);
  return sim;
}

const PWD = '11223344';
const WRONG = '99999999';
const p = ntagPages('NTAG213');

const TAGS: [string, () => SimulatorBackend][] = [
  [
    'write protection only (AUTH0 = 4, PROT = 0, AUTHLIM = 1)',
    () =>
      simWith('NTAG213', (img) => {
        img[p.cfg0 * 4 + 3] = 0x04;
        img[p.cfg1 * 4] = (img[p.cfg1 * 4] & 0x7f) | 0x01;
        img.set(hexToBytes(PWD), p.pwd * 4);
      }),
  ],
  [
    'no protection (AUTH0 = FF)',
    () =>
      simWith('NTAG213', (img) => {
        img.set(hexToBytes(PWD), p.pwd * 4);
      }),
  ],
];

describe('AUTHLIM across processes: a wrong password the pages do not reveal is sent once only', () => {
  for (const [name, make] of TAGS) {
    it(`read x3, ${name}: one PWD_AUTH, then AUTH_FAILED (refused-before) without sending`, async () => {
      const sim = make();
      const sent = countPwdAuth(sim);
      const req = { command: 'read', simulator: true, secrets: { ntagPassword: WRONG } };
      const first = await run(req, sim);
      expect(first.ok).toBe(true);
      const second = await run(req, sim);
      const third = await run(req, sim);
      expect(sent.count).toBe(1);
      for (const r of [second, third]) expect(r.error).toMatchObject({ code: 'AUTH_FAILED', reason: 'refused-before' });
      // the right password is still sent (and forgets the record)
      const right = await run({ ...req, secrets: { ntagPassword: PWD } }, sim);
      expect(right.ok).toBe(true);
      expect(sent.count).toBe(2);
      expect((await run(req, sim)).ok, 'the wrong one may be tried again after the right one was taken').toBe(true);
      expect(sent.count).toBe(3);
    });

    it(`write-ndef x2 with the wrong password, ${name}: one PWD_AUTH`, async () => {
      const sim = make();
      const sent = countPwdAuth(sim);
      const req = { command: 'write-ndef', simulator: true, url: 'https://example.com/a', secrets: { ntagPassword: WRONG } };
      await run(req, sim);
      const second = await run(req, sim);
      expect(sent.count).toBe(1);
      expect(second.error).toMatchObject({ code: 'AUTH_FAILED', reason: 'refused-before' });
    });
  }
});
