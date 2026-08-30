import * as cdk from 'aws-cdk-lib/core';
import * as ecr from 'aws-cdk-lib/aws-ecr';
import { Construct } from 'constructs';
import type { AppConfig } from './env';

export interface EcrStackProps extends cdk.StackProps {
  readonly config: AppConfig;
}

/**
 * コンテナイメージの置き場所（設計書 §6.4 / §6.5）
 *
 * **`cdk bootstrap` が作る共有リポジトリを使わず、専用のリポジトリを持つ。**
 * bootstrap のリポジトリ（`cdk-<qualifier>-container-assets-<account>-<region>`）は
 * アカウント単位で1つしかなく、そこへ入れると次の3つができない。
 *
 *   1. コンソールでどのシステムのイメージか見分ける（名前もタグも付かない）
 *   2. このシステムだけのライフサイクルを設定する（他プロジェクトに影響する）
 *   3. スタックを消したときに一緒に片付ける
 *
 * **このスタックは PreprocessStack より先にデプロイする必要がある。**
 * Lambda はイメージが既に push されている前提で作られるため、
 * リポジトリが空の状態では作成に失敗する。手順は README ではなく
 * scripts/push-image.mjs のヘッダに書いてある。
 */
export class EcrStack extends cdk.Stack {
  /** ① メタデータ取得（ffprobe）のイメージ。apps/api/docker/probe/Dockerfile */
  readonly probeRepository: ecr.Repository;

  constructor(scope: Construct, id: string, props: EcrStackProps) {
    super(scope, id, props);

    const { config } = props;
    const isProd = config.envName === 'prod';

    this.probeRepository = new ecr.Repository(this, 'ProbeRepository', {
      // 物理名は指定しない（命名方針は CLAUDE.md 参照）。
      // 自動生成名にシステム名・スタック名・環境名が入るうえ、
      // bin/cdk.ts が付ける System / Env タグでも絞り込める。
      removalPolicy: isProd ? cdk.RemovalPolicy.RETAIN : cdk.RemovalPolicy.DESTROY,
      // dev のみ、スタック削除時にイメージごと消す。
      // イメージが残っているとリポジトリを削除できず、スタックの削除が止まる。
      emptyOnDelete: !isProd,
      // push のたびに脆弱性スキャンをかける。追加料金はかからない。
      imageScanOnPush: true,
      lifecycleRules: [
        {
          // 世代を無制限に残すと保管料が増え続ける。直近5世代あれば
          // 「1つ前へ戻す」には足りる。
          description: '直近5世代だけ残す',
          maxImageCount: 5,
        },
      ],
    });

    // scripts/push-image.mjs がこの出力を読んで push 先を決める。
    // 物理名を指定しないため、リポジトリ名は synth 時点では分からない。
    new cdk.CfnOutput(this, 'ProbeRepositoryUri', {
      value: this.probeRepository.repositoryUri,
      description: '① メタデータ取得（ffprobe）のイメージの push 先',
    });
    new cdk.CfnOutput(this, 'ProbeRepositoryName', {
      value: this.probeRepository.repositoryName,
      description: '① メタデータ取得（ffprobe）のリポジトリ名',
    });
  }
}
