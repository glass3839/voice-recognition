# voice-recognition — 字幕制作管理システム

外部クライアントから映像素材を受領し、自動文字起こしを起点に字幕を制作、複数形式で納品するまでの工程を一元管理するシステム。

**設計書: [docs/design.md](docs/design.md) — 実装前に必ず参照すること。**

処理規模は月10本程度と少量だが、1本あたりの納品形式が多岐にわたり工程が複雑。スケーラビリティよりも**工程管理の正確さと字幕エディタの使い勝手**を優先する。

## 開発の進め方

- ユーザーは**ステップを切って進める方針**。指示された範囲だけを実装し、先回りしない
- 「やり方を教えて」と聞かれたら**説明のみ**を返す。コマンド実行・ファイル変更は事前に確認を取る
- 読み取り専用の調査（ファイル閲覧、`git status`、脆弱性照会）は確認なしで行ってよい
- ライブラリを提案する前に脆弱性を確認する（OSV API `https://api.osv.dev/v1/query` など）
- やり取りは日本語

## 構成

```
apps/web          TypeScript。React 19 + Vite 8。管理画面・字幕エディタ
apps/api          Python（uv 管理）。Lambda。搬入 API・素材一覧・前処理を実装済み
packages/shared   TypeScript。未着手（package.json なし）
infra/cdk         TypeScript。AWS CDK。Auth / Storage / Ecr / Preprocess / Api の5スタック
docs/design.md    基本設計書
```

pnpm workspace。対象は `apps/*` / `packages/*` / `infra/*`。`docs/` はワークスペース対象外。

**`apps/api` は Python なので `package.json` を持たず、pnpm のワークスペースには含まれない。** 依存管理は `uv`（devcontainer に導入済み。Python 3.14）。`pnpm -r` 系のコマンドの対象外になる点に注意。

## 型定義の置き場所

**`apps/api` は Python、`apps/web` と `infra/cdk` は TypeScript。** 言語が異なるため、**API の入出力型をソースコードとして共有することはできない**。

**API の型は OpenAPI 仕様書を単一の情報源とし、両言語へ生成する**（設計書 §6.1）。

```
docs/openapi.yaml（唯一の正）
  ├→ TypeScript の型を生成 → apps/web
  └→ Pydantic モデルを生成 → apps/api
```

**API のリクエスト・レスポンス型を手書きで二重定義しないこと。** 片方だけ更新されて食い違う事故が必ず起きる。

- **`packages/shared`** — TypeScript 側でのみ使う共通コードの置き場所。生成した型、フロント内で共有するユーティリティなど。**Python からは参照できない**
- **1つのパッケージ内でしか使わない型は、そのパッケージ内に置く。** 例: `infra/cdk/lib/env.ts` の `AppConfig` / `PasswordPolicyConfig` は CDK が synth 時に env ファイルを読むための内部型であり、他から参照しないため `infra/cdk` に置いている

> **注意（既知の重複リスク）**
>
> 1. **パスワードポリシー** — CDK 側（`infra/cdk/env/.env.*`）で定義しているが、ログイン画面でも「8文字以上・記号を含む」といった入力チェックの表示に必要になる可能性がある。**フロント側にハードコードしないこと。** CfnOutput 経由で値を渡すか、生成物として共有するかをその段階で判断する
> 2. **タイムコード変換** — 設計書 §3.1.1 は「単一のユーティリティに集約」としているが、言語が分かれるため **TypeScript と Python で2実装になる**。同一の境界値テストケースを両方に用意し、結果が一致することを保証すること

## コマンド（リポジトリルートで実行）

| コマンド | 内容 |
|---|---|
| `pnpm dev` | apps/web の開発サーバー |
| `pnpm build` | 全パッケージのビルド（`-r`） |
| `pnpm lint` | oxlint |
| `pnpm cdk <sub>` | `pnpm cdk synth` / `pnpm cdk deploy` など |

個別に叩く場合は `pnpm -F web <cmd>` / `pnpm -F cdk <cmd>`。スコープ名 `@voice-recognition/` は省略可。

## 技術スタックの注意点

- **pnpm 11** — 依存の postinstall を既定でブロックする。新しい依存の追加で `ERR_PNPM_IGNORED_BUILDS` が出たら、[pnpm-workspace.yaml](pnpm-workspace.yaml) の `allowBuilds` に追記された項目を `true` にする
- **バージョンはカタログで一元管理** — `typescript` と `@types/node` は [pnpm-workspace.yaml](pnpm-workspace.yaml) の `catalog:` に定義。各 package.json 側は `"catalog:"` と書く（**末尾のコロン必須**。欠けるとレジストリに `catalog` というタグを探しに行き失敗する）
- **TypeScript 7.0.2** — Go 製のネイティブ版。`tsserver` を同梱しない
- **Vite 8** — バンドラは rolldown。**型チェックはしない**（`tsc -b` が別途担当）
- **react-router 8** — `react-router-dom` ではない。import は `from 'react-router'`。`react-router-dom` は 7.18.2 で更新が止まっており、7.13.0 未満には既知の脆弱性が多数ある
- **CDK は tsx 経由で実行** — `cdk.json` の `app` が `npx tsc && npx tsx bin/cdk.ts`

## 設計上の決定事項（勝手に変えないこと）

[docs/design.md](docs/design.md) §3 / §5 / §9 より。実装時に必ず守る。

1. **時間はフレーム番号（整数）で保持する。** 秒（浮動小数点）で持たない。29.97fps では丸め誤差が累積し、納品時にフレーム単位のズレが出る。秒・タイムコードへの変換は入出力時のみ
2. **タイムコード ⇔ フレーム番号の変換は単一のユーティリティに集約する。** フロント・API・書き出しで実装を分散させない。境界値（毎分の頭、10分の倍数）の単体テストは必須
3. **DF / NDF は素材ファイルから自動判別する。人手入力させない。** 表示の区切り文字は DF = `01:00:00;00`（セミコロン）、NDF = `01:00:00:00`（コロン）。同じ文字列が 108 フレーム（約3.6秒）違うフレームを指す。**判別手段は MXF について未確定**（下記「前処理」を参照）
4. **用語は `subtitle` に統一する。** `caption` / `captions` / `Captioner` は使わない。同一言語字幕は `Job.kind = "CC"` という属性値で区別する
5. **字幕本体は S3 の JSON（`cues.json`）で持つ。** DynamoDB に正規化しない。履歴と巻き戻しは S3 バージョニングで賄う
6. **cue の構造は最初から `attrs`（ルビ・色・表示位置）と `speaker` を持たせる。** SRT 相当の素朴な構造（開始・終了・テキストのみ）で作ると後から追加できず破綻する。**`speaker` は cue ではなく「行」に持たせる** — 1つの cue の中で行ごとに話者が変わりうる（設計書 §5.6）
7. **DynamoDB はプロビジョンド固定。Auto Scaling を有効にしない。** 25 RCU / 25 WCU をテーブルと全 GSI の合計で使い切る配分。本構成における唯一の課金事故ポイント
8. **搬入と納品はトークン方式で共通化するが、納品トークンに一回性を持たせない。** 複数ファイルをダウンロードするため、搬入の `used_at` ロジックをそのまま流用すると2ファイル目以降が落とせなくなる
9. **S3 のキーに元のファイル名を使わない。** 搬入ファイル名は日本語を含みうる。キーは `assets/<asset_id>/master.<拡張子>` のように半角英数のみで組み立て、元の名前は Asset の `original_filename` に加工せず保存する。**画面表示と納品時のファイル名には必ず `original_filename` を使う**（設計書 §5.5）
10. **担当者の権限チェックは2段構え。** Lambda Authorizer のグループ判定だけでは足りず、各 Lambda 内で `assignee_id` と Cognito の `sub` を照合する。省略すると Job ID の書き換えで他人の案件を編集できてしまう

## 前処理（Step Functions）

搬入完了 → メタデータ取得 → プロキシ生成 → AI 処理 → `PENDING_FFOA`。`PreprocessStack` に実装（設計書 §6.5）。

- **実行基盤を段階ごとに分ける。** ① メタデータ取得 = コンテナイメージ Lambda（CPU・ffprobe）/ ② プロキシ・音声抽出 = MediaConvert / ③ 環境音削除・ASR・波形 = AWS Batch（GPU）
- **① を GPU コンテナに入れない。** ヘッダを読むだけのために GPU を起動することになる。**変換設定を決めるには ① が ② より先に終わっている必要がある**ため、後段とはまとめられない
- **搬入形式が MP4 でもプロキシは必ず作る。** MP4 は入れ物の名前で中身の保証ではない。配信用 MP4 は GOP が長く、1 フレーム送りが実用にならない
- **音声は原盤から直接抽出する。プロキシ経由にしない。** AAC に落とした音から WAV を作ると音質が二重に劣化する

- **メタデータは `ffprobe` で取る。MediaConvert の Probe API は使わない。** 実 MXF で比較したところ、**Probe は MXF のドロップフレームフラグを表記に反映しない**（ファイル内には立っているのに `;` にならない）。ffprobe は `00:59:50;00` と返す。DF を誤ると表示・入力が 3.6 秒ずれる
- **ffprobe の Lambda はコンテナイメージで配布する。** 実行ファイルが要るため。AWS は公式レイヤを提供しておらず、コミュニティ製は中身を検証できないので **Debian の公式パッケージ**から組む
- **コンテナイメージは amd64 に固定する。** ビルドするマシンの CPU で結果が変わらないようにする。ASR の GPU イメージが amd64 でしか動かないため、そちらに合わせる。arm64 のマシン（Apple Silicon 等）で必要になるエミュレーションは**ホスト側の Docker が提供するため、devcontainer 側で `qemu-user-static` を入れる必要はない**。arm64 機で当該パッケージを削除して検証したところ、`--no-cache` の amd64 ビルドが成功し、生成イメージ内の x86_64 版 ffprobe も実行できた。コンテナ内に入れても `binfmt_misc` がマウントされていないため使われない
- **S3 は署名付き URL 経由で読む。** ffmpeg は `s3://` を扱えないが Range リクエストに対応しており、128MB の MXF で読んだのは 6.8% だった（実測）
- **必須項目（fps・動画長・解像度）が欠けたら 0 を入れずに前処理を失敗させる。** 尺 0 の素材が黙って次工程へ流れる方が害が大きい
- **プロキシの fps は Probe が確定した値を `FramerateControl: SPECIFIED` で明示的に渡す。** `INITIALIZE_FROM_SOURCE` には頼らない — 可変フレームレートの素材で MediaConvert が別の値を選ぶことを実測で確認（39.757fps → 50fps）。Asset に記録した fps とプロキシがずれると、全字幕が同じだけずれる
- **完了時のステータスは `PENDING_FFOA`。`READY` にしない。** 本編開始位置は人が確定させる工程（§3.1.2）
- **コーデックの許可リストを作らない。** Probe の `codec` 列挙に VC-3(DNxHD) や DV が無く、対応形式でも `UNKNOWN` で返りうる。判定は `container.format` だけにし、変換可否は MediaConvert に任せる
- **起動はアップロード完了 Lambda から直接。S3 イベント（EventBridge）は使わない。** S3 の完了イベントは Lambda が DynamoDB を更新する前に飛ぶため、ステータスが競合する
- **音声トラックはラベルが無く、どれにセリフがあるかは制作会社によって変わる。** ① で全トラックの音量を測り、音のある先頭のペアを選んで `AudioSelector.Tracks` に渡す。`DefaultSelection` のままだと先頭 1 本しか取らず、ステレオの片チャンネルだけになる（実測）
- **`failure_reason` はそのまま画面に出す日本語**にする。数十GBを上げ切ってから落ちる経路があるため、次に何をすべきか分かる文言にする
- 出力キー（`proxy.mp4` / `audio.wav`）は `common/filenames.py` と `preprocess-stack.ts` の両方にある。**対で変更すること**

## 自動文字起こし（ASR）

**自社製 WhisperX + 話者分離を AWS Batch（GPU）で実行する。** 外部の ASR API は使わない（設計書 §2.5 / §6.4）。

- ECR のビルド済みイメージを Batch のジョブ定義で指定する。**モデルはイメージに焼き込む**
- **EC2 の起動・終了を自前で制御しない。** 終了漏れで GPU が回り続けると課金事故になる。Batch に任せる
- Batch 自体は無料。EC2 分のみ課金されるため、EC2 を直接使うより高くはならない

### コンピュート環境（実装時に必ず守る）

種別は env ファイルの `ASR_COMPUTE_TYPE` で切り替える（**dev = `SPOT` / prod = `EC2`**）。`AsrConfig` は `infra/cdk/lib/env.ts` にある。

- **`allocationStrategy` に `BEST_FIT`（既定値）を絶対に使わない。** AWS の仕様で「コンピュート環境の更新時にサポートされない」ため、これで作ると**後から種別もインスタンスタイプも変更できず、作り直しになる**。加えて容量が無いときに別のタイプへ切り替えずひたすら待つ。`env.ts` が種別から導出する（`SPOT` → `SPOT_PRICE_CAPACITY_OPTIMIZED` / `EC2` → `BEST_FIT_PROGRESSIVE`）ので、**env で指定させない**
- **Batch にチェックポイント機能は無い。** Spot が回収されたジョブは**最初からやり直し**になる。`retryStrategy` の `attempts` は「ジョブを `RUNNABLE` に戻す回数」であって再開ではない
- **`retryStrategy` は `evaluateOnExit` で理由を絞る。** ホスト起因（`Host EC2*`）だけ再試行し、アプリの失敗では即 `FAILED` にする。絞らないとバグで GPU を無駄に回す
  ```json
  { "attempts": 5, "evaluateOnExit": [
      { "onStatusReason": "Host EC2*", "action": "RETRY" },
      { "onReason": "*", "action": "EXIT" }] }
  ```
- **インスタンスタイプは複数指定する。** 1つに絞ると容量が無いときにジョブが滞留する。`SPOT` のときは2つ以上を `env.ts` が強制する
- **`g5.xlarge` は避ける。** 実測（2026-08-04 / ap-northeast-1）で Spot 価格が g5.2xlarge より高く、容量も逼迫していた。g4dn.xlarge は On-Demand $0.71/時 に対し Spot $0.32〜0.34/時
- **prod を Spot にしない。** 月10本の規模では節約額が月数百円〜千数百円にとどまり、中断によるやり直しの損失に見合わない。ASR が30分以内に収まると実測できたら再検討する

出力は 2 段階（§5.7）。**どちらも生成物であり、人手編集の結果（`cues.json`）とは別ファイルに保持する。**

```
assets/<id>/audio.wav            原盤から抽出した音声（モノラル16kHz）
assets/<id>/denoised.wav         環境音削除後。ASR と波形の入力
assets/<id>/peaks.json           波形。denoised.wav から作る（§3.2）
assets/<id>/transcript.json      1段階目。ASR 生出力（前処理で自動）
assets/<id>/transcript_llm.json  2段階目。LLM 補正後（編集画面から任意で実行）
jobs/<id>/cues.json              人手編集。ここだけフレーム番号で持つ
```

- **環境音削除は 1 回だけ行い、ASR と波形の両方で使う。** 波形の目的は「どこで喋っているか」を見ることなので、BGM や効果音が乗ったままだと埋もれて手がかりにならない。**エディタで聞こえる音（プロキシ = 完パケ）と波形は一致しなくなるが、承知のうえでの決定**

- **ASR の出力は秒。`cues.json` へ取り込む時に一度だけフレーム番号へ変換する**（§3.1 の一方通行ルール）
- **LLM へ送るのは文字起こしテキストのみ。音声・動画は送らない**
- `words[]` / `hira` / `confidence` は `cues.json` に載らないが、`transcript.json` には残す（§10.2 のスポッティング補助、ルビ候補、校正の優先度に使う）

## AWS リソースの命名方針

**リソースに物理名を指定しない。CloudFormation の自動生成に任せる。例外は IAM リソースのみ。**

| 対象 | 名前 |
|---|---|
| スタック | `<システム名>-<スタック名>-<環境>`（`VoiceRecognition-AuthStack-dev`） |
| User Pool、バケット、テーブルなど | **指定しない** |
| IAM ロール・ポリシー | 指定する |

物理名を固定すると、名前の変更が「更新」ではなく**「置換」**になる。Cognito にはプールを改名する API が存在せず（`UpdateUserPool` に名前のパラメータが無い）、名前を変えると全ユーザーを失う。名前を持たせないことで事故の余地を無くしている。

> **例外**: Cognito のグループ名（`administrators` / `production-managers` / `reviewers` / `subtitlers`）は固定する。IDトークンの `cognito:groups` クレームに載って認可判定に使われる**機能上の固定値**であり、識別のための物理名ではない。

> **bootstrap が作るリソースはこの方針の対象外。** ECR の `cdk-hnb659fds-container-assets-<account>-<region>` という名前は `cdk bootstrap` が付けたもので、`hnb659fds` は qualifier の既定値（意味を持たない固定文字列）。**コンテナイメージはアセットごとにリポジトリを作らず、この共有リポジトリ1つへ集約される。** 個々のイメージは **タグ = アセットハッシュ**で区別されるため、名前やタグから中身は分からない。照合するには `cdk.out/<スタック名>.assets.json` の `dockerImages` のキーと突き合わせる。

## コンテナイメージの運用

**`cdk deploy` だけではデプロイできない。先にイメージを push する必要がある。**

CDK の `fromImageAsset` は使わない。あれは `cdk bootstrap` が作る**アカウント共有**の ECR へ push するため、① どのシステムのイメージか名前でもタグでも判別できない ② ライフサイクルを他プロジェクトと共有してしまう ③ スタックを消しても残る。代わりに `EcrStack` が専用リポジトリを持ち、`fromEcr` で参照する。

```bash
# ビルド → push → 該当スタックの deploy まで一度に走る
pnpm image:push probe -- --env dev --profile <名前>

# push だけしたいとき
pnpm image:push probe -- --env dev --profile <名前> --no-deploy
```

- **`scripts/push-image.mjs` が deploy まで行う。** push した digest をそのまま `-c probeImageDigest=` へ渡すため、人が転記しない。転記は貼り忘れの事故を生む（実際に踏んだ）
- **タグではなく digest を渡す。** CloudFormation は `ImageUri` の文字列を比較して更新の要否を決めるため、タグを固定名にすると**イメージを更新しても Lambda が古いまま動き続ける**。digest は中身のハッシュなので、変われば必ず文字列が変わる
- **`pnpm cdk:deploy`（`--all` 固定）を単独で使わないこと。** digest を渡せないため `latest` が使われ、`Source image ... does not exist` で `UPDATE_FAILED` になる。イメージを含むスタックは `pnpm image:push` 経由でデプロイする
- **push には `--provenance=false --sbom=false` を付ける**（`scripts/push-image.mjs` に実装済み）。無いと buildx がマニフェストリスト（OCI イメージインデックス）を出力し、Lambda が受け付けない。ECR で `imageManifestMediaType` が `image.manifest.v1+json` なら単一マニフェスト、`image.index.v1+json` ならリスト
- **`apps/api/.dockerignore` は消さないこと。** 無いと `.venv`（117MB）が毎回ビルドコンテキストへ送られる。CDK の `fromImageAsset` にあった `exclude` は CDK 独自の仕組みで、`docker build` には効かない
- 新しい環境で `EcrStack` だけを先に作るときは、`-c probeImageDigest=bootstrap` のような値を渡して synth を通す。リポジトリが空のままでは Lambda を作成できないため、**`EcrStack` → push → `PreprocessStack` の順序は必須**
- ASR の GPU イメージ（§6.4）を足すときは `scripts/push-image.mjs` の `IMAGES` に1行追加し、`EcrStack` にリポジトリを1つ足す。**probe と同じイメージにしない**（数GBになり、更新のタイミングも違う）

## dev 環境のデータ自動削除

dev には検証データを溜めない方針。**S3 は IaC で完結するが、DynamoDB はアプリ側の実装が必要。**

| 対象 | 実現方法 | 状態 |
|---|---|---|
| S3 オブジェクト | ライフサイクルルールで 7 日後に削除（`S3_OBJECT_EXPIRATION_DAYS`） | ✅ StorageStack に実装済み |
| **DynamoDB アイテム** | **アプリが書き込み時に `ttl` 属性へ Unix 秒を入れる** | ❌ **未実装。apps/api 作成時に必ず入れる** |

**DynamoDB には「テーブル全体を N 日で消す」設定が存在しない。** TTL はアイテムごとの `ttl` 属性（Number 型・Unix 秒）を見る仕組みで、属性が無いアイテムは永久に残る。CDK でできるのは TTL 機能の有効化だけ。

日数は `StorageStack` の CfnOutput **`ItemTtlDays`** から取得する（dev = 7、prod = 0）。**0 のときは `ttl` を付けないこと**（prod で案件データが消える）。

> **注意**: 搬入／納品トークンの失効用 TTL（設計書 §5.1）はこれとは別で、環境によらず常に付与する。
>
> TTL の削除は期限ちょうどではない。AWS 公式は "typically within a few days after their expiration" としており、数日の遅れがある。書き込みキャパシティは消費しない。

prod で誤ってこれらを有効にすると原盤・納品物・案件データが消えるため、`StorageStack` が synth 時に例外を投げて止める。

## 保留中（着手しない）

| 項目 | 参照 | 状況 |
|---|---|---|
| ARIB-24 の実現方式 | §10.1 | 仕様書入手・放送局側検証待ち。工数が一桁変わる最大の未知数 |
| チャット機能 | §8 | 着手判断待ち。AppSync Events を選定済みだが実装しない |

## AWS

- プロファイル: `default` / `myaws` / `tscdev` / `sso-myaws`。**どれを使うかは都度確認する**
- `cdk bootstrap` は**実施済み**（`CDKToolkit` スタック）。dev の5スタック（Auth / Storage / Ecr / Preprocess / Api）も `ap-northeast-1` にデプロイ済み
- **`cdk deploy` は実リソースを変更する。実行前に必ず確認を取る。** `cdk diff` は読み取りのみで安全
- 接続先の確認: `aws sts get-caller-identity --profile <名前>`
- **アカウント ID をリポジトリ内のファイルに書かない**（設計書 §7.8）。CDK は AWS プロファイルから `CDK_DEFAULT_ACCOUNT` として解決する

## 事実の扱い

**検証していないことを断定しない。** 主張には根拠の区分を付ける。

- **[検証済み]** このセッションでコマンドを実行し出力を確認した。出力も示す
- **[未検証]** 型定義やドキュメントからの推測。実際の挙動は確認していない

以下は synth や型定義では確認できないため、必ず [未検証] とする。
- AWS リソースのデプロイ時の挙動（名前の自動生成、暗黙の補完）
- AWS コンソールでの見え方
- ライブラリの実行時の挙動

「一般的には」「通常は」で始まる一般論は、根拠を示せないなら書かない。
推測でしか答えられない質問には「確認していません」と答える。
