"""POST /ingest/multipart/urls — 署名付き URL を追加取得する（設計書 §6.2）

Cognito 認証は不要。`X-Ingest-Token` ヘッダのトークンのみで検証する。

数十 GB のアップロードは数時間に及ぶ。署名付き URL は Lambda 実行ロールの
一時認証情報の寿命に縛られるため、開始時に全パート分を発行すると途中で失効する。
このエンドポイントで進行に応じて発行し直す。
"""

from typing import Any

from common import dynamo, s3, tokens
from common.config import Config
from common.http import ApiError, error, handle_api_errors, ok, parse_json_body
from common.models import asset_meta_sk, asset_pk

_CONFIG = Config.from_env()


def _parse_request(body: dict[str, Any]) -> tuple[str, list[int]]:
    upload_id = str(body.get("upload_id", "")).strip()
    if not upload_id:
        raise ApiError(400, "INVALID_BODY", "upload_id は必須です")

    raw = body.get("part_numbers")
    if not isinstance(raw, list) or not raw:
        raise ApiError(400, "INVALID_BODY", "part_numbers は 1 件以上の配列で指定してください")
    if len(raw) > s3.URL_BATCH_SIZE:
        raise ApiError(
            400,
            "INVALID_BODY",
            f"一度に取得できるのは {s3.URL_BATCH_SIZE} 件までです（要求: {len(raw)} 件）",
        )

    numbers: list[int] = []
    for value in raw:
        if not isinstance(value, int) or isinstance(value, bool):
            raise ApiError(400, "INVALID_BODY", "part_numbers は整数の配列で指定してください")
        if not 1 <= value <= s3.MAX_PARTS:
            raise ApiError(
                400, "INVALID_BODY", f"パート番号は 1〜{s3.MAX_PARTS} の範囲で指定してください"
            )
        numbers.append(value)
    return upload_id, numbers


@handle_api_errors
def handler(event: dict[str, Any], context: Any) -> dict[str, Any]:  # noqa: ARG001
    token_item = tokens.load_ingest_token(event, _CONFIG.table_name)
    upload_id, part_numbers = _parse_request(parse_json_body(event))

    asset_id = str(token_item["asset_id"])
    asset = dynamo.get_item(_CONFIG.table_name, asset_pk(asset_id), asset_meta_sk())
    if asset is None:
        return error(404, "NOT_FOUND", "素材が見つかりません")

    # トークンに紐づく素材の upload_id とだけ照合する。
    # これを省くと、有効なトークンで他の素材のアップロードに URL を発行できてしまう。
    if asset.get("upload_id") != upload_id:
        return error(400, "INVALID_UPLOAD_ID", "upload_id がこの搬入と一致しません")

    key = str(asset.get("s3_key", ""))
    if not key:
        return error(409, "UPLOAD_NOT_STARTED", "アップロードが開始されていません")

    return ok(
        {
            "part_urls": s3.presign_part_urls(
                _CONFIG.masters_bucket, key, upload_id, part_numbers
            )
        }
    )
