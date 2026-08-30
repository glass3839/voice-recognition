"""POST /ingest/multipart/complete — マルチパートアップロードを完了する（設計書 §6.2）

Cognito 認証は不要。`X-Ingest-Token` ヘッダのトークンのみで検証する。

各パートの ETag はブラウザが PUT の応答ヘッダから取得したもの。
S3 の CORS で ExposeHeaders に ETag が無いとブラウザから読めず、
ここに到達できない（設計書が「最も頻出する事故」とする箇所）。

完了時にトークンへ used_at を記録し、再利用を拒否する（搬入トークンは一回性）。
"""

import logging
from typing import Any

from common import clock, dynamo, s3, stepfunctions, tokens
from common.config import Config
from common.http import ApiError, error, handle_api_errors, ok, parse_json_body
from common.models import AssetStatus, asset_meta_sk, asset_pk, token_meta_sk

_CONFIG = Config.from_env()
_LOGGER = logging.getLogger(__name__)
_LOGGER.setLevel(logging.INFO)


def _start_preprocess(asset_id: str, s3_key: str, uploaded_at: str) -> None:
    """前処理ワークフローを起動する（設計書 §4.1）。

    **失敗しても例外にしない。** ファイルは既に S3 にあり、トークンも
    使用済みになっている。ここで 500 を返すとクライアントは
    数十GBの再アップロードを試みることになり、事態が悪化する。
    素材は INGESTED のまま残るので、後から再実行できる。
    """
    if _CONFIG.preprocess_state_machine_arn is None:
        _LOGGER.warning("PREPROCESS_STATE_MACHINE_ARN が未設定のため前処理を起動しません")
        return
    try:
        # 実行名は 90 日間の一意制約がある。再実行に備えて時刻を混ぜる。
        name = f"{asset_id}-{uploaded_at.replace(':', '-')}"
        stepfunctions.start_execution(
            _CONFIG.preprocess_state_machine_arn,
            name,
            {"asset_id": asset_id, "s3_key": s3_key},
        )
    except Exception:
        _LOGGER.exception("前処理の起動に失敗 asset_id=%s", asset_id)


def _parse_request(body: dict[str, Any]) -> tuple[str, list[dict[str, Any]]]:
    upload_id = str(body.get("upload_id", "")).strip()
    if not upload_id:
        raise ApiError(400, "INVALID_BODY", "upload_id は必須です")

    raw = body.get("parts")
    if not isinstance(raw, list) or not raw:
        raise ApiError(400, "INVALID_BODY", "parts は 1 件以上の配列で指定してください")

    parts: list[dict[str, Any]] = []
    seen: set[int] = set()
    for entry in raw:
        if not isinstance(entry, dict):
            raise ApiError(400, "INVALID_BODY", "parts の要素はオブジェクトである必要があります")
        number = entry.get("part_number")
        etag = entry.get("etag")
        if not isinstance(number, int) or isinstance(number, bool):
            raise ApiError(400, "INVALID_BODY", "part_number は整数で指定してください")
        if not 1 <= number <= s3.MAX_PARTS:
            raise ApiError(400, "INVALID_BODY", "part_number が範囲外です")
        if number in seen:
            raise ApiError(400, "INVALID_BODY", f"part_number {number} が重複しています")
        if not isinstance(etag, str) or not etag.strip():
            raise ApiError(
                400,
                "INVALID_BODY",
                "etag が空です。S3 の CORS で ExposeHeaders に "
                "ETag が含まれているか確認してください",
            )
        seen.add(number)
        parts.append({"part_number": number, "etag": etag.strip()})
    return upload_id, parts


@handle_api_errors
def handler(event: dict[str, Any], context: Any) -> dict[str, Any]:  # noqa: ARG001
    token_item = tokens.load_ingest_token(event, _CONFIG.table_name)
    upload_id, parts = _parse_request(parse_json_body(event))

    asset_id = str(token_item["asset_id"])
    asset = dynamo.get_item(_CONFIG.table_name, asset_pk(asset_id), asset_meta_sk())
    if asset is None:
        return error(404, "NOT_FOUND", "素材が見つかりません")
    if asset.get("upload_id") != upload_id:
        return error(400, "INVALID_UPLOAD_ID", "upload_id がこの搬入と一致しません")

    key = str(asset.get("s3_key", ""))
    if not key:
        return error(409, "UPLOAD_NOT_STARTED", "アップロードが開始されていません")

    s3.complete_multipart_upload(_CONFIG.masters_bucket, key, upload_id, parts)

    now = clock.iso(clock.now())

    # 先にトークンを使用済みにする。
    # ここで失敗しても S3 のオブジェクトは既に存在するため、
    # 素材のステータス更新より前に一回性を確定させる。
    dynamo.update_item(
        _CONFIG.table_name,
        str(token_item["pk"]),  # 取得済みのアイテムのキーをそのまま使う
        token_meta_sk(),
        {"used_at": now},
    )

    dynamo.update_item(
        _CONFIG.table_name,
        asset_pk(asset_id),
        asset_meta_sk(),
        {"status": AssetStatus.INGESTED.value, "uploaded_at": now},
    )

    # ここまでの書き込みが終わってから起動する。S3 のイベントで起動すると
    # 上の INGESTED がワークフローの PROCESSING を上書きしうる（§4.1）。
    _start_preprocess(asset_id, key, now)

    return ok({"asset_id": asset_id, "s3_key": key})
