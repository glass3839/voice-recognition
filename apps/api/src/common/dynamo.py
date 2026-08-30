"""DynamoDB クライアント。

設計書 §6.1 の通り、クライアントは**ハンドラ外（モジュールスコープ）で生成**する。
RDS では「確実に切断」が正解だが、DynamoDB は HTTPS API のため
接続を維持したほうが実行環境の再利用時に TLS ハンドシェイクを省ける。
"""

from functools import lru_cache
from typing import Any

import boto3
from boto3.dynamodb.conditions import Key
from botocore.config import Config as BotoConfig

_BOTO_CONFIG = BotoConfig(
    max_pool_connections=50,  # 既定は 10
    retries={"max_attempts": 3, "mode": "standard"},
    connect_timeout=3,
    read_timeout=5,
)


@lru_cache(maxsize=1)
def _resource() -> Any:
    """Lambda 実行環境ごとに1回だけ生成する。

    lru_cache により、同じ実行環境へのリクエストでは再利用される。
    """
    return boto3.resource("dynamodb", config=_BOTO_CONFIG)


@lru_cache(maxsize=4)
def table(name: str) -> Any:
    return _resource().Table(name)


def put_item(table_name: str, item: dict[str, Any], *, overwrite: bool = False) -> None:
    """アイテムを書き込む。

    既定では上書きを許さない。トークンやアセットの ID 衝突は起きない前提だが、
    万一衝突した場合に既存データを黙って壊さないため。
    """
    kwargs: dict[str, Any] = {"Item": item}
    if not overwrite:
        kwargs["ConditionExpression"] = "attribute_not_exists(pk) AND attribute_not_exists(sk)"
    table(table_name).put_item(**kwargs)


def update_item(
    table_name: str,
    pk: str,
    sk: str,
    attributes: dict[str, Any],
    *,
    require_exists: bool = True,
) -> dict[str, Any]:
    """既存アイテムの属性を更新する。

    既定では対象が存在しない場合に失敗させる。存在しないキーへの更新は
    DynamoDB では新規作成になり、キーだけの不完全なアイテムが静かに生まれるため。
    """
    # 属性名は予約語と衝突しうるため、必ずプレースホルダ経由で指定する
    names = {f"#n{i}": key for i, key in enumerate(attributes)}
    values = {f":v{i}": value for i, value in enumerate(attributes.values())}
    assignments = ", ".join(f"#n{i} = :v{i}" for i in range(len(attributes)))

    kwargs: dict[str, Any] = {
        "Key": {"pk": pk, "sk": sk},
        "UpdateExpression": f"SET {assignments}",
        "ExpressionAttributeNames": names,
        "ExpressionAttributeValues": values,
        "ReturnValues": "ALL_NEW",
    }
    if require_exists:
        kwargs["ConditionExpression"] = "attribute_exists(pk) AND attribute_exists(sk)"

    response = table(table_name).update_item(**kwargs)
    return response.get("Attributes", {})


def get_item(table_name: str, pk: str, sk: str) -> dict[str, Any] | None:
    response = table(table_name).get_item(Key={"pk": pk, "sk": sk})
    return response.get("Item")


def scan_all(
    table_name: str,
    *,
    filter_expression: Any = None,
    max_items: int = 5000,
) -> list[dict[str, Any]]:
    """テーブル全体を走査する。

    素材の一覧には対応する GSI が無く、設計書 §5.3 が Scan を許容している
    （月10本規模でデータ量が極小のため）。ただし件数が増えれば読み取り量も増えるため、
    暴走を防ぐ上限を設ける。上限に達した場合は打ち切る。

    将来ここが重くなったら、GSI の追加ではなくキャパシティ配分の見直し（§5.4）か
    S3 Export + Athena への移行を検討すること。
    """
    target = table(table_name)
    items: list[dict[str, Any]] = []
    kwargs: dict[str, Any] = {}
    if filter_expression is not None:
        kwargs["FilterExpression"] = filter_expression

    while True:
        response = target.scan(**kwargs)
        items.extend(response.get("Items", []))
        last_key = response.get("LastEvaluatedKey")
        if not last_key or len(items) >= max_items:
            break
        kwargs["ExclusiveStartKey"] = last_key

    return items[:max_items]


def query_index(
    table_name: str,
    index_name: str,
    pk_name: str,
    pk_value: str,
) -> list[dict[str, Any]]:
    """GSI を引く（設計書 §5.2）。"""
    response = table(table_name).query(
        IndexName=index_name,
        KeyConditionExpression=Key(pk_name).eq(pk_value),
    )
    return response.get("Items", [])


def batch_get(table_name: str, keys: list[dict[str, str]]) -> list[dict[str, Any]]:
    """複数アイテムをまとめて取得する。BatchGetItem の 100 件上限に合わせて分割する。"""
    if not keys:
        return []

    resource = _resource()
    items: list[dict[str, Any]] = []
    for start in range(0, len(keys), 100):
        chunk = keys[start : start + 100]
        response = resource.batch_get_item(RequestItems={table_name: {"Keys": chunk}})
        items.extend(response.get("Responses", {}).get(table_name, []))
    return items


def query_by_pk(table_name: str, pk: str, *, sk_prefix: str | None = None) -> list[dict[str, Any]]:
    condition = Key("pk").eq(pk)
    if sk_prefix is not None:
        condition = condition & Key("sk").begins_with(sk_prefix)
    response = table(table_name).query(KeyConditionExpression=condition)
    return response.get("Items", [])
