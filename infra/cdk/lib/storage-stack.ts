import * as cdk from 'aws-cdk-lib/core';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import { Construct } from 'constructs';
import type { AppConfig } from './env';

export interface StorageStackProps extends cdk.StackProps {
  readonly config: AppConfig;
}

/**
 * ストレージ基盤（設計書 §5.1 / §5.2 / §5.4 / §5.5 / §6.2）
 *
 * S3 バケット3本と DynamoDB シングルテーブルを持つ。
 * 物理名はいずれも指定せず CloudFormation の自動生成に任せる（命名方針は CLAUDE.md 参照）。
 */
export class StorageStack extends cdk.Stack {
  /** 原盤（MXF 等）。バージョニング有効、Glacier IR へ移行 */
  readonly mastersBucket: s3.Bucket;
  /** 作業ファイル（プロキシ・波形・ASR生出力・cues.json） */
  readonly workBucket: s3.Bucket;
  /** 納品物（SRT / VTT / CAP / ハードサブ） */
  readonly deliverablesBucket: s3.Bucket;
  /** メタデータのシングルテーブル */
  readonly table: dynamodb.Table;

  constructor(scope: Construct, id: string, props: StorageStackProps) {
    super(scope, id, props);

    const { config } = props;
    const isProd = config.envName === 'prod';
    const removalPolicy = isProd ? cdk.RemovalPolicy.RETAIN : cdk.RemovalPolicy.DESTROY;

    // prod でデータ自動削除が有効になっていたら、synth の時点で止める。
    // 原盤・納品物・案件データが消えるため、設定ミスをデプロイまで到達させない。
    if (isProd && config.storage.objectExpirationDays > 0) {
      throw new Error(
        'prod では S3_OBJECT_EXPIRATION_DAYS を 0 にしてください（原盤・納品物が削除されます）',
      );
    }
    if (isProd && config.storage.itemTtlDays > 0) {
      throw new Error('prod では DDB_ITEM_TTL_DAYS を 0 にしてください（案件データが削除されます）');
    }

    // 全バケット共通の設定
    const commonBucketProps: s3.BucketProps = {
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      encryption: s3.BucketEncryption.S3_MANAGED,
      enforceSSL: true,
      removalPolicy,
      // dev のみ、スタック削除時に中身ごと消す
      autoDeleteObjects: !isProd,
    };

    // 中断したマルチパートアップロードは、オブジェクト一覧に現れないまま
    // 課金され続けるため必ず破棄する（§6.2）
    const abortIncompleteUploads: s3.LifecycleRule = {
      id: 'AbortIncompleteMultipartUpload',
      abortIncompleteMultipartUploadAfter: cdk.Duration.days(7),
    };

    // dev で検証データを溜めないためのルール。prod では上のガードにより 0 = 生成されない。
    // バージョニング有効なバケットでは、現行バージョンが「削除マーカー付き」になり
    // 非現行バージョンへ回るため、ExpireNoncurrentVersions と併せて完全に消える。
    const expirationRules: s3.LifecycleRule[] =
      config.storage.objectExpirationDays > 0
        ? [
            {
              id: 'ExpireObjects',
              expiration: cdk.Duration.days(config.storage.objectExpirationDays),
              // 削除マーカーだけが残り続けるのを防ぐ
              expiredObjectDeleteMarker: false,
              noncurrentVersionExpiration: cdk.Duration.days(config.storage.objectExpirationDays),
            },
          ]
        : [];

    // --- 原盤 ---
    this.mastersBucket = new s3.Bucket(this, `MastersBucket`, {
      ...commonBucketProps,
      versioned: true,
      lifecycleRules: [
        abortIncompleteUploads,
        ...expirationRules,
        // 削除される前に移行日が来る場合のみ意味がある。
        // dev のようにオブジェクトを 7 日で消す設定では 90 日の移行は一生発火しないため、
        // ルール自体を出力しない（設定を読んだ人が誤解しないように）。
        ...(config.storage.objectExpirationDays > 0 &&
        config.storage.objectExpirationDays <= config.storage.masterGlacierTransitionDays
          ? []
          : [
              {
                id: 'TransitionToGlacierIR',
                transitions: [
                  {
                    storageClass: s3.StorageClass.GLACIER_INSTANT_RETRIEVAL,
                    transitionAfter: cdk.Duration.days(config.storage.masterGlacierTransitionDays),
                  },
                ],
              },
            ]),
      ],
      // ブラウザからのマルチパートアップロードに必要（§6.2）。
      // ExposeHeaders に ETag が無いと JS から ETag を読めず、
      // CompleteMultipartUpload が必ず失敗する。設計書が「最も頻出する事故」としている箇所。
      cors: [
        {
          allowedMethods: [s3.HttpMethods.PUT],
          allowedOrigins: [...config.storage.corsAllowedOrigins],
          allowedHeaders: ['*'],
          exposedHeaders: ['ETag'],
          maxAge: 3000,
        },
      ],
    });

    // --- 作業ファイル ---
    // cues.json の履歴を S3 バージョニングで賄う（§3.4）ためバケット単位で有効化する。
    // ただしプロキシ動画（数百MB・再生成可能）が同居するため、
    // 非現行バージョンを一定期間で削除しないと保管料が増え続ける。
    this.workBucket = new s3.Bucket(this, `WorkBucket`, {
      ...commonBucketProps,
      versioned: true,
      lifecycleRules: [
        abortIncompleteUploads,
        ...expirationRules,
        // ExpireObjects（dev のみ）が非現行バージョンも同じ日数で消すため、
        // 有効なときはこのルールを足さない。同じ対象に日数の違うルールを
        // 2つ置くと、どちらが効くかが分かりにくくなるため。
        ...(config.storage.objectExpirationDays > 0
          ? []
          : [
              {
                id: 'ExpireNoncurrentVersions',
                noncurrentVersionExpiration: cdk.Duration.days(
                  config.storage.workNoncurrentVersionDays,
                ),
              },
            ]),
      ],
    });

    // --- 納品物 ---
    this.deliverablesBucket = new s3.Bucket(
      this,
      `DeliverablesBucket`,
      {
        ...commonBucketProps,
        lifecycleRules: [abortIncompleteUploads, ...expirationRules],
      },
    );

    // --- DynamoDB シングルテーブル（§5.1）---
    //
    // キャパシティはプロビジョンド固定。テーブル10 + GSI 5×3 = 25 で無料枠ぴったり（§5.4）。
    // Auto Scaling は設定しない。有効にするとスケールアウトして課金が発生する。
    // 設計書が「本構成における唯一の課金事故ポイント」としている箇所。
    this.table = new dynamodb.Table(this, `Table`, {
      partitionKey: { name: 'pk', type: dynamodb.AttributeType.STRING },
      sortKey: { name: 'sk', type: dynamodb.AttributeType.STRING },
      billingMode: dynamodb.BillingMode.PROVISIONED,
      readCapacity: 10,
      writeCapacity: 10,
      // 搬入／納品トークンを自動失効させ、掃除バッチを不要にする（§5.1）
      timeToLiveAttribute: 'ttl',
      removalPolicy,
    });

    // GSI（§5.2）。キー属性は Job アイテムにのみ付与するスパースインデックス構成。
    // Asset の META アイテムには付けないことで、インデックスに投影されない。
    const globalIndexes: readonly { name: string; pk: string; sk: string; purpose: string }[] = [
      { name: 'GSI1', pk: 'gsi1pk', sk: 'gsi1sk', purpose: 'ステータス別一覧・納期順ソート' },
      { name: 'GSI2', pk: 'gsi2pk', sk: 'gsi2sk', purpose: '担当者の案件一覧' },
      { name: 'GSI3', pk: 'gsi3pk', sk: 'gsi3sk', purpose: 'クライアント別の過去案件' },
    ];

    for (const index of globalIndexes) {
      this.table.addGlobalSecondaryIndex({
        indexName: index.name,
        partitionKey: { name: index.pk, type: dynamodb.AttributeType.STRING },
        sortKey: { name: index.sk, type: dynamodb.AttributeType.STRING },
        projectionType: dynamodb.ProjectionType.ALL,
        readCapacity: 5,
        writeCapacity: 5,
      });
    }

    // scripts/sync-aws-env.mjs がこの出力を読んでフロント用の env ファイルを生成する
    new cdk.CfnOutput(this, 'MastersBucketName', {
      value: this.mastersBucket.bucketName,
      description: '原盤バケット',
    });
    new cdk.CfnOutput(this, 'WorkBucketName', {
      value: this.workBucket.bucketName,
      description: '作業ファイルバケット',
    });
    new cdk.CfnOutput(this, 'DeliverablesBucketName', {
      value: this.deliverablesBucket.bucketName,
      description: '納品物バケット',
    });
    new cdk.CfnOutput(this, 'TableName', {
      value: this.table.tableName,
      description: 'DynamoDB シングルテーブル',
    });

    // DynamoDB には「テーブル全体を N 日で消す」設定が無いため、
    // アプリケーションが書き込み時に ttl 属性へ Unix 秒を入れる必要がある。
    // その日数をここから渡す。0 なら付与しない。
    new cdk.CfnOutput(this, 'ItemTtlDays', {
      value: String(config.storage.itemTtlDays),
      description: 'アプリが ttl 属性に付与する日数（0 なら付与しない）',
    });
  }
}
