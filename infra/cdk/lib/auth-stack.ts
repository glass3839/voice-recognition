import * as cdk from 'aws-cdk-lib/core';
import * as cognito from 'aws-cdk-lib/aws-cognito';
import { Construct } from 'constructs';
import type { AppConfig } from './env';

export interface AuthStackProps extends cdk.StackProps {
  readonly config: AppConfig;
}

/**
 * 認証基盤（設計書 §7）
 *
 * Cognito は一度作るとユーザーを失わずに差し替えることが困難で、
 * 他のリソースと寿命が異なるため独立したスタックとする（§7.8）。
 *
 * パスワードポリシーとトークン有効期限は env/.env.<env> で環境ごとに指定する。
 */
export class AuthStack extends cdk.Stack {
  readonly userPool: cognito.UserPool;
  readonly userPoolClient: cognito.UserPoolClient;

  constructor(scope: Construct, id: string, props: AuthStackProps) {
    super(scope, id, props);

    const { config } = props;
    const envName = config.envName
    const isProd = envName === 'prod';
    const systemName = config.systemName
    

    // 物理名は指定しない。CloudFormation の自動生成に任せる（命名方針は CLAUDE.md 参照）。
    // Cognito には改名 API が無く、名前を変えると置換＝全ユーザー消失になるため、
    // そもそも名前を持たせないことで事故の余地を無くしている。
    this.userPool = new cognito.UserPool(this, `${systemName}-${envName}-UserPool`, {
      // 招待制。自己サインアップは行わせない（§7.1）
      selfSignUpEnabled: false,

      // ログインIDはユーザー名。メールはエイリアスにしない（§7.1）
      signInAliases: { username: true },
      // 大文字・小文字を区別しない。作成後に変更できないため必ず指定する（§7.1）
      signInCaseSensitive: false,

      // 招待メールの宛先として必須
      standardAttributes: {
        email: { required: true, mutable: true },
      },

      // mutable の既定は false のため明示する。作成後に変更できない（§7.5）
      customAttributes: {
        display_name: new cognito.StringAttribute({ mutable: true }),
      },

      passwordPolicy: {
        minLength: config.passwordPolicy.minLength,
        requireLowercase: config.passwordPolicy.requireLowercase,
        requireUppercase: config.passwordPolicy.requireUppercase,
        requireDigits: config.passwordPolicy.requireDigits,
        requireSymbols: config.passwordPolicy.requireSymbols,
        tempPasswordValidity: cdk.Duration.days(config.passwordPolicy.tempPasswordValidityDays),
      },

      // TOTP のみ。SMS は SNS 設定と通信料が発生するため使わない（§7.1）
      mfa: cognito.Mfa.OPTIONAL,
      mfaSecondFactor: { otp: true, sms: false },

      accountRecovery: cognito.AccountRecovery.EMAIL_ONLY,

      // prod は cdk destroy でユーザーごと消えるのを防ぐ（§7.8）
      removalPolicy: isProd ? cdk.RemovalPolicy.RETAIN : cdk.RemovalPolicy.DESTROY,

      // prod は 削除保護を有効化
      deletionProtection: isProd ? true : false
    });

    // ロールは Cognito グループで表現する。Precedence は小さいほど優先度が高い（§7.2）
    //
    // groupName は命名方針の例外。IDトークンの cognito:groups クレームに載る値を
    // API 側の認可判定が参照するため（§7.3 / §7.4）、自動生成にはできない。
    // これは「識別のための物理名」ではなく機能上の固定値である。
    const groups: readonly { name: string; precedence: number; description: string }[] = [
      { name: 'administrators', precedence: 0, description: 'システム管理者' },
      { name: 'production-managers', precedence: 10, description: '制作管理者' },
      { name: 'reviewers', precedence: 20, description: '校正者' },
      { name: 'subtitlers', precedence: 30, description: '字幕制作者' },
    ];

    for (const group of groups) {
      new cognito.CfnUserPoolGroup(this, `Group-${group.name}`, {
        userPoolId: this.userPool.userPoolId,
        groupName: group.name,
        precedence: group.precedence,
        description: group.description,
      });
    }

    // こちらも物理名は指定しない
    this.userPoolClient = this.userPool.addClient('WebClient', {
      // ブラウザから使うためシークレットは持たせない
      generateSecret: false,
      // Amplify UI が使う SRP のみ有効化する（§7.7）
      authFlows: { userSrp: true },
      // 存在しないユーザー名の推測を防ぐ
      preventUserExistenceErrors: true,

      // 有効期限は env ファイルで指定する（§7.6）
      accessTokenValidity: cdk.Duration.minutes(config.tokenValidity.accessTokenMinutes),
      idTokenValidity: cdk.Duration.minutes(config.tokenValidity.idTokenMinutes),
      refreshTokenValidity: cdk.Duration.minutes(config.tokenValidity.refreshTokenMinutes),
    });

    // Step 3 でフロントエンドに渡す値
    new cdk.CfnOutput(this, 'UserPoolId', {
      value: this.userPool.userPoolId,
      description: 'Cognito User Pool ID',
    });
    new cdk.CfnOutput(this, 'UserPoolClientId', {
      value: this.userPoolClient.userPoolClientId,
      description: 'Cognito User Pool Client ID（Web）',
    });
  }
}
