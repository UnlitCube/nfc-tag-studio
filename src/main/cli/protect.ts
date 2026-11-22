// The gates of a write with protected units / irreversible changes / an NTAG password,
// in one place (design-cli-delta 変更 A). writeUnits / writeNdef / read call it.
// Owner: cli-safety (担当 4). Implementation 2026-11-22.
//
// Protected units (classifyWriteRisk) are written only when ALL of these hold:
//   1. --allow-protected                      (else PROTECTED_UNIT, needs-allow-protected)
//   2. not --any-tag                          (else USAGE, conflict)
//   3. --expect-uid <hex>                     (else PROTECTED_UNIT, needs-expect-uid)
//   4. settings.advancedMode (the window's)   (else PROTECTED_UNIT, needs-advanced-mode)
//   5. irreversible changes: --allow-irreversible (else IRREVERSIBLE, needs-allow-irreversible)
// The first gate missing names the reason; `detail` and result.missing list every one
// missing, so one more try is enough. --expect-uid must match the tag read
// (UID_MISMATCH) for any write. Forbidden / locked units are not judged here: the
// plan refuses them whatever the flags (I1/I2); the command answers FORBIDDEN_UNIT /
// LOCKED for plan.forbiddenUnits before writing anything.
//
// NTAG passwords (secrets.ntagPassword): checkPasswordUse before the first operation
// that sends it, notePasswordResult / noteWritePassword after the tag answered.
// Outcomes and details never carry the password or a key (I4).
import type { CliReason } from '@shared/cli';
import { type TagKind, isNtag, ntagPages, specFor } from '@shared/tags';
import type { LanguageSetting, TagImage, UnitWrite, WriteResult } from '@shared/types';
import { type IrreversibleChange, type WriteRisk, classifyWriteRisk } from '@shared/tag/risk';
import { type WritePlan, planWrites } from '@shared/tag/plan';
import { readNtagConfig } from '@shared/tag/ntag';
import { bytesToHex } from '@shared/hex';
import type { RefusedPasswordStore } from '../services/refused-passwords';
import { normalizeNtagPassword } from './secrets';
import type { CommandOutcome } from './types';

// ---------------------------------------------------------------------------
// Protected units and irreversible changes
// ---------------------------------------------------------------------------

export interface ProtectedWriteInput {
  kind: TagKind;
  /** The image read from the tag right before writing. */
  base: TagImage;
  /** The whole edited image's bytes. */
  edited: Uint8Array;
  /** settings.advancedMode. */
  advancedMode: boolean;
  allowProtected: boolean;
  allowIrreversible: boolean;
  expectUid: string | null;
  anyTag: boolean;
  /** Language of outcome.message. Absent = no message (the renderer uses cliMessage(code)). */
  lang?: LanguageSetting;
}

/** A gate a refused write still lacks (result.missing; public strings). */
export type ProtectGate = 'allow-protected' | 'not-any-tag' | 'expect-uid' | 'advanced-mode' | 'allow-irreversible';

/** CommandOutcome.result of a refusal by checkProtectedWrite. */
export interface ProtectRefusal {
  protectedUnits: number[];
  irreversible: IrreversibleChange[];
  /** Every gate still missing, in the order they are checked. */
  missing: ProtectGate[];
}

export type ProtectedWriteDecision =
  /**
   * allowProtected: what to pass to writeTag (true only when there are protected units and every gate passed).
   * plan: planWrites(kind, base, edited, { includeProtected: true }) - write plan.writes in this order
   * (NTAG: PWD -> PACK -> CFG1 -> CFG0 last) after refusing plan.forbiddenUnits.
   */
  | { ok: true; risk: WriteRisk; allowProtected: boolean; plan: WritePlan }
  /** PROTECTED_UNIT (needs-advanced-mode / needs-allow-protected / needs-expect-uid), IRREVERSIBLE, UID_MISMATCH, or USAGE (--any-tag). */
  | { ok: false; risk: WriteRisk; outcome: CommandOutcome<ProtectRefusal>; plan: WritePlan };

/** ':' / spaces / '-' removed, uppercase (design-cli §2.1). */
function normUid(uid: string): string {
  return uid.replace(/[\s:-]/g, '').toUpperCase();
}

type Lang = LanguageSetting;
type Msg = { ja: string; en: string };

function nounOf(kind: TagKind, lang: Lang): string {
  const page = specFor(kind).unit === 'page';
  return lang === 'ja' ? (page ? 'ページ' : 'ブロック') : page ? 'pages' : 'blocks';
}

const IRREVERSIBLE_WHAT: Record<string, Msg> = {
  LOCK_IRREVERSIBLE: { ja: 'ロックビット', en: 'lock bits' },
  CC_OTP: { ja: 'CC（一度だけ書ける領域）', en: 'the CC (one-time programmable)' },
  CONFIG: { ja: 'CFGLCK（設定ページの恒久ロック）', en: 'CFGLCK (locks the configuration pages for good)' },
  FELICA_MC: { ja: 'MC の保護（読み取り専用化など）', en: 'MC protection (read-only blocks)' },
  TRAILER: { ja: 'アクセス条件を二度と変えられなくする設定', en: 'access conditions that can never be changed again' },
  COUNTER: { ja: 'カウンタ（片方向）の初期値', en: 'the start value of the one-way counter' },
};

function irreversibleList(kind: TagKind, list: IrreversibleChange[], lang: Lang): string {
  const page = specFor(kind).unit === 'page';
  return list
    .map((c) => {
      const what = IRREVERSIBLE_WHAT[c.code] ?? { ja: c.code, en: c.code };
      return lang === 'ja' ? `${page ? 'ページ' : 'ブロック'} ${c.unit} の${what.ja}` : `${what.en} (${page ? 'page' : 'block'} ${c.unit})`;
    })
    .join(lang === 'ja' ? '、' : ', ');
}

/** The sentence of a refusal (ja / en). */
function protectMessage(kind: TagKind, gate: ProtectGate, risk: WriteRisk, lang: Lang): string {
  const noun = nounOf(kind, lang);
  const units = risk.protectedUnits.join(lang === 'ja' ? '、' : ', ');
  switch (gate) {
    case 'allow-protected':
      return lang === 'ja'
        ? `保護された${noun}（${units}）を書き換える内容が含まれるため、何も書いていません。保護された${noun}も書くときは、上級者モードをオンにし、--allow-protected と --expect-uid <UID> を付けてください。`
        : `The write changes protected ${noun} (${units}), so nothing was written. To write them too, turn on advanced mode and add --allow-protected and --expect-uid <UID>.`;
    case 'not-any-tag':
      return lang === 'ja'
        ? `保護された${noun}（${units}）を書くときは、--any-tag は使えません。--expect-uid <UID> で書く相手のタグを指定してください。何も書いていません。`
        : `--any-tag cannot be used to write protected ${noun} (${units}). Name the tag to write with --expect-uid <UID>. Nothing was written.`;
    case 'expect-uid':
      return lang === 'ja'
        ? `保護された${noun}（${units}）を書くときは、--expect-uid <UID> で書く相手のタグを指定してください。何も書いていません。`
        : `To write protected ${noun} (${units}), name the tag to write with --expect-uid <UID>. Nothing was written.`;
    case 'advanced-mode':
      return lang === 'ja'
        ? `保護された${noun}（${units}）は、上級者モードのときだけ書けます。NFC Tag Studio の［設定］で上級者モードをオンにしてから、もう一度実行してください。何も書いていません。`
        : `Protected ${noun} (${units}) can be written only in advanced mode. Turn on advanced mode in Settings of NFC Tag Studio and run it again. Nothing was written.`;
    case 'allow-irreversible':
      return lang === 'ja'
        ? `元に戻せない変更（${irreversibleList(kind, risk.irreversible, lang)}）が含まれるため、何も書いていません。本当に書くときは --allow-irreversible を付けてください。`
        : `The write includes changes that cannot be undone (${irreversibleList(kind, risk.irreversible, lang)}), so nothing was written. To write them anyway, add --allow-irreversible.`;
  }
}

const GATE_CODE: Record<ProtectGate, { code: 'PROTECTED_UNIT' | 'USAGE' | 'IRREVERSIBLE'; reason: CliReason }> = {
  'allow-protected': { code: 'PROTECTED_UNIT', reason: 'needs-allow-protected' },
  'not-any-tag': { code: 'USAGE', reason: 'conflict' },
  'expect-uid': { code: 'PROTECTED_UNIT', reason: 'needs-expect-uid' },
  'advanced-mode': { code: 'PROTECTED_UNIT', reason: 'needs-advanced-mode' },
  'allow-irreversible': { code: 'IRREVERSIBLE', reason: 'needs-allow-irreversible' },
};

const GATE_TEXT: Record<ProtectGate, string> = {
  'allow-protected': '--allow-protected',
  'not-any-tag': 'not --any-tag',
  'expect-uid': '--expect-uid',
  'advanced-mode': 'advanced mode (Settings)',
  'allow-irreversible': '--allow-irreversible',
};

/** Protected units need advanced mode + --allow-protected + --expect-uid; irreversible changes also --allow-irreversible. */
export function checkProtectedWrite(input: ProtectedWriteInput): ProtectedWriteDecision {
  const { kind, base, edited } = input;
  const risk = classifyWriteRisk(kind, base, edited);
  const plan = planWrites(kind, base, edited, { includeProtected: true });

  // --expect-uid names the tag: a different tag is never written (any write).
  if (input.expectUid !== null && normUid(input.expectUid) !== normUid(base.uid)) {
    return {
      ok: false,
      risk,
      plan,
      outcome: {
        code: 'UID_MISMATCH',
        reason: null,
        detail: 'the tag read is not the one --expect-uid names',
        wrote: 'none',
        result: { protectedUnits: risk.protectedUnits, irreversible: risk.irreversible, missing: [] },
      },
    };
  }
  if (risk.protectedUnits.length === 0) return { ok: true, risk, allowProtected: false, plan };

  const missing: ProtectGate[] = [];
  if (!input.allowProtected) missing.push('allow-protected');
  if (input.anyTag) missing.push('not-any-tag');
  if (input.expectUid === null) missing.push('expect-uid');
  if (!input.advancedMode) missing.push('advanced-mode');
  if (risk.irreversible.length > 0 && !input.allowIrreversible) missing.push('allow-irreversible');
  if (missing.length === 0) return { ok: true, risk, allowProtected: true, plan };

  const first = missing[0];
  const irr = risk.irreversible.map((c) => `${c.unit} (${c.code})`).join(', ');
  const detail =
    `protected units ${risk.protectedUnits.join(', ')}` +
    (irr ? `; irreversible ${irr}` : '') +
    `; missing ${missing.map((g) => GATE_TEXT[g]).join(', ')}`;
  return {
    ok: false,
    risk,
    plan,
    outcome: {
      code: GATE_CODE[first].code,
      reason: GATE_CODE[first].reason,
      cause: null,
      detail,
      message: input.lang ? protectMessage(kind, first, risk, input.lang) : null,
      wrote: 'none',
      result: { protectedUnits: risk.protectedUnits, irreversible: risk.irreversible, missing },
    },
  };
}

// ---------------------------------------------------------------------------
// NTAG passwords (AUTHLIM: never send a tag a password it refused before)
// ---------------------------------------------------------------------------

export interface PasswordUse {
  /** UID of the tag the password goes to (known before the password is sent). */
  uid: string;
  /** 8 hex digits. */
  password: string;
  store: RefusedPasswordStore;
  /** Language of outcome.message. Absent = no message (cliMessage(code) is used). */
  lang?: LanguageSetting;
}

const PASSWORD_MESSAGES: Record<'no-secure-storage' | 'unreadable' | 'refused-before', Msg> = {
  'no-secure-storage': {
    ja: '断られたパスワードを、この PC では安全に記録できない（OS の暗号化が使えない）ため、パスワードを使う操作をしませんでした。タグにパスワードは送っていません。',
    en: 'Refused passwords cannot be recorded safely on this PC (OS encryption is not available), so the operation with a password was not done. No password was sent to the tag.',
  },
  unreadable: {
    ja: '断られたパスワードの記録（refused-passwords.json）を使えないため、パスワードを使う操作をしませんでした。タグにパスワードは送っていません。別のユーザーや PC で作られた記録は使えません。記録を消してよいときは、このファイルを削除してから、もう一度実行してください。',
    en: 'The record of refused passwords (refused-passwords.json) cannot be used, so the operation with a password was not done. No password was sent to the tag. A record made by another user or PC cannot be used. If the record may be discarded, delete the file and run it again.',
  },
  'refused-before': {
    ja: 'このタグは前に同じパスワードを断っています。誤ったパスワードを何度も送るとタグがパスワードを受け付けなくなることがあるため、送りませんでした。パスワードを確かめてください。それでも試すときは --forget-refused-password を付けてください。',
    en: 'This tag refused the same password before. Sending a wrong password again and again can make the tag stop accepting passwords, so it was not sent. Check the password. To try it anyway, add --forget-refused-password.',
  },
};

/**
 * Before sending a password: AUTH_FAILED (no-secure-storage) without safeStorage,
 * AUTH_FAILED (refused-before) when this tag refused it before. `forget` first
 * forgets the tag's records (--forget-refused-password).
 * Also USAGE (bad-value) for a password that is not 8 hex digits, INTERNAL without a UID.
 */
export async function checkPasswordUse(use: PasswordUse & { forget: boolean }): Promise<{ ok: true } | { ok: false; outcome: CommandOutcome }> {
  const msg = (k: keyof typeof PASSWORD_MESSAGES): string | null => (use.lang ? PASSWORD_MESSAGES[k][use.lang] : null);
  if (normalizeNtagPassword(use.password) === null) {
    return { ok: false, outcome: { code: 'USAGE', reason: 'bad-value', detail: 'the NTAG password must be 8 hex digits (4 bytes)', wrote: 'none' } };
  }
  if (normUid(use.uid) === '') {
    return { ok: false, outcome: { code: 'INTERNAL', reason: null, detail: 'no UID to check the password against', wrote: 'none' } };
  }
  if (!use.store.available) {
    const unreadable = use.store.problem === 'unreadable';
    return {
      ok: false,
      outcome: {
        code: 'AUTH_FAILED',
        reason: 'no-secure-storage',
        detail: unreadable
          ? 'refused-passwords.json cannot be used (not readable, or its key cannot be decrypted); no password was sent'
          : 'safeStorage is not available; no password was sent',
        message: msg(unreadable ? 'unreadable' : 'no-secure-storage'),
        wrote: 'none',
      },
    };
  }
  if (use.forget) await use.store.forget(use.uid);
  if (use.store.has(use.uid, use.password)) {
    return {
      ok: false,
      outcome: {
        code: 'AUTH_FAILED',
        reason: 'refused-before',
        detail: 'this tag refused the same password before; not sent again (AUTHLIM)',
        message: msg('refused-before'),
        wrote: 'none',
      },
    };
  }
  return { ok: true };
}

/** After the tag answered: refused -> record it; accepted -> forget the tag's records. */
export async function notePasswordResult(use: PasswordUse & { refused: boolean }): Promise<void> {
  if (!use.store.available) return;
  if (use.refused) await use.store.add(use.uid, use.password);
  else await use.store.forget(use.uid);
}

/**
 * What one operation tells about the password it sent: 'refused' (record it),
 * 'accepted' (forget the tag's records), 'unknown' (leave the records as they are).
 * The tag's own answer when the NFC service reports it (TagImage.ntag.auth /
 * WriteResult.ntagAuth, 2026-11-22 CLI review): 'accepted' / 'rejected' as they are,
 * null (no PWD_AUTH was sent) = 'unknown'. Only when the result has no answer at all
 * (a service that does not report it) is it guessed from the pages - and the guess
 * says 'unknown' wherever the pages read / written the same with or without the
 * password (AUTH0 = FF, write protection only), so a wrong password to such a tag
 * was never recorded and was sent again on every call (the review's AUTHLIM case).
 */
export type PasswordAnswer = 'refused' | 'accepted' | 'unknown';

/** The service's answer ('accepted' / 'rejected' / null) as a PasswordAnswer; undefined = none reported. */
function reportedAnswer(auth: 'accepted' | 'rejected' | null | undefined): PasswordAnswer | undefined {
  if (auth === undefined) return undefined;
  return auth === 'accepted' ? 'accepted' : auth === 'rejected' ? 'refused' : 'unknown';
}

/** AUTH0 / PROT of an image, when both config pages were read. */
function protectionOf(img: TagImage): { auth0: number; prot: boolean } | null {
  if (!isNtag(img.kind)) return null;
  const p = ntagPages(img.kind);
  if (img.unitStatus[p.cfg0] !== 'ok' || img.unitStatus[p.cfg1] !== 'ok') return null;
  const cfg = readNtagConfig(img.kind, img.data);
  return { auth0: cfg.auth0, prot: cfg.prot };
}

/**
 * A read sent with secrets.ntagPassword:
 *  - the service reported the tag's answer (img.ntag.auth): that answer
 *    ('rejected' -> refused, 'accepted' -> accepted, null = none sent -> unknown)
 * Only without it (guessed from the pages):
 *  - a page left 'denied' -> refused (the password did not open it; the service may
 *    also have kept it back because this tag refused it in this process)
 *  - read protection on inside the memory (AUTH0 <= PACK, PROT = 1) and every page from
 *    AUTH0 to CFG1 read -> accepted (those pages need the password)
 *  - otherwise unknown (e.g. AUTH0 = FF or write protection only: the pages read anyway)
 */
export function passwordAnswerOfRead(img: TagImage): PasswordAnswer {
  if (!isNtag(img.kind)) return 'unknown';
  const reported = reportedAnswer(img.ntag?.auth);
  if (reported !== undefined) return reported;
  if (img.unitStatus.some((s) => s === 'denied')) return 'refused';
  const prot = protectionOf(img);
  const p = ntagPages(img.kind);
  if (!prot || prot.auth0 > p.pack || !prot.prot) return 'unknown';
  for (let u = prot.auth0; u <= p.cfg1; u++) if (img.unitStatus[u] !== 'ok') return 'unknown';
  return 'accepted';
}

/**
 * A write sent with secrets.ntagPassword (`base` = the image read right before):
 *  - the service reported the tag's answer (result.ntagAuth): that answer
 *    ('rejected' -> refused, 'accepted' -> accepted, null = none sent -> unknown)
 * Only without it (guessed from the pages):
 *  - a page refused with ACCESS_DENIED / AUTH_FAILED -> refused
 *  - a page at or after AUTH0 (AUTH0 inside the memory, known from base) written -> accepted
 *  - otherwise unknown (no result, AUTH0 unknown / FF, nothing protected written)
 */
export function passwordAnswerOfWrite(base: TagImage, result: WriteResult | null): PasswordAnswer {
  if (!isNtag(base.kind) || !result) return 'unknown';
  const reported = reportedAnswer(result.ntagAuth);
  if (reported !== undefined) return reported;
  if (result.failed.some((f) => f.error === 'ACCESS_DENIED' || f.error === 'AUTH_FAILED')) return 'refused';
  const p = ntagPages(base.kind);
  if (base.unitStatus[p.cfg0] !== 'ok') return 'unknown';
  const auth0 = base.data[p.cfg0 * 4 + 3];
  if (auth0 > p.pack) return 'unknown';
  return result.written.some((u) => u >= auth0) ? 'accepted' : 'unknown';
}

/**
 * After a write to an NTAG (`password` = secrets.ntagPassword or null):
 *  1. the answer to the password (passwordAnswerOfWrite) is recorded / forgets the tag's records;
 *  2. when the write tried the PWD page (written, or failed other than for want of the
 *     password: an ACK the reader could not confirm), the tag's password is - or may
 *     be - the new one: the tag's records
 *     are forgotten (the new password may be one it refused before), and the password
 *     the write authenticated with is recorded as refused when it differs from the new
 *     one (sending it again would count a wrong try). Same rule as the service's
 *     in-memory record (notePasswordChange in service.ts).
 * `result` null (rejected before the first page, or not an OpError) changes nothing.
 * Never logs or returns a password (I4).
 */
export async function noteWritePassword(input: {
  kind: TagKind;
  uid: string;
  store: RefusedPasswordStore;
  base: TagImage;
  /** The writes sent (plan.writes): the new PWD is read from them, in this process only. */
  writes: readonly UnitWrite[];
  result: WriteResult | null;
  password: string | null;
}): Promise<void> {
  const { kind, uid, store, result } = input;
  if (!store.available || !isNtag(kind) || !result) return;
  const password = input.password !== null ? normalizeNtagPassword(input.password) : null;
  if (password !== null) {
    const answer = passwordAnswerOfWrite(input.base, result);
    if (answer !== 'unknown') await notePasswordResult({ uid, password, store, refused: answer === 'refused' });
  }
  const pwdPage = ntagPages(kind).pwd;
  const w = input.writes.find((x) => x.unit === pwdPage);
  if (!w) return;
  // A refusal for want of the password (ACCESS_DENIED / AUTH_FAILED) wrote nothing.
  const tried =
    result.written.includes(pwdPage) ||
    result.failed.some((f) => f.unit === pwdPage && f.error !== 'ACCESS_DENIED' && f.error !== 'AUTH_FAILED');
  if (!tried) return;
  const newPassword = bytesToHex(w.data).toUpperCase();
  await store.forget(uid);
  if (password !== null && password !== newPassword) await store.add(uid, password);
}
