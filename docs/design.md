# 字幕制作管理システム 基本設計書

**Subtitle Production Management System — Basic Design Document**

| 項目 | 内容 |
|---|---|
| 版数 | v0.9（ドラフト） |
| 作成日 | 2026-08-01 |
| 最終更新 | 2026-08-02 — 前処理ワークフローを追加（§6.5）、メタデータ取得を ffprobe から MediaConvert Probe API へ変更（§3.1.1） |
| ステータス | 検討中。ARIB-24 の方式は Pending |

---

## 1. システム概要

外部クライアントから映像素材を受領し、自動文字起こしを起点として字幕を制作、複数形式で納品するまでの工程を一元管理するシステム。

**性格づけ**: 処理本数は月10本程度と少量だが、1本あたりの納品形式が多岐にわたり、工程が複雑。スケーラビリティよりも**工程管理の正確さと編集ツールの使い勝手**にコストを投じるべきシステムである。

---

## 2. 要件

### 2.1 利用者

| 区分 | 権限・利用範囲 | 認証 |
|---|---|---|
| 外部クライアント | 素材のアップロード、成果物のダウンロード | **アカウント不要**（搬入／納品トークン） |
| 制作管理者 | 全工程の管理、担当割、本編開始位置設定 | Cognito |
| 字幕制作者 | 割り当てられた案件の編集 | Cognito |
| 校正者 | 誤字脱字チェック、差し戻し | Cognito |

### 2.2 制作対象

- **同一言語字幕（CC・書き起こし）**
- **翻訳字幕（日本語 → 外国語）**

1本の素材から複数種類の字幕を並行制作する。

### 2.3 納品形式

| 形式 | 用途 | 実現手段 |
|---|---|---|
| SRT / VTT | Web配信 | 自作コンバータ |
| **ARIB-24（ARIB STD-B24）** | 地上波・BS/CS 放送 | **保留（§10.1）** |
| TTML / .cap / MXF | 放送・配信納品 | 自作 or 既製品 |

> **MXF で納品する場合、プロファイルごとに音声トラック数の制約がある。**
> 実装時に [さまざまな MXF プロファイルのオーディオ設定要件](https://docs.aws.amazon.com/ja_jp/mediaconvert/latest/ug/output-audio-requirements-for-each-mxf-profile.html) を参照すること。
>
> | プロファイル | 1出力あたりのトラック数 |
> |---|---|
> | Sony XDCAM | 2〜16 の偶数、または音声なし |
> | XDCAM RDD9 | 2 / 4 / 8 |
> | Sony XAVC (RDD32) | 2〜16 の偶数 |
> | D10 (SMPTE-386) | 1、または音声なし |
>
> **これは出力側の要件であり、入力ファイルのどのトラックにセリフがあるかとは無関係**（そちらは §6.5 で音量から判定する）。
| ハードサブ（焼き込み） | 映像に直接合成 | MediaConvert |

### 2.4 素材仕様

- フレームレート: **29.97fps ドロップフレーム**中心
- 処理規模: **月10本程度**

### 2.5 自動文字起こし（決定）

**自社製の WhisperX + 話者分離を、GPU コンテナで実行する。** 外部の ASR API は利用しない。

> **【変更】** 当初は「海外 ASR API（Whisper 等）を利用する」としていたが、自社実装に変更した。
> 素材が AWS の外へ出ないため、放送コンテンツの機密性の面でも有利になる。

実行基盤は **AWS Batch（GPU）**。詳細は §6.4。

出力は 2 段階に分かれる（§5.7）。

| 段階 | 内容 | 実行 |
|---|---|---|
| 1 | ASR の生出力。単語単位の時刻・話者・ひらがな・信頼度を含む | 搬入後の前処理で**自動** |
| 2 | LLM による補正。字幕として読みやすい行に整える | 字幕編集画面から**利用者が任意で実行** |

> **LLM へ送るのは文字起こしテキストのみ。** 音声・動画は送信しない。

---

## 3. 設計方針（重要な判断）

### 3.1 時間の内部表現は「フレーム番号（整数）」とする

**最重要の決定事項。**

29.97fps を扱う以上、字幕位置を秒（浮動小数点）で保持すると丸め誤差が累積し、ARIB納品時にフレーム単位のズレが発生する。

- DB・JSON上は `start_frame` / `end_frame` を**整数**で保持（**ファイル先頭を 0 とする相対フレーム番号**）
- `fps_num` / `fps_den`（30000 / 1001）、`drop_frame`、`start_tc_frame` は Asset 側に持つ
- **秒表記・タイムコード表記への変換は入出力時のみ**行う（一方通行のルール）

タイムコード文字列（`01:23:45;12`）は表示・入力用の表現に過ぎず、永続化しない。

#### 3.1.1 ドロップフレーム／ノンドロップフレームの扱い

**DF と NDF はフレームレートの違いではない。** 29.97 DF と 29.97 NDF は同一速度・同一フレーム数であり、違うのは**フレームへの番号の振り方（ラベリング規則）**のみ。

| | 規則 | 実時間との関係 |
|---|---|---|
| **NDF** | 連番で振り続ける | 実速度 29.97 に対し30コマで1秒繰り上がるため、**1時間で約3.6秒遅れる** |
| **DF** | 毎分の頭で番号を2つ飛ばす（10の倍数分を除く） | 実時間とほぼ一致 |

**実害**: 同一のタイムコード文字列が別のフレームを指す。

| | `01:00:00:00` が指すフレーム番号 |
|---|---|
| NDF | 108,000 |
| DF | 107,892 |

**差は108フレーム＝約3.6秒。字幕1枚が丸ごとズレる量である。**

特に危険なのが**本編開始位置（FFOA）の設定**。納品仕様書に「本編開始 01:00:00:00」と記載されていた場合、DF/NDF のどちらとして解釈するかで3.6秒ずれ、**以降の全字幕が同じだけずれる**。

##### 対策

**(1) DF/NDF は素材ファイルから自動判別する。人手入力させない。**

MXF / QuickTime のタイムコードトラックにドロップフレームフラグが埋め込まれている。搬入時の前処理で自動取得し `drop_frame` に格納すること。目視確認による運用は必ず事故を起こす。

##### メタデータの取得手段（決定）

**MediaConvert の Probe API（`POST /2017-08-29/probe`）を使う。`ffprobe` は使わない。**

> **【変更】** 当初は `ffprobe` を前提にしていたが、ffprobe の公式ドキュメントには
> タイムコードの取得元として MPEG1/2・MOV・DV・GXF・AVI しか挙がっておらず、
> **本システムの主要な入力である MXF の記載が無かった**。
>
> Probe API は `container.format` の列挙に `mxf` を明記しており、Lambda に
> ffprobe のバイナリを載せる必要も無く、`boto3` の1コールで済む。無料かつ高速。
>
> **ただし MXF については Probe だけで足りない可能性が高い（後述の【要対応】）。**
> MP4 / MOV では必要な項目がすべて揃うことを実測で確認済み。

搬入時の前処理で、以下をまとめて取得し Asset に格納する。

| 取得するもの | Probe の応答フィールド |
|---|---|
| フレームレート | `container.tracks[].videoProperties.frameRate.{numerator,denominator}` → `fps_num` / `fps_den` |
| **DF / NDF** | `container.startTimecode` の区切り文字。`;` なら DF、`:` なら NDF → `drop_frame` |
| **開始タイムコード** | `container.startTimecode` → `start_tc_frame` |
| 動画長 | 映像トラックの `duration`（秒）→ `duration_frames` |
| **解像度** | `videoProperties.{width,height}` |
| コンテナ形式 | `container.format`（`mxf` / `quicktime` / `mp4` …）→ 対応形式の判定に使う |

区切り文字の扱いは AWS 公式に明記されている。

> The start timecode of the media file, in HH:MM:SS:FF format
> (or **HH:MM:SS;FF for drop frame timecode**). Note that this field is null
> when the container does not include an embedded start timecode.
> — MediaConvert API Reference, `Container.startTimecode`

##### 取得できなかった場合の扱い

`startTimecode` が `null`（埋め込みタイムコードが無い）または解釈できない場合、**前処理を止めない**。

- `start_tc_frame = 0` / `drop_frame = false` として続行する
- 理由を Asset の **`probe_warning`** に記録し、画面に表示する

`start_tc_frame` が必要なのは原盤タイムコード基準の書き出しだけ（§3.1.2）であり、ここで止めるとプロキシも生成されず字幕制作に着手できなくなる。また、埋め込みタイムコードが無いファイルには「取り違える対象」自体が存在しないため、NDF の 0 起点として扱うのが安全側になる。

**必須項目（フレームレート・動画長・解像度）が欠けた場合は、0 を入れて先へ進めず前処理を失敗させる。** 尺 0 の素材が誰にも気づかれずに次工程へ流れる方が害が大きい。

##### 【要対応】MXF のドロップフレーム判定には Probe を使えない

実際の放送用原盤（`Amber Sign, Ltd. / AS MXF Products` が生成、1920x1080i 29.97、音声 8ch）で実測した結果。

| 取得項目 | **MediaConvert Probe** | **ffprobe 7.1.5** |
|---|---|---|
| コンテナ形式 | ✅ `mxf` | ✅ `mxf` |
| フレームレート | ✅ `30000/1001` | ✅ `30000/1001` |
| 解像度 | ✅ `1920x1080` | ✅ `1920x1080` |
| 動画長 | ✅ `18.018` 秒 | ✅ `18.018` 秒 |
| 開始タイムコードのフレーム番号 | ✅ 107,592（正しい） | ✅ 107,592（正しい） |
| **DF / NDF の判別** | ❌ **`00:59:46:12`（NDF 表記）** | ✅ **`00:59:50;00`（DF 表記）** |
| インターレースの詳細 | △ `ScanType: Interlaced` のみ | ✅ `field_order: tt`（トップフィールド優先） |

ファイルのヘッダを直接読むと、DF フラグは立っている［検証済み］。

```
0x1502  001e              RoundedTimecodeBase = 30
0x1503  01                DropFrame           = True
0x1501  000000000001a448  StartTimecode       = 107,592 フレーム
```

- **フレーム番号はどちらも正しい。** `00:59:46:12`（NDF）も `00:59:50;00`（DF）も同じ 107,592 フレームを指す
- **`drop_frame` だけが Probe では誤る。** MXF では常に `false` になる

MediaConvert が生成した MXF でも同じ結果になったため、**書き手の問題ではなく Probe の読み取り側の仕様**である。

> **【解消】当初の懸念「ffprobe 公式ドキュメントに MXF の記載が無い」について。**
> 実 MXF で検証したところ、ffprobe は `format` のタグとして
> `timecode = 00:59:50;00` を**セミコロン付きで**返した。
> ドキュメントに記載が無いだけで、MXF のタイムコードは読める。

###### 決定: ffprobe を採用する

実物の放送用原盤で 3 案を比較し、**C（ffprobe）を採用**した。

| 案 | 評価 |
|---|---|
| A: Probe のみ | **DF が必ず誤る。** 採用しない |
| B: MXF の DropFrame だけ自前で読む | 2 ファイルで動作を実証したが、MXF は OP1a / OP-Atom / AS-11 / XDCAM / P2 など変種が多い。**全てに追随する保守を自前で抱える**ことになる |
| **C: ffprobe** | **必要な項目がすべて正しく取れる。** 変種への対応は ffmpeg 側に任せられる |

実測で確認した点。

- **S3 の署名付き URL から直接読める。** ffmpeg は `s3://` を扱えないが HTTP の Range リクエストに対応している。128MB の MXF に対して**読んだのは 6.8%**（先頭・末尾・中盤の 7 リクエスト）。数十GBの原盤でも転送量はほぼ一定
- **全音声トラックの音量を 1 パスで測れる**（18 秒の素材で 0.22 秒）
- ffprobe は `field_order`（`tt` / `progressive` など）も返す。Probe の `Interlaced` より細かい

実行ファイルが要るため、**この Lambda だけコンテナイメージで配布する**。AWS は ffmpeg の公式レイヤを提供しておらず、コミュニティ製のレイヤは中身を検証できないため、**Debian の公式パッケージ**からイメージを組む。

###### コンテナイメージは amd64 に固定する（決定）

**ビルドするマシンの CPU に依存させない。** 開発者によって Apple Silicon（arm64）と PC（x86_64）が混在しうるため、指定しないと同じコードから別のイメージができる。

`amd64` を選ぶ理由は **ASR の GPU イメージ（§6.4）が amd64 でしか動かない**こと。zip の Lambda も既定の x86_64 なので、これでプロジェクト全体が揃う。

arm64 のマシンでビルドする場合はエミュレーション（`qemu-user-static`）が要る。devcontainer の `postCreateCommand` で、arm64 のときだけ導入している。

##### インターレース素材のプロキシ生成（決定）

実 MXF は `field_order: tt`（インターレース）だった。放送用原盤では一般的。

`Deinterlacer` を常に指定し、`Control` を素材ごとに切り替える（§6.5）。インターレースと判別できたら `FORCE_ALL_FRAMES`、そうでなければ `NORMAL`（progressive とタグ付けされたフレームは変換しない）。判別できなくても安全側に倒れる。

##### コーデックの許可リストは作らない

Probe の `codec` 列挙には **VC-3（DNxHD）や DV が存在せず**、対応形式であっても `UNKNOWN` で返りうる。許可リストで弾くと正当な素材を誤って拒否する。

判定に使うのは **`container.format` だけ**とし、コーデックは記録と警告に留める。実際に変換できるかは MediaConvert に判断させ、失敗したら理由を `failure_reason` として画面に出す（§4.2）。

**(2) 区切り文字を SMPTE 慣例通りに扱う**

- **DF** — セミコロン: `01:00:00;00`
- **NDF** — コロン: `01:00:00:00`

UI の表示・入力の双方でこの規約を守ることで、人間側の取り違えも減る。

**(3) 不正なタイムコードを検証する**

DF には**定義上存在しない値**がある。`00:01:00;00` および `00:01:00;01` は飛ばされた番号であり、入力された場合は弾く必要がある。

**(4) 変換ロジックは単一のユーティリティに集約し、単体テストを書く**

フレーム番号 ⇔ タイムコード文字列の変換は、フロント・バックエンド・書き出し処理のすべてで発生する。**実装を分散させず1箇所に集約すること。** 境界値（毎分の頭、10分の倍数、日跨ぎ）のテストは必須。

> **補足**: ドロップフレームは 29.97 / 59.94 系にのみ存在する概念であり、23.98fps や 25fps には存在しない。これらでは `drop_frame` は常に `false` となる。

#### 3.1.2 素材の開始タイムコード（`start_tc_frame`）

放送用原盤はカラーバー・スレートが先頭に置かれ、**タイムコードが `01:00:00:00` や `10:00:00:00` から始まる**のが慣例である。

本システムの `start_frame` / `end_frame` は**ファイル先頭を 0 とする相対値**であるため、原盤タイムコードとの相互変換には開始値が必要になる。

```
原盤タイムコード上のフレーム番号 = start_tc_frame + start_frame
```

`start_tc_frame` も Probe API で自動取得し、Asset に保持する。ARIB納品で原盤タイムコード基準の書き出しを求められた場合に必須となる。

### 3.2 プロキシ動画と波形データを必ず事前生成する

ブラウザ上でフレーム単位のシークを行うのに、放送用原盤（MXF等）は再生できない。搬入直後に以下を自動生成する。

- **プロキシ動画**: H.264 / MP4。編集用の軽量版
- **波形データ**: peaks JSON。エディタのタイムライン描画用

エディタの実用性はこの2つの品質で決まる。

#### 波形は環境音を削除した音声から作る（決定）

**波形の目的は「どこで喋っているか」を視覚的に示すこと**であり、音量の忠実な再現ではない（§10.2 のスポッティング補助）。BGM や効果音が乗ったままだと波形が埋まり、発話位置の手がかりにならない。

そのため波形は、ASR の前処理で環境音を削除した `denoised.wav` から生成する（§6.5）。環境音削除は ASR のために必ず通す処理なので、**1 回の処理を両方で使い回せる**。

> **エディタで聞こえる音と波形は一致しない。** 再生するのはプロキシ動画（完パケの音）なので、大きな効果音が鳴っても波形は平坦になる。字幕の IN/OUT を打つ用途では問題にならないという判断。
>
> 元の `audio.wav` は残す。運用してみて完パケの波形も必要になった場合に、作り直せるようにしておく。

### 3.3 Asset（素材）と Job（制作案件）を分離する

1本の素材から「同一言語CC」と「英語字幕」の2案件が並行して走る。

- **Asset**: 映像素材そのもの。fps、本編開始位置（FFOA）、プロキシを保持
- **Job**: 1つの字幕成果物。担当者・進捗・納期・納品形式を保持

担当割・進捗管理・納品はすべて **Job 単位**。将来の多言語展開やリテイクにもこの分離で対応できる。

### 3.4 字幕本体は S3 に JSON で保持する（DBに正規化しない）

字幕データは**レコードの集合ではなくドキュメント**である。エディタは常に Job 全体をロードし、全体を保存するため、cue 単位の部分更新というニーズが実質的に存在しない。

**S3 バージョニングを有効化することで、履歴管理と巻き戻しが実装コストゼロで手に入る。**「校正前に戻したい」「いつ誰がこの行を変えたか」は字幕制作で頻発する要求であり、RDBに履歴テーブルを作り込むより遥かに安い。

### 3.5 DynamoDB を採用する

**採用理由**:

1. **永久無料枠**（25GB / 25WCU / 25RCU）— RDS の12ヶ月限定枠と異なり期間制限がない
2. **コネクション管理が不要** — HTTPS API のためプールの概念がなく、Lambda の同時実行数が増えても DB 側の接続上限を枯渇させない。RDS Proxy（有料）が不要になる
3. **データ量が極小** — §3.4 により DynamoDB に載るのはメタデータのみ。5年運用しても数千アイテム・数MB規模

DynamoDB の一般的な弱点（400KB上限、`TransactWriteItems` の100件制限、GSI の硬直性）は大量データの柔軟検索で顕在化するものであり、本構成では該当しない。

---

## 4. 業務フローとステータス遷移

### 4.1 全体フロー

```
[共通] 素材搬入          搬入トークン発行 → 署名付きURLで S3 へ直接アップロード
                        （外部クライアント／内部ユーザーの双方が同一経路）
   │
   ▼
[自動] 前処理            メタデータ取得 → プロキシ生成 / 波形抽出 / 自動文字起こし（§6.5）
   │
   ▼
[人手] 本編開始位置設定   FFOA を確認しフレーム番号で確定
   │
   ▼
[人手] 担当割            Job 単位で字幕制作者を割り当て
   │
   ▼
[人手] 字幕制作          ブラウザエディタで編集
                        （任意）LLM 補正ボタンで読みやすい行に整える（§2.5）
   │
   ▼
[人手] 校正・完了        誤字脱字チェック（差し戻しあり）
   │
   ▼
[自動] 書き出し          SRT / VTT / ARIB-24 / ハードサブ
   │
   ▼
[人手] 納品              納品トークン発行 → DLページURLをクライアントへ送付
```

### 4.2 Asset ステータス

| ステータス | 意味 | 次の遷移 |
|---|---|---|
| `AWAITING_UPLOAD` | トークン発行済み、未アップロード | `UPLOADING` / `EXPIRED` |
| `UPLOADING` | アップロード中 | `INGESTED` / `FAILED` |
| `INGESTED` | 受領完了 | `PROCESSING` |
| `PROCESSING` | 前処理実行中 | `PENDING_FFOA` / `FAILED` |
| `PENDING_FFOA` | 本編開始位置の設定待ち | `READY` |
| `READY` | 制作可能 | — |
| `FAILED` | 処理失敗 | `PROCESSING`（再実行） |

### 4.3 Job ステータス

| ステータス | 意味 | 次の遷移 |
|---|---|---|
| `UNASSIGNED` | 未割当 | `ASSIGNED` |
| `ASSIGNED` | 担当者決定 | `IN_PROGRESS` |
| `IN_PROGRESS` | 字幕制作中 | `IN_REVIEW` |
| `IN_REVIEW` | 校正中 | `COMPLETED` / `REJECTED` |
| `REJECTED` | 差し戻し | `IN_PROGRESS` |
| `COMPLETED` | 制作完了 | `EXPORTING` |
| `EXPORTING` | 書き出し中 | `DELIVERED` / `FAILED` |
| `DELIVERED` | 納品済み | — |

**`REJECTED` → `IN_PROGRESS` の差し戻し経路を必ず実装すること。** 校正は一発で通らない前提。

### 4.4 前処理完了の通知（決定）

搬入後の前処理（プロキシ生成・波形抽出・自動文字起こし）は数分〜数十分かかる。完了をブラウザへ伝える手段として **AWS AppSync Events を採用する**。

```
Step Functions（前処理完了）
   │
   ▼
AppSync Events へ publish
   │
   ▼ WebSocket 購読
ブラウザ（画面を開いている利用者全員に即時反映）
```

- Asset のステータス（§4.2）が `PROCESSING` → `PENDING_FFOA` に遷移したことを配信する
- ステータスは DynamoDB 上の共有状態のため、**特定の利用者に紐づかない**。画面を開いている利用者全員が受け取る
- 認可は AppSync Events の Cognito User Pool 認証モードを使う（§7 の User Pool を流用）

#### 検討の記録

| 方式 | 結果 |
|---|---|
| **AppSync Events** | **採用** |
| ポーリング | 不採用。実装は軽いが最大 10〜30 秒の遅延が出る |
| SSE / WebSocket の自前実装 | **採れない**。Lambda は永続接続を保持できない（§8.2） |

> **費用面では優位性がない。** AppSync Events は `$1.00 / 100万オペレーション` + `$0.08 / 100万接続分`。
> keep-alive は **60 秒間隔でサーバ（AppSync）が送信し、クライアント側で間隔を変更できない**。
> 5 人が 8 時間接続する運用で月 48,000 オペレーション程度となり、月 $0.05 前後。
> ポーリング（API Gateway 分のみ、Lambda は常時無料枠内）とほぼ同水準である。
> **即時性を取る判断であり、コスト削減が目的ではない。**

#### 実装上の注意

- **keep-alive の間隔は 60 秒固定**。`connection_ack` で通知される `connectionTimeoutMs` は 300,000 ms（5 分）で、これは「この時間 ka が来なければクライアント側から切断せよ」という閾値であり、ping 間隔ではない
- クライアントは keep-alive に応答する必要がない
- WebSocket 接続は**最大 24 時間**で切れる。再接続処理を実装すること
- CDK には L2 コンストラクト `EventApi` と `ChannelNamespace` がある（aws-cdk-lib 2.262.2 で確認）

---

## 5. データモデル

### 5.1 DynamoDB シングルテーブル

**テーブル名**: `subtitle-system`

| エンティティ | PK | SK | 主な属性 |
|---|---|---|---|
| 素材 | `ASSET#<asset_id>` | `META` | client_name, **original_filename**, s3_key, fps_num, fps_den, **drop_frame**, **start_tc_frame**, duration_frames, proxy_key, peaks_key, **ffoa_frame**, status, ingest_method, source_note |
| 案件 | `ASSET#<asset_id>` | `JOB#<job_id>` | kind, target_lang, assignee_id, status, due_date, cues_s3_key |
| 搬入トークン | `TOKEN#<token>` | `META` | **kind=`INGEST`**, asset_id, ingest_method, issued_by, expires_at, used_at, **ttl** |
| 納品トークン | `TOKEN#<token>` | `META` | **kind=`DELIVERY`**, job_id, issued_by, expires_at, download_count, last_downloaded_at, **ttl** |

**設計意図**:
- 素材と案件を同一 PK に置くことで、「ある素材配下の全案件」が1クエリで取得できる
- トークンは **TTL属性**で自動失効させ、掃除バッチを不要にする
- `ingest_method` は `CLIENT`（外部クライアント搬入）/ `INTERNAL`（内部ユーザー搬入）。**保持するのは経路の記録のためであり、処理の分岐には使わない**（§6.2）
- `source_note` はメール送信元・受領日時・案件番号などの自由記述メモ
- 搬入／納品トークンは**同一の PK 形式で共存**させ、`kind` 属性で区別する（§6.3）

### 5.2 GSI（スパースインデックス構成）

**GSIキー属性は Job アイテムにのみ付与する。** Asset の `META` アイテムには付けないことで、インデックスに投影されず、Job だけの小さなインデックスになる。

| GSI | PK | SK | 用途 |
|---|---|---|---|
| GSI1 | `STATUS#<status>` | `<due_date>#<job_id>` | ステータス別一覧・納期順ソート |
| GSI2 | `USER#<assignee_id>` | `<status>#<due_date>` | 担当者の案件一覧 |
| GSI3 | `CLIENT#<client_name>` | `<created_at>` | クライアント別の過去案件 |

### 5.3 アクセスパターン一覧

| # | 要求 | 実装 |
|---|---|---|
| 1 | 素材の詳細を取得 | `GetItem` PK=`ASSET#<id>`, SK=`META` |
| 2 | 素材配下の全案件 | `Query` PK=`ASSET#<id>`, SK `begins_with` `JOB#` |
| 3 | アップロードトークン検証 | `GetItem` PK=`TOKEN#<token>` |
| 4 | 未着手／進行中の案件一覧 | GSI1 `Query` |
| 5 | 今週納期の案件 | GSI1 `Query` + SK範囲条件 |
| 6 | 担当者の担当案件 | GSI2 `Query` |
| 7 | クライアント別履歴 | GSI3 `Query` |
| 8 | 月次集計・稼働集計 | `Scan` + アプリ側集計（データ量が小さいため許容） |

**想定外の検索軸が発生した場合**: 案件数が数千件程度であれば全件 `Scan` でも数十 RCU で完結する。データ量の小ささが設計変更の許容幅になっている。将来的に本格的な分析が必要になれば S3 Export + Athena に移行する。

### 5.4 キャパシティ配分（無料枠内）

25 RCU / 25 WCU は**テーブルと全GSIの合計**で消費される。

```
テーブル   10 RCU / 10 WCU
GSI1        5 RCU /  5 WCU
GSI2        5 RCU /  5 WCU
GSI3        5 RCU /  5 WCU
─────────────────────────
合計       25 RCU / 25 WCU   ← 無料枠上限ぴったり
```

> **注意**: Auto Scaling は**無効化するか、上限を上記値に固定**すること。デフォルト設定のまま運用するとスケールアウトして課金が発生する。**本構成における唯一の課金事故ポイント。**

### 5.5 S3 レイアウト

```
s3://xxx-masters/                          ← 原盤（バージョニング: 有効 / Glacier IR 移行）
    assets/<asset_id>/master.mxf

s3://xxx-work/                             ← 作業ファイル
    assets/<asset_id>/proxy.mp4            ← 編集用プロキシ
    assets/<asset_id>/audio.wav            ← 原盤から抽出（モノラル16kHz）
    assets/<asset_id>/denoised.wav         ← 環境音削除後。ASR と波形の入力（§3.2）
    assets/<asset_id>/peaks.json           ← 波形。denoised.wav から生成する
    assets/<asset_id>/transcript.json      ← ASR生出力
    jobs/<job_id>/cues.json                ← 字幕本体（バージョニング: 有効）

s3://xxx-deliverables/                     ← 納品物
    jobs/<job_id>/output.srt
    jobs/<job_id>/output.vtt
    jobs/<job_id>/output.cap
    jobs/<job_id>/hardsub.mp4
```

**`transcript.json`（ASR生出力）を `cues.json`（編集済み字幕）と分けて保持すること。** ASRの再実行や別エンジンとの比較を行う際、人手編集済みのデータを破壊せずに済む。

#### ファイル名の扱い（決定）

**S3 のキーに元のファイル名を使わない。** 搬入されるファイル名は日本語を含みうるため、`assets/<asset_id>/master.<拡張子>` のように**半角英数のみで組み立てる**。

| 用途 | 使う名前 |
|---|---|
| **S3 のキー** | `assets/<asset_id>/master.<拡張子>`（半角英数のみ） |
| **画面表示・納品時のファイル名** | **元のファイル名**（`original_filename` に保持） |

- 元のファイル名は Asset の **`original_filename`** 属性に**そのまま**保存する（§5.1）。加工しない
- 拡張子は元のファイル名から取り出し、**半角英数字のみに正規化**して使う（想定外の文字が含まれる場合は拒否する）
- 画面には常に `original_filename` を表示する。利用者が送ったファイルと画面上の表示が一致しないと、取り違えの原因になる

> **理由**: S3 のキーに日本語や記号が入ると、署名付き URL の生成・CORS・ログ・CLI 操作それぞれで文字コードの扱いが問題になる。キーは機械的に組み立て、人間が見る名前は DynamoDB 側に持つことで、両方の要求を満たす。

### 5.6 cues.json の構造

```jsonc
{
  "job_id": "job_01H...",
  "fps_num": 30000,
  "fps_den": 1001,
  "drop_frame": true,
  "start_tc_frame": 107892,     // 原盤の開始TC（01:00:00;00）
  "ffoa_frame": 1801,           // ファイル先頭からの相対フレーム（§3.1.2）
  "cues": [
    {
      "seq": 1,
      "start_frame": 1920,        // 整数フレーム（§3.1）
      "end_frame": 2040,
      "lines": [
        {
          "text": "こんにちは、今日はよろしくお願いします",
          "speaker": "SPEAKER_00",   // 話者。**cue ではなく行に持たせる**（下記）
          "attrs": {
            "ruby":     [{ "base": "今日", "text": "きょう" }],
            "color":    "white",
            "position": "bottom-center",
            "size":     "normal"
          }
        }
      ]
    }
  ]
}
```

`attrs` は ARIB-24 固有の属性（ルビ・色指定・表示位置・文字サイズ）の受け皿。SRT/VTT 書き出し時は無視され、ARIB書き出し時のみ参照される。

> **設計上の注意**: 内部の字幕データモデルを「SRT準拠の素朴な構造（開始時刻・終了時刻・テキストのみ）」で作ると、後から ARIB 属性を追加できずに破綻する。最初からこの構造で作ること。

#### 話者は cue ではなく「行」に持たせる（決定）

**1つの cue の中で行ごとに話者が変わりうる。** ASR の出力（§5.7）に実例がある。

```jsonc
"lines": [
  { "num": 1, "text": "酒場という聖地へ", "speaker": "SPEAKER_00" },
  { "num": 2, "text": "酒を求め",       "speaker": "SPEAKER_04" }
]
```

対談・インタビューで発話が短く切り替わる場合、字幕1枚に複数話者が入る。
cue 単位で持つ構造にすると、この形を表現できず作り直しになる。

話者ラベル（`SPEAKER_00` 等）は ASR がそのまま出す値。**画面表示用の名前とは別に扱う。**

| | 用途 |
|---|---|
| `speaker`（`SPEAKER_00`） | 機械が付けた識別子。cues.json に保持する |
| 表示名（「田中」「ナレーション」等） | 人が付ける。Asset 単位で対応表を持つ（**未設計**） |

ARIB では話者ごとに色を変える運用があるため、`speaker` は `attrs.color` の決定にも使われる。

> **要決定**: 話者ラベルと表示名の対応表をどこに持つか。Asset 単位が自然だが、
> 同一素材から複数の Job が走る（§3.3）ため、Job 側で上書きしたい要求が出る可能性がある。

### 5.7 ASR 出力の構造【検討中】

自動文字起こしの出力は 2 段階（§2.5）。**どちらも生成物であり、人手編集の結果（`cues.json`）とは別に保持する。**
ASR の再実行や LLM の再適用で、編集済みデータを壊さないため（§5.5 と同じ考え方）。

```
assets/<asset_id>/transcript.json      ← 1段階目。ASR 生出力
assets/<asset_id>/transcript_llm.json  ← 2段階目。LLM 補正後
jobs/<job_id>/cues.json                ← 人手編集。ここだけがフレーム番号で持つ
```

#### 1段階目（ASR 生出力）

```jsonc
{
  "jobName": "20260723-132703_4f3a958862a043899212c9d1c8b7c56d",
  "segments": [
    {
      "id": 0,
      "text": "酒場という聖地へ酒を求",
      "hira": "さかばというせいちへさけをきゅう",
      "start": 18.28,              // 秒。フレーム番号への変換は取り込み時のみ
      "end": 22.99,
      "speaker": "SPEAKER_00",
      "confidence": 0.859,
      "words": [
        { "word": "酒", "start": 18.28, "end": 18.62 }
      ]
    }
  ]
}
```

#### 2段階目（LLM 補正後）

字幕として読みやすい行に整えたもの。**行ごとに話者を持つ**（§5.6）。

```jsonc
{
  "jobName": "20260724-114739_73cf34df7d78494c90447221986dbab9",
  "llmStatus": true,
  "segments": [
    {
      "id": 0,
      "start": 18.28,
      "end": 24.45,
      "lines": [
        { "num": 1, "text": "酒場という聖地へ", "speaker": "SPEAKER_00" },
        { "num": 2, "text": "酒を求め",       "speaker": "SPEAKER_04" }
      ]
    }
  ]
}
```

#### 設計上の注意

**(1) 時間は秒で来る。cues.json へ取り込む時に一度だけフレーム番号へ変換する**

設計書 §3.1 の「時間はフレーム番号（整数）で保持する」と衝突するように見えるが、
ASR の出力は**外部からの入力**であり、そのまま保持してよい。

```
transcript*.json  秒のまま（ASR の出力を加工しない）
      ↓ 取り込み時に1回だけ変換
cues.json         フレーム番号（整数）
```

変換式は `frame = 秒 × fps_num ÷ fps_den`。**端数の扱い（切り捨て／四捨五入）を決めて
単一のユーティリティに集約する**こと（§3.1.1 の対策4）。ここが分散すると 1 フレームずれる。

**(2) 型を数値に統一する**

検討段階の例では、1段階目が `18.28`（数値）、2段階目が `"18.28"`（文字列）になっていた。
**同じ意味の値は同じ型にする。** 混在すると比較や計算のたびに変換が必要になり、変換漏れがそのまま不具合になる。

**(3) 生出力の情報を捨てない**

`cues.json` に取り込む際に落とされるが、`transcript.json` には残す。後で使える。

| 項目 | 使い道 |
|---|---|
| `words[]`（単語単位の時刻） | **スポッティングの補助**（§10.2）。ASR のタイムスタンプはイン点にそのまま使えないが、単語単位なら目安になる |
| `hira`（ひらがな） | ARIB のルビ（`attrs.ruby`）の候補 |
| `confidence` | 低い箇所をエディタで強調し、校正の優先度を示す |

---

## 6. システム構成（AWS）

| 役割 | サービス | 備考 |
|---|---|---|
| 原盤・作業・納品ファイル保管 | **S3** | 署名付きPUT、マルチパートアップロード、バージョニング |
| メタデータDB | **DynamoDB** | シングルテーブル、オンデマンドではなくプロビジョンド固定 |
| API | **API Gateway + Lambda** | **実装言語は Python**（§6.1）。認可は組み込み Cognito Authorizer（§7.4） |
| 搬入後の自動処理 | **アップロード完了 Lambda → Step Functions** | メタデータ取得／プロキシ／波形／ASR（§6.5） |
| プロキシ生成・ハードサブ焼き込み | **MediaConvert** | |
| 波形生成・ARIB変換 | **ECS Fargate** | ffmpeg / 自作コンバータ |
| **自動文字起こし（ASR）** | **AWS Batch（GPU）** | 自社製 WhisperX + 話者分離。ECR のイメージを実行（§6.4） |
| **LLM 補正** | 未定 | 文字起こしテキストのみ送信。音声・動画は送らない（§2.5） |
| 認証・権限管理 | **Cognito User Pool** | 社内ユーザーのみ。グループでロール管理（§7）。API Gateway は組み込み Authorizer を使用（§7.4） |
| 前処理完了などのリアルタイム通知 | **AppSync Events** | 採用（§4.4）。チャット機能は不採用となったため、通知専用の基盤となる |
| フロントエンド | **CloudFront + S3** | 管理画面・字幕エディタ |

### 6.1 実装言語と Lambda 実装上の注意

#### 実装言語（決定）

| 対象 | 言語 | パッケージ管理 |
|---|---|---|
| `apps/api`（Lambda） | **Python** | `uv` |
| `apps/web`（フロントエンド） | TypeScript | pnpm |
| `infra/cdk`（IaC） | TypeScript | pnpm |

IaC が TypeScript、Lambda が Python という構成になるが、CDK は Python ランタイムの Lambda を問題なく定義できる。`apps/api` は `package.json` を持たないため pnpm のワークスペースには含まれず、`uv` で独立して管理する。

#### DynamoDB クライアントの生成位置

DynamoDB クライアントは**ハンドラ外で生成し、HTTPS接続を維持する**こと。RDS では「確実に切断」が正解だが、DynamoDB では逆に接続維持がレイテンシ面で有利。

```python
import boto3
from botocore.config import Config

# ハンドラ外（モジュールスコープ）で生成する。
# Lambda 実行環境が再利用される際、TLS ハンドシェイクを省略できる。
_ddb = boto3.client(
    "dynamodb",
    config=Config(
        max_pool_connections=50,          # 既定は 10
        retries={"max_attempts": 3, "mode": "standard"},
    ),
)


def handler(event, context):
    ...
```

#### 型の共有方針（OpenAPI 起点）

フロントエンドが TypeScript、API が Python であるため、**型定義をソースコードとして共有することはできない**。`packages/shared` に型を置いて両者が import する構成は成立しない。

代わりに **OpenAPI 仕様書を単一の情報源**とし、両言語の型をそこから生成する。

```
docs/openapi.yaml（唯一の正）
  ├→ TypeScript の型を生成 → apps/web が使用
  └→ Pydantic モデルを生成 → apps/api が使用
```

- `packages/shared` は **TypeScript 側でのみ使う共通コードの置き場所**となる（生成した型、フロント内で共有するユーティリティなど）
- **API の入出力型を手書きで二重に定義しないこと。** 片方だけ更新されて食い違う事故が必ず起きる
- §11 の「API 仕様書（OpenAPI）の作成」は、この方針により**他の実装より先に着手すべき項目**となる

> **注意**: タイムコード⇔フレーム番号の変換ロジック（§3.1.1）は「単一のユーティリティに集約する」としているが、言語が分かれる以上 **TypeScript と Python で2実装になる**。これは避けられないため、**同一の境界値テストケース（毎分の頭、10分の倍数、日跨ぎ）を両方に用意し、結果が一致することを保証する**こと。テストケース自体を JSON などで共有し、両言語から読み込む形が望ましい。

### 6.2 素材搬入（外部クライアント／内部ユーザー共通）

#### 前提：搬入経路は1本にする

素材は外部クライアントからの持ち込みだけでなく、**メール等で受領したものを内部ユーザーがアップロードするケースもある**。この2経路を別実装にせず、**搬入トークンの仕組みごと共通化する**。

区別すべきは以下の2つ。混同しないこと。

| | 実体 | 発行者 |
|---|---|---|
| **搬入トークン** | アップロードする権利を表す独自の仕組み | 本システム |
| **S3 pre-signed URL** | 実際に PUT するための短命なURL | S3 |

この分離により、**認証が必要なのはトークン発行の1点だけ**になる。

#### API 構成

```
POST /ingest/tokens                  ← Cognito 認証【必須】
  body : { client_name, source_note, ingest_method }
  resp : { token, ingest_page_url, expires_at }

  ・CLIENT   → 発行された ingest_page_url をメールでクライアントへ送付
  ・INTERNAL → 管理画面がそのまま同じ URL へ遷移（利用者はトークンを意識しない）

POST /ingest/upload-url              ← トークン検証のみ（Cognito 不要）
  header : X-Ingest-Token: <token>
  body   : { filename, content_type, part_number? }
  resp   : S3 pre-signed URL（マルチパート対応）
```

#### この構成で得られるもの

1. **コードパスが1本になる** — アップロード処理・マルチパート分割・S3着地・EventBridge発火まで完全に同一。分岐は「発行したURLをメールするか、自分で開くか」だけ。
2. **由来情報が構造的に埋まる** — トークン発行が Cognito 認証必須のため、`issued_by` に必ず発行者の `sub` が入る。クライアント搬入なら受け入れ手配者、内部搬入なら持ち込み者が、いずれも自動で追跡できる。**内部搬入時に由来が空になる問題が発生しない。**
3. **搬入画面が常時テストされる** — クライアント向け画面は年に数回しか使われず不具合の発見が遅れがちだが、内部ユーザーが毎回同じ画面を通ることで実質的に検証され続ける。

#### 有効期限の出し分け

`ingest_method` によって期限のみを変える。処理内容は変えない。

| `ingest_method` | 有効期限 | 理由 |
|---|---|---|
| `CLIENT` | 72時間 | メール送付後の猶予を確保 |
| `INTERNAL` | 24時間 | 発行後すぐ使用するため |

#### セキュリティ要件

- **トークンは URL パスに置かず、リクエストヘッダ（`X-Ingest-Token` / `X-Delivery-Token`）で送る**
  - パスに置くと、API Gateway のアクセスログ・メトリクス・エラー報告ツールに平文で記録され、
    ログの閲覧権限を持つ全員に露出する
  - 搬入／納品ページの URL にはトークンが入る（外部クライアントへ渡す手段が URL しかないため）。
    ページ内の JavaScript が URL から取り出し、以降の API 呼び出しはヘッダに載せ替える
- トークンは推測不能な値（UUIDv4 または 32バイト乱数）
- 使用済みトークンは `used_at` を記録し**再利用を拒否**
- DynamoDB の **TTL** で期限切れレコードを自動削除
- S3側で Content-Length 上限を設定し、想定外の巨大ファイルを拒否
- S3 pre-signed URL 自体の有効期限は数分〜数十分の短命とし、必要都度発行する

#### 大容量ファイルへの対応（マルチパートアップロード）

放送用原盤は数GB〜数十GBに達するため、単一 PUT では実用に耐えない。**ブラウザからのマルチパートアップロードを実装する**（決定事項）。

##### API 構成

```
POST /ingest/multipart/start
  header : X-Ingest-Token: <token>
  body : { filename, content_type, file_size }
  resp : { upload_id, part_urls: [...] }
         → Lambda が CreateMultipartUpload を実行し、
           各パートの署名付き PUT URL を発行

  （ブラウザが各パートを並列 PUT し、レスポンスヘッダの ETag を保持）

POST /ingest/multipart/urls                ← 追加URL取得（下記②）
  header : X-Ingest-Token: <token>
  body : { upload_id, part_numbers: [...] }
  resp : { part_urls: [...] }

POST /ingest/multipart/complete
  header : X-Ingest-Token: <token>
  body : { upload_id, parts: [{ part_number, etag }, ...] }
  resp : { s3_key }
         → Lambda が CompleteMultipartUpload を実行
```

パートは**並列・順不同**で送信可能。中断再開は `ListParts` で成功済みパートを取得し、**欠落分のみ再送**する。

##### S3 の制約とパートサイズ

| 項目 | 制約 |
|---|---|
| パートサイズ | 最小 5 MiB（最終パートを除く）／最大 5 GiB |
| パート数上限 | 10,000 |
| オブジェクト最大サイズ | 5 TiB |

パートサイズはファイルサイズから動的に決定する。

```js
const partSize = Math.max(8 * 1024 * 1024, Math.ceil(fileSize / 9000));
```

##### 実装上の注意（3点とも必須）

**(1) CORS の `ExposeHeaders` に `ETag` を含める**

**最も頻出する事故。** 設定しないとブラウザの JavaScript から `ETag` を読み取れず、`CompleteMultipartUpload` が必ず失敗する。エラーメッセージから原因を特定しづらい。

```json
{ "AllowedMethods": ["PUT"], "ExposeHeaders": ["ETag"] }
```

**(2) 署名付きURLは小分けに発行する**

数十GBのアップロードは数時間を要する。Lambda が発行する署名付きURLは実行ロールの一時認証情報の寿命に縛られるため、**アップロード中に失効する**。

全パート分のURLを開始時に一括発行せず、**50パート程度ずつ発行し、進行に応じて追加取得する**設計とする（上記 `/multipart/urls`）。

**(3) 中断したマルチパートを自動削除する**

完了しなかったアップロードのパートは S3 上に残存し、**オブジェクト一覧に現れないまま課金され続ける**。バケットにライフサイクルルールを必ず設定すること。

```
AbortIncompleteMultipartUpload: DaysAfterInitiation = 7
```

##### 工数の目安

基本実装（並列送信・進捗表示）で2〜3日、中断再開のUIを含めて1週間程度。ライブラリに依存せず実装可能な規模である。

### 6.3 納品（署名付きURL）

#### 前提：搬入と対称な構造にする

納品は §6.2 の搬入と同じ二段構えとする。トークンテーブル・pre-signed URL 発行ロジックを共通化できる。

#### S3 の署名付きURLを直接メールに貼らないこと

`X-Amz-Signature` を含む S3 の URL をメール本文に直接貼る実装は避ける。以下の問題が発生する。

| 問題 | 内容 |
|---|---|
| **有効期限を伸ばせない** | SigV4 の署名付きURLは**最大7日**。さらに Lambda から発行する場合は実行ロールの一時認証情報の寿命に縛られるため、実際には**数時間で失効する** |
| **発行後に失効させられない** | 誤送信に気づいても停止する手段がない |
| **ダウンロード実績が残らない** | 「まだ届いていない」という問い合わせに対して確認する術がなくなる |
| **URLが壊れる** | メーラーが長大なURLを折り返す |

#### API 構成

```
POST /delivery/tokens                    ← Cognito 認証【必須】
  body : { job_id, expires_in_days }
  resp : { token, delivery_page_url }
         → この短いURLをメールでクライアントへ送付

GET  /delivery/files                     ← トークン検証のみ
  header : X-Delivery-Token: <token>
  resp : 成果物一覧（SRT / VTT / ARIB / ハードサブ）

POST /delivery/download-url              ← トークン検証のみ
  header : X-Delivery-Token: <token>
  body : { file_key }
  resp : S3 pre-signed GET URL（数分の短命・都度発行）
```

メールに載るのは自社ドメインの短いURLのみ。pre-signed URL はダウンロード操作の都度発行される短命なものとなるため、上記の期限・失効の問題が構造的に解消される。

#### 搬入トークンとの相違点

| | 搬入トークン | 納品トークン |
|---|---|---|
| `kind` | `INGEST` | `DELIVERY` |
| 一回性（`used_at` による再利用拒否） | **あり** | **なし** |
| 有効期限 | 24〜72時間（§6.2） | 14日程度（発行時に指定可） |
| 記録項目 | `used_at` | `download_count` / `last_downloaded_at` |

> **注意**: 納品では SRT・ARIB・ハードサブを複数回ダウンロードするため、**一回性を持たせてはならない**。搬入のロジックをそのまま流用すると2ファイル目以降が落とせなくなる。

#### 運用上の要件

- 有効期限切れ後の**再発行導線**を管理画面に用意する（実務上必ず発生する）
- `download_count` / `last_downloaded_at` を管理画面に表示し、受領状況を制作管理者が確認できるようにする
- 期限切れトークンは DynamoDB の **TTL** で自動削除

### 6.4 自動文字起こしの実行基盤（決定）

**AWS Batch（GPU）で、ECR のビルド済みイメージを実行する。**

```
Step Functions（前処理）
   │  SubmitJob（.sync で完了待ち）
   ▼
AWS Batch ── ジョブキュー ── コンピュート環境（GPU / EC2）
   │            EC2 を起動 → ECR からイメージ取得 → 実行 → 終了
   ▼
S3 へ transcript.json を書き出す
```

#### なぜ Batch か

GPU が必要なため **Fargate は使えない**（GPU 非対応）。EC2 を使うことになるが、
起動・終了を自前で制御すると**終了漏れが課金事故に直結する**。
`TerminateInstances` の失敗や Step Functions の異常終了で GPU インスタンスが動き続けると、
g5 系で 1 時間あたり 1 ドル前後が積み上がる。§5.4 の DynamoDB Auto Scaling より大きな事故になり得る。

Batch なら EC2 のライフサイクルは Batch の責務になり、ジョブ終了とともに落ちる。

| 事実 | 出典 |
|---|---|
| **Batch 自体は無料**。EC2 等の実リソース分のみ課金 | "There is no additional charge for AWS Batch. You pay for AWS resources (e.g. EC2 instances, AWS Lambda functions or AWS Fargate) you create to store and run your application." |
| **ECR のイメージを指定できる** | `image` パラメータに `{{aws_account_id}}.dkr.ecr.{{region}}.amazonaws.com/{{my-web-app}}:{{latest}}` 形式で指定 |
| **GPU 数を要求できる** | `"resourceRequirements": [{ "type": "GPU", "value": "1" }]` |

**EC2 を直接使う場合と料金は変わらない。** Spot が使いやすく終了漏れも起きないため、実質は安くなる見込み。

#### 実装上の注意

- **モデルをコンテナイメージに焼き込む。** 実行のたびに HuggingFace 等から数 GB を取得すると、
  起動が遅くなるうえ外部への依存が増える。ECR に置く時点で含める
- **[要確認]** 話者分離モデル（pyannote 等）は利用規約への同意やトークンが必要な場合がある。
  イメージへ含める際のライセンス条件も併せて確認すること
- コールドスタートは EC2 起動 + イメージ取得で数分。月10本の規模では問題にならない

#### LLM 補正

字幕編集画面のボタンから**利用者が任意で実行**する（§2.5）。前処理では動かさない。

> **LLM へ送るのは文字起こしテキストのみ。音声・動画は送信しない。**
> 実行基盤とモデルの選定は未定。

### 6.5 前処理ワークフロー（Step Functions）

搬入が完了した素材を制作可能な状態にするまでの自動処理。`PreprocessStack` として実装する。

#### 構成

どのリソースが何を担当するかを示す。**動画のデコードは一切自前で行わない。**
メタデータの取得も変換も MediaConvert に任せ、Lambda は「AWS に依頼して、返ってきた結果を DynamoDB に書く」役目だけを持つ。

```mermaid
flowchart LR
    subgraph ApiStack
        CMP["搬入完了 Lambda<br/>multipart_complete"]
    end

    subgraph PreprocessStack
        SFN{{"Step Functions<br/>ステートマシン"}}
        PRB["① メタデータ取得<br/>コンテナイメージ Lambda<br/>ffprobe"]
        FIN["④ Finish Lambda"]
        FAIL["✗ Fail Lambda"]
    end

    MC["② MediaConvert"]
    GPU["③ AWS Batch GPU<br/>環境音削除 → ASR / 波形"]

    subgraph StorageStack
        S3M[("S3 原盤<br/>master.mxf")]
        S3W[("S3 作業<br/>proxy.mp4 / audio.wav<br/>denoised.wav / peaks.json<br/>transcript.json")]
        DDB[("DynamoDB<br/>Asset")]
    end

    CMP -->|StartExecution| SFN
    SFN --> PRB
    SFN --> MC
    SFN --> GPU
    SFN --> FIN
    SFN -.->|Catch| FAIL

    PRB -->|ヘッダを読む| S3M
    MC -->|読む| S3M
    MC -->|書く| S3W
    GPU -->|読み書き| S3W

    PRB --> DDB
    FIN --> DDB
    FAIL --> DDB
```

**③ は未実装。** ①②④ が実装済み。

#### シーケンス（正常系）

```mermaid
sequenceDiagram
    autonumber
    actor C as クライアント
    participant CMP as 搬入完了 Lambda
    participant DDB as DynamoDB
    participant SFN as Step Functions
    participant PRB as ① ffprobe Lambda
    participant MC as ② MediaConvert
    participant S3M as S3 原盤
    participant S3W as S3 作業
    participant GPU as ③ Batch GPU
    participant FIN as ④ Finish Lambda

    C->>CMP: POST /ingest/multipart/complete
    CMP->>S3M: CompleteMultipartUpload
    CMP->>DDB: 搬入トークンを used_at に
    CMP->>DDB: Asset を INGESTED に
    CMP->>SFN: StartExecution
    Note over CMP,SFN: DynamoDB の更新を終えてから起動する
    CMP-->>C: 200 OK

    rect rgb(240, 245, 255)
    Note over SFN,PRB: ① メタデータ取得
    SFN->>PRB: 起動
    PRB->>DDB: Asset を PROCESSING に
    PRB->>S3M: ヘッダを読む
    Note over PRB: fps / DF・NDF / 開始TC<br/>解像度 / 走査方式
    PRB->>DDB: メタデータを保存
    PRB-->>SFN: メタデータ + 変換設定<br/>proxy_height / deinterlace_control
    end

    rect rgb(240, 255, 245)
    Note over SFN,S3W: ② プロキシと音声の生成
    SFN->>MC: CreateJob .sync
    MC->>S3M: 原盤を読む
    MC->>S3W: proxy.mp4
    MC->>S3W: audio.wav
    Note over MC: 音声は原盤から直接抽出する。<br/>プロキシ経由にすると音質が二重に劣化する
    MC-->>SFN: ジョブ完了
    end

    rect rgb(255, 250, 240)
    Note over SFN,S3W: ③ AI 処理【未実装】
    SFN->>GPU: ジョブ投入
    GPU->>S3W: audio.wav を読む
    GPU->>S3W: denoised.wav（環境音削除）
    GPU->>S3W: transcript.json（音声認識）
    GPU->>S3W: peaks.json（波形）
    Note over GPU: 環境音削除は 1 回だけ。<br/>ASR と波形の両方で使う（§3.2）
    GPU-->>SFN: 完了
    end

    SFN->>FIN: ④ 起動
    FIN->>DDB: Asset を PENDING_FFOA に
```

#### シーケンス（失敗系）

対応外の素材を受け取った場合。**理由を知っているのは Probe だけ**なので、Probe 自身が日本語の失敗理由を書く。

```mermaid
sequenceDiagram
    autonumber
    participant SFN as Step Functions
    participant PRB as Probe Lambda
    participant MC as MediaConvert
    participant FAIL as Fail Lambda
    participant DDB as DynamoDB

    SFN->>PRB: ① 起動
    PRB->>MC: Probe API
    MC-->>PRB: container.format = avi
    Note over PRB: 対応外のコンテナ
    PRB->>DDB: failure_code = UNSUPPORTED_SOURCE<br/>failure_reason = 対応していない…（日本語）
    PRB--xSFN: PreprocessError

    SFN->>FAIL: Catch で起動<br/>入力 + $.error
    FAIL->>DDB: 既存の failure_reason を読む
    Note over FAIL,DDB: 具体的な理由が既にあれば上書きしない。<br/>無い場合（タイムアウト等）だけ汎用の文言を補う
    FAIL->>DDB: status = FAILED / failed_at / failure_detail
```

#### Asset のステータス遷移（§4.2 の該当部分）

```mermaid
stateDiagram-v2
    AWAITING_UPLOAD --> UPLOADING: multipart/start
    UPLOADING --> INGESTED: multipart/complete
    INGESTED --> PROCESSING: ① Probe
    PROCESSING --> PENDING_FFOA: ③ Finish
    PROCESSING --> FAILED: ✗ Fail
    PENDING_FFOA --> READY: 人が本編開始位置を確定（§3.1.2）
    FAILED --> PROCESSING: 再実行（未実装）
```

**環境音削除・ASR・波形はまだ含まれていない。** ③ として ② の後ろに足す（下記）。`audio.wav` を先に出しておくことで、原盤を読み直さずに済む。

#### 実行基盤の使い分け（決定）

| 段階 | 基盤 | 理由 |
|---|---|---|
| ① メタデータ取得 | **コンテナイメージ Lambda（CPU）** | ffprobe を動かすため。1 秒で終わる CPU 処理 |
| ② プロキシ・音声抽出 | **MediaConvert** | 放送用フォーマットの変種に対応させる |
| ③ 環境音削除・ASR・波形 | **AWS Batch（GPU）** | AI 処理。EC2 の起動・終了は Batch に任せる（§6.4） |

**① を GPU コンテナに入れない。** ファイルのヘッダを読むだけのために GPU インスタンスを起動することになり、起動に数分かかるうえ課金される。**変換設定を決めるには ① が ② より先に終わっている必要がある**ため、後段の GPU 処理とはまとめられない。

結果として ECR のイメージは 2 つになる。ffmpeg は両方に入るが、更新のタイミングも動く場所も別なので分けてよい。

| イメージ | 実行基盤 | 中身 |
|---|---|---|
| メタデータ取得用 | Lambda（コンテナイメージ） | ffmpeg のみ・軽量 |
| AI 処理用 | AWS Batch（GPU） | WhisperX + 話者分離 + 環境音削除 + ffmpeg |

#### ③ の内訳（未実装）

```
audio.wav → 環境音削除 → denoised.wav ┬→ 音声認識 → transcript.json
                                       └→ 波形     → peaks.json
```

**環境音削除は 1 回だけ行い、ASR と波形の両方で使う**（§3.2）。順に実行するが、素材が編集可能になるのは前処理が全部終わって `PENDING_FFOA` になってからなので、利用者から見える時点は変わらない。

#### コンテナの種類で分岐しない

**搬入された素材が MP4 でも、プロキシは必ず生成する。** MP4 は入れ物の名前であって中身の保証ではない。

- 4K や HEVC の MP4 はブラウザで扱えない、または重すぎる
- **配信・納品用の MP4 は GOP が長い**（250 フレーム＝約8秒など）。1 フレーム戻すたびに GOP の先頭から再デコードするため、スポッティングが実用にならない

分岐させると、同じ MP4 でも快適な素材と重い素材が混在し、原因が追えなくなる。**すべての素材を同じ条件に揃える**方を採る。

#### 起動をアップロード完了 Lambda から行う理由（決定）

> **【変更】** 当初は「EventBridge → Step Functions」としていたが、**アップロード完了 Lambda からの直接起動に変更した。**
>
> S3 の `CompleteMultipartUpload` イベントは、**Lambda が DynamoDB を更新する前**に飛ぶ。EventBridge 経由だとワークフローが書く `PROCESSING` を、後から届いた `INGESTED` が上書きしてしまう。呼び出し元を1本にすれば順序が確定する。

**起動に失敗しても搬入 API は 200 を返す。** ファイルは既に S3 にあり、トークンも使用済みになっている。ここで 500 を返すとクライアントは数十GBの再アップロードを試みることになり、事態が悪化する。素材は `INGESTED` のまま残るので後から再実行できる。

#### 完了ステータスを `READY` にしない

③ の遷移先は **`PENDING_FFOA`** であり `READY` ではない。本編開始位置（FFOA）は人が確認して確定させる工程（§3.1.2）であり、自動処理の完了とは別物。ここを飛ばすと FFOA 未設定のまま制作に進み、3.6 秒ズレの温床になる。

#### MediaConvert のジョブ設定で必ず守ること

| 設定 | 値 | 理由 |
|---|---|---|
| `H264Settings.FramerateControl` | **`SPECIFIED`** | **① Probe が確定した fps を明示的に渡す。** ずれるとプロキシ上のフレーム番号と `cues.json` のフレーム番号が食い違い、全字幕が同じだけずれる（§3.1） |
| `FramerateNumerator` / `FramerateDenominator` | `$.fps_num` / `$.fps_den` | ① の結果をそのまま渡す。Asset に記録した値とプロキシが必ず一致する |
| `FramerateConversionAlgorithm` | `DUPLICATE_DROP` | `INTERPOLATE` は中間フレームを合成するため、スポッティングで見る画が原盤に存在しないものになる |
| `TimecodeConfig.Source` | `ZEROBASED` | プロキシを先頭 0 起点にする。`start_frame` はファイル先頭基準の相対値であり、原盤タイムコードとはここで切り離す（§3.1.2） |
| `VideoDescription.Height` のみ指定 | `PROXY_HEIGHT` | 幅はアスペクト比から自動で決まる。両方指定すると歪む |
| 音声出力の `Container` | `RAW` + `Codec: WAV` | MediaConvert の Container 列挙に `WAV` は無い。拡張子は `Extension: wav` で明示する |

出力先は `FileGroupSettings.Destination` の末尾をファイル名のベースとして使う（`.../assets/<id>/proxy` → `proxy.mp4`）。**`apps/api` の `common/filenames.py` の `proxy_key` / `audio_key` と対で変更すること。**

#### 失敗の扱い（§4.2）

`failure_reason` には**そのまま画面に表示できる日本語**を入れる。非対応の素材を数十GB上げ切ってから落ちる経路が最も痛いため、利用者が次に何をすればよいか分かる内容にする。

- **対応形式かどうかはアップロード開始時にも検証する**（`multipart_start`）。拡張子が `mxf` / `mov` / `mp4` 以外なら、1バイトも送らせずに 400 で弾く
- 具体的な理由を知っているのは Probe なので、Probe 自身が `failure_reason` を書く。Fail は既に書かれていればそれを尊重し、無い場合だけ汎用の文言を補う
- 英語のスタックトレースを含む生の失敗内容は `failure_detail` に分けて保存し、**API では返さない**

---

## 7. 認証・権限管理（Cognito）

### 7.1 方針

社内ユーザーのみを Cognito User Pool で管理する。**外部クライアントは対象外**（搬入トークンのみ、§6.2）。

なお内部ユーザーが素材を搬入する場合も、専用の実装は設けず**搬入トークンを自分宛に発行して同一画面を使う**（§6.2）。Cognito 認証が必要なのはトークン発行APIのみ。

- **自己サインアップは無効化**し、管理者による招待制とする（`AdminCreateUser`）
- ロールは **Cognito グループ**で表現し、IDトークンの `cognito:groups` クレームで判定する
- **ログインIDはユーザー名**とする（メールアドレスはエイリアスにしない）。メールアドレスは標準属性として保持し、招待メールの宛先に使う
- **ログインIDの大文字・小文字は区別しない**（`signInCaseSensitive: false`）。この設定は User Pool 作成後に変更できないため、初回作成時に必ず指定すること
- 招待メールの送信は Cognito 既定の機能を使う（**1日50通の上限**あり。社内数十人規模では十分）

#### パスワードポリシー（決定）

CDK 既定（8文字以上、小文字・大文字・数字・記号を各1文字以上、一時パスワードの有効期間7日）を初期値とし、**値は env ファイルで環境ごとに変更できるようにする**（§7.8）。

> **補足**: 過去に使用したパスワードの再利用を禁止する `passwordHistorySize` は、Cognito の feature plan が `LITE` の場合に設定できない。必要になった時点で plan と併せて検討する。

#### MFA の方針（決定）

MFA は **`OPTIONAL`（任意）／TOTP のみ**とする。SMS は SNS の設定と通信料が発生するため使用しない。

> **注意**: 当初「管理者グループのみ必須化」を想定していたが、**Cognito の MFA 設定は User Pool 全体で `OFF` / `OPTIONAL` / `REQUIRED` の3択であり、グループ単位の必須化は Cognito 単体では表現できない**。管理者への強制が必要になった場合は、`OPTIONAL` のままアプリケーション側でログイン後に未設定を検知し、設定画面へ誘導する実装が別途必要になる。
>
> なお `REQUIRED` へ後から変更することは可能だが、既存ユーザーは次回サインイン時に設定を強いられる。

### 7.2 グループ定義

| グループ名 | Precedence | 役割 |
|---|---|---|
| `administrators` | 0 | システム管理者。全操作＋ユーザー管理 |
| `production-managers` | 10 | 制作管理者。素材管理、FFOA設定、担当割、納品 |
| `reviewers` | 20 | 校正者。校正・差し戻し |
| `subtitlers` | 30 | 字幕制作者。**自分に割り当てられた Job のみ**編集 |

Precedence は数値が小さいほど優先度が高い。複数グループ所属時は最小値のグループが `cognito:preferred_role` に反映される。

### 7.3 権限マトリクス

| 操作 | admin | manager | reviewer | subtitler |
|---|:---:|:---:|:---:|:---:|
| ユーザー招待・グループ変更 | ○ | — | — | — |
| 搬入トークンの発行（外部・内部とも） | ○ | ○ | — | — |
| 納品トークンの発行・再発行 | ○ | ○ | — | — |
| 素材一覧の閲覧 | ○ | ○ | ○ | △※ |
| 素材の削除 | ○ | — | — | — |
| 本編開始位置（FFOA）の設定 | ○ | ○ | — | — |
| Job の作成・担当割 | ○ | ○ | — | — |
| 字幕の編集 | ○ | ○ | ○ | △※ |
| 校正・差し戻し（`REJECTED`） | ○ | ○ | ○ | — |
| 完了（`COMPLETED`）への遷移 | ○ | ○ | ○ | — |
| 書き出し・納品 | ○ | ○ | — | — |
| ~~チャットの利用~~ | ○ | ○ | ○ | ○ | ← **Pending**（§8） |

※ **△ = 自分が `assignee_id` に設定された Job に限る**

### 7.4 実装上の重要な注意

**グループだけでは §7.3 の △ を表現できない。**

「字幕制作者は自分の担当 Job のみ編集可」はグループ（ロール）ベースの認可では表現できず、**アイテムレベルの認可**が必要になる。認可は以下の二段構えとする。

1. **API Gateway 組み込みの Cognito Authorizer** — JWT の署名検証とエンドポイント単位の粗い許可判定
2. **各 Lambda 内** — DynamoDB から Job を取得し、`assignee_id` と `sub`（Cognitoのユーザー識別子）を照合

この2段目を省略すると、Job ID を書き換えるだけで他人の担当案件を編集できてしまう。**必ず実装すること。**

> **【決定】自作の Lambda Authorizer は作らない。** API Gateway には Cognito User Pool を直接指定できる組み込み Authorizer があり、JWT の署名検証を自前で実装する必要がない（REST API なら Cognito User Pool Authorizer、HTTP API なら JWT Authorizer）。実装量と検証漏れのリスクを減らせるため、1段目は組み込みを使い、グループ判定を含む細かい認可は各 Lambda 側に寄せる。

### 7.5 カスタム属性

| 属性 | 用途 | 必須 | 可変 |
|---|---|---|---|
| `custom:display_name` | UI 上の表示名 | 任意 | **`mutable: true`** |

DynamoDB 上では Cognito の `sub`（UUID）をユーザー識別子として使用する。表示名は変更されうるため、`assignee_id` には `sub` を保存し、表示名はトークンまたはユーザー一覧APIから解決する。

> **【重要】カスタム属性は User Pool 作成後に削除も型変更もできない。** 追加のみ可能であり、間違えた場合は User Pool の作り直し（＝全ユーザー消失）になる。
>
> さらに **CDK の `CustomAttributeProps` は `mutable` の既定値が `false`**（標準属性は `true` で逆）。表示名は変更されるため、`mutable: true` を**明示的に指定しなければならない**。
>
> 当初案にあった `custom:employee_id`（社内システムとの突合）は、**不要と判断し削除した**。必要になった時点で追加できる。

### 7.6 トークンの扱い（決定）

| トークン | 有効期限 | 備考 |
|---|---|---|
| IDトークン | 1時間 | CDK 既定 |
| アクセストークン | 1時間 | CDK 既定 |
| **リフレッシュトークン** | **12時間** | CDK 既定の30日から短縮 |

リフレッシュトークンの有効期間は「**ログイン画面を経由せずに使い続けられる上限**」を意味する。既定の30日では1ヶ月間再認証が発生しないため、12時間に短縮する。

**保管先は `sessionStorage`** とする。タブを閉じた時点でトークンが破棄されるため、共用端末での取り違えを防げる。実効的には「タブを閉じるまで、かつ最大12時間」の二重の制約となり、朝ログインして日中作業し翌朝は再ログイン、という運用に落ち着く。

> **留意点**: `sessionStorage` はタブ間で共有されない。管理画面と字幕エディタを別タブで開く運用が常態化する場合、タブごとにログインが必要になる。実務上の支障が出た場合は再検討する。

### 7.7 フロントエンドの認証実装（決定）

**`aws-amplify` + `@aws-amplify/ui-react` を採用する。**

- `@aws-amplify/ui-react` の `<Authenticator>` がログイン・MFA（TOTP）設定・パスワード変更の画面を提供するため、**ログイン周りの画面を自作しない**
- 設計書 §10.3 の通り工数は字幕エディタに集中する見込みであり、認証画面に工数を割かない判断

> **補足**: `@aws-amplify/ui-react` は `aws-amplify` を peer dependency として要求するため、UI だけを採用して本体を避けることはできない。
>
> なお「Amplify は重い」という評価は v5 以前のものである。v6 は `auth` / `core` / `api` / `storage` / `analytics` / `datastore` / `notifications` に分割されたモジュール構成で tree-shaking が効くため、`import { signIn } from 'aws-amplify/auth'` のように必要な領域だけを取り込める。実装時にバンドルサイズを実測して確認すること。

トークン保管先を `sessionStorage` に切り替えるには、Amplify の `cognitoUserPoolsTokenProvider.setKeyValueStorage()` を使う（既定は `localStorage`）。

### 7.8 IaC の構成（決定）

**Cognito は `AuthStack` として独立させる。** User Pool は一度作るとユーザーを失わずに差し替えることが困難で、他のリソースと寿命が明確に異なるため。

| 環境 | リージョン | 削除保護 |
|---|---|---|
| `dev` | `ap-northeast-1` | `DESTROY` |
| `prod` | `ap-northeast-1` | **`RETAIN`** |

環境ごとのパラメータは **`infra/cdk/env/.env.dev` / `.env.prod`** で管理し、**git 管理対象とする**（非機密の構成値のみを置く）。切り替えは `cdk synth -c env=dev` のように CDK コンテキストで行う。

env ファイルに置く項目は以下の通り。

| 分類 | キー |
|---|---|
| 基本 | `ENV_NAME` / `AWS_REGION` |
| パスワードポリシー（§7.1） | `PASSWORD_MIN_LENGTH` / `PASSWORD_REQUIRE_LOWERCASE` / `PASSWORD_REQUIRE_UPPERCASE` / `PASSWORD_REQUIRE_DIGITS` / `PASSWORD_REQUIRE_SYMBOLS` / `TEMP_PASSWORD_VALIDITY_DAYS` |
| トークン有効期限（§7.6） | `ACCESS_TOKEN_VALIDITY_MINUTES` / `ID_TOKEN_VALIDITY_MINUTES` / `REFRESH_TOKEN_VALIDITY_MINUTES` |

読み込みと検証は `infra/cdk/lib/env.ts` に集約する。**値の範囲・型・整合性（アクセストークン ≦ リフレッシュトークン）を synth 時に検証**し、不正な値は明示的なエラーで停止させる。設定ミスがデプロイまで到達しないようにするため。

> **注意**: `.gitignore` は Python 用テンプレート由来のため、`lib/` `build/` `dist/` `env/` などがディレクトリ名だけで指定されていた。これらは全階層に効き、`infra/cdk/lib/` や `infra/cdk/env/` を巻き込んで除外してしまう。**ルート限定（`/lib/` 形式）に修正済み**。同種のパターンを追加する際は注意すること。

#### リソースの命名方針（決定）

**AWS リソースに物理名を指定しない。CloudFormation の自動生成に任せる。** 例外は IAM リソースのみ（権限管理上、名前で参照する必要があるため）。

| 対象 | 名前 |
|---|---|
| スタック | `<システム名>-<スタック名>-<環境>`（例: `VoiceRecognition-AuthStack-dev`） |
| User Pool / Client などのリソース | **指定しない**（自動生成） |
| IAM ロール・ポリシー | 指定する |

理由は、物理名を固定すると**名前の変更が「更新」ではなく「置換」になる**ため。特に Cognito はユーザープールを改名する API 自体が存在せず（`UpdateUserPool` に名前のパラメータが無い）、名前を変えると新しいプールが作られて既存ユーザーが全て失われる。**名前を持たせないことで、この事故の余地を構造的に無くす。**

> **例外**: Cognito のグループ名（`administrators` など）は固定する。これは識別のための物理名ではなく、IDトークンの `cognito:groups` クレームに載って**認可判定に使われる機能上の固定値**であるため（§7.3 / §7.4）。
>
> 自動生成名はコンソールで判別しづらくなるため、代わりにタグ（システム名・環境名）で識別できるようにすることを推奨する。

> **注意**: 機密情報（外部ASR APIのキー等）はこれらのファイルに置かない。SSM Parameter Store か、git 管理外の `.env` を使う。
>
> AWS アカウントIDは env ファイルに記載せず、AWS プロファイルから解決される `CDK_DEFAULT_ACCOUNT` を使う。

---

## 8. チャット機能【不採用】

> **本機能は実装しない（決定）。** 以下は技術選定の検討結果として記録を残すもので、実装対象ではない。
>
> なお §8.2 で選定した **AppSync Events は、前処理完了の通知基盤として採用した**（§4.4）。チャットとは別用途である。チャット機能を将来復活させる場合、同じ基盤を流用できる。

### 8.1 要件

- チーム内チャンネルでのやり取り
- ダイレクトメッセージ（DM）
- メッセージへのリアクション

### 8.2 技術選定：AppSync Events を採用

**選定結果**: **AWS AppSync Events**（GraphQL版ではなく、独立した pub/sub サービス）

#### 検討した選択肢

| | AppSync Events | API Gateway WebSocket | AppSync GraphQL |
|---|---|---|---|
| 接続管理 | **不要** | 自前（接続IDをDynamoDBに保持） | 不要 |
| ファンアウト | **自動** | 自前（`postToConnection` ループ） | 自動 |
| Cognito認証 | **ネイティブ対応** | Lambda Authorizer | ネイティブ対応 |
| 学習コスト | 低 | 中 | 高（スキーマ＋リゾルバ） |
| 料金 | $1.00 / 100万オペレーション（送受信・接続・購読すべて込み） | メッセージ数＋接続時間の従量 | $4.00/100万クエリ ＋ $2.00/100万リアルタイム更新 |

#### 判断根拠

料金はいずれを選んでも**月数十円〜数百円**の範囲であり、コストは判断材料にならない。**判断軸は実装工数のみ。**

- **API Gateway WebSocket** は、接続テーブル管理・切断検知・購読者への配信ループ・プレゼンス管理をすべて自前実装する必要がある。1〜2週間の実装が、AppSync Events では設定で完結する。
- **AppSync GraphQL** はスキーマとリゾルバの設計が必要。システムの他の部分が REST である以上、チャットのためだけに GraphQL を導入するのは割に合わない。
- **Lambda + FastAPI** はそもそも比較対象にならない。Lambda は永続接続を保持できないため、HTTPリクエスト/レスポンスの枠内でチャットを作るとポーリングになる。FastAPI の採用可否は「APIをどう構造化するか」という別の軸の話であり、リアルタイム性の課題は解決しない。

> **参考**: AppSync Events は 2025年3月に WebSocket 経由での発行にも対応し、単一接続での双方向通信が可能になった。AWS はこの機能の想定用途としてチャットシステムを明示している。

### 8.3 アーキテクチャ

**AppSync Events はメッセージを永続化しない**（純粋な pub/sub）。履歴は自前で DynamoDB に保持する。

```
[送信]
  クライアント → API Gateway → Lambda
                                 ├→ DynamoDB へ書き込み（永続化）
                                 └→ AppSync Events へ HTTP publish
                                          │
[受信]                                     ▼
  クライアント ←────── WebSocket 購読 ── AppSync Events

[履歴取得]
  クライアント → API Gateway → Lambda → DynamoDB Query
```

永続化と配信を分離することで、既存の REST 基盤をそのまま利用できる。バリデーション（発言権限、文字数制限）も Lambda 側に集約される。リアクションも同一経路。

### 8.4 チャネル設計

| 種別 | チャネル名 |
|---|---|
| チームチャンネル | `/chat/channel/<channel_id>` |
| ダイレクトメッセージ | `/chat/dm/<user_id_a>_<user_id_b>` |

DM のチャネル名は**2つのユーザーIDを辞書順にソートして連結**する。これにより、どちらが送信者でも同一チャネルに解決される。

認可は AppSync Events の Cognito User Pool 認証モードを使用し、チャネル名に自分の `sub` が含まれるかをイベントハンドラで検証する。

### 8.5 データモデル（DynamoDB 追加分）

既存のシングルテーブルに同居させる。

| エンティティ | PK | SK | 主な属性 |
|---|---|---|---|
| チャンネル | `CHANNEL#<channel_id>` | `META` | name, kind (`TEAM` / `DM`), members, created_at |
| メッセージ | `CHANNEL#<channel_id>` | `MSG#<ulid>` | author_sub, body, reactions, edited_at, deleted_at |
| 既読位置 | `USER#<sub>` | `READ#<channel_id>` | last_read_msg_id, updated_at |

**SK に ULID を使用する**こと。生成時刻順にソートされるため、`Query` に `ScanIndexForward=false` を付けるだけで新着順の取得ができ、別途タイムスタンプでのインデックスが不要になる。

#### リアクションの持ち方

メッセージアイテムの **Map 属性**として保持する。別アイテムに分けない。

```jsonc
"reactions": {
  "👍": ["sub-aaa", "sub-bbb"],
  "🎉": ["sub-ccc"]
}
```

`UpdateItem` の `SET reactions.#emoji = list_append(...)` で追加、`REMOVE` で削除。メッセージ取得時に一緒に読めるため、N+1 クエリを避けられる。1メッセージあたりのリアクション数はたかが知れており、400KB制限は問題にならない。

#### 削除・編集

物理削除せず `deleted_at` / `edited_at` を立てる論理削除とする。制作案件に紐づくやり取りは経緯の追跡が必要になるため。

### 8.6 キャパシティへの影響

チャットはメタデータより書き込み頻度が高い唯一の機能だが、20人規模で1日200メッセージ程度なら**月6,000書き込み**に過ぎず、無料枠（25 WCU = 秒間25書き込み）に対して誤差の範囲。ストレージも数年分で数十MB程度。

§5.4 のキャパシティ配分は変更不要。

### 8.7 代替案（参考）

**チャット機能を自作せず、Slack / Teams 連携に留める**という選択肢も検討に値する。制作案件のステータス変化を Webhook で既存のチャットツールへ通知するだけなら、実装は数日で済む。

自作を選ぶ合理性は「案件（Job）とスレッドが構造的に紐づく」点にある。**チャンネルが Job や Asset に自動で紐づき、その案件の文脈でやり取りが残る**なら自作の価値がある。単なる雑談用途であれば既存ツールのほうが確実に優れている。

**要決定事項**: チャンネルを Job / Asset に紐づけるか、独立した自由なチャンネルとするか。

---

## 9. 英語表記の対応表

UI・API・コード上での命名の統一用。

| 日本語 | 英語 | 備考 |
|---|---|---|
| 字幕制作管理システム | Subtitling Workflow Management System | |
| 素材 | Source Media / Asset | |
| 素材管理リスト | Asset Library | |
| 素材搬入 | Media Ingest | |
| 認証付きURL | Pre-signed Upload URL | S3の慣用表現 |
| 自動文字起こし | Automatic Transcription (ASR) | |
| 本編開始位置 | **FFOA (First Frame of Action)** | 放送業界の正式用語 |
| 担当割 | Task Assignment | |
| 字幕制作 | Subtitling | |
| タイミング調整 | Spotting | イン点・アウト点を打つ作業 |
| 校正 | Proofreading | |
| 字幕1枚 | Subtitle Cue / Subtitle Event | |
| 字幕制作者 | Subtitler | |
| チャンネル | Channel | チャット機能 |
| ダイレクトメッセージ | Direct Message (DM) | チャット機能 |
| リアクション | Reaction | チャット機能 |

> **【決定】`subtitle` に統一する**: 英語圏では、翻訳字幕を `subtitle`、聴覚障害者向けに音声情報を含めたものを `caption`（特に米国）と区別する慣習がある。本システムは両方を扱うが、**用語を分けると命名・API・DBのすべてに分岐が波及するため、`subtitle` に統一する**。
>
> 同一言語字幕は `Job.kind = "CC"` という属性値で区別し、名詞そのものは分けない。したがって `captions` テーブル・`Captioner` ロール・`caption_id` といった命名は使用しない。

---

## 10. 未決事項・リスク

### 10.1 【保留中】ARIB-24 書き出しの実現方式

**本プロジェクト最大の未知数。**

- ARIB STD-B24 仕様書の入手が必要
- 放送局側の受け入れ検証（フォーマットチェック）が必要
- 既製コンバータを購入するか自作するかで**工数が一桁変わる**

**アクション**: 設計の早期段階で切り分けること。この判断が全体スケジュールを左右する。

### 10.2 ASR タイムスタンプの精度

Whisper 系のタイムスタンプは、そのまま字幕のイン点として使用できる精度にない。

**前提とすべき設計**: 「**ASRはテキストの下書き、タイミングは人が打つ**」。ここを期待しすぎると運用が破綻する。単語レベルのタイムスタンプを取得し、スポッティングの補助として使う程度に留める。

### 10.3 ブラウザ字幕エディタの実装工数

自作エディタが全体工数の**半分近く**を占める見込み。必要な機能:

- フレーム単位のシーク・コマ送り
- 波形表示とドラッグによるイン点／アウト点調整
- キーボードショートカット（実務では速度が命）
- ARIB属性（ルビ・色・表示位置）の編集UI
- 文字数制限・話速の自動チェック

### 10.4 DynamoDB のアクセスパターン固定

後から検索軸を追加する場合 GSI の追加が必要（オンライン追加は可能だが上限20本・再構築時間あり）。§5.3 の通り当面は `Scan` で凌げるが、アクセスパターンは可能な限り設計段階で洗い出しておくこと。

### 10.5 その他の検討事項

- 納期管理・アラート通知の要否
- 用語集・翻訳メモリ（過去訳の再利用）の要否 — 必要なら OpenSearch の追加を検討
- 素材の保管期間とライフサイクルポリシー
- メールで受領する素材の実態（ファイル本体の添付か、ファイル転送サービスのリンクか）— 想定サイズの見積もりに影響する

---

## 11. 次のステップ

### 保留中（Pending）

| 項目 | 参照 | 保留理由 |
|---|---|---|
| **ARIB-24 の実現方式の確定** | §10.1 | 仕様書入手・放送局側検証待ち。判断材料が揃うまで着手しない |

**チャット機能は不採用に決定した**（§8）。保留リストから外す。

### 着手可能

1. ブラウザ字幕エディタの画面設計・機能仕様策定 — 工数上の最重要項目
2. DynamoDB テーブル定義の IaC 化（CDK / SAM）— GSI・キャパシティ固定含む
3. ~~Cognito User Pool とグループの IaC 化~~ — **着手済み（§7）**。`AuthStack` として実装。API Gateway の Authorizer は組み込みを使うため自作 Lambda Authorizer は不要（§7.4）
4. 搬入／納品トークン API の実装（§6.2 / §6.3）— 構造が共通のため同時に設計する
5. タイムコード変換ユーティリティの実装と単体テスト（§3.1.1）— **Python 側は着手済み**（`apps/api` の `common/timecode.py`）。**TypeScript 側は未実装**。同一の境界値テストケースを移植すること
6. ~~Step Functions の前処理ワークフロー詳細設計~~ — **着手済み（§6.5）**。`PreprocessStack` として実装。メタデータ取得とプロキシ生成まで。波形抽出と ASR は未実装
7. **API 仕様書（OpenAPI）の作成** — フロント（TypeScript）と API（Python）の型はここから生成する方針のため、**他の実装より先に着手すべき項目**（§6.1）

### 先に決めておきたいこと

- メールで受領する素材の実態（ファイル本体の添付か、転送サービスのリンクか）— 想定サイズの見積もりに影響する