"""POST /ingest/multipart/start — マルチパートアップロードを開始する（設計書 §6.2）

Cognito 認証は不要。`X-Ingest-Token` ヘッダのトークンのみで検証する。
外部クライアントはアカウントを持たないため、これが唯一の資格情報になる。

**署名付き URL を全パート分まとめて発行しない。** Lambda 実行ロールの
一時認証情報の寿命に縛られ、数時間かかるアップロードの途中で失効するため、
50 パート程度ずつ返し、進行に応じて /ingest/multipart/urls で追加取得させる。
"""

from typing import Any

from common import clock, dynamo, filenames, s3, tokens
from common.config import Config
from common.http import ApiError, handle_api_errors, ok, parse_json_body
from common.models import AssetStatus, asset_meta_sk, asset_pk

_CONFIG = Config.from_env()


def _parse_request(body: dict[str, Any]) -> tuple[str, str, int]:
    original_filename = filenames.validate_original_filename(str(body.get("filename", "")))

    # 対応形式かどうかを**アップロードを始める前に**確かめる（設計書 §2.4）。
    # 数十GBを上げ切ってから前処理で非対応と判明するのが最も痛い。
    filenames.validate_source_extension(original_filename)

    content_type = str(body.get("content_type", "")).strip()
    if not content_type:
        raise ApiError(400, "INVALID_BODY", "content_type は必須です")

    raw_size = body.get("file_size")
    if not isinstance(raw_size, int) or isinstance(raw_size, bool) or raw_size <= 0:
        raise ApiError(400, "INVALID_BODY", "file_size は 1 以上の整数で指定してください")
    if raw_size > s3.MAX_OBJECT_SIZE:
        raise ApiError(
            400,
            "FILE_TOO_LARGE",
            f"S3 のオブジェクト上限（5 TiB）を超えています（{raw_size} バイト）",
        )

    return original_filename, content_type, raw_size


@handle_api_errors
def handler(event: dict[str, Any], context: Any) -> dict[str, Any]:  # noqa: ARG001
    token_item = tokens.load_ingest_token(event, _CONFIG.table_name)
    original_filename, content_type, file_size = _parse_request(parse_json_body(event))

    asset_id = str(token_item["asset_id"])

    # S3 のキーには元のファイル名を使わない（設計書 §5.5）。
    # 日本語が入ると署名付き URL・CORS・ログの扱いで問題になるため、
    # asset_id と正規化した拡張子だけで組み立てる。
    key = filenames.master_key(asset_id, original_filename)

    part_size = s3.part_size_for(file_size)
    part_count = s3.part_count_for(file_size, part_size)
    upload_id = s3.create_multipart_upload(_CONFIG.masters_bucket, key, content_type)

    first_batch = list(range(1, min(part_count, s3.URL_BATCH_SIZE) + 1))
    part_urls = s3.presign_part_urls(_CONFIG.masters_bucket, key, upload_id, first_batch)

    # 元のファイル名は加工せず保存する。画面表示と納品時にはこちらを使う（§5.5）。
    # ステータスは UPLOADING へ（§4.2）。
    dynamo.update_item(
        _CONFIG.table_name,
        asset_pk(asset_id),
        asset_meta_sk(),
        {
            "original_filename": original_filename,
            "s3_key": key,
            "content_type": content_type,
            "file_size": file_size,
            "upload_id": upload_id,
            "status": AssetStatus.UPLOADING.value,
            "upload_started_at": clock.iso(clock.now()),
        },
    )

    return ok(
        {
            "upload_id": upload_id,
            "part_size": part_size,
            "part_count": part_count,
            "part_urls": part_urls,
        }
    )
