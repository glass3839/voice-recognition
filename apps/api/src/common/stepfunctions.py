"""前処理ワークフローの起動（設計書 §4.1）。

搬入が終わった時点でアップロード完了 Lambda から直接起動する。

**S3 のイベント（EventBridge）では起動しない。** `CompleteMultipartUpload` の
イベントは Lambda が DynamoDB のステータスを更新する**前**に飛ぶため、
ワークフローが書く `PROCESSING` を、後から届いた `INGESTED` が
上書きしてしまう。呼び出し側を1本にすれば順序が確定する。
"""

import json
from functools import lru_cache
from typing import Any

import boto3
from botocore.config import Config as BotoConfig

_BOTO_CONFIG = BotoConfig(
    retries={"max_attempts": 3, "mode": "standard"},
    connect_timeout=3,
    read_timeout=5,
)


@lru_cache(maxsize=1)
def client() -> Any:
    return boto3.client("stepfunctions", config=_BOTO_CONFIG)


def start_execution(state_machine_arn: str, name: str, payload: dict[str, Any]) -> str:
    """ワークフローを起動し、実行の ARN を返す。

    `name` は実行名。同名の実行は 90 日間拒否されるため、
    同じ素材の再実行では別の名前を使うこと。
    """
    response = client().start_execution(
        stateMachineArn=state_machine_arn,
        name=name,
        input=json.dumps(payload, ensure_ascii=False),
    )
    return str(response["executionArn"])
