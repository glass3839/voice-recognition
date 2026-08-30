import * as path from 'node:path';

/**
 * システム名。スタック名とタグに使う。
 *
 * 環境によって変わる値ではないため env ファイルには置かず、コード側の定数として持つ。
 */
export const SYSTEM_NAME = 'VoiceRecognition';

export type EnvName = 'dev' | 'prod';

export const ENV_NAMES: readonly EnvName[] = ['dev', 'prod'];

export function isEnvName(value: unknown): value is EnvName {
  return typeof value === 'string' && (ENV_NAMES as readonly string[]).includes(value);
}

/** パスワードポリシー（設計書 §7.1） */
export interface PasswordPolicyConfig {
  readonly minLength: number;
  readonly requireLowercase: boolean;
  readonly requireUppercase: boolean;
  readonly requireDigits: boolean;
  readonly requireSymbols: boolean;
  /** 招待時に発行される一時パスワードの有効日数 */
  readonly tempPasswordValidityDays: number;
}

/** トークン有効期限（設計書 §7.6） */
export interface TokenValidityConfig {
  readonly accessTokenMinutes: number;
  readonly idTokenMinutes: number;
  readonly refreshTokenMinutes: number;
}

/** ストレージ（S3 / DynamoDB）の設定（設計書 §5.4 / §5.5 / §6.2） */
export interface StorageConfig {
  /** 原盤バケットの CORS 許可オリジン。ブラウザからの直接 PUT に必要 */
  readonly corsAllowedOrigins: readonly string[];
  /** 原盤を Glacier Instant Retrieval へ移行するまでの日数 */
  readonly masterGlacierTransitionDays: number;
  /** work バケットの非現行バージョンを保持する日数 */
  readonly workNoncurrentVersionDays: number;
  /**
   * 全バケットのオブジェクトを削除するまでの日数。**0 なら削除しない**。
   *
   * dev で検証データを溜めないための設定。prod では 0（無期限）にすること。
   */
  readonly objectExpirationDays: number;
  /**
   * アイテムに付与する TTL の日数。**0 なら TTL を付けない**。
   *
   * DynamoDB には「テーブル全体を N 日で消す」設定が存在せず、
   * アイテムごとに `ttl` 属性へ Unix 秒を書く必要がある。
   * したがってこの値は **CDK では使わず、アプリケーション側が参照する**。
   * CDK は CfnOutput として公開するだけ。
   */
  readonly itemTtlDays: number;
}

/** 素材搬入の設定（設計書 §6.2） */
export interface IngestConfig {
  /**
   * 搬入トークンの有効時間。**経路によって変えるのは期限だけ**で、処理内容は変えない。
   *
   * CLIENT はメール送付後の猶予が要るため長く、INTERNAL は発行後すぐ使うため短い。
   */
  readonly tokenClientHours: number;
  readonly tokenInternalHours: number;
}

/** 前処理（プロキシ生成・音声抽出）の設定（設計書 §3.2 / §6） */
export interface PreprocessConfig {
  /**
   * プロキシ動画の高さ（px）。幅は元素材のアスペクト比から自動で決まる。
   *
   * 字幕のスポッティングでは画面内の文字を読む必要があるため、
   * 帯域より視認性を優先して大きめに取る。
   */
  readonly proxyHeight: number;
  /** プロキシ動画の最大ビットレート（bps）。QVBR の上限として使う */
  readonly proxyMaxBitrateBps: number;
  /** MediaConvert のジョブがこの時間を超えたら失敗させる */
  readonly transcodeTimeoutMinutes: number;
}

/** 自動文字起こし（ASR）の実行基盤の設定（設計書 §6.4） */
export interface AsrConfig {
  /**
   * AWS Batch のコンピュート環境の種別。
   *
   * `SPOT` は On-Demand の半額程度になるが、容量が回収されるとジョブが中断される。
   * **Batch にチェックポイント機能は無く、中断されたジョブは最初からやり直しになる。**
   * 長いジョブほど中断に遭う確率も失う時間も増えるため、prod では `EC2` にする。
   *
   * 後から切り替えられる（`UpdateComputeEnvironment` の infrastructure update）。
   */
  readonly computeType: 'EC2' | 'SPOT';
  /**
   * インスタンスの割り当て戦略。**`computeType` から導出する。env では指定しない。**
   *
   * **既定値の `BEST_FIT` を絶対に使わないため**にコード側で決める。
   * `BEST_FIT` は「コンピュート環境の更新時にサポートされない」ため、これで作ると
   * 後から `computeType` も `instanceTypes` も変更できなくなり、作り直しになる。
   *
   * 加えて `BEST_FIT` は容量が無いときに別のインスタンスタイプへ切り替えず、
   * ひたすら待つ。
   */
  readonly allocationStrategy: 'SPOT_PRICE_CAPACITY_OPTIMIZED' | 'BEST_FIT_PROGRESSIVE';
  /**
   * 起動を許可する GPU インスタンスタイプ。
   *
   * **必ず複数指定する。** 1つに絞ると、そのタイプの容量が無いときに待たされる。
   * AWS は Spot 利用時にインスタンスタイプを分散させることを推奨している。
   */
  readonly instanceTypes: readonly string[];
  /** コンピュート環境の vCPU 上限。同時に走らせるジョブ数の上限を決める */
  readonly maxVcpus: number;
  /**
   * ジョブの再試行回数。
   *
   * Spot の回収やハード障害（`Host EC2*`）のときだけ再試行し、
   * アプリケーションの失敗では再試行しない設定にする（ジョブ定義側で指定）。
   */
  readonly jobRetryAttempts: number;
}

export interface AppConfig {
  readonly systemName: string;
  readonly envName: EnvName;
  readonly region: string;
  readonly ingest: IngestConfig;
  readonly passwordPolicy: PasswordPolicyConfig;
  readonly tokenValidity: TokenValidityConfig;
  readonly storage: StorageConfig;
  readonly preprocess: PreprocessConfig;
  readonly asr: AsrConfig;
}

// Cognito 側の制約値
const LIMITS = {
  passwordMinLength: { min: 6, max: 99 },
  tempPasswordDays: { min: 1, max: 365 },
  // アクセス／IDトークンは 5分〜1日
  shortTokenMinutes: { min: 5, max: 24 * 60 },
  // リフレッシュトークンは 60分〜10年
  refreshTokenMinutes: { min: 60, max: 10 * 365 * 24 * 60 },
  // S3 のライフサイクル日数。極端な値の入力を弾く目的
  lifecycleDays: { min: 1, max: 3650 },
  // 0 を「無効」として許容する日数
  optionalDays: { min: 0, max: 3650 },
  // 搬入トークンの有効時間。長すぎる期限は流出時の影響が大きくなるため上限を設ける
  tokenHours: { min: 1, max: 24 * 14 },
  // プロキシ動画の高さ。SD 以下では字幕のスポッティングに使えない
  proxyHeight: { min: 360, max: 2160 },
  // プロキシのビットレート。0.1〜20 Mbps
  proxyBitrateBps: { min: 100_000, max: 20_000_000 },
  // MediaConvert のジョブ時間上限
  transcodeTimeoutMinutes: { min: 5, max: 12 * 60 },
  // Batch コンピュート環境の vCPU 上限。GPU インスタンスなので大きな値は要らない。
  // 月10本の規模では同時実行はほぼ起きない（設計書 §1）。
  asrMaxVcpus: { min: 1, max: 256 },
  // ジョブの再試行回数。Batch の仕様上の上限は 10
  asrRetryAttempts: { min: 1, max: 10 },
} as const;

function fail(envName: EnvName, message: string): never {
  throw new Error(`env/.env.${envName}: ${message}`);
}

function readString(envName: EnvName, key: string): string {
  const raw = process.env[key];
  if (raw === undefined || raw.trim() === '') {
    fail(envName, `${key} が未設定です`);
  }
  return raw.trim();
}

function readInt(
  envName: EnvName,
  key: string,
  range: { readonly min: number; readonly max: number },
): number {
  const raw = readString(envName, key);
  if (!/^\d+$/.test(raw)) {
    fail(envName, `${key} は整数で指定してください（現在の値: ${raw}）`);
  }
  const value = Number(raw);
  if (value < range.min || value > range.max) {
    fail(envName, `${key} は ${range.min}〜${range.max} の範囲で指定してください（現在の値: ${value}）`);
  }
  return value;
}

/** カンマ区切りの文字列を配列にする。空要素は落とす */
function readStringList(envName: EnvName, key: string): string[] {
  const values = readString(envName, key)
    .split(',')
    .map((v) => v.trim())
    .filter((v) => v !== '');
  if (values.length === 0) {
    fail(envName, `${key} に少なくとも1件指定してください`);
  }
  return values;
}

/** 決められた選択肢のいずれかであることを確認して返す */
function readEnum<T extends string>(envName: EnvName, key: string, allowed: readonly T[]): T {
  const raw = readString(envName, key);
  if (!(allowed as readonly string[]).includes(raw)) {
    fail(envName, `${key} は ${allowed.join(' | ')} のいずれかを指定してください（現在の値: ${raw}）`);
  }
  return raw as T;
}

function readBool(envName: EnvName, key: string): boolean {
  const raw = readString(envName, key).toLowerCase();
  if (raw !== 'true' && raw !== 'false') {
    fail(envName, `${key} は true か false で指定してください（現在の値: ${raw}）`);
  }
  return raw === 'true';
}

/**
 * env/.env.<envName> を読み込んで検証済みの設定を返す。
 *
 * Node 24 の process.loadEnvFile を使うため dotenv は不要。
 * ファイルが存在しない場合はここで例外になる。
 */
export function loadConfig(envName: EnvName): AppConfig {
  process.loadEnvFile(path.join(__dirname, '..', 'env', `.env.${envName}`));

  // ファイルの取り違えを検出する
  const declared = readString(envName, 'ENV_NAME');
  if (declared !== envName) {
    fail(envName, `ENV_NAME が ${declared} になっています（${envName} を指定してください）`);
  }

  const tokenValidity: TokenValidityConfig = {
    accessTokenMinutes: readInt(envName, 'ACCESS_TOKEN_VALIDITY_MINUTES', LIMITS.shortTokenMinutes),
    idTokenMinutes: readInt(envName, 'ID_TOKEN_VALIDITY_MINUTES', LIMITS.shortTokenMinutes),
    refreshTokenMinutes: readInt(envName, 'REFRESH_TOKEN_VALIDITY_MINUTES', LIMITS.refreshTokenMinutes),
  };

  // Cognito の制約: アクセス／IDトークンはリフレッシュトークンより長くできない
  if (tokenValidity.accessTokenMinutes > tokenValidity.refreshTokenMinutes) {
    fail(envName, 'ACCESS_TOKEN_VALIDITY_MINUTES は REFRESH_TOKEN_VALIDITY_MINUTES 以下にしてください');
  }
  if (tokenValidity.idTokenMinutes > tokenValidity.refreshTokenMinutes) {
    fail(envName, 'ID_TOKEN_VALIDITY_MINUTES は REFRESH_TOKEN_VALIDITY_MINUTES 以下にしてください');
  }

  // ASR の実行基盤。allocationStrategy は種別から決める（env では指定させない）。
  // BEST_FIT を選ぶ余地を残さないため（AsrConfig のコメント参照）。
  const asrComputeType = readEnum(envName, 'ASR_COMPUTE_TYPE', ['EC2', 'SPOT'] as const);
  const asr: AsrConfig = {
    computeType: asrComputeType,
    allocationStrategy:
      asrComputeType === 'SPOT' ? 'SPOT_PRICE_CAPACITY_OPTIMIZED' : 'BEST_FIT_PROGRESSIVE',
    instanceTypes: readStringList(envName, 'ASR_INSTANCE_TYPES'),
    maxVcpus: readInt(envName, 'ASR_MAX_VCPUS', LIMITS.asrMaxVcpus),
    jobRetryAttempts: readInt(envName, 'ASR_JOB_RETRY_ATTEMPTS', LIMITS.asrRetryAttempts),
  };

  // インスタンスタイプを1つに絞ると、その容量が無いときに待たされる。
  // Spot では特に影響が大きいため、複数指定を強制する。
  if (asr.computeType === 'SPOT' && asr.instanceTypes.length < 2) {
    fail(
      envName,
      'ASR_COMPUTE_TYPE=SPOT のときは ASR_INSTANCE_TYPES を2つ以上指定してください' +
        '（容量が確保できずジョブが滞留します）',
    );
  }

  return {
    systemName: SYSTEM_NAME,
    envName,
    region: readString(envName, 'AWS_REGION'),
    ingest: {
      tokenClientHours: readInt(envName, 'INGEST_TOKEN_CLIENT_HOURS', LIMITS.tokenHours),
      tokenInternalHours: readInt(envName, 'INGEST_TOKEN_INTERNAL_HOURS', LIMITS.tokenHours),
    },
    passwordPolicy: {
      minLength: readInt(envName, 'PASSWORD_MIN_LENGTH', LIMITS.passwordMinLength),
      requireLowercase: readBool(envName, 'PASSWORD_REQUIRE_LOWERCASE'),
      requireUppercase: readBool(envName, 'PASSWORD_REQUIRE_UPPERCASE'),
      requireDigits: readBool(envName, 'PASSWORD_REQUIRE_DIGITS'),
      requireSymbols: readBool(envName, 'PASSWORD_REQUIRE_SYMBOLS'),
      tempPasswordValidityDays: readInt(envName, 'TEMP_PASSWORD_VALIDITY_DAYS', LIMITS.tempPasswordDays),
    },
    tokenValidity,
    storage: {
      corsAllowedOrigins: readStringList(envName, 'S3_CORS_ALLOWED_ORIGINS'),
      masterGlacierTransitionDays: readInt(
        envName,
        'S3_MASTER_GLACIER_TRANSITION_DAYS',
        LIMITS.lifecycleDays,
      ),
      workNoncurrentVersionDays: readInt(
        envName,
        'S3_WORK_NONCURRENT_VERSION_DAYS',
        LIMITS.lifecycleDays,
      ),
      objectExpirationDays: readInt(envName, 'S3_OBJECT_EXPIRATION_DAYS', LIMITS.optionalDays),
      itemTtlDays: readInt(envName, 'DDB_ITEM_TTL_DAYS', LIMITS.optionalDays),
    },
    preprocess: {
      proxyHeight: readInt(envName, 'PROXY_HEIGHT', LIMITS.proxyHeight),
      proxyMaxBitrateBps: readInt(envName, 'PROXY_MAX_BITRATE_BPS', LIMITS.proxyBitrateBps),
      transcodeTimeoutMinutes: readInt(
        envName,
        'TRANSCODE_TIMEOUT_MINUTES',
        LIMITS.transcodeTimeoutMinutes,
      ),
    },
    asr,
  };
}
