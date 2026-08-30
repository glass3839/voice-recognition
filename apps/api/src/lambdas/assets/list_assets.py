"""GET /assets — 素材の一覧を取得する（設計書 §5.3 / §7.3）

権限（§7.3）:
  administrators / production-managers / reviewers → 全件
  subtitlers                                       → **自分が担当する Job に紐づく素材のみ**

subtitlers の制限は「グループだけでは表現できないアイテムレベルの認可」（§7.4）にあたる。
ここを省くと、字幕制作者が担当外の案件の素材まで見られてしまう。
"""

from typing import Any

from boto3.dynamodb.conditions import Attr

from common import dynamo
from common.config import Config
from common.http import ApiError, claims, groups, handle_api_errors, ok
from common.models import AssetStatus, asset_meta_sk, asset_pk

_CONFIG = Config.from_env()

#: 全件を見られるロール
_FULL_ACCESS_GROUPS = {"administrators", "production-managers", "reviewers"}
#: 自分の担当分だけ見られるロール
_LIMITED_GROUPS = {"subtitlers"}

#: 一覧に載せる項目。DynamoDB の内部キー（pk / sk / ttl）は返さない
_PUBLIC_FIELDS = (
    "asset_id",
    "client_name",
    "original_filename",
    "status",
    "ingest_method",
    "source_note",
    "file_size",
    "content_type",
    "duration_frames",
    "fps_num",
    "fps_den",
    "drop_frame",
    "start_tc_frame",
    "ffoa_frame",
    "created_at",
    "uploaded_at",
    # --- 前処理の結果（設計書 §3.1.1 / §3.2）---
    "width",
    "height",
    "proxy_key",
    "audio_key",
    #: 開始タイムコードが取れなかった等の注意書き。画面に出して人の目に触れさせる
    "probe_warning",
    # --- 前処理の失敗（§4.2）---
    #: failure_reason は利用者に見せる日本語。failure_detail は英語の生ログを
    #: 含みうるため**返さない**（調査は CloudWatch と DynamoDB を直接見る）
    "failure_code",
    "failure_reason",
    "failed_at",
)

#: 搬入待ちの素材にだけ載せる項目。
#: アップロードが済めばトークンは使用済みになり、返す意味が無い。
#: 不要なタイミングまで返し続けると、露出範囲を無意味に広げることになる。
_AWAITING_UPLOAD_FIELDS = ("ingest_token", "ingest_token_expires_at")


def _to_response(item: dict[str, Any]) -> dict[str, Any]:
    """DynamoDB のアイテムを API の応答に変換する。

    載せる項目は明示的に列挙する。同じテーブルに搬入トークンや案件も入っているため
    （シングルテーブル、§5.1）、アイテムをそのまま返すと内部の値まで漏れる。

    Decimal は JSON にできないため数値へ直す。
    """
    fields = list(_PUBLIC_FIELDS)
    if item.get("status") == AssetStatus.AWAITING_UPLOAD.value:
        fields.extend(_AWAITING_UPLOAD_FIELDS)

    result: dict[str, Any] = {}
    for field in fields:
        if field not in item:
            continue
        value = item[field]
        # boto3 は Number 型を Decimal で返す
        result[field] = int(value) if hasattr(value, "as_integer_ratio") else value
    return result


def _assets_for_subtitler(sub: str) -> list[dict[str, Any]]:
    """担当者に割り当てられた Job から、その素材だけを引く（§5.2 GSI2）。"""
    jobs = dynamo.query_index(_CONFIG.table_name, "GSI2", "gsi2pk", f"USER#{sub}")
    asset_ids = {str(job["asset_id"]) for job in jobs if "asset_id" in job}
    if not asset_ids:
        return []

    keys = [{"pk": asset_pk(aid), "sk": asset_meta_sk()} for aid in sorted(asset_ids)]
    return dynamo.batch_get(_CONFIG.table_name, keys)


def _all_assets() -> list[dict[str, Any]]:
    """素材のメタ情報だけを走査する。

    同じテーブルにトークンや案件も入っているため（シングルテーブル、§5.1）、
    絞り込みが必須。これを外すとトークンまで返してしまう。
    """
    return dynamo.scan_all(
        _CONFIG.table_name,
        filter_expression=Attr("pk").begins_with("ASSET#") & Attr("sk").eq(asset_meta_sk()),
    )


@handle_api_errors
def handler(event: dict[str, Any], context: Any) -> dict[str, Any]:  # noqa: ARG001
    claim_set = claims(event)
    if not claim_set:
        raise ApiError(500, "NO_CLAIMS", "JWT クレームを取得できませんでした")

    user_groups = set(groups(claim_set))
    if user_groups & _FULL_ACCESS_GROUPS:
        items = _all_assets()
    elif user_groups & _LIMITED_GROUPS:
        sub = str(claim_set.get("sub", ""))
        items = _assets_for_subtitler(sub)
    else:
        raise ApiError(403, "FORBIDDEN", "この操作を行う権限がありません")

    params = event.get("queryStringParameters") or {}

    status = (params.get("status") or "").strip()
    if status:
        if status not in {s.value for s in AssetStatus}:
            raise ApiError(400, "INVALID_QUERY", f"status の値が不正です: {status}")
        items = [i for i in items if i.get("status") == status]

    client_name = (params.get("client_name") or "").strip()
    if client_name:
        items = [i for i in items if i.get("client_name") == client_name]

    # 新しいものを先頭にする。created_at が無い古いデータは末尾へ回す
    items.sort(key=lambda i: str(i.get("created_at", "")), reverse=True)

    return ok(
        {
            "items": [_to_response(i) for i in items],
            # 月10本規模では全件が1回の応答に収まる（§5.3）。
            # 件数が増えて分割が必要になった時点で実装する。
            "next_cursor": None,
        }
    )
