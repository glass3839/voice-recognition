# voice-recognition

字幕制作管理システム。外部クライアントから映像素材を受領し、自動文字起こしを起点に字幕を制作、複数形式で納品するまでの工程を一元管理する。

- 基本設計書: [docs/design.md](docs/design.md)
- 開発方針・設計上の決定事項: [CLAUDE.md](CLAUDE.md)

## 構成

```
apps/web          TypeScript。React 19 + Vite 8。管理画面・字幕エディタ
apps/api          Python（uv 管理）。Lambda。搬入 API・素材一覧・前処理
packages/shared   TypeScript。未着手
infra/cdk         TypeScript。AWS CDK。Auth / Storage / Ecr / Preprocess / Api の5スタック
```

pnpm workspace。**`apps/api` は Python なので `pnpm -r` の対象外**（依存は `uv` が管理）。

## 開発

| コマンド | 内容 |
|---|---|
| `pnpm dev` | apps/web の開発サーバー |
| `pnpm build` | 全パッケージのビルド |
| `pnpm lint` | oxlint |
| `cd apps/api && uv run pytest` | apps/api のテスト |

## デプロイ

### 前提

AWS プロファイルは `default` / `myaws` / `tscdev` / `sso-myaws` がある。**どれを使うかは都度確認すること。** 以下の例では `sso-myaws` を使う。

```bash
aws sso login --profile sso-myaws
aws sts get-caller-identity --profile sso-myaws   # 接続先の確認
```

### スタックの依存関係

```
AuthStack ─────────────┐
StorageStack ──┬───────┼─→ ApiStack
               │       │
EcrStack ──────┴─→ PreprocessStack
```

`EcrStack` は **`PreprocessStack` より先**にデプロイする。Lambda はコンテナイメージが push 済みである前提で作られるため、リポジトリが空だと作成に失敗する。

### 初回（新しい環境を立ち上げる場合）

```bash
# 1. CDK の土台（S3 / ECR / IAM）。実施済みなら不要
pnpm cdk bootstrap --profile sso-myaws

# 2. イメージに依存しないスタック
pnpm cdk deploy VoiceRecognition-AuthStack-dev    -c env=dev --profile sso-myaws
pnpm cdk deploy VoiceRecognition-StorageStack-dev -c env=dev --profile sso-myaws

# 3. ECR リポジトリを作る
#    この時点ではイメージが無いので probeImageDigest にダミー値を渡して synth を通す
pnpm cdk deploy VoiceRecognition-EcrStack-dev -c env=dev \
  -c probeImageDigest=bootstrap --profile sso-myaws

# 4. イメージをビルドして push し、PreprocessStack までデプロイする
pnpm image:push probe -- --env dev --profile sso-myaws

# 5. API
pnpm cdk deploy VoiceRecognition-ApiStack-dev -c env=dev --profile sso-myaws

# 6. フロント用の env ファイルを生成（apps/web/.env.development.local）
pnpm sync:env -- --env dev --profile sso-myaws
```

### 日常の更新

**Lambda のコードや CDK の定義を変えたとき**

```bash
pnpm cdk diff   VoiceRecognition-ApiStack-dev -c env=dev --profile sso-myaws
pnpm cdk deploy VoiceRecognition-ApiStack-dev -c env=dev --profile sso-myaws
```

**コンテナイメージ（ffprobe の Lambda）を変えたとき**

```bash
# ビルド → ECR へ push → PreprocessStack のデプロイまで一度に走る
pnpm image:push probe -- --env dev --profile sso-myaws

# push だけしたい場合
pnpm image:push probe -- --env dev --profile sso-myaws --no-deploy
```

### ⚠️ `pnpm cdk:deploy` を単独で使わないこと

`package.json` の `cdk:deploy` は `--all` 固定で、**コンテナイメージの digest を渡せない**。そのまま実行すると次のエラーになる。

```
Source image ...:latest does not exist. Provide a valid source image.
UPDATE_FAILED
```

イメージを含むスタック（`PreprocessStack`）は必ず `pnpm image:push` 経由でデプロイする。

### コンテナイメージと digest

**タグではなく digest（`sha256:...`）を CDK へ渡している。** タグを固定名にすると、イメージを更新しても CloudFormation が「`ImageUri` が変わっていない」と判断し、Lambda が古いイメージのまま動き続けるため。

`scripts/push-image.mjs` が push 後に digest を取得して `-c probeImageDigest=` へ渡すので、手で転記する必要はない。

デプロイ済みのイメージを後から確認する場合:

```bash
P="--profile sso-myaws --region ap-northeast-1"
REPO=$(aws cloudformation describe-stacks $P --stack-name VoiceRecognition-EcrStack-dev \
  --query 'Stacks[0].Outputs[?OutputKey==`ProbeRepositoryName`].OutputValue' --output text)
aws ecr describe-images $P --repository-name "$REPO" \
  --query 'sort_by(imageDetails,&imagePushedAt)[-1].[imageTags[0],imageDigest]' --output text
```

### 削除

```bash
pnpm cdk destroy VoiceRecognition-ApiStack-dev -c env=dev --profile sso-myaws
```

dev は S3 のオブジェクトと ECR のイメージが自動で削除される（`autoDeleteObjects` / `emptyOnDelete`）。**prod は削除保護が働くため、手順が異なる。**

## 環境

`dev` と `prod` があり、`-c env=<名前>` で切り替える。パラメータは `infra/cdk/env/.env.<名前>` にある（非機密の構成値のみ。**アカウント ID や機密情報は置かない**）。

主な違い:

| 項目 | dev | prod |
|---|---|---|
| S3 オブジェクトの自動削除 | 7日後 | しない |
| DynamoDB の TTL | 7日 | 付与しない |
| ASR の実行基盤 | Spot | On-Demand |
| リソースの削除ポリシー | DESTROY | RETAIN |

**prod で dev 用の自動削除を有効にすると、`synth` の時点で例外を投げて止まる**（原盤・納品物・案件データが消えるため）。
