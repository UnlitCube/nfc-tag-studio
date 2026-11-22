# コマンド `nfcts`（ほかのアプリから NFC Tag Studio を使う）

ほかのアプリ（業務システム・RPA・スクリプト）から、NFC Tag Studio にタグの読み書きをさせるための入口です。連携する人向けの正はこの文書です（設計の決定は [DESIGN.md](DESIGN.md)）。

- できること: タグを読む（JSON）、NDEF（URL・テキストなど）を書く、ページ・ブロックを 16 進で書く、一括発行のテンプレートで 1 枚を発行する。
- 呼ぶ側の言語は問いません。exe を引数の配列で起こし、標準出力（stdout）の JSON と終了コードを読みます。
- ライブラリ（DLL・npm のパッケージ）はありません。

> 例の UID（`04A1B2C3D4E5F6`）・URL（`example.com`）・置き場所（`C:\Tools\NFC Tag Studio\`）は架空の値です。

---

## 1. 入口

```
"C:\Tools\NFC Tag Studio\NFC Tag Studio.exe" [--user-data-dir=<フォルダ>] --cli -- <コマンド> [引数…]
"C:\Tools\NFC Tag Studio\NFC Tag Studio.exe" --cli -- --request -        ← プログラムにはこちらを勧めます（要求は標準入力の JSON）
```

- 使えるのは **zip 版**（展開したフォルダ）の `NFC Tag Studio.exe` と、同じフォルダの `nfcts.cmd` だけです。ポータブル版の exe（`…-portable.exe`）からは使えません（終了コード 2、reason `portable`）。
- **`--cli` の後に `--` が必要です。** `--` より後ろだけをコマンドの引数として読みます。`--` が無いと終了コード 2（`missing-separator`）。
  - `--` より前に書いてよいのは `--user-data-dir=<フォルダ>` だけです（Chromium の引数）。`--` の後ろに書くと 2。
  - 理由: 外から受けた文字列が Chromium の引数（例 `--type=renderer`）として読まれると、JSON を出す前にプロセスが落ちるためです。
- **外から受けた文字列（URL・テキスト・CSV の値）は、引数ではなく `--request` の JSON で渡してください。** 値が `--inspect` や `--remote-debugging-port` で始まると、アプリの起動時の番人が JSON を出さずに終了コード 1 で止めます（安全のため弱めません）。
- 窓は出ません。
- PATH への追加は利用者がします（zip を展開したフォルダを PATH に足すと、cmd から `nfcts` で呼べます）。

### 1.1 `nfcts.cmd`（人が cmd から打つ用）

```bat
nfcts read --wait 30
nfcts write-ndef --url https://example.com/m/1001 --expect-uid 04A1B2C3D4E5F6
echo %ERRORLEVEL%
```

- `nfcts.cmd` は先頭に `--text`（人向けの表示）を付けて exe を呼びます。`--json` を付けると JSON に戻ります（後に書いた方が勝ちます）。
- `&`・`%`・`^` を含む URL は cmd の規則で壊れることがあります。`--request <ファイル>` で渡してください。
- **プログラムから `nfcts.cmd` を起こさないでください。** Node 18.20.2 以降は `shell` なしで .cmd を起こせず（CVE-2024-27980）、`%*` の展開で引数が注入されうるためです（BatBadBut）。プログラムからは exe を直接起こします。

### 1.2 呼び方ごとの届き方（Windows）

| 呼び方 | 終わるまで待つか | stdout | 終了コード |
|---|---|---|---|
| プログラムが exe を引数の配列で起こし、stdout をパイプで受ける（Python の `subprocess.run(capture_output=True)`、Node の `execFile`・`spawn`、C# の `Process` と `RedirectStandardOutput`、Go の `exec.Command`） | 待つ | 届く（先頭に空行が付く） | 届く |
| `nfcts.cmd`（cmd の画面・バッチから） | 待つ | 出る | `%ERRORLEVEL%` |
| cmd の画面から exe を直接打つ | **待たない**（プロンプトがすぐ戻る） | 後から画面に混ざる | 取れない |
| PowerShell で結果を変数に受ける（`$o = & $exe … \| Out-String`） | 待つ | 受けられる | `$LASTEXITCODE` |
| PowerShell で出力を受けずに `& $exe …` | **待たない** | 後から混ざる | 入らない |
| PowerShell の `Start-Process -Wait -PassThru -NoNewWindow` | 待つ | 出る | `$p.ExitCode` |

- 2026-11-22 に開発用の Electron で測った結果です。配布物（fuse つきの exe）でも同じかは、リリースの検査（`smoke:cli-packaged`）で確かめます。対話の cmd で exe を直接打ったときの動きは推測です（GUI のアプリは待たない、という Windows の規則から）。
- PowerShell 5.1 は UTF-8 の日本語を化けさせます。JSON は既定で ASCII だけ（日本語は `\uXXXX`）なので、化けても壊れません（3.1）。

---

## 2. コマンドと引数

### 2.1 コマンドの一覧

| コマンド | 主な引数 | 書くか | タグに送るもの |
|---|---|---|---|
| `help [コマンド]` | — | しない | なし |
| `version` | `--diagnostics` | しない | なし |
| `list-readers` | — | しない | **なし**（リーダーの一覧と ATR だけ） |
| `list-keys` | — | しない | なし（MIFARE の鍵の id・ラベル・伏字。鍵そのものは出さない） |
| `read` | `[--key-id <id>]… [--key-label <ラベル>]… [--no-data] [--kind <種類>] [--details]` | しない | 識別・読み取り |
| `write-ndef` | `(--url <URL> \| --text-record <文> [--text-lang <言語>])…` / `--records <ファイル\|->` / `--clear`、`[--key-id …]` | する | 読む → 書く → 照合 |
| `write-units` | `--kind <種類>`（必須）、`--unit <番号>=<hex>…` か `--start <番号> --hex <hex>`、`--expect-uid <hex>` か `--any-tag`（どちらか必須）、`[--allow-protected] [--allow-irreversible]` | する | 読む → 書く → 照合 |
| `issue` | `--template <x.nfcissue>`、`[--csv <ファイル> [--row <N>]]`、`[--require-blank]`、`[--resolve-pending void]`、`[--preview]` | する（`--preview` は書かない） | 発行エンジン |
| `check-template` | `<x.nfcissue> [--csv <ファイル>]` | しない | なし |

- 種類（`--kind`・`--simulator`）は `NTAG213`・`NTAG215`・`NTAG216`・`NTAG203`・`MIFARE_CLASSIC_1K`・`MIFARE_CLASSIC_4K`・`FELICA_LITE_S`。
- `NTAG203`（旧世代の 42 ページ）にはパスワード・型番・署名・NFC カウンタが無い: `secrets.ntagPassword` は送らずに警告 `PASSWORD_IGNORED`、`read --details` は型番などを読まずに警告 `DETAILS_UNAVAILABLE`。ページ 2・3・40（ロック・CC）と 41（片方向のカウンタ）は保護単位で、どれも取り消せない変更（`--allow-protected`・`--allow-irreversible`）。
- **`read --kind <種類>` は、種類を確かめられないタグにだけ使えます**（画面のホームで「対応していません」「読み取れません」と出るタグ。画面の［種類を手で指定］と同じ）。
  - 種類が分かっているタグには使えません（2、`kind-identified`。何も送らない）。IC カード（マイナンバーカードなど）には 14（`ic-card`。UID の取得のほか何も送らない）。
  - 指定はその 1 回の読み取りの間だけです。読み終われば、成功でも失敗でも元に戻ります（画面のアプリが実行したときも、画面に残りません）。`--new-tag` と合わせると、新しく置いたタグに当てます。
  - 結果の `tag.kindSource` は `"manual"` になります。
  - **種類を手で指定したタグには、`write-ndef`・`write-units`・`issue` は書きません**（14、`manual-kind`）。種類が推測のままだと、ロック・設定のページの位置を取り違えるためです。
- 作らないもの: 消去・完全初期化のコマンド、生の APDU を送るコマンド、UID を書き換える道（I1・I2）、MIFARE の生の鍵を渡す道（鍵はアプリに登録したものを id かラベルで挙げるだけ）。
- テキストのレコードは `--text-record` です。`--text` は出力の形（人向け）なので、`write-ndef --text hello` は終了コード 2 になります（書き間違いで別のものを書かないため）。

### 2.2 共通の引数（`--` の後）

| 引数 | 既定 | 意味 |
|---|---|---|
| `--json` / `--text` | `--json` | stdout の形。後に書いた方が勝つ |
| `--utf8` | オフ | JSON の非 ASCII を `\uXXXX` に逃がさない |
| `--language ja\|en` | アプリの設定 | 人向けの文の言語 |
| `--request <ファイル\|->` | — | 要求を JSON で渡す（2.3）。`-` は標準入力 |
| `--result-file <パス>` | — | 結果の JSON をファイルにも書く（一時ファイルに書いてから名前を変える） |
| `--reader <名前\|auto>` | アプリの設定で選んだリーダー、無ければ auto（`--simulator` のときは設定を見ない） | 完全一致を優先し、次に大小文字を無視した部分一致がちょうど 1 つのもの |
| `--wait <秒>` | 0 | タグを待つ時間。0 = 今置かれているタグだけ（識別が落ち着くまで最大 3.5 秒は待つ）。最大 300 |
| `--new-tag` | オフ | 置いてあるタグは使わず、離されてから新しく置かれたタグを使う（`--wait` が要る） |
| `--expect-uid <hex>` | — | `:`・空白・`-` を除いて大文字で比べる。違うタグなら待たずに 15 |
| `--dry-run` | オフ | 書き込み系: 読んで計画を出すだけで書かない（0、`wrote:"none"`） |
| `--no-verify` | オフ | 書いた後の照合を省く。**PaSoRi など storage 方式のリーダーでは効かない**（常に照合する） |
| `--timeout <秒>` | wait + 30 | 全体の締め切り。書いている途中では切らない |
| `--lock-wait <秒>` | 0 | 別のコマンドがリーダーを使っているとき、空くのを待つ時間 |
| `--simulator [種類]` | オフ | 仮想リーダーだけを使う（アプリの設定で選んだリーダーは見ない）。PC/SC を使わない。画面のアプリが起動していても、このプロセスだけで実行する。毎回、工場出荷時の仮想タグが置かれた状態から始まる |
| `--sim-state <ファイル>` | — | `--simulator` のとき、仮想タグ（種類・UID・中身）をファイルから読み、終わったら書き戻す（呼ぶ側の CI で「書く → 別の呼び出しで読む」を試せる） |
| `--quiet` | オフ | stderr の人向けの進み具合を出さない |
| `--progress ndjson` | オフ | stderr に 1 行 1 つの JSON で進み具合を出す（3.4） |
| `--diagnostics` | オフ | stderr に診断の行を出す（秘密は出ない） |

- 知らない引数は 2（`unknown-option`）。Chromium・Node と重なる名前（`--lang`・`--type`・`--inspect…`・`--remote-debugging-…`・`--js-flags`・`--no-sandbox`・`--enable-…`・`--disable-…`・`--v`・`--user-data-dir`）は 2（`reserved-option`）。
- **秘密を引数に書くと止まります**: `--password`・`--pwd`・`--pin`・`--pack`・`--key-hex`・`--secret`（と、末尾がこれらの名前）は、値を一切出さずに 2（`secret-in-argv`）。`write-units` で NTAG の PWD・PACK のページや MIFARE のセクタトレーラ（鍵）を `--unit` / `--hex` で書くのも同じです（`--request` で渡します）。

### 2.3 `--request`（要求を JSON で渡す）

```json
{
  "command": "write-ndef",
  "reader": "auto",
  "wait": 10,
  "expectUid": "04A1B2C3D4E5F6",
  "records": [{ "kind": "uri", "uri": "https://example.com/m/1001?a=1&b=2" }]
}
```

- キーは引数の名前を camelCase にしたもの（`expectUid`・`dryRun`・`noData`・`keyIds`・`textRecord` …）。引数にコマンドが無ければ `command` を使います。
- 引数と JSON の両方に同じものがあり、値が違えば 2（`conflict`）。同じなら構いません（例外: `--json` / `--text` は引数が勝ちます）。
- UTF-8 で 1 MB まで（BOM は可）。UTF-8 でなければ 2（`not-utf8`。ファイルでも標準入力でも）。標準入力は `--request -` を指定したときだけ読みます。
- 相対パスは、コマンドを起こしたときのカレントフォルダから解決します。
- コマンドごとの構造化した値:
  - `write-ndef`: `records`（NDEF のレコードの配列。下の形）、または `url`・`textRecord`（文字列か配列）と `textLang`。`--records <ファイル|->` のファイルは、同じ配列（か `{ "records": [...] }`）。
  - `write-units`: `edits: [{ "start": 4, "hex": "CAFEBABE" }]`、`unit: ["4=CAFEBABE"]`、または `start` と `hex`。
  - `issue`: `row`（`{{csv:列}}` に入る 1 行。例 `{"member_no":"1001"}`）・`inputs`（`{{input:名前}}` に入る値）。CSV の行番号は `csvRow`（引数の `--row`）。個人の情報を引数に載せないため、行は `row` で渡すのが主です。
- レコードの形（省いた欄は既定で埋まります）:

| kind | 欄 |
|---|---|
| `uri` | `uri` |
| `text` | `text`、`lang`（既定 `en`）、`encoding`（`utf8` / `utf16`、既定 `utf8`） |
| `wifi` | `ssid`、`auth`（既定 `wpa2-personal`）、`encryption`（既定 `aes`）、`password`、`hidden` |
| `vcard` | `fields: { name, org?, title?, tel?, email?, url?, address?, note? }` |
| `mime` | `mimeType`、`payloadText` か `payloadHex` |
| `aar` | `packageName` |
| `external` | `domainType`（例 `example.com:type`）、`payloadText` か `payloadHex` |
| `smartposter` | `uri`、`title`、`lang` |
| `raw` | `tnf`（0〜7）、`typeHex`、`idHex`、`payloadHex` |
| `empty` | — |

#### 秘密（NTAG のパスワード）

```json
{ "command": "read", "secrets": { "ntagPassword": "11223344" } }
```

- 渡し方は `--request` の `secrets.ntagPassword`（8 桁の 16 進）だけです。引数・環境変数では受けません（タスクマネージャー・監査ログ・PowerShell の履歴に残るため）。
- 使えるのは `read`・`write-ndef`・`write-units`。ほかのコマンドに付けると 2。
- `write-ndef`・`write-units` は、書く前の読み取りにもこのパスワードを使います。NDEF の領域がパスワードで保護されていても（AUTH0 より後ろ）、正しいパスワードがあれば `write-ndef` で書けます。パスワードが無いときは 16（`password`）。
- 出力・履歴・診断の行に、パスワードは出ません。

---

## 3. 出力

### 3.1 stdout と stderr の約束

- **stdout には JSON の値が 1 つだけ出ます。** 前に空行（`\r\n`）が付くことがあります（Electron が出す）。JSON のパーサーは空白として読むので、そのまま `JSON.parse` / `json.loads` できます。行ごとに読む呼び手は空行を飛ばしてください。
- 既定で、U+0080 以上の文字を `\uXXXX` に逃がします（ASCII だけ）。`--utf8` で逃がしません。`--text` の人向けの表示は UTF-8 です。
- stderr には人向けの文（「タグをリーダーの上に置いてください（最大 10 秒）。」）、`--progress ndjson` の行、`--diagnostics` の行が出ます。**stderr は機械で読む契約にしません**（Chromium の雑音が混ざりうる）。`--progress` は `{"type":` で始まる行だけを読んでください。

### 3.2 JSON の形（`format: "nfc-tag-studio/cli-result"`・`version: 1`）

```json
{
  "format": "nfc-tag-studio/cli-result", "version": 1, "app": "0.1.3",
  "ok": true, "command": "write-ndef", "exitCode": 0,
  "error": null,
  "via": "local",
  "reader": { "name": "SONY FeliCa Port/PaSoRi 4.0 0", "virtual": false, "driver": "storage", "reason": "auto-card" },
  "tag": { "uid": "04A1B2C3D4E5F6", "kind": "NTAG215", "kindSource": "cc", "uidStable": true, "atr": "3B8F80…", "cardType": { … } },
  "wrote": "all",
  "write": { "planned": [4,5,6], "written": [4,5,6], "failed": [], "notAttempted": [],
             "verified": true, "mismatched": [], "aborted": null, "uid": "04A1B2C3D4E5F6" },
  "result": { "messageBytes": 24, "capacity": 492, "changed": true, "previous": { "state": "empty", "count": 0 }, "plan": [ … ] },
  "warnings": [],
  "elapsedMs": 1180
}
```

- 失敗のとき: `ok:false`、`error: { code, cause, reason, message, detail }`。
  - `code`: 3.3 の名前。`cause`: 元の誤り（`aborted` や `failed[0].error`）。`reason`: 細かい理由（下の表）。`message`: 人向けの文（`--language` / アプリの設定の言語）。
  - `detail`: 診断用（単位の番号・SW など）。鍵・パスワード・引数の値は入りません。
- `via`: どこで実行したか。`local`（このプロセス）、`gui`（起動中の画面のアプリが実行した。4.1）、`gui-handover`（このプロセスで始めたが、書く前に画面のアプリが起動したので任せ直した）。
- `wrote`・`write` は書き込み系（`write-ndef`・`write-units`・`issue`）だけにあります。`write` は書き込みを始めなかったとき `null`。
- `tag.uid` は、IC カード（マイナンバーカードなど）では `null`、`uidStable:false` です（置くたびに変わるので、カードを見分ける値として使わない）。
- コマンドごとの `result`:
  - `read`: `image`（`kind`・`unitSize`・`unitCount`・`data`（16 進。`--no-data` で無し）・`unitStatus[]`（`ok`・`denied` …）・`redacted[]`（鍵・パスワードの欄を 00 にした単位））、`ndef`（`state`: `records`・`empty`・`none`・`unreadable`・`invalid`・`unsupported`。`records` のときは `records[]`）、`ntag`（`--details` の型番・カウンタ・署名。パスワードを渡したときは `auth`: `accepted`＝タグがパスワードを受け付けた・`rejected`＝断った・`null`＝送らなかった）、`mifare`（セクタを開けた鍵のラベル）、`felica`。
  - `write-ndef`: `messageBytes`・`capacity`・`changed`・`previous`・`plan[]`（`unit`・`before`・`after`）。
  - `write-units`: `plan[]`、`protectedUnits[]`、`irreversible[]`（`unit`・`code`）、`forbiddenUnits[]`、`changed`。`--dry-run` では `dryRun:true` と、書くときに足りない旗（`gates`: `{ code, reason }` か `null`）。指定したページ・ブロックに読み取れなかったものがあって断ったときは `unreadable[]`（その番号）だけ。
  - `list-readers`: `service`・`serviceMessage`・`readers[]`（`name`・`likelyContactless`・`virtual`・`cardPresent`・`inUse`・`rawSession`・`atr`・`cardType`）・`autoPick`。
  - `list-keys`: `keys[]`（`id`・`label`・`masked`・`builtin`）。
  - `version`: `app`・`electron`・`isPackaged`・`cliFormat`・`cliFormatVersion`（`--diagnostics` で `node`・`chrome`・`platform`・`arch`・`pid`・`via`）。
  - `help`: `topic`・`commands`・`text`。
  - `issue`: [ISSUE-TEMPLATE-FORMAT.md](ISSUE-TEMPLATE-FORMAT.md) と設計（`outcome`・`reason`・`jobId`・`seq`・`row`・`values`・`entryId`・`voided[]`・`next`）。
- 秘密を含む単位（NTAG の PWD・PACK、MIFARE のトレーラの鍵）は、計画の `before` / `after` を `null`（`redacted:true`）にし、読み取りの `data` では 00 にします。
- 版の約束: 足すのはキーの追加だけです。意味を変えるときは `version` を上げます。終了コードと形は、リリースした後は公開の API として変えません。

### 3.3 終了コード

規則: **0 = 済んだ。20〜23 = タグを確かめる必要がある（書きかけ）。それ以外 = 何も書いていない（原因を直してやり直してよい）。**

| 終了 | code | 意味 | wrote |
|---|---|---|---|
| 0 | — | 成功（`changed:false` = 書く所が無かった、も含む） | all / none |
| 1 | INTERNAL | 書く前の予期しない誤り | none |
| 2 | USAGE・INVALID_INPUT | 引数・JSON・16 進・レコードの誤り、`--` が無い、ポータブル版、秘密を引数に書いた、種類が分かっているタグに `--kind`、テンプレートの `{{input:名前}}` の値が無い | none |
| 3 | APP_RUNNING | 別のコマンドがリーダーを使っている（`--lock-wait` で待てる）。画面のアプリが別のユーザーデータで動いている（`gui-other-data`） | none |
| 4 | — | （使いません。欠番） | — |
| 5 | FILE_ERROR・TEMPLATE_INVALID | ファイル・テンプレート・CSV（UTF-8 でないものを含む） | none |
| 10 | NO_SERVICE・NO_READER | リーダーが無い・NFC のリーダーでない機器・選んだリーダーがつながっていない・画面のアプリが仮想リーダーを使っている（`gui-virtual-reader`） | none |
| 11 | NO_CARD | 待ってもタグが置かれなかった | none |
| 12 | CARD_REMOVED・CARD_UNRESPONSIVE | 書く前に離れた・応答しない | none |
| 13 | READER_IN_USE・BUSY | ほかのアプリがリーダーを使っている。画面のアプリが別の要求・一括発行・自分の読み書きを実行中（`gui-busy`・`gui-issuing`・`gui-ui-busy`） | none |
| 14 | UNSUPPORTED_TAG・KIND_MISMATCH | 種類が違う・対応していない（IC カードを含む）・種類を手で指定したタグには書かない（`manual-kind`） | none |
| 15 | UID_MISMATCH | `--expect-uid` と違う | none |
| 16 | ACCESS_DENIED・AUTH_FAILED・READER_NO_AUTH | 鍵・パスワードが要る、パスワードを使えない、読み取れなかった所に書こうとした | none |
| 17 | PROTECTED_UNIT・FORBIDDEN_UNIT・INVALID_ACCESS_BITS・ADVANCED_REQUIRED・IRREVERSIBLE | 方針で断った（UID・保護領域・取り消せない変更） | none |
| 18 | READ_FAILED | 読み取りに失敗 | none |
| 19 | WRITE_FAILED・NDEF_TOO_LARGE・NDEF_NOT_FORMATTED・LOCKED | 書けなかった（入りきらない・NDEF の領域が無い・ロック済み） | none |
| 20 | WRITE_PARTIAL | 途中で離れた・断られた（`written`・`notAttempted` を見る） | partial |
| 21 | VERIFY_FAILED | 全部送ったが、読み直すと違う（`mismatched`） | partial |
| 22 | NOT_VERIFIED | 全部書いたが、照合の前に離れた | all（`verified:false`） |
| 23 | WRITE_UNKNOWN | 書き込み中の予期しない誤り。書けたか分からない | unknown |
| 30 | DUPLICATE_UID | 一括発行: 発行済みのタグ | none |
| 31 | NOT_BLANK | 一括発行: 空でないタグ（`--require-blank`） | none |
| 32 | ROW_INVALID | 一括発行: この行からは作れない（履歴に残し、行を進めた） | none |
| 33 | ROWS_EXHAUSTED | 一括発行: CSV の行を使い切った | none |
| 34 | PENDING_UNRESOLVED | 一括発行: 前回が書いている途中で終わったまま（`--resolve-pending void`） | none |
| 130 | CANCELLED | Ctrl+C・`--timeout`（書く前に止めた） | none |

主な `reason`:

| reason | 意味 |
|---|---|
| `missing-separator`・`unknown-command`・`unknown-option`・`missing-option`・`bad-value`・`conflict`・`reserved-option`・`request-too-large` | 引数・JSON の誤り（2） |
| `not-utf8` | `--request` の JSON が UTF-8 でない（2） |
| `secret-in-argv` | 秘密を引数に書いた（2）。値は出さない |
| `portable` | ポータブル版の exe から呼んだ（2） |
| `kind-identified` | 種類が分かっているタグに `read --kind` を使った（2）。何も送っていない |
| `missing-input` | 一括発行: テンプレートの `{{input:名前}}` に入れる値が `inputs` に無い（2）。何も書いていない |
| `not-contactless` | NFC のリーダーではない機器（USB トークン・YubiKey など）を選んだ（10）。何も送っていない |
| `selected-missing` | 設定で選んだリーダーがつながっていない（10） |
| `reader-not-found`・`reader-ambiguous` | `--reader` に当たるリーダーが無い・2 つ以上ある（10） |
| `gui-virtual-reader` | 画面のアプリが仮想リーダーを使っている（10）。何も送っていない（4.1） |
| `ic-card` | IC カード（14）。UID の取得のほか何も送っていない |
| `manual-kind` | 種類を手で指定したタグ（`read --kind`・画面の［種類を手で指定］）には書かない（14） |
| `password` | 書く所がパスワードで保護されていて、パスワードが無い（16） |
| `unreadable` | 読み取れなかったページ・ブロックに書こうとした（16）。`write-units` は、指定した所に 1 つでもあれば、同じ値を書く場合でも全部を断る |
| `needs-allow-protected`・`needs-advanced-mode`・`needs-expect-uid` | 保護領域の関門が足りない（17） |
| `needs-allow-irreversible` | 取り消せない変更に `--allow-irreversible` が無い（17） |
| `refused-before` | このタグが前に同じパスワードを断った。送っていない（16） |
| `no-secure-storage` | この PC ではパスワードの記録を暗号化できない。送っていない（16） |
| `cli-running`・`gui-other-data`・`gui-busy`・`gui-issuing`・`gui-ui-busy`・`gui-started` | 別のコマンド・画面のアプリとの関係（3・13・130。4.1） |
| `timeout`・`interrupted` | `--timeout`・Ctrl+C（130） |

### 3.4 進み具合（`--progress ndjson`、stderr）

1 行に 1 つの JSON で、次の `type` が出ます。

```
{"type":"waiting","reader":"SONY FeliCa Port/PaSoRi 4.0 0","waitMs":10000,"newTag":false}
{"type":"tag","uid":"04A1B2C3D4E5F6","kind":"NTAG215"}
{"type":"writing","uid":"04A1B2C3D4E5F6","units":3}
{"type":"done","ok":true,"exitCode":0}
```

- `remove-tag`: `--new-tag` のとき、置いてあったタグが離れるのを待っている間に 1 回出ます（`issue` の `--new-tag` も同じ）。発行・書き込みの後には出ません。`uid` は、IC カードでは `null` です。
- **`writing` が出た後は、プロセスを強制終了しないでください**（書きかけが残ります）。Ctrl+C と `--timeout` は、書いている途中なら書き終えてから終わります。

---

## 4. 安全の約束

### 4.1 画面のアプリが起動しているとき

- 画面のアプリ（NFC Tag Studio の窓）が起動していれば、**コマンドの要求は画面のアプリが受けて実行します**（`via:"gui"`）。リーダーを 2 つのプロセスで同時に使わないためです。結果と終了コードは同じ形です。
  - 画面のアプリは、そのとき画面で使っているリーダーを使います。リーダーを切り替えません。`--reader` で別のリーダーを指定すると 10（`reader-not-found`）。
  - **画面のアプリが仮想リーダーを使っているときは実行しません**（10、`gui-virtual-reader`。何も送らない）。本物のタグのつもりの要求が仮想のタグに書いて 0 を返したり、一括発行が仮想の UID を本物の発行履歴に残したりしないためです。本物のタグを使うときは画面で仮想リーダーをオフにし、仮想のタグで試すときは `--simulator` を付けます（画面のアプリとは別に、このプロセスだけで実行します）。
  - 画面のアプリが別の要求や一括発行、画面自身の読み書きを実行中なら 13（`gui-busy`・`gui-issuing`・`gui-ui-busy`）。逆に、コマンドの要求を実行している間は、画面の書き込みと一括発行の開始を止めます（同じタグに両方が書かないため）。
  - 画面のアプリが別のユーザーデータ（`--user-data-dir` で別のフォルダを指定した、`npm run cli` の開発用の分離、別のユーザーが起動した画面）で動いているときは、任せず、このプロセスでも実行しません（3、`gui-other-data`）。本物の発行履歴・鍵・設定を、別のフォルダを指定した呼び出しが使わないためです。画面のアプリを閉じてから呼びます。
  - 同じユーザーデータかどうかは、ユーザーデータのフォルダの `owner-secret`（乱数。無ければ最初に作る）で確かめます。コマンドは画面のアプリに乱数を送り、画面のアプリはこの秘密で作った答えを返します。合わなければ任せません（`gui-other-data`）。ほかのユーザー（同じ PC の別のアカウント）はこの秘密を読めないので、パイプの名前を先に取っても、要求（パスワードを含みうる）を受け取れません。
  - 上級者モードは画面のアプリの設定です。
  - `read --kind` の指定は、読み終われば画面のアプリでも元に戻ります（画面の運用者が次に置くタグには残りません）。
  - 画面には「別のアプリから書き込みました」と知らせが出ます（中身・秘密は出しません）。
- コマンドが実行している途中に画面のアプリが起動したら、書く前ならコマンドは止めて画面のアプリに任せ直します（`via:"gui-handover"`）。書いている途中なら書き終えてから譲ります。
- 別のコマンドがリーダーを使っているときは 3（`cli-running`）。`--lock-wait <秒>` で空くのを待てます。
- 呼び出し元のアプリ自身が同じリーダーを開いていると、混ざります。**呼んでいる間、呼び出し元はリーダーを開かないでください。**

### 4.2 守ること（I1〜I6）

- **UID は書きません。** `write-units` で UID のページ・MIFARE の block 0 を含めると、全部を書かずに 17（`FORBIDDEN_UNIT`）。生の APDU を送るコマンドもありません。
- **NFC のリーダーでない機器には何も送りません。** USB トークン・YubiKey などは、名前で指定されても、設定で選ばれていても断ります（10、`not-contactless`）。`list-readers` はどのリーダーにも APDU を送りません。コマンドがリーダーを決めるまで、どのリーダーにも識別の APDU を送りません。
- **MIFARE の鍵は、既定では公開の標準鍵 3 つだけです。** 運用者の鍵は `--key-id` / `--key-label` で名前を挙げたときだけ使います（`list-keys` で確かめる）。生の鍵は渡せません（`--key-id` に 12 桁の 16 進を書くと、値を出さずに 2）。
- 書く直前にタグを読み、変わる所だけを書きます。`write-units` は、計画で書けない所（UID・ロック済み・読み取れなかった所・鍵 A の分からないトレーラ）が 1 つでもあれば、全部を書かずに断ります（黙って外しません）。
  - 読み取れなかったページ・ブロックは、読み取りの結果では 00 になっています。`write-units` で指定した所に読み取れなかったものがあれば、00 を書く（＝読み取りの結果と同じ値）場合でも断ります（16、`unreadable`）。「書く所が無かった」と 0 を返すことはありません。
- **種類を手で指定したタグには書きません**（14、`manual-kind`）。`read --kind` で読むことはできます。
- **保護領域**（NTAG の CC・ロック・CFG0/CFG1・PWD/PACK、MIFARE のトレーラ、FeliCa の MC）は、次の 3 つがそろったときだけ書きます: 画面の［設定］の上級者モード、`--allow-protected`、`--expect-uid <UID>`（`--any-tag` は不可）。
- **取り消せない変更**（ロックビットを立てる・CC の OTP・CFGLCK・FeliCa の書込保護・MIFARE のトレーラでアクセス条件を二度と変えられなくする＝C1C2C3 が 001・011 以外）は、さらに `--allow-irreversible` が要ります。`--dry-run` は旗が無くても計画と `irreversible[]` を出します（書きません）。
- **NTAG のパスワード**: タグが断ったパスワードは、その PC の記録（ユーザーのフォルダの `refused-passwords.json`。UID もパスワードもハッシュだけ）に残り、同じタグへ同じパスワードを**二度と送りません**（16、`refused-before`）。誤ったパスワードを繰り返し送るとタグがパスワードを受け付けなくなることがある（AUTHLIM）ためです。試し直すときは `--forget-refused-password`（`forgetRefusedPassword: true`）。この PC で記録を暗号化できないときは、パスワードを使う操作をしません（16、`no-secure-storage`）。
- PaSoRi 3.0 などパスワードを送れないリーダーでは、パスワードを黙って飛ばさず 16（`READER_NO_AUTH`）。
- `read --details`（PaSoRi 4.0 の型番・カウンタ・署名）は、その読み取りの間だけリーダーの特別な接続（raw session）を開きます。途中でプロセスが強制終了されても、次に起動した NFC Tag Studio（画面でもコマンドでも）がリーダーを戻します。
- コマンドは設定（`settings.json`）と鍵を読むだけで、書き換えません。鍵の追加・削除もしません。

### 4.3 記録

- コマンドだけで実行したとき、タグを使ったコマンドは 1 回ごとに、ユーザーのフォルダの `cli-history.jsonl` に 1 行を残します: `{ at, command, via, readerName, uid, kind, ok, code, wrote, units }`。中身のバイト・NDEF の文字列・秘密は書きません。
- 行は足すだけです（1 行を 1 回の追記で書く）。2000 行を 4 分の 1 超えたら（2500 行）、古いものを消して 2000 行に戻します。
- 画面のアプリが実行したときも、同じファイルに残します（`via:"gui"`）。`--simulator` のコマンドと画面のアプリのように、2 つのプロセスが同時に書いても行は消えません。ただし、古い行を消す間（500 回の記録に 1 回、数ミリ秒）に別のプロセスが足した 1 行は、消えることがあります。記録に失敗しても、コマンドの結果は変わりません。

### 4.4 呼ぶ側が気をつけること

- `read` の結果と `--records` には、タグの Wi-Fi のパスワードがそのまま入ります。呼ぶ側のログに残さないでください。
- 一括発行のテンプレートも、Wi-Fi のパスワードを含みうる秘密の資料として扱ってください。
- PowerShell 5.1 で出力を受けずに `& $exe …` と書くと、終わりを待たずに次の行へ進みます。必ず変数に受けるか `Start-Process -Wait` を使ってください。

---

## 5. 例

```python
# Python
import json, subprocess
exe = r"C:\Tools\NFC Tag Studio\NFC Tag Studio.exe"
req = {"command": "write-ndef", "wait": 10, "expectUid": "04A1B2C3D4E5F6",
       "records": [{"kind": "uri", "uri": "https://example.com/m/1001"}]}
p = subprocess.run([exe, "--cli", "--", "--request", "-"], input=json.dumps(req).encode("utf-8"), capture_output=True)
res = json.loads(p.stdout)           # 先頭の空行は JSON の空白として読める
print(p.returncode, res["ok"], res["error"])
if 20 <= p.returncode <= 23:
    print("書きかけの可能性があります。タグを確かめてください")
```

```js
// Node
const { execFile } = require('node:child_process');
const exe = 'C:\\Tools\\NFC Tag Studio\\NFC Tag Studio.exe';
execFile(exe, ['--cli', '--', 'read', '--wait', '30'], (err, stdout) => {
  const res = JSON.parse(stdout);
  console.log(err ? err.code : 0, res.tag, res.result && res.result.ndef);
});
```

```csharp
// C#
var psi = new ProcessStartInfo { FileName = @"C:\Tools\NFC Tag Studio\NFC Tag Studio.exe", RedirectStandardOutput = true, RedirectStandardInput = true };
foreach (var a in new[] { "--cli", "--", "--request", "-" }) psi.ArgumentList.Add(a);
using var p = Process.Start(psi)!;
p.StandardInput.Write("{\"command\":\"read\",\"wait\":10}");
p.StandardInput.Close();
var json = p.StandardOutput.ReadToEnd();
p.WaitForExit();
Console.WriteLine($"{p.ExitCode} {json}");
```

```powershell
# PowerShell 5.1（出力を変数に受ける。受けないと待たない）
$exe = "C:\Tools\NFC Tag Studio\NFC Tag Studio.exe"
$out = & $exe --cli -- list-readers | Out-String
$res = $out | ConvertFrom-Json
$LASTEXITCODE
$res.result.readers | Select-Object name, likelyContactless, cardPresent
```

```bat
rem cmd（人が打つ）
nfcts read --wait 30
nfcts write-units --kind NTAG213 --unit 4=CAFEBABE --expect-uid 04A1B2C3D4E5F6 --dry-run
echo %ERRORLEVEL%
```

実機なしで試す（呼ぶ側の CI など）:

```bat
"C:\Tools\NFC Tag Studio\NFC Tag Studio.exe" --user-data-dir=%TEMP%\nfcts-ci --cli -- write-ndef --simulator NTAG213 --sim-state %TEMP%\nfcts-ci\tag.json --url https://example.com/a
"C:\Tools\NFC Tag Studio\NFC Tag Studio.exe" --user-data-dir=%TEMP%\nfcts-ci --cli -- read --simulator --sim-state %TEMP%\nfcts-ci\tag.json
```

---

## 6. 困ったとき

| 症状 | 直し方 |
|---|---|
| 終了コード 2（`missing-separator`） | `--cli` の後に `--` を書く |
| 終了コード 1 で JSON が出ない | 引数の値が `--inspect` などで始まっていないか確かめる。外の文字列は `--request` で渡す |
| 3（`cli-running`） | 別のコマンドが終わるのを待つか、`--lock-wait 10` を付ける |
| 10（`not-contactless`） | `list-readers` で `likelyContactless:true` のリーダーを確かめ、`--reader` で指定する |
| 10（`gui-virtual-reader`） | 画面のアプリで仮想リーダーをオフにする。仮想のタグで試すなら `--simulator` を付ける |
| 3（`gui-other-data`） | 画面のアプリを閉じてから呼ぶ（`--user-data-dir` で別のフォルダを使う呼び出しは、画面に任せない） |
| 2（`kind-identified`） | `--kind` を外す（種類が分かっているタグには使えない） |
| 14（`manual-kind`） | 種類を確かめられるタグに替える。画面で［種類を手で指定］していたら戻す |
| 13（`READER_IN_USE`） | ほかのアプリ（呼び出し元を含む）がリーダーを開いていないか確かめる。続けて呼んだ直後なら 1 回やり直す |
| 16（`refused-before`） | パスワードを確かめる。本当にもう一度試すときだけ `--forget-refused-password` |
| 17（`needs-…`） | 画面の［設定］の上級者モード・`--allow-protected`・`--expect-uid`・`--allow-irreversible` を確かめる。まず `--dry-run` で計画を見る |
| 20〜23 | タグを `read` で読み、中身を確かめてから書き直す |
| 日本語が化ける | 既定の JSON は ASCII だけなので壊れない。`--utf8` を付けていたら外す |
| cmd で結果が後から出る | exe を直接打たず `nfcts.cmd` を使う |
| PowerShell で `$LASTEXITCODE` が空 | 出力を変数に受ける（`$o = & $exe … \| Out-String`） |
