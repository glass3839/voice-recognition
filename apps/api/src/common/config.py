"""Lambda に渡される環境変数の読み込みと検証。

値の欠落はモジュール読み込み時に例外にする。リクエストを受けてから
気づくと原因が分かりにくく、一部のリクエストだけ失敗する状態になるため。
"""

import os
from dataclasses import dataclass


class ConfigError(RuntimeError):
    pass


def _required(key: str) -> str:
    value = os.environ.get(key, "").strip()
    if not value:
        raise ConfigError(f"環境変数 {key} が設定されていません")
    return value


def _optional(key: str) -> str | None:
    """未設定を許容する環境変数。値が無ければ None を返す。

    **一部の Lambda にしか渡せない値のためにある。** すべての関数が同じ
    環境変数を受け取る前提で `_required` を使うと、渡していない関数が
    起動時に落ちる。
    """
    value = os.environ.get(key, "").strip()
    return value or None


def _required_int(key: str, *, minimum: int = 0) -> int:
    raw = _required(key)
    if not raw.isdigit():
        raise ConfigError(f"環境変数 {key} は 0 以上の整数で指定してください（現在の値: {raw}）")
    value = int(raw)
    if value < minimum:
        raise ConfigError(
            f"環境変数 {key} は {minimum} 以上で指定してください（現在の値: {value}）"
        )
    return value


@dataclass(frozen=True)
class Config:
    env_name: str
    table_name: str
    masters_bucket: str
    #: 作業ファイル（プロキシ・波形・文字起こし）の置き場所（設計書 §5.5）
    work_bucket: str
    #: 搬入トークンの有効時間（設計書 §6.2）。経路で期限のみを変える。
    ingest_token_client_hours: int
    ingest_token_internal_hours: int
    #: dev で検証データを溜めないための TTL 日数。0 なら付与しない。
    #: DynamoDB には「テーブル全体を N 日で消す」設定が無く、
    #: アイテムごとに ttl 属性を書く必要があるためアプリ側が持つ。
    item_ttl_days: int
    #: プロキシ動画の高さの上限（px）。元素材がこれより小さければ引き伸ばさない。
    #: 実際に使う高さは前処理が素材ごとに決める（設計書 §6.5）。
    proxy_max_height: int
    #: 前処理ワークフローの ARN。**未設定を許容する。**
    #: 前処理の Lambda 自身はこれを受け取れない — ステートマシンが
    #: それらの Lambda を参照しているため、逆向きの参照になり循環する。
    #: 必要なのはワークフローを起動する側（multipart_complete）だけ。
    preprocess_state_machine_arn: str | None

    @classmethod
    def from_env(cls) -> Config:
        return cls(
            env_name=_required("ENV_NAME"),
            table_name=_required("TABLE_NAME"),
            masters_bucket=_required("MASTERS_BUCKET"),
            work_bucket=_required("WORK_BUCKET"),
            ingest_token_client_hours=_required_int("INGEST_TOKEN_CLIENT_HOURS", minimum=1),
            ingest_token_internal_hours=_required_int("INGEST_TOKEN_INTERNAL_HOURS", minimum=1),
            item_ttl_days=_required_int("ITEM_TTL_DAYS"),
            proxy_max_height=_required_int("PROXY_MAX_HEIGHT", minimum=1),
            preprocess_state_machine_arn=_optional("PREPROCESS_STATE_MACHINE_ARN"),
        )
