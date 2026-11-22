// User-facing texts produced by the issue engine (ja/en). Owner: main-app.
//
// Rule (2026-11-12 UX audit ISSUE-9 / FIRST-9): every message says what happened
// AND what to do next, in plain words. No raw error codes, no English in the
// Japanese UI, no page/block lists ("単位" is never shown). Never include keys or
// passwords (I4).
import type { ErrorCode, LanguageSetting } from '@shared/types';
import { ERROR_MESSAGES, errorMessage } from '@shared/errorMessages';

type Text = { ja: string; en: string };

const T = {
  wrongKind: {
    ja: 'タグの種類が違うため、書き込みませんでした（置かれたタグ: {actual}／この発行: {expected}）。{expected} のタグを置いてください。',
    en: 'Not written: wrong tag type (placed: {actual}; this job: {expected}). Place a {expected} tag.',
  },
  unknownKind: {
    ja: 'このタグは対応していない種類のため、書き込みませんでした。{expected} のタグを置いてください。',
    en: 'Not written: this tag type is not supported. Place a {expected} tag.',
  },
  duplicate: {
    ja: 'このタグは発行台帳に「発行済み」として記録されています。二重発行を防ぐため書き込みませんでした。別のタグを置いてください。',
    en: 'This tag is recorded as already issued in the issue log, so it was not written again (prevents double issuing). Place another tag.',
  },
  notBlank: {
    ja: 'このタグには既にデータがあるため、書き込みませんでした（「空のタグにだけ書き込む」がオンです）。空のタグを置いてください。',
    en: 'Not written: this tag already holds data ("Only write blank tags" is on). Place a blank tag.',
  },
  source: {
    ja: 'これは複製元のタグです。複製元には書き込みません。複製先のタグを置いてください。',
    en: 'This is the source tag of the copy. It is never written. Place a destination tag.',
  },
  removedBeforeWrite: {
    ja: '書き込む前にタグが離れたため、何も書き込んでいません。もう一度リーダーの上に置き、終わるまで置いたままにしてください。',
    en: 'The tag left the reader before writing started, so nothing was written. Place it on the reader again and keep it there until it finishes.',
  },
  removedMidWrite: {
    ja: '書き込みの途中でタグが離れました。',
    en: 'The tag left the reader while it was being written.',
  },
  partialSeq: {
    ja: 'このタグは途中まで書き込まれています。同じタグをもう一度リーダーの上に置くと、同じ番号（No.{seq}）で書き直します。終わるまで置いたままにしてください。',
    en: 'This tag is only partly written. Place the SAME tag on the reader again to rewrite it with the same number (No.{seq}). Keep it there until it finishes.',
  },
  partialNoSeq: {
    ja: 'このタグは途中まで書き込まれています。同じタグをもう一度リーダーの上に置くと書き直します。終わるまで置いたままにしてください。',
    en: 'This tag is only partly written. Place the SAME tag on the reader again to rewrite it. Keep it there until it finishes.',
  },
  notWritten: {
    ja: 'このタグには書き込んでいません。',
    en: 'Nothing was written to this tag.',
  },
  voidedSeq: {
    ja: 'No.{seq} は欠番にしました。この番号は UID {uid} のタグに途中まで書き込まれています。そのタグは使わないでください。',
    en: 'No.{seq} was retired. It is partly written on the tag with UID {uid}. Do not use that tag.',
  },
  voidedNoSeq: {
    ja: 'UID {uid} のタグは途中まで書き込まれたままです。そのタグは使わないでください。',
    en: 'The tag with UID {uid} is left partly written. Do not use that tag.',
  },
  voidedRow: {
    ja: 'UID {uid} のタグには CSV の {row} 行目が途中まで書き込まれています。この行は次のタグに書き込み直します。UID {uid} のタグは使わないでください。',
    en: 'The tag with UID {uid} holds CSV row {row} only partly written. That row is written again to the next tag. Do not use the tag with UID {uid}.',
  },
  protectedArea: {
    ja: '書き込む内容が、タグの保護された領域（ロック・設定・鍵）か UID に重なっています。どのタグでも同じになるため、発行を止めました。データスキーマの開始位置や、複製する範囲を見直してください。',
    en: 'The data to write overlaps a protected area of the tag (lock / configuration / keys) or the UID. Every tag would fail the same way, so issuing was stopped. Review the start position in the data schema or the range being copied.',
  },
  fatalCode: {
    ja: '{detail} どのタグでも同じになるため、発行を止めました。',
    en: '{detail} Every tag would fail the same way, so issuing was stopped.',
  },
  badRow: {
    ja: 'CSV の {row} 行目は、タグに書き込める形にできませんでした（{detail}）。この行を飛ばして次の行へ進みます。',
    en: 'CSV row {row} could not be turned into tag data ({detail}). This row is skipped; continuing with the next row.',
  },
  badRowNoDetail: {
    ja: 'CSV の {row} 行目は、タグに書き込める形にできませんでした。この行を飛ばして次の行へ進みます。',
    en: 'CSV row {row} could not be turned into tag data. This row is skipped; continuing with the next row.',
  },
  badRowStreak: {
    ja: 'CSV の行が {n} 行続けて、タグに書き込める形にできませんでした。テンプレートと CSV の列が合っているか確かめてください。発行を止めました。',
    en: '{n} CSV rows in a row could not be turned into tag data. Check that the template matches the CSV columns. Issuing was stopped.',
  },
  badTemplate: {
    ja: '書き込む内容を作れませんでした（{detail}）。テンプレートの設定を確かめてください。発行を止めました。',
    en: 'The data to write could not be built ({detail}). Check the template settings. Issuing was stopped.',
  },
  badTemplateNoDetail: {
    ja: '書き込む内容を作れませんでした。テンプレートの設定を確かめてください。発行を止めました。',
    en: 'The data to write could not be built. Check the template settings. Issuing was stopped.',
  },
  badLayout: {
    ja: 'データの配置が、タグの保護された領域（ロック・設定）に重なっています。データスキーマの開始位置を見直してください。発行を止めました。',
    en: 'The data layout overlaps a protected area of the tag (lock / configuration). Review the start position in the data schema. Issuing was stopped.',
  },
  felicaNdef: {
    ja: 'FeliCa Lite-S には NDEF テンプレートで一括発行できません。データスキーマか複製を使ってください。発行を止めました。',
    en: 'FeliCa Lite-S cannot be issued with an NDEF template. Use a data schema or duplicate mode. Issuing was stopped.',
  },
  tagBuild: {
    ja: 'このタグには書き込める形にできませんでした（{detail}）。このタグには書き込んでいません。別のタグを置いてください。',
    en: 'The data could not be laid out on this tag ({detail}). Nothing was written. Place another tag.',
  },
  tagBuildNoDetail: {
    ja: 'このタグには書き込める形にできませんでした。このタグには書き込んでいません。別のタグを置いてください。',
    en: 'The data could not be laid out on this tag. Nothing was written. Place another tag.',
  },
  waitFailed: {
    ja: 'リーダーの状態を確かめられなくなったため、発行を止めました。',
    en: 'Issuing was stopped because the reader state could not be checked.',
  },
  previewImageKey: { ja: '複製', en: 'Duplicate' },
  previewImageValue: { ja: 'データ領域をそのまま複製', en: 'Copy the data area as is' },
  previewErrorKey: { ja: 'エラー', en: 'Error' },

  // --- one tag per call (issueOnce / the `nfcts issue` command, design-cli §5) ---
  rowsExhausted: {
    ja: 'CSV の行をすべて使い切りました。続けるときは新しい CSV を指定してください。',
    en: 'Every row of the CSV has been used. To continue, give a new CSV.',
  },
  expectUid: {
    ja: 'リーダーの上のタグ（UID {uid}）は指定の UID と違うため、書き込みませんでした。発行台帳にも残していません。',
    en: 'The tag on the reader (UID {uid}) is not the one asked for, so it was not written. Nothing was recorded in the issue log.',
  },
  beforeWriteFailed: {
    ja: '書き込む前の記録（発行の進み具合のファイル）を保存できなかったため、書き込みませんでした。',
    en: 'The record made before writing (the issue progress file) could not be saved, so the tag was not written.',
  },
  cliTemplateUnreadable: {
    ja: '一括発行のテンプレートのファイルを開けませんでした。ファイルの場所を確かめてください。何も書いていません。',
    en: 'The issue template file could not be opened. Check where the file is. Nothing was written.',
  },
  cliTemplateNotJson: {
    ja: '一括発行のテンプレートとして開けませんでした（UTF-8 の JSON ではありません）。何も書いていません。',
    en: 'The file could not be opened as an issue template (it is not UTF-8 JSON). Nothing was written.',
  },
  cliTemplateFormat: {
    ja: 'このファイルは一括発行のテンプレート（.nfcissue）ではありません。何も書いていません。',
    en: 'This file is not an issue template (.nfcissue). Nothing was written.',
  },
  cliTemplateVersion: {
    ja: 'このテンプレートは、このアプリより新しい版で作られています。アプリを新しくしてから使ってください。何も書いていません。',
    en: 'This template was made by a newer version of the app. Update the app first. Nothing was written.',
  },
  cliTemplateInvalid: {
    ja: '一括発行のテンプレートの中身が正しくありません（{path}）。テンプレートを画面で開き直して保存するか、ファイルを直してください。何も書いていません。',
    en: 'The issue template is not valid ({path}). Open it on the screen and save it again, or fix the file. Nothing was written.',
  },
  cliTemplateNtagProtect: {
    ja: 'テンプレートに NTAG のパスワードを入れることはできません。パスワードの保護は画面の一括発行で設定してください。何も書いていません。',
    en: 'An NTAG password cannot be kept in a template. Set password protection on the issue screen. Nothing was written.',
  },
  cliTemplateImage: {
    ja: '複製（データ領域）は一括発行のテンプレートにできません。データスキーマか NDEF を使ってください。何も書いていません。',
    en: 'A duplicate (data area) cannot be an issue template. Use a data schema or NDEF. Nothing was written.',
  },
  cliTemplateRows: {
    ja: 'テンプレートに CSV の行を入れることはできません。行は --csv の CSV か、--request の row で渡してください。何も書いていません。',
    en: 'CSV rows cannot be kept in a template. Pass the rows with --csv, or one row as "row" in --request. Nothing was written.',
  },
  cliTemplateSchema: {
    ja: 'テンプレートのデータスキーマが正しくありません（{detail}）。データスキーマを画面で直してから、テンプレートを保存し直してください。何も書いていません。',
    en: 'The data schema in the template is not valid ({detail}). Fix the data schema on the screen and save the template again. Nothing was written.',
  },
  cliTemplateBuild: {
    ja: '書き込む内容を作れませんでした（{detail}）。テンプレートを確かめてください。何も書いていません。',
    en: 'The data to write could not be built ({detail}). Check the template. Nothing was written.',
  },
  cliCsvUnreadable: {
    ja: 'CSV のファイルを開けませんでした。ファイルの場所を確かめてください。何も書いていません。',
    en: 'The CSV file could not be opened. Check where the file is. Nothing was written.',
  },
  cliCsvEncoding: {
    ja: 'CSV が UTF-8 ではありません（Shift_JIS などの可能性があります）。UTF-8 で保存し直してから実行してください。何も書いていません。',
    en: 'The CSV is not UTF-8 (it may be Shift_JIS). Save it as UTF-8 and try again. Nothing was written.',
  },
  cliCsvMissingColumns: {
    ja: 'CSV に、テンプレートが使う列「{cols}」がありません。何も書いていません。',
    en: 'The CSV lacks the columns the template uses: {cols}. Nothing was written.',
  },
  cliCsvChanged: {
    ja: 'CSV の中身が前回と違うため、どの行から続けるか分かりません。--row で始める行を指定してください。何も書いていません。',
    en: 'The CSV differs from the last time, so the row to continue from is not known. Give the first row with --row. Nothing was written.',
  },
  cliCsvRowBehind: {
    ja: '{row} 行目は、この CSV で前に使った行です（次は {next} 行目）。前の行には戻れません。何も書いていません。',
    en: 'Row {row} of this CSV was used before (the next one is row {next}). Rows already used cannot be used again. Nothing was written.',
  },
  cliRowNeeded: {
    ja: 'このテンプレートは CSV の列「{cols}」を使います。--csv で CSV を指定するか、--request の row で 1 行を渡してください。何も書いていません。',
    en: 'This template uses the CSV columns {cols}. Give a CSV with --csv, or one row as "row" in --request. Nothing was written.',
  },
  cliRowMissingColumns: {
    ja: '渡された row に、テンプレートが使う列「{cols}」がありません。何も書いていません。',
    en: 'The row passed lacks the columns the template uses: {cols}. Nothing was written.',
  },
  cliInputBad: {
    ja: 'inputs の値に「{{」や「}}」は使えません。何も書いていません。',
    en: 'The values in "inputs" cannot contain "{{" or "}}". Nothing was written.',
  },
  cliKeyLabelMissing: {
    ja: 'テンプレートが使う MIFARE の鍵「{label}」が登録されていません。［鍵］の画面で同じ名前の鍵を登録してください。何も書いていません。',
    en: 'The MIFARE key "{label}" the template uses is not registered. Register a key with that name on the Keys screen. Nothing was written.',
  },
  cliKeyLabelAmbiguous: {
    ja: 'テンプレートが使う MIFARE の鍵「{label}」と同じ名前の鍵が 2 つ以上あります。［鍵］の画面で名前を 1 つにしてください。何も書いていません。',
    en: 'More than one MIFARE key is named "{label}" (the name the template uses). Make the names unique on the Keys screen. Nothing was written.',
  },
  cliKeyUnresolved: {
    ja: 'テンプレートが使う MIFARE の鍵を確かめられませんでした。何も書いていません。',
    en: 'The MIFARE keys the template uses could not be checked. Nothing was written.',
  },
  cliProgressUnreadable: {
    ja: '発行の進み具合のファイル（cli-issue-progress.json）を読めませんでした。番号を二重に使わないため、発行しませんでした。何も書いていません。',
    en: 'The issue progress file (cli-issue-progress.json) could not be read. To never use a number twice, nothing was issued. Nothing was written.',
  },
  cliProgressSaveFailed: {
    ja: '発行の進み具合のファイル（cli-issue-progress.json）を保存できませんでした。番号を二重に使わないため、発行しませんでした。何も書いていません。',
    en: 'The issue progress file (cli-issue-progress.json) could not be saved. To never use a number twice, nothing was issued. Nothing was written.',
  },
  cliVoidLogFailed: {
    ja: '欠番の記録を発行台帳に追記できませんでした。番号を二重に使わないため、発行しませんでした。何も書いていません。',
    en: 'The retired number could not be recorded in the issue log. To never use a number twice, nothing was issued. Nothing was written.',
  },
  cliProgressNotSavedIssued: {
    ja: 'タグには書き込み、No.{seq} を発行しました。ただし、発行の進み具合のファイル（cli-issue-progress.json）を保存できませんでした。次の実行では、発行台帳から次の番号を確かめます。次に出る番号が正しいか確かめてください。',
    en: 'The tag was written and No.{seq} was issued. However, the issue progress file (cli-issue-progress.json) could not be saved. The next run checks the next number against the issue log; check that the next number is right.',
  },
  cliProgressNotSavedIssuedNoSeq: {
    ja: 'タグには書き込み、発行しました。ただし、発行の進み具合のファイル（cli-issue-progress.json）を保存できませんでした。次の実行では、発行台帳から次の番号・行を確かめます。次に出る番号・行が正しいか確かめてください。',
    en: 'The tag was written and issued. However, the issue progress file (cli-issue-progress.json) could not be saved. The next run checks the next number and row against the issue log; check that they are right.',
  },
  cliProgressNotSaved: {
    ja: '発行の進み具合のファイル（cli-issue-progress.json）を保存できませんでした。このタグの結果は、終了コードと「書き込んだもの」のとおりです。次の実行では、発行台帳から番号と書きかけの記録を確かめます。次に出る番号が正しいか確かめてください。',
    en: 'The issue progress file (cli-issue-progress.json) could not be saved. The result for this tag is as the exit code and "wrote" say. The next run checks the numbers and any unfinished write against the issue log; check that the next number is right.',
  },
  cliInputMissing: {
    ja: 'テンプレートの入力「{names}」の値がありません。--request の inputs で、その名前の値を渡してください。何も書いていません。',
    en: 'No value for the template input(s) {names}. Pass a value for each name in "inputs" of --request. Nothing was written.',
  },
  cliInputMissingUnknown: {
    ja: 'テンプレートの入力「{names}」の値がありません（inputs の「{unknown}」は、このテンプレートの入力にありません。名前の書き違いかもしれません）。--request の inputs で、その名前の値を渡してください。何も書いていません。',
    en: 'No value for the template input(s) {names} ("inputs" has {unknown}, which this template does not use: a misspelling?). Pass a value for each name in "inputs" of --request. Nothing was written.',
  },
  cliInputUnknown: {
    ja: 'inputs の「{names}」は、このテンプレートの入力にありません（このテンプレートの入力: {known}）。名前を確かめてください。何も書いていません。',
    en: '"inputs" has {names}, which this template does not use (its inputs: {known}). Check the names. Nothing was written.',
  },
  cliCheckInputNeeded: {
    ja: 'このテンプレートは入力「{names}」を使います。issue では --request の inputs でそれぞれの値を渡してください（無いと終了コード 2 で止まります）。',
    en: 'This template uses the input(s) {names}. With issue, pass a value for each in "inputs" of --request (without them it stops with exit code 2).',
  },
  screenCliPending: {
    ja: 'コマンド（nfcts issue）が、このテンプレートの No.{seq} を書き込んでいる途中で終わったままです。同じ番号を 2 枚のタグに出さないため、発行を始めませんでした。そのタグを確かめてから、コマンドで同じテンプレートを --resolve-pending void を付けて実行し（No.{seq} を欠番にします）、もう一度始めてください。',
    en: 'The command (nfcts issue) ended while writing No.{seq} of this template. To never give one number to two tags, issuing was not started. Check that tag, run the command with the same template and --resolve-pending void (this retires No.{seq}), then start again.',
  },
  screenCliProgressUnreadable: {
    ja: 'コマンドの発行の進み具合のファイル（cli-issue-progress.json）を読めませんでした。番号を二重に使わないため、発行を始めませんでした。ファイルを確かめてから、もう一度始めてください。',
    en: "The command's issue progress file (cli-issue-progress.json) could not be read. To never use a number twice, issuing was not started. Check the file, then start again.",
  },
  cliPending: {
    ja: '前回の発行は、No.{seq}（UID {uid}）を書き込んでいる途中で終わったままです。そのタグを確かめてから、--resolve-pending void を付けて実行すると、その番号を欠番にして続けます。何も書いていません。',
    en: 'The previous issue ended while writing No.{seq} (UID {uid}). Check that tag, then run with --resolve-pending void to retire that number and continue. Nothing was written.',
  },
  cliPendingNoSeq: {
    ja: '前回の発行は、UID {uid} のタグに書き込んでいる途中で終わったままです。そのタグを確かめてから、--resolve-pending void を付けて実行すると続けます。何も書いていません。',
    en: 'The previous issue ended while writing the tag with UID {uid}. Check that tag, then run with --resolve-pending void to continue. Nothing was written.',
  },
  cliSimulatorUserData: {
    ja: '仮想リーダーで一括発行を試すときは、--user-data-dir で別のフォルダーを指定してください（仮想の UID で本物の発行台帳を汚さないため）。何も書いていません。',
    en: 'To try issuing with the virtual reader, give another folder with --user-data-dir (so virtual UIDs never enter the real issue log). Nothing was written.',
  },
  cliGuiIssuing: {
    ja: '画面のアプリで一括発行を実行中のため、コマンドからは発行しませんでした。画面の一括発行を止めてから、もう一度実行してください。何も書いていません。',
    en: 'The app window is running a batch issue, so the command did not issue. Stop the batch issue on the screen and try again. Nothing was written.',
  },
  cliCheckBadRows: {
    ja: 'CSV の {n} 行は、タグに書き込める形にできません（最初は {row} 行目: {detail}）。',
    en: '{n} CSV rows cannot be turned into tag data (the first is row {row}: {detail}).',
  },
  cliCheckTemplateBad: {
    ja: 'テンプレートから書き込む内容を作れません（{detail}）。',
    en: 'The template cannot build the data to write ({detail}).',
  },
  cliCheckMifareNdef: {
    ja: 'MIFARE Classic には、NDEF 用に初期化したタグ（MAD があるタグ）にだけ書き込めます。初期化していないタグは失敗します。',
    en: 'MIFARE Classic can be written only when the tag is formatted for NDEF (has a MAD). Unformatted tags fail.',
  },
  cliCheckTooBig: {
    ja: '{bytes} バイトの NDEF になり、{cap} バイトまでのこのタグに入りきりません',
    en: 'the NDEF message is {bytes} bytes and this tag holds {cap} bytes',
  },
  cliDuplicate: {
    ja: 'このタグは発行済みです（発行台帳に同じ UID があります）。二重発行を防ぐため、書き込みませんでした。別のタグを置いてください。',
    en: 'This tag was issued before (the same UID is in the issue log). To prevent double issuing it was not written. Place another tag.',
  },
} satisfies Record<string, Text>;

export type IssueTextKey = keyof typeof T;

export function issueText(key: IssueTextKey, lang: LanguageSetting, params: Record<string, string | number> = {}): string {
  let s = T[key][lang];
  for (const [k, v] of Object.entries(params)) s = s.split(`{${k}}`).join(String(v));
  return s;
}

/** True for a known ErrorCode (a service built before the contract change may still send raw text). */
export function isErrorCode(v: unknown): v is ErrorCode {
  return typeof v === 'string' && Object.prototype.hasOwnProperty.call(ERROR_MESSAGES, v);
}

/** The ErrorCode message, never the raw code. Unknown values fall back to `fallback`. */
export function codeText(code: unknown, lang: LanguageSetting, fallback: ErrorCode = 'INTERNAL'): string {
  return errorMessage(isErrorCode(code) ? code : fallback, lang);
}

/** "04A1B2C3D4E5F6" -> "04:A1:B2:C3:D4:E5:F6" for messages. */
export function formatUidText(uid: string): string {
  const h = uid.replace(/[^0-9a-fA-F]/g, '').toUpperCase();
  return h.match(/.{1,2}/g)?.join(':') ?? h;
}

const KIND_LABEL: Record<string, string> = {
  NTAG213: 'NTAG213',
  NTAG215: 'NTAG215',
  NTAG216: 'NTAG216',
  NTAG203: 'NTAG203',
  MIFARE_CLASSIC_1K: 'MIFARE Classic 1K',
  MIFARE_CLASSIC_4K: 'MIFARE Classic 4K',
  FELICA_LITE_S: 'FeliCa Lite-S',
};

export function kindText(kind: string): string {
  return KIND_LABEL[kind] ?? kind;
}

/**
 * A detail string from the shared encoders (they are Japanese only) is shown
 * only when it fits the UI language: always in ja, in en only when it is ASCII.
 */
export function detailFor(detail: string | null, lang: LanguageSetting): string | null {
  if (!detail) return null;
  const d = detail.trim();
  if (!d) return null;
  if (lang === 'ja') return d;
  return /^[\x20-\x7e]*$/.test(d) ? d : null;
}
