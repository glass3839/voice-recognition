/**
 * 【試作】ASR（自動文字起こし）の実行基盤 — AWS Batch + デュアルスタック VPC
 *
 * **ファイル名の `_` は「まだ本採用していない」という印。**
 * `bin/cdk.ts` からは読み込んでいないため、このファイルを置いても
 * 既存のスタック構成は変わらない。型チェックの対象にはなる。
 *
 * 検証したいこと:
 *   1. デュアルスタック VPC で、パブリック IPv4 を割り当てずに Batch が動くか
 *   2. GPU インスタンスが IPv6 だけで ECR / S3 / CloudWatch Logs に到達できるか
 *
 * **2 は未検証。** AWS のドキュメント（VPC の IPv6 対応表）では
 * ECR・ECS・Batch・S3 はいずれもデュアルスタック対応だが、
 * **CloudWatch Logs は「部分的」** となっており、ログが送れない可能性がある。
 * ログが出ないと ASR の失敗原因を追えなくなるため、そこが最大の懸念。
 *
 * **AWS Batch は IPv6 専用（IPv6-only）サブネットに対応していない。**
 * よってデュアルスタックにし、パブリック IPv4 アドレスを「割り当てない」ことで
 * IPv4 アドレスの時間課金（$0.005/時）を避ける、という構成にしている。
 */
import * as cdk from 'aws-cdk-lib/core';
import * as batch from 'aws-cdk-lib/aws-batch';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as ecs from 'aws-cdk-lib/aws-ecs';
import * as iam from 'aws-cdk-lib/aws-iam';
import { Construct } from 'constructs';
import type { AppConfig } from './env';

export interface BatchStackProps extends cdk.StackProps {
  readonly config: AppConfig;
}

export class BatchStack extends cdk.Stack {
  readonly jobQueue: batch.JobQueue;
  readonly vpc: ec2.Vpc;

  constructor(scope: Construct, id: string, props: BatchStackProps) {
    super(scope, id, props);

    const { config } = props;

    // --- VPC ---------------------------------------------------------
    //
    // **AWS Batch は VPC が必須。** Lambda や MediaConvert と違い、
    // コンピュート環境をサブネットに置く必要がある。
    //
    // NAT Gateway は作らない（月 $40 程度かかる）。GPU インスタンスは
    // ECR からイメージを取り、S3 に読み書きするだけで、外から接続を受けない。
    this.vpc = new ec2.Vpc(this, 'Vpc', {
      // IPv6 も持たせる。**IPv6 専用にはできない**（Batch が非対応）。
      ipProtocol: ec2.IpProtocol.DUAL_STACK,
      // Spot の容量は AZ によって偏る。2つ以上にして確保しやすくする。
      maxAzs: 2,
      natGateways: 0,
      subnetConfiguration: [
        {
          name: 'Public',
          subnetType: ec2.SubnetType.PUBLIC,
          cidrMask: 18,
          mapPublicIpOnLaunch: false,
        },
      ],
    });

    // --- VPC エンドポイント（S3 / DynamoDB）-----------------------------
    //
    // **Gateway 型は無料**（AWS 公式: "There is no additional charge for
    // using gateway endpoints."）。S3 と DynamoDB 宛のトラフィックが
    // インターネットゲートウェイを経由せず、ルートテーブル経由で直接届く。
    //
    // サブネットが IPv4 / IPv6 の両方を持つ場合のみ Dualstack で動く。
    // 本構成は DUAL_STACK なので条件を満たす。
    this.vpc.addGatewayEndpoint('S3Endpoint', {
      service: ec2.GatewayVpcEndpointAwsService.S3,
    });
    this.vpc.addGatewayEndpoint('DynamoDbEndpoint', {
      service: ec2.GatewayVpcEndpointAwsService.DYNAMODB,
    });

    // --- セキュリティグループ ------------------------------------------
    //
    // **インバウンドは一切開けない。** アウトバウンドも HTTPS だけに絞る。
    // ECR / S3 / DynamoDB / CloudWatch Logs はすべて 443 で足りる。
    const securityGroup = new ec2.SecurityGroup(this, 'ComputeSecurityGroup', {
      vpc: this.vpc,
      // 既定の「全ポート開放」を無効にして、必要なものだけ足す。
      allowAllOutbound: false,
      allowAllIpv6Outbound: false,
      description: 'ASR compute environment. Outbound HTTPS only.',
    });
    securityGroup.addEgressRule(
      ec2.Peer.anyIpv4(),
      ec2.Port.tcp(443),
      'HTTPS: ECR / S3 / DynamoDB / CloudWatch Logs',
    );
    // **IPv6 側も明示する。** パブリック IPv4 を持たないため、
    // ここを開けないとインスタンスがどこへも出ていけない。
    securityGroup.addEgressRule(ec2.Peer.anyIpv6(), ec2.Port.tcp(443), 'HTTPS over IPv6');
    // 名前解決。VPC のリゾルバ（CIDR の .2）宛。
    securityGroup.addEgressRule(
      ec2.Peer.ipv4(this.vpc.vpcCidrBlock),
      ec2.Port.udp(53),
      'DNS (VPC resolver)',
    );

    // --- コンピュート環境（EC2 をどう起動するか）------------------------
    const computeEnvironment = new batch.ManagedEc2EcsComputeEnvironment(
      this,
      'ComputeEnvironment',
      {
        vpc: this.vpc,
        vpcSubnets: { subnetType: ec2.SubnetType.PUBLIC },
        securityGroups: [securityGroup],

        // env ファイルの ASR_INSTANCE_TYPES から。SPOT のときは2つ以上が必須
        // （env.ts が検証している）。1つに絞ると容量が無いときジョブが滞留する。
        instanceTypes: config.asr.instanceTypes.map((t) => new ec2.InstanceType(t)),

        // **false にしないと optimal（c4 / m4 / r4 …）が候補に混ざる。**
        // GPU を持たないインスタンスで ASR が起動してしまう。
        useOptimalInstanceClasses: false,

        // dev = true / prod = false
        spot: config.asr.computeType === 'SPOT',

        // **BEST_FIT（CDK の既定値ではないが Batch API の既定値）を使わない。**
        // BEST_FIT で作るとコンピュート環境を後から更新できず、
        // Spot ⇔ On-Demand の切り替えができなくなる。
        // 値は env.ts が computeType から導出する。
        allocationStrategy:
          config.asr.allocationStrategy === 'SPOT_PRICE_CAPACITY_OPTIMIZED'
            ? batch.AllocationStrategy.SPOT_PRICE_CAPACITY_OPTIMIZED
            : batch.AllocationStrategy.BEST_FIT_PROGRESSIVE,

        maxvCpus: config.asr.maxVcpus,

        // **0 にする。** ジョブが無いときに GPU インスタンスを残さないため。
        // ここを 0 以外にすると常時課金される（本構成で最大の事故ポイント）。
        minvCpus: 0,

        // 更新時に実行中のジョブを打ち切らない
        terminateOnUpdate: false,
        updateTimeout: cdk.Duration.minutes(30),
      },
    );

    // --- ジョブキュー -------------------------------------------------
    this.jobQueue = new batch.JobQueue(this, 'JobQueue', {
      computeEnvironments: [{ computeEnvironment, order: 1 }],
      // 将来 Spot が取れないときのために On-Demand の環境を order: 2 で足せる。
      // その場合 1つ目に容量が無ければ2つ目が使われる（挙動は要検証）。
    });

    // --- ジョブが引き受ける権限 -----------------------------------------
    //
    // コンテナ側が使うロール。S3 の読み書きと DynamoDB の更新を行う。
    // IAM は物理名を指定する数少ない例外（CLAUDE.md）。
    const jobRole = new iam.Role(this, 'JobRole', {
      roleName: `${config.systemName}-${config.envName}-asr-job`,
      assumedBy: new iam.ServicePrincipal('ecs-tasks.amazonaws.com'),
      description: 'Runs WhisperX and writes transcript/peaks to the work bucket',
    });

    new cdk.CfnOutput(this, 'JobQueueArn', {
      value: this.jobQueue.jobQueueArn,
      description: 'ASR のジョブキュー',
    });
    new cdk.CfnOutput(this, 'JobRoleArn', {
      value: jobRole.roleArn,
      description: 'ASR ジョブが引き受けるロール',
    });

    // 検証用。ASR イメージができたら削除する
    const smokeTest = new batch.EcsJobDefinition(this, 'SmokeTestJobDefinition', {
      container: new batch.EcsEc2ContainerDefinition(this, 'SmokeTestContainer', {
        image: ecs.ContainerImage.fromRegistry('public.ecr.aws/amazonlinux/amazonlinux:2023'),
        cpu: 4,
        memory: cdk.Size.gibibytes(14),
        gpu: 1,
        command: ['bash', '-c',
          'nvidia-smi; echo "--- IPv6 疎通 ---"; curl -s -m 10 https://api64.ipify.org || echo NG'],
      }),
      retryAttempts: 1,
      timeout: cdk.Duration.minutes(15),
    });

    // --- ジョブ定義（未実装）-------------------------------------------
    //
    // ASR のコンテナイメージがまだ無いため作れない。イメージができたら
    // EcrStack にリポジトリを1つ足し、scripts/push-image.mjs の IMAGES に
    // asr を追加したうえで、次のように書く。
    //
    //   const jobDefinition = new batch.EcsJobDefinition(this, 'JobDefinition', {
    //     container: new batch.EcsEc2ContainerDefinition(this, 'Container', {
    //       image: ecs.ContainerImage.fromEcrRepository(asrRepository, asrImageDigest),
    //       cpu: 4,
    //       memory: cdk.Size.gibibytes(14),
    //       gpu: 1,                       // GPU を1枚要求する
    //       jobRole,
    //       environment: { WORK_BUCKET: ..., TABLE_NAME: ... },
    //     }),
    //     retryAttempts: config.asr.jobRetryAttempts,
    //     // **理由を絞って再試行する。** 絞らないとアプリのバグで GPU を無駄に回す
    //     retryStrategies: [
    //       batch.RetryStrategy.of(batch.Action.RETRY, batch.Reason.SPOT_INSTANCE_RECLAIMED),
    //       batch.RetryStrategy.of(batch.Action.EXIT, batch.Reason.NON_ZERO_EXIT_CODE),
    //     ],
    //     timeout: cdk.Duration.hours(2),  // 暴走した GPU を止める最後の砦
    //   });
    //
    // Step Functions からは MediaConvert と同じ .sync で呼ぶ:
    //
    //   new tasks.BatchSubmitJob(this, 'Asr', {
    //     jobName: 'asr',
    //     jobQueueArn: this.jobQueue.jobQueueArn,
    //     jobDefinitionArn: jobDefinition.jobDefinitionArn,
    //     integrationPattern: sfn.IntegrationPattern.RUN_JOB,
    //     containerOverrides: {
    //       environment: { ASSET_ID: sfn.JsonPath.stringAt('$.asset_id') },
    //     },
    //     resultPath: sfn.JsonPath.DISCARD,
    //   }).addCatch(failState, catchProps);
  }
}
