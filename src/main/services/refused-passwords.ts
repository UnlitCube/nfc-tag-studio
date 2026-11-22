// NTAG passwords a tag refused, kept across processes (design-cli-delta 変更 A):
// an NTAG counts wrong PWD_AUTH attempts (AUTHLIM) and can disable itself, so a
// command called in a loop must not send the same wrong password to the same tag
// again. The app's window uses it too (in addition to the service's in-memory record),
// so the window and the commands share it: the NFC service takes it as
// NfcServiceDeps.refusedPasswords (contract.ts) and looks at it / writes it on every
// PWD_AUTH - the window's own reads and writes (IPC) included, not only the commands'
// (2026-11-22 CLI review; app.ts and cli/context.ts pass the store).
//
// File: userData/refused-passwords.json = { version, key, entries: [{ uidHash, pwHash, at }] }.
// Hashes are HMAC-SHA256 with a random 32-byte key per installation, stored in the
// same file encrypted with safeStorage. Never the UID or the password in plain text (I4).
// Without safeStorage (isEncryptionAvailable() false) the store is not `available`
// and every operation with a password is refused (AUTH_FAILED, reason no-secure-storage).
//
// Implementation (2026-11-22, agent cli-safety). No Electron import: safeStorage is
// passed in (tests use a stand-in).
//  - uidHash = HMAC(key, "nfcts-refused-uid\0" + UID), pwHash = HMAC(key,
//    "nfcts-refused-pw\0" + UID + "\0" + PASSWORD): the password digest is bound to
//    the tag, so the file does not even tell that two tags were tried with the same
//    password. UID and password are normalised first (separators removed, uppercase).
//  - Every call looks at the file again when it changed (mtime / size): another
//    process (the window, or a command) may have written it. add / forget re-read,
//    change and write it atomically (temp file + rename); within one process they run
//    one after another. The reader-owner pipe keeps two processes from writing at once.
//  - The key is made on the first add (no file for someone who never uses a password).
//  - A file that cannot be used (not JSON, unknown version, a key safeStorage cannot
//    decrypt - e.g. copied from another user or PC) makes the store unavailable
//    (problem 'unreadable') and is never overwritten: the operator decides (delete it
//    to start over). Refusing the password is the safe side for AUTHLIM.
//  - At most REFUSED_PASSWORDS_MAX_ENTRIES entries: the oldest go first.
import { createHmac, randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { OpError } from '../errors';

export const REFUSED_PASSWORDS_FILE = 'refused-passwords.json';
/** The file's format version. */
export const REFUSED_PASSWORDS_VERSION = 1;
/** Entries kept at most (oldest dropped first). */
export const REFUSED_PASSWORDS_MAX_ENTRIES = 2000;

/** The part of Electron's safeStorage the store uses. */
export interface SecureStringCodec {
  isEncryptionAvailable(): boolean;
  encryptString(text: string): Buffer;
  decryptString(data: Buffer): string;
}

/** Why a store is not available. */
export type RefusedPasswordStoreProblem =
  /** safeStorage is missing or cannot encrypt (isEncryptionAvailable() false). */
  | 'no-secure-storage'
  /** The file exists but cannot be used (not JSON / unknown version / key not decryptable). Never overwritten. */
  | 'unreadable';

export interface RefusedPasswordStore {
  /** false = safeStorage unavailable: refuse password operations (AUTH_FAILED, no-secure-storage). */
  readonly available: boolean;
  /** Why it is not available (absent / null while available). */
  readonly problem?: RefusedPasswordStoreProblem | null;
  /** This tag (UID, uppercase hex) refused this password (8 hex digits) before. */
  has(uid: string, password: string): boolean;
  /** Record a refusal (persisted before resolving). */
  add(uid: string, password: string): Promise<void>;
  /** Forget every refusal of this tag (another password worked, or --forget-refused-password). */
  forget(uid: string): Promise<void>;
}

export interface RefusedPasswordStoreOptions {
  /** Absolute path of the file (normally join(userData, REFUSED_PASSWORDS_FILE)). */
  filePath: string;
  /** Electron's safeStorage (after app ready), or a stand-in in tests. null = unavailable. */
  secure: SecureStringCodec | null;
  /** Clock (epoch ms) for `at`. Default Date.now. */
  now?: () => number;
  /** Entries kept at most (tests). Default REFUSED_PASSWORDS_MAX_ENTRIES. */
  maxEntries?: number;
}

interface Entry {
  uidHash: string;
  pwHash: string;
  at: number;
}

interface FileShape {
  version: number;
  /** base64 of safeStorage.encryptString(hex of the 32-byte HMAC key). */
  key: string;
  entries: Entry[];
}

const HASH_RE = /^[0-9a-f]{64}$/;

/** UID: separators removed, uppercase hex. Throws (no value in the message) when it is not hex. */
function normUid(uid: string): string {
  const s = uid.replace(/[\s:-]/g, '').toUpperCase();
  if (!/^[0-9A-F]+$/.test(s)) throw new OpError('INVALID_INPUT', 'the UID is not hex');
  return s;
}

/** NTAG password: separators removed, uppercase, exactly 8 hex digits; null otherwise. */
function normPassword(password: string): string | null {
  const s = password.replace(/[\s:-]/g, '').toUpperCase();
  return /^[0-9A-F]{8}$/.test(s) ? s : null;
}

function errno(e: unknown): string | undefined {
  return (e as NodeJS.ErrnoException | null)?.code;
}

/**
 * Open the store (reads the file once; nothing is created until the first add).
 * Pass safeStorage only after app ready: before it isEncryptionAvailable() is false.
 */
export async function createRefusedPasswordStore(opts: RefusedPasswordStoreOptions): Promise<RefusedPasswordStore> {
  const { filePath, secure } = opts;
  const now = opts.now ?? Date.now;
  const maxEntries = Math.max(1, opts.maxEntries ?? REFUSED_PASSWORDS_MAX_ENTRIES);

  let problem: RefusedPasswordStoreProblem | null = null;
  let key: Buffer | null = null;
  /** The encrypted form of `key` as it stands in the file (written back unchanged). */
  let keyField: string | null = null;
  let entries: Entry[] = [];
  /** mtime + size of the file as last read or written; null = no file. */
  let seen: string | null = null;

  const secureOk = (): boolean => {
    try {
      return secure !== null && secure.isEncryptionAvailable();
    } catch {
      return false;
    }
  };

  if (!secureOk()) problem = 'no-secure-storage';

  function signature(): string | null {
    try {
      const st = statSync(filePath);
      return `${st.mtimeMs}:${st.size}`;
    } catch (e) {
      if (errno(e) === 'ENOENT') return null;
      throw e;
    }
  }

  /** Read the file into memory (or mark the store unreadable). */
  function load(sig: string | null): void {
    seen = sig;
    if (sig === null) {
      entries = []; // deleted (e.g. by the operator): start over, the key in memory is reused
      return;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(filePath, 'utf8'));
    } catch (e) {
      if (errno(e) === 'ENOENT') {
        seen = null;
        entries = [];
        return;
      }
      problem = 'unreadable';
      return;
    }
    const f = parsed as Partial<FileShape> | null;
    if (!f || typeof f !== 'object' || f.version !== REFUSED_PASSWORDS_VERSION || typeof f.key !== 'string' || !Array.isArray(f.entries)) {
      problem = 'unreadable';
      return;
    }
    if (f.key !== keyField) {
      let hex: string;
      try {
        hex = secure!.decryptString(Buffer.from(f.key, 'base64'));
      } catch {
        problem = 'unreadable';
        return;
      }
      if (!/^[0-9a-f]{64}$/i.test(hex)) {
        problem = 'unreadable';
        return;
      }
      key = Buffer.from(hex, 'hex');
      keyField = f.key;
    }
    entries = f.entries.filter(
      (x): x is Entry =>
        !!x && typeof x === 'object' && HASH_RE.test(String(x.uidHash)) && HASH_RE.test(String(x.pwHash)) && Number.isFinite(x.at),
    );
  }

  /** Look at the file again when another process changed it. */
  function refresh(): void {
    if (problem !== null) return;
    let sig: string | null;
    try {
      sig = signature();
    } catch {
      problem = 'unreadable';
      return;
    }
    if (sig !== seen) load(sig);
  }

  function persist(): void {
    if (!key || !keyField) throw new OpError('INTERNAL', 'refused passwords: no key');
    const body: FileShape = { version: REFUSED_PASSWORDS_VERSION, key: keyField, entries };
    const tmp = `${filePath}.tmp-${process.pid}-${randomBytes(4).toString('hex')}`;
    try {
      mkdirSync(dirname(filePath), { recursive: true });
      writeFileSync(tmp, JSON.stringify(body), 'utf8');
      renameSync(tmp, filePath);
    } catch {
      throw new OpError('FILE_ERROR', `${REFUSED_PASSWORDS_FILE} could not be written`);
    }
    seen = signature();
  }

  function ensureKey(): void {
    if (key && keyField) return;
    const k = randomBytes(32);
    let enc: Buffer;
    try {
      enc = secure!.encryptString(k.toString('hex'));
    } catch {
      problem = 'no-secure-storage';
      throw new OpError('FILE_ERROR', 'refused passwords: safeStorage could not encrypt the key');
    }
    key = k;
    keyField = Buffer.from(enc).toString('base64');
  }

  function hmac(text: string): string {
    return createHmac('sha256', key!).update(text, 'utf8').digest('hex');
  }
  const uidHashOf = (uid: string): string => hmac(`nfcts-refused-uid\u0000${uid}`);
  const pwHashOf = (uid: string, pw: string): string => hmac(`nfcts-refused-pw\u0000${uid}\u0000${pw}`);

  // One change at a time within this process (the window may call it from two places).
  let queue: Promise<unknown> = Promise.resolve();
  function serial<T>(fn: () => T): Promise<T> {
    const run = queue.then(fn, fn);
    queue = run.catch(() => undefined);
    return run;
  }

  refresh(); // the first look at the file (sets `problem` when it cannot be used)

  return {
    get available() {
      return problem === null;
    },
    get problem() {
      return problem;
    },
    has(uid, password) {
      refresh();
      if (problem !== null || !key) return false;
      const pw = normPassword(password);
      if (pw === null) return false;
      let id: string;
      try {
        id = normUid(uid);
      } catch {
        return false;
      }
      const u = uidHashOf(id);
      const p = pwHashOf(id, pw);
      return entries.some((e) => e.uidHash === u && e.pwHash === p);
    },
    add(uid, password) {
      return serial(() => {
        refresh();
        if (problem !== null) return; // nothing can be recorded (the caller refused password use already)
        const pw = normPassword(password);
        if (pw === null) throw new OpError('INVALID_INPUT', 'the NTAG password must be 8 hex digits');
        const id = normUid(uid);
        ensureKey();
        const u = uidHashOf(id);
        const p = pwHashOf(id, pw);
        const at = now();
        entries = [...entries.filter((e) => !(e.uidHash === u && e.pwHash === p)), { uidHash: u, pwHash: p, at }];
        if (entries.length > maxEntries) {
          entries = [...entries].sort((a, b) => a.at - b.at).slice(entries.length - maxEntries);
        }
        persist();
      });
    },
    forget(uid) {
      return serial(() => {
        refresh();
        if (problem !== null || !key) return;
        const u = uidHashOf(normUid(uid));
        const kept = entries.filter((e) => e.uidHash !== u);
        if (kept.length === entries.length) return;
        entries = kept;
        persist();
      });
    },
  };
}
