#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib/core';
import { AuthStack } from '../lib/auth-stack';
import { StorageStack } from '../lib/storage-stack';
import { EcrStack } from '../lib/ecr-stack';
import { PreprocessStack } from '../lib/preprocess-stack';
import { ApiStack } from '../lib/api-stack';
import { ENV_NAMES, isEnvName, loadConfig } from '../lib/env';

const app = new cdk.App();

// 環境は CDK コンテキストで切り替える: cdk synth -c env=dev
const requested = app.node.tryGetContext('env') ?? 'dev';
if (!isEnvName(requested)) {
  throw new Error(`不正な env です: ${requested}（${ENV_NAMES.join(' | ')} を指定してください）`);
}

// env/.env.<env> を読み込み、値を検証する（§7.8）
const config = loadConfig(requested);

// 物理名を指定しない方針のため（CLAUDE.md）、コンソールやコスト配分レポートでの
// リソース識別はタグに依存する。app 単位で付けると配下の全リソースに伝播する。
cdk.Tags.of(app).add('System', config.systemName);
cdk.Tags.of(app).add('Env', config.envName);

// アカウントIDは env ファイルに置かず、AWS プロファイルから解決する（§7.8）
const env: cdk.Environment = {
  account: process.env.CDK_DEFAULT_ACCOUNT,
  region: config.region,
};

const authStack = new AuthStack(app, `${config.systemName}-AuthStack-${config.envName}`, {
  config,
  env,
});

const storageStack = new StorageStack(
  app,
  `${config.systemName}-StorageStack-${config.envName}`,
  { config, env },
);

// コンテナイメージの置き場所。**PreprocessStack より先にデプロイする。**
// Lambda はイメージが push 済みである前提で作られるため、リポジトリが
// 無い／空の状態では作成に失敗する。
const ecrStack = new EcrStack(app, `${config.systemName}-EcrStack-${config.envName}`, {
  config,
  env,
});

// push 済みイメージの digest。scripts/push-image.mjs が出力する。
//
// 既定値を `latest` にしてあるのは、**初回に EcrStack だけをデプロイできる
// ようにするため**。CDK は部分デプロイでも全スタックを synth するので、
// ここで throw すると空のリポジトリすら作れなくなる。
//
// push スクリプトは `latest` タグを付けない。よって digest を渡さないまま
// PreprocessStack をデプロイしようとすると、イメージが見つからず失敗する。
// 黙って古いイメージが使われるより、その場で止まる方が安全。
const probeImageDigest = app.node.tryGetContext('probeImageDigest') ?? 'latest';

// ApiStack より先に作る。搬入完了時にワークフローを起動するため、
// ApiStack がステートマシンを参照する（逆向きの参照は無いので循環しない）。
const preprocessStack = new PreprocessStack(
  app,
  `${config.systemName}-PreprocessStack-${config.envName}`,
  {
    config,
    env,
    table: storageStack.table,
    mastersBucket: storageStack.mastersBucket,
    workBucket: storageStack.workBucket,
    probeRepository: ecrStack.probeRepository,
    probeImageDigest,
  },
);

if (probeImageDigest === 'latest') {
  cdk.Annotations.of(preprocessStack).addWarningV2(
    'voice-recognition:probe-image-digest',
    'probeImageDigest が指定されていません。イメージを push してから ' +
      '-c probeImageDigest=sha256:... を付けて実行してください（pnpm image:push probe）',
  );
}

// AuthStack の User Pool を直接参照する。CloudFormation の Export/Import になるため、
// ApiStack が存在する限り AuthStack 側の該当リソースは削除できなくなる。
// 認証基盤は寿命が長く差し替えない前提のため、この結合は許容する（§7.8）。
new ApiStack(app, `${config.systemName}-ApiStack-${config.envName}`, {
  config,
  env,
  userPool: authStack.userPool,
  userPoolClient: authStack.userPoolClient,
  table: storageStack.table,
  mastersBucket: storageStack.mastersBucket,
  workBucket: storageStack.workBucket,
  preprocessStateMachine: preprocessStack.stateMachine,
});

