"""POST /ingest/tokens — 搬入トークンを発行する（設計書 §6.2）

外部クライアント搬入と内部ユーザー搬入で経路を分けない。
**Cognito 認証が必要なのはこのエンドポイントだけ**で、
以降のアップロード操作はここで発行したトークンのみで行う。

`ingest_method` によって変えるのは**有効期限だけ**。処理内容は変えない。
これによりコードパスが1本になり、搬入画面が内部利用でも常時検証される（§6.2）。
"""

from datetime import timedelta
from typing import Any

from common import clock, dynamo, ids
from common.config import Config
from common.http import ApiError, handle_api_errors, ok, parse_json_body, require_groups
from common.models import (
    AssetStatus,
    IngestMethod,
    TokenKind,
    asset_meta_sk,
    asset_pk,
    token_meta_sk,
    token_pk,
)

# 設定と接続はハンドラ外で用意する（設計書 §6.1）
_CONFIG = Config.from_env()

# 搬入トークンを発行できるロール（設計書 §7.3）
_ALLOWED_GROUPS = {"administrators", "production-managers"}


def _expiry_hours(method: IngestMethod) -> int:
    """経路ごとの有効期限（§6.2）。

    CLIENT はメール送付後の猶予が要るため長く、
    INTERNAL は発行後すぐ使うため短くする。
    """
    if method is IngestMethod.CLIENT:
        return _CONFIG.ingest_token_client_hours
    return _CONFIG.ingest_token_internal_hours


def _parse_request(body: dict[str, Any]) -> tuple[str, IngestMethod, str]:
    client_name = str(body.get("client_name", "")).strip()
    if not client_name:
        raise ApiError(400, "INVALID_BODY", "client_name は必須です")

    raw_method = str(body.get("ingest_method", "")).strip()
    try:
        method = IngestMethod(raw_method)
    except ValueError:
        allowed = " / ".join(m.value for m in IngestMethod)
        raise ApiError(
            400, "INVALID_BODY", f"ingest_method は {allowed} のいずれかを指定してください"
        ) from None

    source_note = str(body.get("source_note", "")).strip()
    return client_name, method, source_note


def _ingest_page_url(token: str) -> str:
    """クライアントへ送る搬入ページの URL。

    トークンはこの URL に含まれる（外部クライアントへ渡す手段が URL しかないため）。
    ただし**ページから先の API 呼び出しではヘッダに載せ替える**こと。
    パスに置くとアクセスログに平文で残る（§6.2）。
    """
    # TODO: CloudFront のドメインが決まったら環境変数から組み立てる
    return f"/ingest/{token}"


@handle_api_errors
def handler(event: dict[str, Any], context: Any) -> dict[str, Any]:  # noqa: ARG001
    claims = require_groups(event, _ALLOWED_GROUPS)
    client_name, method, source_note = _parse_request(parse_json_body(event))

    now = clock.now()
    expires_at = now + timedelta(hours=_expiry_hours(method))

    asset_id = ids.new_asset_id()
    token = ids.new_token()

    # トークンは期限が過ぎたら不要になるため、期限の1日後に自動削除する。
    # dev の全アイテム TTL（ITEM_TTL_DAYS）より短ければそちらを優先する。
    token_ttl = clock.epoch_seconds(expires_at + timedelta(days=1))
    dev_ttl = clock.ttl_after_days(_CONFIG.item_ttl_days)
    if dev_ttl is not None:
        token_ttl = min(token_ttl, dev_ttl)

    # 素材は「トークン発行済み、未アップロード」の状態で先に作る（§4.2）
    #
    # トークンは素材側にも持たせる。TOKEN# → ASSET# の参照しか無いと、
    # 素材一覧から搬入用リンクを辿れず、発行画面を閉じた時点で再発行するしかなくなる。
    # 一覧 API がこの値を返すため、閲覧できる人はアップロードも行える点に注意。
    asset_item: dict[str, Any] = {
        "pk": asset_pk(asset_id),
        "sk": asset_meta_sk(),
        "asset_id": asset_id,
        "client_name": client_name,
        "status": AssetStatus.AWAITING_UPLOAD.value,
        "ingest_method": method.value,
        "source_note": source_note,
        "ingest_token": token,
        "ingest_token_expires_at": clock.iso(expires_at),
        "created_at": clock.iso(now),
    }
    if dev_ttl is not None:
        asset_item["ttl"] = dev_ttl

    token_item: dict[str, Any] = {
        "pk": token_pk(token),
        "sk": token_meta_sk(),
        "kind": TokenKind.INGEST.value,
        "asset_id": asset_id,
        "ingest_method": method.value,
        # 発行者を必ず記録する。トークン発行が Cognito 認証必須のため、
        # 内部搬入でも由来が空にならない（§6.2）
        "issued_by": claims.get("sub"),
        "expires_at": clock.iso(expires_at),
        "used_at": None,
        "ttl": token_ttl,
        "created_at": clock.iso(now),
    }

    dynamo.put_item(_CONFIG.table_name, asset_item)
    dynamo.put_item(_CONFIG.table_name, token_item)

    return ok(
        {
            "token": token,
            "ingest_page_url": _ingest_page_url(token),
            "expires_at": clock.iso(expires_at),
            "asset_id": asset_id,
        },
        status=201,
    )
