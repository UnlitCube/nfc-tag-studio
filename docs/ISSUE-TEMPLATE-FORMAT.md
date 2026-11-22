# 一括発行テンプレート形式（`*.nfcissue`）

一括発行の画面で［テンプレートとして保存…］したファイルの仕様。画面で［テンプレートを開く…］で開けるほか、ほかのアプリからコマンド `nfcts issue --template <ファイル>` で 1 枚ずつ発行できる（コマンドの使い方は `docs/CLI.md`）。

- 型（契約）: `src/shared/issue/types.ts`
- 読み書き（純粋関数）: `src/shared/issue/template.ts`（`parseIssueTemplateFile`・`serializeIssueTemplate`・`jobFromTemplate`・`templateFromJob`）
- 行・列・差し込みの確かめ: `src/shared/issue/check.ts`（画面の開始前の確かめと同じ `findBadRows`）
- 書き込む内容の一部であるデータスキーマの形式: [SCHEMA-FORMAT.md](SCHEMA-FORMAT.md)

最終更新: 2026-11-22（担当: cli-issue。同日のレビューの直し: 入力の確かめ・差し込みの空白・番号の続きの条件・画面の保存の断り）

## 0. 守ること

- **UID は書かない。** テンプレートが書くのはデータ領域だけ（I1・I2）。複製（データ領域の写し）はテンプレートにできない。
- **パスワードはファイルに入れない。** NTAG のパスワード保護（`ntagProtect`）が入ったファイルは開かない（画面もコマンドも）。画面は、パスワードの保護がオンのときは保存を断る（黙って外さない）。
- **CSV の行は入れない。** 入れるのは列名だけ。行（個人の情報）は、画面では CSV のファイルで、コマンドでは `--csv` か `--request` の `row` で毎回渡す。
- **NDEF の Wi-Fi のレコードには、パスワードがそのまま（暗号化されずに）入る。** テンプレートのファイルは運用者の秘密の資料として扱う（渡す相手と置き場所に気をつける）。画面は、Wi-Fi のパスワードがあるときは保存の前に確かめる。
- MIFARE の鍵は**ラベル**で書く（鍵の id は PC ごとに違う。鍵のバイトは書かない、I3・I4）。公開の標準鍵は書かなくても常に使う。

## 1. ファイル

- 文字コードは UTF-8。先頭の BOM（`EF BB BF`）は読むときに許す。UTF-8 でないファイル（Shift_JIS など）は開かない。
- 書くときは 2 スペースのインデント、改行は LF、末尾に改行を 1 つ。
- 拡張子は `*.nfcissue`。

```jsonc
{
  "format": "nfc-tag-studio/issue-template",
  "version": 1,
  "id": "tpl-6f1c2a9e4b7d",          // ジョブの id。台帳・番号の続き・コマンドの進み具合の鍵
  "name": "会員証 2026",              // ジョブ名（発行台帳に出る）
  "kind": "NTAG215",                  // 発行するタグの種類
  "template": { "type": "ndef", "records": [{ "kind": "uri", "uri": "https://example.com/m/{{seq:6}}" }] },
  //  または { "type": "schema", "schema": { …*.nfcschema の中身… }, "inputs": { "dept": "site-a" } }
  "sequence": { "start": 1, "step": 1 },
  "csv": { "columns": ["member_no"] }, // テンプレートが使う列だけ。null = CSV を使わない
  "options": { "verify": true, "requireBlank": true, "skipDuplicateUid": true },
  "mifare": { "keyLabels": ["会員証の鍵"] },  // null = 公開の標準鍵だけ
  "savedAt": "2026-11-22T00:00:00Z",
  "appVersion": "0.1.3"
}
```

## 2. 項目

| キー | 型 | 意味 |
|---|---|---|
| `format` | 文字列 | `nfc-tag-studio/issue-template` でなければ開かない（`format`） |
| `version` | 整数 | `1`。それより新しい版は開かない（`version`。アプリを新しくする） |
| `id` | 文字列 | `[A-Za-z0-9._-]` の 1〜64 文字。初めて保存したときに `tpl-` と 16 進 12 桁で作る。開いたテンプレートを保存し直すときは同じ id |
| `name` | 文字列 | 1〜200 文字 |
| `kind` | 文字列 | `NTAG213`・`NTAG215`・`NTAG216`・`MIFARE_CLASSIC_1K`・`MIFARE_CLASSIC_4K`・`FELICA_LITE_S` |
| `template` | オブジェクト | 書き込む内容（§3） |
| `sequence` | `{ start, step }` | 連番。どちらも整数（`step` は 0 や負も可） |
| `csv` | `{ columns }` か `null` | テンプレートが使う CSV の列名。`template` が `{{csv:列}}` やスキーマの CSV の項目を使うなら、その列をすべて並べる（足りないと `invalid`） |
| `options` | オブジェクト | `verify`（照合する）・`requireBlank`（空のタグだけ）・`skipDuplicateUid`（発行済みの UID を飛ばす）。省略時は `true`・`false`・`true` |
| `mifare` | `{ keyLabels }` か `null` | MIFARE で使う運用者の鍵のラベル。同じラベルが 2 つあるファイルは開かない。開くときは、ラベルがちょうど 1 つの鍵に当たること（2 つ以上の鍵が同じ名前なら、画面は鍵を選ばずに知らせ、コマンドは終了コード 5・`key-label-ambiguous`）。画面は、そういう鍵を選んでいるときは保存を断る（開けないファイルを作らない） |
| `savedAt`・`appVersion` | 文字列 | 記録だけ（動きは変わらない） |

- 入れないもの: `ntagProtect`（あれば開かない・`ntag-protect`）、`rows`・`csv.rows`（あれば開かない・`rows`）、`image` 型（`image`）。`limit`（上限の枚数）と `sound`（音）は書かず、あっても読まない（画面のその回の設定で決める）。
- 知らないキーは読まない（無視する）。

## 3. 書き込む内容（`template`）

### NDEF（`{ "type": "ndef", "records": [...] }`）

- `records` は 1〜64 件の NDEF レコード（`src/shared/ndef/types.ts` の `NdefRecordDraft` の JSON）。`kind` ごとに型を確かめる。省略できる欄の既定は、`text` の `lang` が `en`・`encoding` が `utf8`、`wifi` の `auth` が `wpa2-personal`・`encryption` が `aes`・`password` が空・`hidden` が `false`。
- 文字の欄には差し込み（プレースホルダ）が使える: `{{seq}}`・`{{seq:6}}`（連番、0 で詰める桁数）・`{{uid}}`・`{{uid:last4}}`・`{{date}}`・`{{date:YYYY-MM-DD}}`・`{{time:hhmm}}`・`{{csv:列}}`・`{{input:名前}}`。**知らない差し込みがあるファイルは開かない**（どのタグでも失敗するため）。
- 差し込みの名前は、書き込むときと同じ規則で読む: 括弧のすぐ内側の空白はよい（`{{ seq:6 }}`）が、**名前とコロンの間・列名や入力名の前後の空白は使えない**（`{{seq :6}}`・`{{csv: 列}}`・`{{input :名前}}` は開かない。前は開けてしまい、どのタグでも失敗するか、空の値を書いた）。画面も、そういう差し込みがあると保存を断る。
- `{{input:名前}}` は、コマンドの `--request` の `inputs` で 1 回ごとに渡す（値に `{{`・`}}` は使えない）。**値が無い名前があると、終了コード 2（USAGE・`missing-input`）で止まる**（何も書かない・番号を使わない・台帳に残さない。前は空の文字列のまま発行していた）。テンプレートに無い名前を渡したときも 2（`bad-value`。名前の書き違いを見逃さないため）。値に空の文字列を渡すのはよい（明示したとみなす）。`nfcts check-template` は、入力を使うテンプレートに `INPUT_NEEDED` の知らせを出す。
- FeliCa Lite-S には NDEF のテンプレートで発行できない（開かない）。MIFARE Classic は NDEF 用に初期化したタグ（MAD があるタグ）だけ。

### データスキーマ（`{ "type": "schema", "schema": {...}, "inputs": {...} }`）

- `schema` は `*.nfcschema` の中身そのもの（[SCHEMA-FORMAT.md](SCHEMA-FORMAT.md)）。`validateSchema(schema, kind)` で確かめ、誤りがあれば開かない（`schema`）。`schema.tagKinds` に `kind` が無いときも開かない。
- `inputs` は、スキーマの「入力」の項目（`source.kind = 'input'`）の値。キーは項目の `id`。コマンドの `--request` の `inputs` で上書きできる（無ければ、ファイルの `inputs`、それも無ければ項目の既定値）。スキーマの入力に無い名前を渡すと終了コード 2（`bad-value`）。
- 画面でテンプレートを開くと、そのスキーマを選ぶ（保存済みのスキーマに無くても、テンプレートのスキーマを使う）。

## 4. 番号の続き（画面とコマンドで共有）と行の続き（別々）

### 番号

- テンプレートの `id` がジョブの id。画面の［テンプレートで発行する］・［続きから］と、コマンドの `nfcts issue` は、同じ id の番号を続ける。
- コマンドの次の番号 = max（テンプレートの `start`、`cli-issue-progress.json` の `next`、発行台帳（`issue-log.json`）のその id の最大 + `step`）。
- 画面の次の番号 = max（画面に入れた「最初の番号」、その起動中に画面がその id で発行した続き、発行台帳のその id の最大 + `step`、`cli-issue-progress.json` の `next`）。画面は始める前に `cli-issue-progress.json` を読む（エンジンの `cliReservation`）。
- **コマンドが書いている途中で終わった番号（予約 = pending）が台帳で片付いていない間は、画面はその id の発行を始めない**（理由を出す。その番号を別のタグに出さないため）。そのタグを確かめてから、コマンドで同じテンプレートを `--resolve-pending void` を付けて実行する（下の「予約」）。台帳にその番号の発行済み・欠番の記録があれば、片付いたとみなして始める。`cli-issue-progress.json` を読めないときも始めない（ファイルを確かめる）。
- 番号は戻さない。画面の［最初からやり直す…］は、今までどおり新しい id で「最初の番号」から始める（確認つき。テンプレートの番号の続きとは別の番号になる）。
- 画面の一括発行の実行中は、コマンドの `issue` は終了コード 13（BUSY・`gui-issuing`）。コマンドの 1 枚の発行中は、画面の開始が「使用中」で断られる。

**番号が重ならないのは、同じ PC・同じ userData で、同じテンプレート（同じ id）を使い、`step` が 0 でないとき。** 次のときは重なりうる:

- 別の PC、または別の userData（`--user-data-dir`・`npm run cli` の開発用の分離）で発行した番号は、互いに知らない。
- 発行台帳は 5000 件までで、古いものから消える。消えた番号のうち、**画面が発行したもの**は、コマンドも、起動し直した後の画面も知らない（コマンドが発行したものは `cli-issue-progress.json` の `next` が覚えている）。
- `step` が 0 なら、すべてのタグが同じ番号（もともと重なる。予約があっても画面は止めない）。
- テンプレートの `id` を変えた（［テンプレートとして保存］で新しいファイルにした、手で書き換えた）。番号は id ごと。

### 予約（pending）

- コマンドは `cli-issue-progress.json`（userData）に、テンプレートの id ごとの次の番号・CSV の次の行・**書く直前の予約（pending）**を持つ（台帳は 5000 件で古いものから消えるため、二重に守る）。
- 書いている途中でコマンドが強制終了されると、予約が残る。次の実行で、台帳にその（ジョブ・UID・番号）の発行済みがあれば済みとして進め、欠番の記録があれば進める。どちらも無ければ終了コード 34（PENDING_UNRESOLVED）で止まる。そのタグを確かめてから `--resolve-pending void` を付けると、その番号を欠番として台帳に記録して続ける。「発行済みとして確定」はしない（確かめていない発行を台帳に書かない）。
- 発行した後に `cli-issue-progress.json` だけ保存できなかったときは、発行の結果（終了コード 0 など）はそのままで、警告 `PROGRESS_NOT_SAVED` が「タグには書き込み、発行した」と伝える。次の実行は台帳から番号と予約を確かめる（次に出る番号を確かめる）。

### 行

- **CSV の行の続きは、画面とコマンドで別々**（混ざらない）。コマンドの行は `cli-issue-progress.json`（`--csv` のとき、CSV の中身の SHA-256 が同じ間だけ続ける）か、`--request` の `row`（記憶を使わない）だけで決まる。画面の行は、その起動中の画面の実行だけで決まる。
  - 前は、画面のアプリに任せたコマンドの行が、画面のエンジンのメモリの続きに引き上げられ、`row` を渡す 2 回目から終了コード 33（ROWS_EXHAUSTED）になる・別の行を書く、ことがあった（2026-11-22 に直した）。
- 画面の［テンプレートで発行する］は、同じ起動中に同じ CSV（中身が同じ）でそのテンプレートを発行していれば、使った行の続きから始める。別の CSV なら、画面で指定した行から始める。
- 画面とコマンドで同じ CSV を交互に使うときは、どの行をどちらで発行するかを運用で分ける（コマンドは `--row` で始める行を明示するか、行を `--request` の `row` で 1 行ずつ渡す）。

## 5. コマンドで使うときの違い

- 重複は**常に**断る（`skipDuplicateUid` が `false` でも）。置いたまま 2 回呼ばれても二重に発行しない（終了コード 30）。
- 照合は**常に**する（`verify` が `false` でも）。
- `requireBlank` は、ファイルの値か `--require-blank` のどちらかがオンなら効く。
- `--preview` と `--dry-run` は同じで、次の番号・行・値を出すだけ（タグを使わない・リーダーを取らない・台帳と進み具合を変えない）。入力（§3）が足りない・名前が違うときは、`--preview` でも終了コード 2。
- 開けないファイル・使えない CSV（UTF-8 でない・列が足りない・中身が前回と違うのに `--row` が無い）は終了コード 5（TEMPLATE_INVALID）。`nfcts check-template <ファイル> [--csv <ファイル>]` で、タグを使わずに確かめられる（すべての行を試す）。

## 6. 例（架空の値）

社員証（データスキーマ・連番・CSV の班）:

```json
{
  "format": "nfc-tag-studio/issue-template",
  "version": 1,
  "id": "tpl-0a1b2c3d4e5f",
  "name": "社員証 2026",
  "kind": "NTAG215",
  "template": {
    "type": "schema",
    "schema": {
      "format": "nfc-tag-studio/schema",
      "version": 1,
      "id": "emp",
      "name": "社員ID",
      "description": "",
      "tagKinds": ["NTAG215"],
      "area": { "mode": "raw", "startUnit": 4 },
      "size": 6,
      "fields": [
        { "id": "emp", "label": "社員ID", "type": "uint", "offset": 0, "length": 4, "source": { "kind": "sequence", "offset": 0 }, "endian": "be" },
        { "id": "grp", "label": "班", "type": "ascii", "offset": 4, "length": 2, "source": { "kind": "csv", "column": "group" } }
      ],
      "createdAt": "2026-11-22T00:00:00.000Z",
      "updatedAt": "2026-11-22T00:00:00.000Z"
    },
    "inputs": {}
  },
  "sequence": { "start": 1001, "step": 1 },
  "csv": { "columns": ["group"] },
  "options": { "verify": true, "requireBlank": true, "skipDuplicateUid": true },
  "mifare": null,
  "savedAt": "2026-11-22T00:00:00Z",
  "appVersion": "0.1.3"
}
```
