import * as path from 'node:path';
import * as cdk from 'aws-cdk-lib/core';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import * as sfn from 'aws-cdk-lib/aws-stepfunctions';
import * as tasks from 'aws-cdk-lib/aws-stepfunctions-tasks';
import * as ecr from 'aws-cdk-lib/aws-ecr';
import { Construct } from 'constructs';
import type { AppConfig } from './env';

export interface PreprocessStackProps extends cdk.StackProps {
  readonly config: AppConfig;
  /** メタデータのシングルテーブル。素材のステータスと fps を書く */
  readonly table: dynamodb.ITable;
  /** 原盤バケット。Probe と MediaConvert の入力元 */
  readonly mastersBucket: s3.IBucket;
  /** 作業バケット。プロキシ動画と抽出音声の出力先（設計書 §5.5） */
  readonly workBucket: s3.IBucket;
  /** ① のイメージを置くリポジトリ（EcrStack が作る） */
  readonly probeRepository: ecr.IRepository;
  /**
   * push 済みイメージの digest（`sha256:...`）。
   *
   * **タグではなく digest を渡す。** タグを固定名にすると、イメージを
   * 更新しても CloudFormation が「ImageUri が変わっていない」と判断し、
   * Lambda が古いイメージのまま動き続ける。
   *
   * 値は scripts/push-image.mjs が出力する。
   */
  readonly probeImageDigest: string;
}

/**
 * 搬入後の前処理（設計書 §4.1）
 *
 * ```
 *   ① Probe      素材のメタデータを取得（fps / DF・NDF / 開始TC / 解像度）
 *   ② Transcode  プロキシ動画と ASR 用音声を生成（MediaConvert）
 *   ③ Finish     PENDING_FFOA へ遷移
 *   ✗ Fail       いずれかが失敗したら FAILED にして理由を残す
 * ```
 *
 * **波形抽出（peaks.json）と自動文字起こし（ASR）はまだ含まれていない。**
 * どちらも専用のコンテナイメージが要るため、別のステップで ② の後ろに並列で足す。
 *
 * 起動はアップロード完了 Lambda（apps/api の multipart_complete）から直接行う。
 * S3 のイベントを EventBridge で拾う方式は採らない — `CompleteMultipartUpload` の
 * イベントは Lambda が DynamoDB を更新する**前**に飛ぶため、ここが書く PROCESSING を
 * 後から届いた INGESTED が上書きしてしまう。
 */
export class PreprocessStack extends cdk.Stack {
  readonly stateMachine: sfn.StateMachine;

  constructor(scope: Construct, id: string, props: PreprocessStackProps) {
    super(scope, id, props);

    const { config, table, mastersBucket, workBucket, probeRepository, probeImageDigest } =
      props;
    const isProd = config.envName === 'prod';

    // apps/api は Python。ApiStack と同じソースを同じ方法で配置する。
    const apiSourcePath = path.join(__dirname, '..', '..', '..', 'apps', 'api', 'src');
    const apiCode = lambda.Code.fromAsset(apiSourcePath, {
      exclude: ['__pycache__', '**/__pycache__', '*.pyc', '.pytest_cache', '.ruff_cache'],
    });

    // PREPROCESS_STATE_MACHINE_ARN はここでは渡せない。ステートマシンが
    // これらの Lambda を参照しているため、逆向きの参照になり循環する。
    // 起動する側（ApiStack の multipart_complete）だけが受け取る。
    const commonEnvironment: Record<string, string> = {
      ENV_NAME: config.envName,
      TABLE_NAME: table.tableName,
      MASTERS_BUCKET: mastersBucket.bucketName,
      WORK_BUCKET: workBucket.bucketName,
      INGEST_TOKEN_CLIENT_HOURS: String(config.ingest.tokenClientHours),
      INGEST_TOKEN_INTERNAL_HOURS: String(config.ingest.tokenInternalHours),
      // プロキシの高さの上限。実際に使う高さは前処理が素材ごとに決める（§6.5）
      PROXY_MAX_HEIGHT: String(config.preprocess.proxyHeight),
      ITEM_TTL_DAYS: String(config.storage.itemTtlDays),
    };

    /** ワークフローから呼ぶ関数を1つ追加する。 */
    const preprocessFunction = (
      id_: string,
      handlerPath: string,
      options: { readonly timeout?: cdk.Duration; readonly memorySize?: number } = {},
    ): lambda.Function => {
      const logGroup = new logs.LogGroup(this, `${id_}Logs`, {
        retention: isProd ? logs.RetentionDays.ONE_MONTH : logs.RetentionDays.ONE_WEEK,
        removalPolicy: isProd ? cdk.RemovalPolicy.RETAIN : cdk.RemovalPolicy.DESTROY,
      });
      return new lambda.Function(this, id_, {
        runtime: lambda.Runtime.PYTHON_3_14,
        handler: handlerPath,
        code: apiCode,
        timeout: options.timeout ?? cdk.Duration.seconds(10),
        memorySize: options.memorySize ?? 256,
        environment: commonEnvironment,
        logGroup,
      });
    };

    // --- ① メタデータ取得（ffprobe）---

    // **この関数だけコンテナイメージで配布する。** ffprobe の実行ファイルが要り、
    // zip の Lambda ランタイムには含まれないため（設計書 §3.1.1 / §6.5）。
    // AWS は ffmpeg の公式レイヤを提供しておらず、コミュニティ製のレイヤは
    // 中身を検証できないため、Debian の公式パッケージからイメージを組む。
    const probeLogGroup = new logs.LogGroup(this, 'ProbeFunctionLogs', {
      retention: isProd ? logs.RetentionDays.ONE_MONTH : logs.RetentionDays.ONE_WEEK,
      removalPolicy: isProd ? cdk.RemovalPolicy.RETAIN : cdk.RemovalPolicy.DESTROY,
    });
    const probeFunction = new lambda.DockerImageFunction(this, 'ProbeFunction', {
      // **fromImageAsset は使わない。** あれは bootstrap が作るアカウント共有の
      // リポジトリへ push するため、どのシステムのイメージか見分けられず、
      // ライフサイクルも他プロジェクトと共有になる（EcrStack のコメント参照）。
      //
      // 代わりに専用リポジトリの push 済みイメージを参照する。
      // ビルドと push は scripts/push-image.mjs が行う。
      // **このスタックをデプロイする前に push を済ませておくこと。**
      //
      // amd64 の固定は Dockerfile ではなく push スクリプト側で行う
      // （`docker buildx build --platform linux/amd64`）。ビルドするマシンの
      // CPU で結果が変わらないようにするため。
      code: lambda.DockerImageCode.fromEcr(probeRepository, {
        tagOrDigest: probeImageDigest,
      }),
      // amd64 に固定する。ASR の GPU イメージ（§6.4）が amd64 でしか動かず、
      // プロジェクト内でアーキテクチャを揃えた方が事故が少ない。
      // zip の Lambda も既定（x86_64）のままなので、これで全体が統一される。
      architecture: lambda.Architecture.X86_64,
      // 原盤のヘッダ読み取りに加え、音声トラックの音量測定でデコードが入る。
      // API 用の 10 秒では足りない。
      timeout: cdk.Duration.minutes(3),
      memorySize: 1024,
      environment: commonEnvironment,
      logGroup: probeLogGroup,
    });
    table.grant(probeFunction, 'dynamodb:UpdateItem');
    // ffmpeg は s3:// を扱えないため、署名付き URL を自分で発行して読む。
    // 署名付き URL は呼び出し元ロールの権限を引き継ぐので GetObject が要る。
    // grantRead だと GetBucket* / List* まで付くため使わない。
    probeFunction.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ['s3:GetObject'],
        resources: [mastersBucket.arnForObjects('assets/*')],
      }),
    );

    // --- ③ 完了 / ✗ 失敗 ---

    const finishFunction = preprocessFunction(
      'FinishFunction',
      'lambdas/preprocess/finish.handler',
    );
    table.grant(finishFunction, 'dynamodb:UpdateItem');

    const failFunction = preprocessFunction('FailFunction', 'lambdas/preprocess/fail.handler');
    // 既に書かれている失敗理由を上書きしないために読む必要がある
    table.grant(failFunction, 'dynamodb:GetItem', 'dynamodb:UpdateItem');

    // --- MediaConvert が原盤を読み、作業バケットへ書くためのロール ---

    // IAM は物理名を指定する数少ない例外（CLAUDE.md）。
    // MediaConvert のコンソールでジョブのロールを選ぶ際に識別できる必要がある。
    const mediaConvertRole = new iam.Role(this, 'MediaConvertRole', {
      roleName: `${config.systemName}-${config.envName}-mediaconvert`,
      assumedBy: new iam.ServicePrincipal('mediaconvert.amazonaws.com'),
      // IAM の Description は ASCII しか受け付けない（CloudFormation が弾く）。
      // 日本語の説明はこのコメントに置く: MediaConvert が原盤を読み、
      // プロキシ動画と抽出音声を作業バケットへ書くためのロール。
      description: 'Reads masters and writes proxy/audio to the work bucket',
    });
    // 読むのは原盤だけ、書くのは作業バケットの assets/ 配下だけ。
    // 納品バケットには一切触らせない。
    mediaConvertRole.addToPrincipalPolicy(
      new iam.PolicyStatement({
        actions: ['s3:GetObject'],
        resources: [mastersBucket.arnForObjects('assets/*')],
      }),
    );
    workBucket.grantWrite(mediaConvertRole, 'assets/*', ['s3:PutObject']);

    // --- ステートマシンの各状態 ---

    const failState = new tasks.LambdaInvoke(this, 'RecordFailure', {
      lambdaFunction: failFunction,
      payloadResponseOnly: true,
    }).next(
      new sfn.Fail(this, 'Failed', {
        cause: '前処理に失敗しました。素材の failure_reason を確認してください',
      }),
    );

    /** 全状態に同じ Catch を付ける。入力を残したまま $.error に理由を足す。 */
    const catchProps: sfn.CatchProps = { resultPath: '$.error' };

    const probeState = new tasks.LambdaInvoke(this, 'Probe', {
      lambdaFunction: probeFunction,
      // 素の戻り値をそのまま次の状態の入力にする。
      // 付けないと {"Payload": ...} で包まれ、後続がすべてずれる。
      payloadResponseOnly: true,
      comment: '素材のメタデータを取得する（設計書 §3.1.1）',
    })
      .addRetry({ errors: ['Lambda.ServiceException', 'Lambda.TooManyRequestsException'] })
      .addCatch(failState, catchProps);

    const transcodeState = new tasks.MediaConvertCreateJob(this, 'Transcode', {
      // .sync でジョブの完了まで待つ。自前のポーリング Lambda は書かない。
      integrationPattern: sfn.IntegrationPattern.RUN_JOB,
      // MediaConvert の応答で状態を置き換えない。置き換えると asset_id が消え、
      // 後続の Finish / Fail が素材を特定できなくなる。
      resultPath: sfn.JsonPath.DISCARD,
      taskTimeout: sfn.Timeout.duration(
        cdk.Duration.minutes(config.preprocess.transcodeTimeoutMinutes),
      ),
      createJobRequest: this.buildJobRequest(config, mediaConvertRole, mastersBucket, workBucket),
    }).addCatch(failState, catchProps);

    const finishState = new tasks.LambdaInvoke(this, 'Finish', {
      lambdaFunction: finishFunction,
      payloadResponseOnly: true,
      comment: 'PENDING_FFOA へ遷移する（本編開始位置は人が確定させる）',
    })
      .addRetry({ errors: ['Lambda.ServiceException', 'Lambda.TooManyRequestsException'] })
      .addCatch(failState, catchProps);

    const stateMachineLogs = new logs.LogGroup(this, 'StateMachineLogs', {
      retention: isProd ? logs.RetentionDays.ONE_MONTH : logs.RetentionDays.ONE_WEEK,
      removalPolicy: isProd ? cdk.RemovalPolicy.RETAIN : cdk.RemovalPolicy.DESTROY,
    });

    this.stateMachine = new sfn.StateMachine(this, 'PreprocessStateMachine', {
      // STANDARD でなければ .sync 統合が使えない（EXPRESS は非対応）
      stateMachineType: sfn.StateMachineType.STANDARD,
      definitionBody: sfn.DefinitionBody.fromChainable(
        probeState.next(transcodeState).next(finishState),
      ),
      // 変換の上限に、Probe と前後の Lambda の分を足した値
      timeout: cdk.Duration.minutes(config.preprocess.transcodeTimeoutMinutes + 10),
      logs: {
        destination: stateMachineLogs,
        level: isProd ? sfn.LogLevel.ERROR : sfn.LogLevel.ALL,
        includeExecutionData: !isProd,
      },
    });

    new cdk.CfnOutput(this, 'PreprocessStateMachineArn', {
      value: this.stateMachine.stateMachineArn,
      description: '前処理ワークフローの ARN',
    });
  }

  /**
   * MediaConvert のジョブ定義（設計書 §3.2）。
   *
   * Step Functions のパラメータは PascalCase で書く（API が camelCase でも）。
   */
  private buildJobRequest(
    config: AppConfig,
    role: iam.IRole,
    mastersBucket: s3.IBucket,
    workBucket: s3.IBucket,
  ): { [key: string]: unknown } {
    const assetId = sfn.JsonPath.stringAt('$.asset_id');
    const fileInput = sfn.JsonPath.format(
      `s3://${mastersBucket.bucketName}/{}`,
      sfn.JsonPath.stringAt('$.s3_key'),
    );
    // Destination は「出力先のディレクトリ + ファイル名のベース」を兼ねる。
    // AWS 公式: "Use Destination to specify the S3 output location and the
    // output filename base." よって proxy → proxy.mp4、audio → audio.wav になる。
    // apps/api の common/filenames.py の proxy_key / audio_key と対で変更すること。
    const destination = (name: string) =>
      sfn.JsonPath.format(`s3://${workBucket.bucketName}/assets/{}/${name}`, assetId);

    return {
      Role: role.roleArn,
      // MediaConvert のコンソールでどの素材のジョブか分かるようにする
      UserMetadata: { assetId },
      Settings: {
        // プロキシを先頭 0 起点にする。字幕の start_frame / end_frame は
        // ファイル先頭を 0 とする相対値であり（設計書 §3.1.2）、原盤の
        // タイムコード（01:00:00:00 等）とはここで切り離す。
        TimecodeConfig: { Source: 'ZEROBASED' },
        Inputs: [
          {
            FileInput: fileInput,
            TimecodeSource: 'ZEROBASED',
            VideoSelector: {},
            AudioSelectors: {
              'Audio Selector 1': {
                // どのトラックにセリフが入っているかは制作会社によって変わり、
                // ファイルにもラベルが無い（実素材で確認済み）。① で音量を測って
                // 決めた番号をここへ渡す。
                //
                // **DefaultSelection のままにしない。** 先頭 1 本しか取らないため、
                // ステレオ完パケの片チャンネルだけになる（実測で確認）。
                // 2 本渡すと MediaConvert がダウンミックスする。
                SelectorType: 'TRACK',
                Tracks: sfn.JsonPath.listAt('$.audio_tracks'),
                DefaultSelection: 'DEFAULT',
              },
            },
          },
        ],
        OutputGroups: [
          {
            Name: 'Proxy',
            OutputGroupSettings: {
              Type: 'FILE_GROUP_SETTINGS',
              FileGroupSettings: { Destination: destination('proxy') },
            },
            Outputs: [
              {
                Extension: 'mp4',
                ContainerSettings: { Container: 'MP4', Mp4Settings: {} },
                VideoDescription: {
                  // 高さだけを指定すると幅はアスペクト比から決まる。
                  // AWS 公式: "Leave Width blank and enter a value for Height."
                  //
                  // 値は ① Probe が素材ごとに決める（apps/api の build_proxy_settings）。
                  // 解像度は制作会社によって変わるため、ここに固定値を書くと
                  // 素材が変わるたびに CDK を触ることになる。
                  Height: sfn.JsonPath.numberAt('$.proxy_height'),
                  ScalingBehavior: 'DEFAULT',
                  VideoPreprocessors: {
                    // インターレース素材をそのまま H.264 にすると、動きのある場面で
                    // 櫛状のノイズ（コーミング）が出てスポッティングの精度が落ちる。
                    // 放送用原盤はインターレースが一般的だが、制作会社によって異なる。
                    Deinterlacer: {
                      // INTERPOLATE は BLEND より輪郭が残る。画面内の文字を
                      // 読む用途では、動きの滑らかさより解像感を優先する。
                      Algorithm: 'INTERPOLATE',
                      Mode: 'DEINTERLACE',
                      // FORCE_ALL_FRAMES か NORMAL かを ① Probe が決める。
                      // NORMAL は progressive とタグ付けされたフレームを変換しないため、
                      // 判別できなかった素材でも安全側に倒れる。
                      Control: sfn.JsonPath.stringAt('$.deinterlace_control'),
                    },
                  },
                  CodecSettings: {
                    Codec: 'H_264',
                    H264Settings: {
                      RateControlMode: 'QVBR',
                      MaxBitrate: config.preprocess.proxyMaxBitrateBps,
                      QualityTuningLevel: 'SINGLE_PASS',
                      // 【重要】プロキシのフレームレートは、① Probe が確定して
                      // DynamoDB に書いた fps と**必ず一致させる**。ずれると
                      // プロキシ上のフレーム番号と cues.json のフレーム番号が
                      // 食い違い、字幕が全体的にずれる（設計書 §3.1）。
                      //
                      // INITIALIZE_FROM_SOURCE には頼らない。可変フレームレートの
                      // 素材で MediaConvert が別の値（実測では 39.757fps → 50fps）を
                      // 選ぶことがあり、Asset に記録した fps と食い違う。
                      // 判断の基準を1つにするため、Probe の結果を明示的に渡す。
                      FramerateControl: 'SPECIFIED',
                      FramerateNumerator: sfn.JsonPath.numberAt('$.fps_num'),
                      FramerateDenominator: sfn.JsonPath.numberAt('$.fps_den'),
                      // フレームを複製・間引きするだけにする。INTERPOLATE は
                      // 中間フレームを合成するため、スポッティングで見る画が
                      // 原盤に存在しないものになる。
                      FramerateConversionAlgorithm: 'DUPLICATE_DROP',
                      ParControl: 'INITIALIZE_FROM_SOURCE',
                      // GOP を約1秒にする。ブラウザはキーフレームまで戻ってから
                      // 前方向にデコードするため、長いと1フレーム送りが重くなる。
                      GopSize: 30,
                      GopSizeUnits: 'FRAMES',
                      GopClosedCadence: 1,
                      SceneChangeDetect: 'TRANSITION_DETECTION',
                    },
                  },
                },
                AudioDescriptions: [
                  {
                    AudioSourceName: 'Audio Selector 1',
                    CodecSettings: {
                      Codec: 'AAC',
                      AacSettings: {
                        Bitrate: 96000,
                        CodingMode: 'CODING_MODE_2_0',
                        SampleRate: 48000,
                      },
                    },
                  },
                ],
              },
            ],
          },
          {
            Name: 'Audio',
            OutputGroupSettings: {
              Type: 'FILE_GROUP_SETTINGS',
              FileGroupSettings: { Destination: destination('audio') },
            },
            Outputs: [
              {
                // Container の列挙に WAV は無い。音声のみの WAV 出力は
                // RAW コンテナ + Codec: WAV で作り、拡張子を明示する。
                Extension: 'wav',
                ContainerSettings: { Container: 'RAW' },
                AudioDescriptions: [
                  {
                    AudioSourceName: 'Audio Selector 1',
                    CodecSettings: {
                      Codec: 'WAV',
                      // WhisperX の入力に合わせてモノラル 16kHz にする。
                      // 波形データ（peaks.json）の生成元にもなる。
                      WavSettings: { BitDepth: 16, Channels: 1, SampleRate: 16000 },
                    },
                  },
                ],
              },
            ],
          },
        ],
      },
    };
  }
}
