"""ドメインの列挙とキー構成。

値は OpenAPI（docs/openapi.yaml）と一致させること。
片方だけ変えると API とアプリの認識がずれる。
"""

from enum import StrEnum


class AssetStatus(StrEnum):
    """素材のステータス（設計書 §4.2）"""

    AWAITING_UPLOAD = "AWAITING_UPLOAD"
    UPLOADING = "UPLOADING"
    INGESTED = "INGESTED"
    PROCESSING = "PROCESSING"
    PENDING_FFOA = "PENDING_FFOA"
    READY = "READY"
    FAILED = "FAILED"


class IngestMethod(StrEnum):
    """搬入経路（設計書 §5.1）。

    記録のためだけに保持し、**処理の分岐には使わない**。
    有効期限の出し分けにのみ影響する（§6.2）。
    """

    CLIENT = "CLIENT"
    INTERNAL = "INTERNAL"


class TokenKind(StrEnum):
    """搬入／納品トークンは同一の PK 形式で共存させ、kind で区別する（§5.1 / §6.3）"""

    INGEST = "INGEST"
    DELIVERY = "DELIVERY"


# --- DynamoDB のキー（設計書 §5.1）---
# シングルテーブル構成のため、キーの組み立てはここに集約する。


def asset_pk(asset_id: str) -> str:
    return f"ASSET#{asset_id}"


def asset_meta_sk() -> str:
    return "META"


def job_sk(job_id: str) -> str:
    return f"JOB#{job_id}"


def token_pk(token: str) -> str:
    return f"TOKEN#{token}"


def token_meta_sk() -> str:
    return "META"
