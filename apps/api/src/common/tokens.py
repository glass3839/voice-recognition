"""搬入／納品トークンの検証（設計書 §6.2 / §6.3）。

外部クライアントにとってトークンが唯一の資格情報になるため、
検証の抜けはそのままアップロード権限の奪取につながる。
判定はここに集約し、各ハンドラで書き分けない。
"""

from datetime import datetime
from typing import Any

from . import clock, dynamo
from .http import ApiError
from .models import TokenKind, token_meta_sk, token_pk

#: トークンを載せるヘッダ。**URL パスには置かない**（アクセスログに平文で残るため、§6.2）
INGEST_TOKEN_HEADER = "x-ingest-token"
DELIVERY_TOKEN_HEADER = "x-delivery-token"


def _header(event: dict[str, Any], name: str) -> str:
    """ヘッダを取り出す。HTTP API はヘッダ名を小文字で渡してくる。"""
    headers = event.get("headers") or {}
    for key, value in headers.items():
        if key.lower() == name:
            return str(value).strip()
    return ""


def _parse_iso(value: Any) -> datetime | None:
    if not value:
        return None
    try:
        return datetime.fromisoformat(str(value).replace("Z", "+00:00"))
    except ValueError:
        return None


def load_ingest_token(event: dict[str, Any], table_name: str) -> dict[str, Any]:
    """搬入トークンを取得し、使える状態かを検証して返す。

    「存在しない」と「使用済み」は同じ 404 で返す。
    区別すると、トークンの存在有無を外部から探れてしまうため。
    """
    raw = _header(event, INGEST_TOKEN_HEADER)
    if not raw:
        raise ApiError(404, "TOKEN_NOT_FOUND", "トークンが指定されていません")

    item = dynamo.get_item(table_name, token_pk(raw), token_meta_sk())
    if item is None:
        raise ApiError(404, "TOKEN_NOT_FOUND", "トークンが見つかりません")

    # 搬入用と納品用は同じ PK 形式で共存するため、種別を必ず確認する（§5.1）。
    # これを省くと、納品トークンでアップロードできてしまう。
    if item.get("kind") != TokenKind.INGEST.value:
        raise ApiError(404, "TOKEN_NOT_FOUND", "トークンが見つかりません")

    # 搬入トークンは一回性。完了後は再利用を拒否する（§6.2）。
    # 納品トークンには一回性を持たせない（§6.3）ので、この判定は搬入専用。
    if item.get("used_at"):
        raise ApiError(404, "TOKEN_NOT_FOUND", "このトークンは使用済みです")

    expires_at = _parse_iso(item.get("expires_at"))
    if expires_at is None:
        # 期限が読めないものは安全側に倒して拒否する
        raise ApiError(410, "TOKEN_EXPIRED", "トークンの有効期限を確認できません")
    if clock.now() >= expires_at:
        raise ApiError(410, "TOKEN_EXPIRED", "トークンの有効期限が切れています")

    return item
