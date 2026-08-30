"""現在時刻の取得を1箇所に集約する。

直接 datetime.now() を呼ぶとテストで固定できないため、
時刻に依存する処理は必ずここを経由する。
"""

from datetime import UTC, datetime, timedelta


def now() -> datetime:
    return datetime.now(UTC)


def iso(dt: datetime) -> str:
    """ISO 8601（UTC、秒精度）の文字列にする。API とDB で共通の表現。"""
    return dt.astimezone(UTC).replace(microsecond=0).isoformat().replace("+00:00", "Z")


def epoch_seconds(dt: datetime) -> int:
    """DynamoDB の TTL 属性に入れる Unix 秒。

    TTL は Number 型・秒精度でなければ無視される（AWS 仕様）。
    """
    return int(dt.timestamp())


def ttl_after_days(days: int) -> int | None:
    """現在から days 日後の Unix 秒。days が 0 なら None（TTL を付けない）。"""
    if days <= 0:
        return None
    return epoch_seconds(now() + timedelta(days=days))
