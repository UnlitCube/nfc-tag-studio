// Words of the `nfcts` command for people: stderr lines, the --text output, the
// sentences of the finer reasons, the plan warnings in English and the help text.
// Owner: cli-commands (担当 2). The result codes' own sentences are in
// src/shared/cli.ts (CLI_MESSAGES) and src/shared/errorMessages.ts.
//
// Same wording rules as the screens (U7 / D7): say ページ / ブロック (never 「単位」),
// 「置く」「離す」「読み取る」, 「…」 instead of "..."; a placed thing is a 「タグ」 (an IC
// card is a 「カード」). tests/cli-output.test.ts applies the screen's banned words.
import type { CliProgressEvent, CliReason } from '@shared/cli';
import type { LanguageSetting } from '@shared/types';
import type { PlanWarningCode } from '@shared/tag/plan';

type Bi = { ja: string; en: string };

/** `{name}` placeholders. */
export function fmt(s: string, vars: Record<string, string | number> = {}): string {
  return s.replace(/\{(\w+)\}/g, (m, k: string) => (k in vars ? String(vars[k]) : m));
}

// ---------------------------------------------------------------------------
// Lines for people (stderr) and labels of the --text output
// ---------------------------------------------------------------------------

export const CLI_TEXT = {
  waitingNow: { ja: 'リーダー「{reader}」のタグを読み取ります。', en: 'Reading the tag on the reader "{reader}".' },
  waitingFor: {
    ja: 'タグをリーダー「{reader}」の上に置いてください（最大 {sec} 秒）。',
    en: 'Place a tag on the reader "{reader}" (up to {sec} s).',
  },
  waitingNew: {
    ja: '新しいタグをリーダー「{reader}」の上に置いてください（最大 {sec} 秒）。置いてあるタグは使いません。',
    en: 'Place a new tag on the reader "{reader}" (up to {sec} s). The tag already there is not used.',
  },
  removeTag: { ja: 'リーダーの上のタグを離してください。', en: 'Lift the tag off the reader.' },
  tagFound: { ja: 'タグを見つけました（{kind} · UID {uid}）。', en: 'Found a tag ({kind} · UID {uid}).' },
  tagFoundNoUid: { ja: 'タグを見つけました（{kind}）。', en: 'Found a tag ({kind}).' },
  writing: {
    ja: '書き込んでいます。終わるまでタグを離さないでください。',
    en: 'Writing. Keep the tag on the reader until it finishes.',
  },
  done: { ja: '完了しました。', en: 'Done.' },
  failed: { ja: '失敗しました: {message}', en: 'Failed: {message}' },
  unknownReader: { ja: '（自動）', en: '(auto)' },
  unknownKind: { ja: '種類不明', en: 'unknown kind' },
  // --text output
  labelReader: { ja: 'リーダー', en: 'Reader' },
  labelTag: { ja: 'タグ', en: 'Tag' },
  labelWrote: { ja: '書き込み', en: 'Written' },
  labelWarnings: { ja: '注意', en: 'Warnings' },
  labelNdef: { ja: 'NDEF', en: 'NDEF' },
  labelData: { ja: '中身', en: 'Data' },
  labelExit: { ja: '終了コード', en: 'Exit code' },
  labelDetail: { ja: '技術情報', en: 'Technical details' },
  wroteNone: { ja: '書いていません', en: 'nothing' },
  wrotePartial: { ja: '一部だけ（タグを確かめてください）', en: 'part of it (check the tag)' },
  wroteAll: { ja: 'すべて', en: 'everything' },
  wroteUnknown: { ja: '不明（タグを確かめてください）', en: 'unknown (check the tag)' },
  ndefNone: { ja: 'NDEF はありません', en: 'no NDEF message' },
  ndefEmpty: { ja: 'NDEF は空です', en: 'the NDEF message is empty' },
  ndefUnreadable: { ja: 'NDEF の領域を読み取れません（鍵・パスワードが要ります）', en: 'the NDEF area cannot be read (a key or a password is needed)' },
  ndefInvalid: { ja: 'NDEF として正しくありません', en: 'not a valid NDEF message' },
  ndefUnsupported: { ja: 'この種類のタグは NDEF を扱いません', en: 'this kind of tag has no NDEF mapping here' },
  pagesUnit: { ja: 'ページ', en: 'page' },
  blocksUnit: { ja: 'ブロック', en: 'block' },
  unchanged: { ja: 'タグはすでにこの中身なので、書く所はありませんでした。', en: 'The tag already holds this, so nothing had to be written.' },
  dryRun: { ja: '試しの計画だけを出しました（--dry-run。書いていません）。', en: 'Planned only (--dry-run): nothing was written.' },
} as const satisfies Record<string, Bi>;

export type CliTextKey = keyof typeof CLI_TEXT;

export function cliText(key: CliTextKey, lang: LanguageSetting, vars?: Record<string, string | number>): string {
  return fmt(CLI_TEXT[key][lang], vars);
}

/** The line for people that a progress event stands for (null = none). Used locally and by the caller of the window. */
export function progressText(e: CliProgressEvent, lang: LanguageSetting): string | null {
  switch (e.type) {
    case 'waiting': {
      const reader = e.reader ?? CLI_TEXT.unknownReader[lang];
      const sec = Math.round(e.waitMs / 1000);
      if (e.newTag) return cliText('waitingNew', lang, { reader, sec });
      return e.waitMs > 0 ? cliText('waitingFor', lang, { reader, sec }) : cliText('waitingNow', lang, { reader });
    }
    case 'tag': {
      const kind = e.kind ?? CLI_TEXT.unknownKind[lang];
      return e.uid ? cliText('tagFound', lang, { kind, uid: e.uid }) : cliText('tagFoundNoUid', lang, { kind });
    }
    case 'writing':
      return cliText('writing', lang);
    case 'remove-tag':
      return cliText('removeTag', lang);
    case 'done':
      return null;
  }
}

// ---------------------------------------------------------------------------
// Sentences of the finer reasons: replace the code's generic sentence (renderResult)
// ---------------------------------------------------------------------------

export const REASON_TEXT: Partial<Record<CliReason, Bi>> = {
  'gui-started': {
    ja: '画面のアプリが起動されたので、書かずに終えました。',
    en: "The app's window was started, so the command ended without writing.",
  },
  'gui-busy': {
    ja: '画面のアプリが別のコマンドを実行しています。終わってから、もう一度実行してください。何も書いていません。',
    en: "The app's window is running another command. Try again when it has finished. Nothing was written.",
  },
  'gui-issuing': {
    ja: '画面のアプリが一括発行を実行しています。止めてから、もう一度実行してください。何も書いていません。',
    en: "The app's window is running a batch issue. Stop it and try again. Nothing was written.",
  },
  'not-contactless': {
    ja: '選んだ機器は NFC のリーダーではありません（USB トークンなど）。この機器には何も送っていません。--reader で NFC のリーダーを指定してください。',
    en: 'The selected device is not an NFC reader (e.g. a USB token). Nothing was sent to it. Name an NFC reader with --reader.',
  },
  'selected-missing': {
    ja: '設定で選んだリーダーがつながっていません。リーダーをつなぐか、--reader で別のリーダーを指定してください。',
    en: 'The reader selected in the settings is not connected. Connect it, or name another reader with --reader.',
  },
  'reader-not-found': {
    ja: '--reader に当たるリーダーが見つかりません。list-readers で名前を確かめてください。',
    en: 'No reader matches --reader. Check the names with list-readers.',
  },
  'reader-ambiguous': {
    ja: '--reader に当たるリーダーが 2 つ以上あります。名前をもっと詳しく書いてください。',
    en: 'More than one reader matches --reader. Give more of the name.',
  },
  timeout: {
    ja: '--timeout の時間内に終わらなかったため、書かずに止めました。',
    en: 'It did not finish within --timeout, so it stopped without writing.',
  },
  interrupted: { ja: '中止しました。何も書いていません。', en: 'Stopped. Nothing was written.' },
  'missing-separator': {
    ja: '--cli の後に -- を書き、その後にコマンドを書いてください（例: --cli -- read）。',
    en: 'Write -- after --cli, then the command (e.g. --cli -- read).',
  },
  'unknown-command': {
    ja: '知らないコマンドです。「help」でコマンドの一覧を確かめてください。',
    en: 'Unknown command. See the list of commands with "help".',
  },
  'unknown-option': {
    ja: 'このコマンドでは使えない引数があります。「help <コマンド>」で使える引数を確かめてください。',
    en: 'An option is not valid for this command. See "help <command>".',
  },
  'missing-option': {
    ja: '必要な引数がありません。「help <コマンド>」で確かめてください。',
    en: 'A required option is missing. See "help <command>".',
  },
  'bad-value': {
    ja: '引数の値が正しくありません。「help <コマンド>」で書き方を確かめてください。',
    en: 'An option has a value that is not valid. See "help <command>".',
  },
  conflict: {
    ja: '引数が食い違っています（コマンドラインと --request に違う値がある、同時に使えない引数がある など）。',
    en: 'The options contradict each other (different values on the command line and in --request, options that cannot be combined, ...).',
  },
  'reserved-option': {
    ja: 'この名前の引数は使えません（Chromium・Node の引数と重なるため）。',
    en: 'This option name cannot be used (it clashes with Chromium / Node switches).',
  },
  'secret-in-argv': {
    ja: '秘密（パスワード・鍵）はコマンドラインで渡せません。--request の secrets で渡してください。',
    en: 'Secrets (passwords, keys) cannot be given on the command line. Pass them in the secrets of --request.',
  },
  'request-too-large': {
    ja: '--request の JSON が大きすぎます（1 MB まで）。',
    en: 'The --request JSON is too large (1 MB at most).',
  },
  portable: {
    ja: 'ポータブル版の exe からはコマンドを使えません。zip 版の「NFC Tag Studio.exe」を使ってください。',
    en: 'The portable exe cannot run commands. Use "NFC Tag Studio.exe" from the zip.',
  },
  'simulator-default-user-data': {
    ja: '--simulator で一括発行するときは、--user-data-dir で別の場所を指定してください（本物の発行履歴を汚さないため）。',
    en: 'Issuing with --simulator needs --user-data-dir with another folder (the real issue history stays clean).',
  },
  'unknown-key': {
    ja: '指定した鍵が鍵の一覧にありません。list-keys で id とラベルを確かめてください。',
    en: 'The key named is not in the key list. Check the ids and labels with list-keys.',
  },
  'key-label-missing': {
    ja: '指定したラベルの鍵がありません。list-keys でラベルを確かめてください。',
    en: 'No key has the label named. Check the labels with list-keys.',
  },
  'key-label-ambiguous': {
    ja: '指定したラベルの鍵が 2 つ以上あります。--key-id で id を指定してください。',
    en: 'More than one key has the label named. Name the key by --key-id.',
  },
  'gui-virtual-reader': {
    ja: '画面のアプリが仮想リーダーを使っているため、実行しませんでした。本物のタグを使うときは、画面で仮想リーダーをオフにしてください。仮想のタグで試すときは --simulator を付けてください。何も送っていません。',
    en: "The app's window is using the virtual reader, so the command did not run. To use a real tag, turn the virtual reader off in the window. To try it on a virtual tag, add --simulator. Nothing was sent.",
  },
  'gui-other-data': {
    ja: '画面のアプリは別のユーザーデータ（設定・鍵・発行履歴）で動いているため、任せませんでした。画面のアプリを閉じてから、もう一度実行してください。何も書いていません。',
    en: "The app's window works on other user data (settings, keys, issue history), so the request was not handed to it. Close the window and try again. Nothing was written.",
  },
  'gui-ui-busy': {
    ja: '画面のアプリが自分の読み取り・書き込み・一括発行をしています。終わってから、もう一度実行してください。何も書いていません。',
    en: "The app's window is reading, writing or issuing on its own. Try again when it has finished. Nothing was written.",
  },
  'kind-identified': {
    ja: '--kind は、種類を確かめられないタグにだけ使えます。このタグの種類はすでに分かっています（--kind を外してください）。何も送っていません。',
    en: '--kind is only for a tag whose kind cannot be identified. The kind of this tag is already known (leave --kind out). Nothing was sent.',
  },
  'manual-kind': {
    ja: 'このタグの種類は手で指定したもの（推測）です。種類を確かめられないタグには、コマンドから書きません。何も書いていません。',
    en: 'The kind of this tag was set by hand (a guess). A command does not write to a tag whose kind cannot be identified. Nothing was written.',
  },
  'not-utf8': {
    ja: '--request の JSON が UTF-8 ではありません。UTF-8 で渡してください。',
    en: 'The --request JSON is not UTF-8. Pass it as UTF-8.',
  },
  'missing-input': {
    ja: 'テンプレートの {{input:名前}} に入れる値がありません。--request の inputs で渡してください。何も書いていません。',
    en: 'A value for {{input:name}} of the template is missing. Pass it in the inputs of --request. Nothing was written.',
  },
  'ic-card': {
    ja: 'IC カード（マイナンバーカードなど）には対応していません。UID のほか何も送っていません。',
    en: 'IC cards (such as the My Number Card) are not supported. Nothing but the UID request was sent.',
  },
  unreadable: {
    ja: '読み取れなかったページまたはブロックに書こうとしたため、何も書いていません。鍵やパスワードを確かめてください。',
    en: 'The write touches pages or blocks that could not be read, so nothing was written. Check the keys or the password.',
  },
  password: {
    ja: '書く所がパスワードで保護されています。--request の secrets.ntagPassword でパスワードを渡してください。何も書いていません。',
    en: 'The area to write is password protected. Pass the password in secrets.ntagPassword of --request. Nothing was written.',
  },
  'needs-advanced-mode': {
    ja: '保護された領域に書くには、画面の［設定］で上級者モードをオンにしてください。何も書いていません。',
    en: 'To write protected areas, turn on advanced mode in Settings of the app. Nothing was written.',
  },
  'needs-allow-protected': {
    ja: '保護された領域（CC・ロック・設定・鍵など）に書くには --allow-protected を付けてください。何も書いていません。',
    en: 'To write protected areas (CC, locks, configuration, keys), add --allow-protected. Nothing was written.',
  },
  'needs-expect-uid': {
    ja: '保護された領域に書くときは、--expect-uid でタグの UID を指定してください（--any-tag は使えません）。何も書いていません。',
    en: 'Writing protected areas needs --expect-uid with the tag\'s UID (--any-tag cannot be used). Nothing was written.',
  },
  'no-secure-storage': {
    ja: 'この PC ではパスワードの記録を暗号化できないため、パスワードを使う操作はできません。',
    en: 'Records of passwords cannot be encrypted on this PC, so operations with a password are not possible.',
  },
  'refused-before': {
    ja: 'このタグは前にこのパスワードを断りました。タグを使えなくしないよう、同じパスワードは送りません。もう一度試すときは --forget-refused-password を付けてください。',
    en: 'This tag refused this password before. It is not sent again (the tag could lock itself). To try it again anyway, add --forget-refused-password.',
  },
};

export function reasonText(reason: CliReason | null | undefined, lang: LanguageSetting): string | null {
  if (!reason) return null;
  return REASON_TEXT[reason]?.[lang] ?? null;
}

// ---------------------------------------------------------------------------
// Warnings: the plan's (Japanese text in plan.ts; English here) and the CLI's own
// ---------------------------------------------------------------------------

export const PLAN_WARNING_EN: Record<PlanWarningCode, string> = {
  UID_READONLY: 'The UID (serial number) cannot be changed. This change is not written.',
  CC_OTP: 'The CC (capability container) is one-time programmable.',
  LOCK_IRREVERSIBLE: 'Lock bits cannot be cleared once set.',
  CONFIG: 'Changes the configuration pages (CFG0 / CFG1).',
  PASSWORD: 'Changes the password pages.',
  TRAILER: 'Changes a sector trailer (keys and access conditions).',
  ACCESS_BITS_INVALID: 'The access bits are not valid. Writing them would lock the sector for good.',
  UNREAD_UNIT: 'Writes to an area that could not be read (its old value is unknown).',
  LOCKED: 'Locked on the tag (write protected). This change is not written.',
  KEY_A_UNKNOWN: 'Key A is not known (the tag reads it back as 00): writing this would change key A to 000000000000. This change is not written.',
  FELICA_MC: 'Changes the MC (memory configuration). Write protection cannot be cleared once set.',
  COUNTER: 'Writes the start value of the one-way counter (NTAG203). Once written it never goes back to 0 and can only be increased.',
};

/** Warnings the command adds itself. */
export const CLI_WARNING_TEXT = {
  UNITS_DENIED: {
    ja: '読み取れなかったページまたはブロックがあります（鍵・パスワードが要ります）: {units}',
    en: 'Some pages or blocks could not be read (a key or a password is needed): {units}',
  },
  PASSWORD_IGNORED: {
    // NTAG203 (2026-11-22) is an NTAG without the password feature: say "no password feature", not "not an NTAG".
    ja: 'このタグにはパスワードの機能がない（NTAG213/215/216 ではない）ため、パスワードは使っていません。',
    en: 'This tag has no password feature (it is not an NTAG213/215/216), so the password was not used.',
  },
  DETAILS_UNAVAILABLE: {
    // NTAG203 (2026-11-22): no GET_VERSION, NFC counter or originality signature - read --details has nothing to add.
    ja: 'このタグ（NTAG203）には、型番・カウンタ・署名を読む命令がありません（--details で足すものはありません）。',
    en: 'This tag (NTAG203) has no command to read its model, counter or signature (--details adds nothing).',
  },
  VERIFY_FORCED: {
    ja: 'このリーダーでは書いた後の照合を省けないため、照合しました（--no-verify は効きません）。',
    en: 'This reader always needs the read-back after writing, so it was verified (--no-verify has no effect).',
  },
  IRREVERSIBLE_CHANGE: {
    ja: '元に戻せない変更です。',
    en: 'This change cannot be undone.',
  },
} as const satisfies Record<string, Bi>;

export type CliWarningKey = keyof typeof CLI_WARNING_TEXT;

// ---------------------------------------------------------------------------
// help
// ---------------------------------------------------------------------------

const COMMON_HELP: Bi = {
  ja: [
    '共通の引数（-- の後に書く）:',
    '  --json / --text         stdout の形（既定は JSON。後に書いた方が勝つ）',
    '  --utf8                  JSON の日本語を \\u で逃がさない',
    '  --language ja|en        人向けの文の言語',
    '  --request <ファイル|->   要求を JSON で渡す（- は標準入力。外から受けた文字列はこちらで）',
    '  --result-file <パス>     結果の JSON をファイルにも書く',
    '  --reader <名前|auto>     使うリーダー（部分一致は 1 つだけに当たるとき）',
    '  --wait <秒>             タグを待つ時間（0 = 今置かれているタグだけ。最大 300）',
    '  --new-tag               置いてあるタグは使わず、新しく置かれたタグを使う（--wait が要る）',
    '  --expect-uid <hex>      違う UID のタグなら何もしない（終了コード 15）',
    '  --dry-run               読んで計画を出すだけで、書かない',
    '  --no-verify             書いた後の照合を省く（PaSoRi などでは効かない）',
    '  --timeout <秒>          全体の締め切り（書いている途中では切らない）',
    '  --lock-wait <秒>        別のコマンドがリーダーを使っているときに待つ時間',
    '  --simulator [種類]      仮想リーダーだけを使う（PC/SC と設定のリーダーを使わない）',
    '  --sim-state <ファイル>   仮想タグの中身を起動をまたいで持ち越す',
    '  --quiet / --progress ndjson / --diagnostics',
  ].join('\n'),
  en: [
    'Common options (after --):',
    '  --json / --text         stdout format (JSON by default; the last one wins)',
    '  --utf8                  do not escape non-ASCII in the JSON as \\u',
    '  --language ja|en        language of the sentences for people',
    '  --request <file|->      the request as JSON (- = stdin; use it for strings from outside)',
    '  --result-file <path>    also write the result JSON to a file',
    '  --reader <name|auto>    the reader (a partial name must match exactly one)',
    '  --wait <s>              how long to wait for a tag (0 = only a tag there now; max 300)',
    '  --new-tag               never use the tag already there; use the next one placed (needs --wait)',
    '  --expect-uid <hex>      do nothing on a tag with another UID (exit code 15)',
    '  --dry-run               read and plan only, never write',
    '  --no-verify             skip the read-back (no effect on a PaSoRi and other storage readers)',
    '  --timeout <s>           deadline of the whole command (never cuts a write in progress)',
    '  --lock-wait <s>         wait while another command uses the reader',
    '  --simulator [kind]      the virtual reader only (no PC/SC, not the reader of the settings)',
    '  --sim-state <file>      keep the virtual tag across calls',
    '  --quiet / --progress ndjson / --diagnostics',
  ].join('\n'),
};

const COMMAND_HELP: Record<string, Bi> = {
  help: { ja: 'help [コマンド]                     使い方を出す', en: 'help [command]                      show the usage' },
  version: { ja: 'version                            版を出す', en: 'version                             show the version' },
  'list-readers': {
    ja: 'list-readers                       リーダーの一覧（タグには何も送らない）',
    en: 'list-readers                        list the readers (sends nothing to any tag)',
  },
  'list-keys': {
    ja: 'list-keys                          MIFARE の鍵の id とラベル（鍵そのものは出さない）',
    en: 'list-keys                           MIFARE key ids and labels (never the keys)',
  },
  read: {
    ja: 'read [--key-id <id>]… [--key-label <ラベル>]… [--no-data] [--kind <種類>] [--details]\n    タグを読み取る（MIFARE の既定は公開の標準鍵 3 つだけ。--kind は種類を確かめられないタグにだけ、その読み取りの間だけ当てる）',
    en: 'read [--key-id <id>]... [--key-label <label>]... [--no-data] [--kind <kind>] [--details]\n    read the tag (MIFARE: only the three public standard keys unless keys are named; --kind only for a tag whose kind cannot be identified, for this read only)',
  },
  'write-ndef': {
    ja: 'write-ndef (--url <URL> | --text-record <文> [--text-lang <言語>])… | --records <ファイル|-> | --clear\n    NDEF を書く（書く直前にタグを読み、変わる所だけを書く）',
    en: 'write-ndef (--url <url> | --text-record <text> [--text-lang <lang>])... | --records <file|-> | --clear\n    write NDEF (reads the tag right before and writes only what changes)',
  },
  'write-units': {
    ja: 'write-units --kind <種類> (--unit <番号>=<hex>… | --start <番号> --hex <hex>) (--expect-uid <hex> | --any-tag)\n    [--allow-protected] [--allow-irreversible]   ページまたはブロックを書く（UID は書けない）',
    en: 'write-units --kind <kind> (--unit <n>=<hex>... | --start <n> --hex <hex>) (--expect-uid <hex> | --any-tag)\n    [--allow-protected] [--allow-irreversible]   write pages or blocks (never the UID)',
  },
  issue: {
    ja: 'issue --template <x.nfcissue> [--csv <ファイル> [--row <N>]] [--require-blank] [--resolve-pending void] [--preview]\n    一括発行のテンプレートで 1 枚を発行する',
    en: 'issue --template <x.nfcissue> [--csv <file> [--row <n>]] [--require-blank] [--resolve-pending void] [--preview]\n    issue one tag from a batch-issue template',
  },
  'check-template': {
    ja: 'check-template <x.nfcissue> [--csv <ファイル>]   テンプレートを確かめる',
    en: 'check-template <x.nfcissue> [--csv <file>]       check a template',
  },
};

const HELP_HEAD: Bi = {
  ja: '使い方: "NFC Tag Studio.exe" --cli -- <コマンド> [引数…]   （cmd からは nfcts <コマンド> …）',
  en: 'Usage: "NFC Tag Studio.exe" --cli -- <command> [options...]   (from cmd: nfcts <command> ...)',
};

const HELP_TAIL: Bi = {
  ja: '終了コード: 0 = 済んだ。20〜23 = タグを確かめる（書きかけ）。それ以外 = 何も書いていない。詳しくは docs/CLI.md。',
  en: 'Exit codes: 0 = done. 20-23 = check the tag (it may be half-written). Others = nothing was written. See docs/CLI.md.',
};

/** The help text (all commands, or one). */
export function helpText(topic: string | null, lang: LanguageSetting): string {
  if (topic && COMMAND_HELP[topic]) {
    return [HELP_HEAD[lang], '', COMMAND_HELP[topic][lang], '', COMMON_HELP[lang], '', HELP_TAIL[lang]].join('\n');
  }
  return [HELP_HEAD[lang], '', ...Object.values(COMMAND_HELP).map((h) => h[lang]), '', COMMON_HELP[lang], '', HELP_TAIL[lang]].join('\n');
}

/** Every sentence for people here (tests apply the screen's word rules to them). */
export function allCliTexts(lang: LanguageSetting): [string, string][] {
  const out: [string, string][] = [];
  for (const [k, v] of Object.entries(CLI_TEXT)) out.push([`text.${k}`, v[lang]]);
  for (const [k, v] of Object.entries(REASON_TEXT)) if (v) out.push([`reason.${k}`, v[lang]]);
  for (const [k, v] of Object.entries(CLI_WARNING_TEXT)) out.push([`warning.${k}`, v[lang]]);
  if (lang === 'en') for (const [k, v] of Object.entries(PLAN_WARNING_EN)) out.push([`plan.${k}`, v]);
  return out;
}
