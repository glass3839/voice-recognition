import * as path from 'node:path';
import * as cdk from 'aws-cdk-lib/core';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as cognito from 'aws-cdk-lib/aws-cognito';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import * as apigwv2 from 'aws-cdk-lib/aws-apigatewayv2';
import * as sfn from 'aws-cdk-lib/aws-stepfunctions';
import { HttpUserPoolAuthorizer } from 'aws-cdk-lib/aws-apigatewayv2-authorizers';
import { HttpLambdaIntegration } from 'aws-cdk-lib/aws-apigatewayv2-integrations';
import { Construct } from 'constructs';
import type { AppConfig } from './env';

export interface ApiStackProps extends cdk.StackProps {
  readonly config: AppConfig;
  /** 認可に使う User Pool（AuthStack が作ったもの） */
  readonly userPool: cognito.IUserPool;
  /** Web クライアント。トークンの aud クレームがこれと一致するか検証される */
  readonly userPoolClient: cognito.IUserPoolClient;
  /** メタデータのシングルテーブル（StorageStack が作ったもの） */
  readonly table: dynamodb.ITable;
  /** 原盤バケット。搬入時のアップロード先 */
  readonly mastersBucket: s3.IBucket;
  /** 作業バケット。プロキシ・波形・文字起こしの置き場所（設計書 §5.5） */
  readonly workBucket: s3.IBucket;
  /** 前処理ワークフロー。搬入完了時に起動する（設計書 §4.1） */
  readonly preprocessStateMachine: sfn.IStateMachine;
}

/**
 * API 基盤（設計書 §6 / §7.4）
 *
 * HTTP API を採用する。REST API より安価で、Cognito User Pool を
 * 直接指定できる組み込み Authorizer を持つため、JWT の署名検証を自前で書かずに済む。
 *
 * 認可は二段構え（§7.4）。
 *   1段目: ここで定義する Authorizer が署名と有効期限を検証する（コード不要）
 *   2段目: 各 Lambda 内で cognito:groups と assignee_id を照合する（要実装）
 */
export class ApiStack extends cdk.Stack {
  readonly httpApi: apigwv2.HttpApi;

  constructor(scope: Construct, id: string, props: ApiStackProps) {
    super(scope, id, props);

    const {
      config,
      userPool,
      userPoolClient,
      table,
      mastersBucket,
      workBucket,
      preprocessStateMachine,
    } = props;
    const isProd = config.envName === 'prod';

    // 全 Lambda に共通で渡す設定。apps/api の common/config.py が読む。
    const commonEnvironment: Record<string, string> = {
      ENV_NAME: config.envName,
      TABLE_NAME: table.tableName,
      MASTERS_BUCKET: mastersBucket.bucketName,
      WORK_BUCKET: workBucket.bucketName,
      // 実際に使うのは multipart_complete だけ。common/config.py 側では
      // 任意の値として扱う（前処理の Lambda 自身はこれを受け取れない）。
      PREPROCESS_STATE_MACHINE_ARN: preprocessStateMachine.stateMachineArn,
      // 搬入トークンの有効期限。経路で期限のみを変える（設計書 §6.2）
      INGEST_TOKEN_CLIENT_HOURS: String(config.ingest.tokenClientHours),
      INGEST_TOKEN_INTERNAL_HOURS: String(config.ingest.tokenInternalHours),
      // DynamoDB には「テーブル全体を N 日で消す」設定が無いため、
      // アプリが書き込み時に ttl 属性へ Unix 秒を入れる（0 なら付与しない）
      ITEM_TTL_DAYS: String(config.storage.itemTtlDays),
      // プロキシの高さの上限。実際に使う高さは前処理が素材ごとに決める（§6.5）
      PROXY_MAX_HEIGHT: String(config.preprocess.proxyHeight),
    };

    // apps/api は Python。boto3 は Lambda ランタイム同梱のものを使うため、
    // 第三者ライブラリのバンドルは行わず src をそのまま配置する。
    const apiSourcePath = path.join(__dirname, '..', '..', '..', 'apps', 'api', 'src');

    // 全 Lambda が同じソースを共有する。ハンドラの指定だけを変える。
    // ローカルで生成されたバイトコードやテスト用ファイルを混ぜない。
    // 含めるとパッケージが膨らむうえ、Lambda 側と異なるバージョンの
    // .pyc が残っていた場合に紛らわしい。
    const apiCode = lambda.Code.fromAsset(apiSourcePath, {
      exclude: ['__pycache__', '**/__pycache__', '*.pyc', '.pytest_cache', '.ruff_cache'],
    });

    // User Pool を指定するだけで、API Gateway が JWT の署名・有効期限・
    // aud クレームを検証する。自作の Lambda Authorizer は作らない（§7.4）。
    const authorizer = new HttpUserPoolAuthorizer('CognitoAuthorizer', userPool, {
      userPoolClients: [userPoolClient],
    });

    this.httpApi = new apigwv2.HttpApi(this, 'HttpApi', {
      // API Gateway は他リソースと違い、CDK が既定でコンストラクト ID をそのまま
      // 物理名にする（スタック名を継承しない）。既定のままだと一覧に "HttpApi" と
      // 表示され何の API か分からないため、ここは明示する。
      // 名前の変更は API の置換を伴わない（ID とエンドポイント URL は変わらない）ため、
      // 「物理名を指定しない」方針の例外として扱う。
      apiName: `${config.systemName}-${config.envName}-api`,
      // ブラウザから ID トークンを Authorization ヘッダで送るため CORS が要る
      corsPreflight: {
        allowOrigins: [...config.storage.corsAllowedOrigins],
        allowMethods: [
          apigwv2.CorsHttpMethod.GET,
          apigwv2.CorsHttpMethod.POST,
          apigwv2.CorsHttpMethod.PUT,
          apigwv2.CorsHttpMethod.PATCH,
          apigwv2.CorsHttpMethod.DELETE,
        ],
        // 送るヘッダはすべてここに挙げる。1つでも欠けるとプリフライトが失敗し、
        // 「Access-Control-Allow-Origin が無い」という分かりにくいエラーになる。
        //   authorization    : Cognito の ID トークン（社内ユーザー向け）
        //   x-ingest-token   : 搬入トークン（外部クライアント向け、設計書 §6.2）
        //   x-delivery-token : 納品トークン（同 §6.3）
        allowHeaders: ['authorization', 'content-type', 'x-ingest-token', 'x-delivery-token'],
        maxAge: cdk.Duration.hours(1),
      },
      // 個々のルートで指定しない限り認証必須にする。
      // 付け忘れによる認証漏れを防ぐため、既定を「要認証」にしている。
      defaultAuthorizer: authorizer,
    });

    // --- 素材搬入（設計書 §6.2）---

    /** ハンドラを1つ追加する。ログの保持期間と共通環境変数は全 Lambda で揃える。 */
    const apiFunction = (id: string, handlerPath: string): lambda.Function => {
      const logGroup = new logs.LogGroup(this, `${id}Logs`, {
        retention: isProd ? logs.RetentionDays.ONE_MONTH : logs.RetentionDays.ONE_WEEK,
        removalPolicy: isProd ? cdk.RemovalPolicy.RETAIN : cdk.RemovalPolicy.DESTROY,
      });
      return new lambda.Function(this, id, {
        runtime: lambda.Runtime.PYTHON_3_14,
        handler: handlerPath,
        code: apiCode,
        timeout: cdk.Duration.seconds(10),
        memorySize: 256,
        environment: commonEnvironment,
        logGroup,
      });
    };

    const createIngestTokenFunction = apiFunction(
      'CreateIngestTokenFunction',
      'lambdas/ingest/create_token.handler',
    );

    // 権限は必要な操作だけに絞る。このハンドラは素材とトークンを新規作成するだけで、
    // 削除も更新も S3 アクセスも行わない。
    // grantWriteData だと DeleteItem / UpdateItem / BatchWriteItem まで付くため使わない。
    table.grant(createIngestTokenFunction, 'dynamodb:PutItem');

    this.httpApi.addRoutes({
      path: '/ingest/tokens',
      methods: [apigwv2.HttpMethod.POST],
      integration: new HttpLambdaIntegration(
        'CreateIngestTokenIntegration',
        createIngestTokenFunction,
      ),
    });

    // --- 素材（設計書 §5.3 / §7.3）---

    const listAssetsFunction = apiFunction(
      'ListAssetsFunction',
      'lambdas/assets/list_assets.handler',
    );
    // 一覧に対応する GSI が無いため Scan を使う（§5.3 が許容）。
    // 字幕制作者は担当案件の素材だけを見るため、GSI2 の Query と
    // BatchGetItem（= GetItem 権限）も必要になる。
    table.grant(listAssetsFunction, 'dynamodb:Scan', 'dynamodb:Query', 'dynamodb:GetItem');

    this.httpApi.addRoutes({
      path: '/assets',
      methods: [apigwv2.HttpMethod.GET],
      integration: new HttpLambdaIntegration('ListAssetsIntegration', listAssetsFunction),
    });

    // --- マルチパートアップロード（設計書 §6.2）---
    //
    // この3本は **Cognito 認証を通さない**。外部クライアントはアカウントを
    // 持たないため、X-Ingest-Token ヘッダのトークンのみで検証する。
    // authorizer: NONE を明示しないと、スタック既定の Cognito Authorizer が付く。

    const multipartStartFunction = apiFunction(
      'MultipartStartFunction',
      'lambdas/ingest/multipart_start.handler',
    );
    // トークンの検証で読み（GetItem）、素材を更新する（UpdateItem）。
    // GetItem を付け忘れると実行時に AccessDeniedException になる。
    // moto は IAM を検証しないため、単体テストでは検出できない。
    // grantPut は PutObjectTagging や LegalHold まで付けるため使わない。
    table.grant(multipartStartFunction, 'dynamodb:GetItem', 'dynamodb:UpdateItem');
    mastersBucket.grantWrite(multipartStartFunction, '*', ['s3:PutObject', 's3:AbortMultipartUpload']);

    const multipartUrlsFunction = apiFunction(
      'MultipartUrlsFunction',
      'lambdas/ingest/multipart_urls.handler',
    );
    // 追加 URL の発行だけ。素材の書き換えは行わない。
    // 署名付き URL は呼び出し元ロールの権限を引き継ぐため、PutObject が要る。
    table.grant(multipartUrlsFunction, 'dynamodb:GetItem');
    mastersBucket.grantWrite(multipartUrlsFunction, '*', ['s3:PutObject']);

    const multipartCompleteFunction = apiFunction(
      'MultipartCompleteFunction',
      'lambdas/ingest/multipart_complete.handler',
    );
    // 完了時にトークンへ used_at を、素材へステータスを書く。
    // CompleteMultipartUpload には PutObject が必要。
    table.grant(multipartCompleteFunction, 'dynamodb:GetItem', 'dynamodb:UpdateItem');
    mastersBucket.grantWrite(multipartCompleteFunction, '*', ['s3:PutObject', 's3:AbortMultipartUpload']);
    // 搬入が終わったら前処理を起動する（設計書 §4.1）。
    // S3 のイベントで起動しないのは、そのイベントがこの関数の
    // DynamoDB 更新より先に飛び、ステータスが競合するため。
    preprocessStateMachine.grantStartExecution(multipartCompleteFunction);

    const tokenOnlyRoutes: readonly { path: string; id: string; fn: lambda.Function }[] = [
      { path: '/ingest/multipart/start', id: 'MultipartStart', fn: multipartStartFunction },
      { path: '/ingest/multipart/urls', id: 'MultipartUrls', fn: multipartUrlsFunction },
      { path: '/ingest/multipart/complete', id: 'MultipartComplete', fn: multipartCompleteFunction },
    ];

    for (const route of tokenOnlyRoutes) {
      this.httpApi.addRoutes({
        path: route.path,
        methods: [apigwv2.HttpMethod.POST],
        integration: new HttpLambdaIntegration(`${route.id}Integration`, route.fn),
        // Cognito 認証を外す。認可はハンドラ内のトークン検証が担う。
        authorizer: new apigwv2.HttpNoneAuthorizer(),
      });
    }

    new cdk.CfnOutput(this, 'ApiEndpoint', {
      value: this.httpApi.apiEndpoint,
      description: 'HTTP API のエンドポイント',
    });
  }
}
