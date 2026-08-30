"""S3 のマルチパートアップロード（設計書 §6.2）。

放送用原盤は数GB〜数十GBに達し、単一 PUT では実用に耐えない。
ファイル本体は Lambda を経由せず、ブラウザから S3 へ直接送る。
Lambda の役割は「S3 へ PUT してよいという署名を作る」ことだけ。
"""

import math
from functools import lru_cache
from typing import Any

import boto3
from botocore.config import Config as BotoConfig

# S3 の制約（設計書 §6.2）
MIN_PART_SIZE = 5 * 1024 * 1024  # 最小 5 MiB（最終パートを除く）
MAX_PARTS = 10_000
MAX_OBJECT_SIZE = 5 * 1024**4  # 5 TiB

#: 一度に発行する署名付き URL の数。
#: 全パート分を一括発行すると、Lambda 実行ロールの一時認証情報の寿命に縛られて
#: アップロード中に失効する。進行に応じて追加取得させる（§6.2）。
URL_BATCH_SIZE = 50

#: 署名付き URL の有効期間。都度発行するため短くてよい（§6.2）。
PRESIGNED_URL_EXPIRY_SECONDS = 30 * 60

_BOTO_CONFIG = BotoConfig(
    max_pool_connections=50,
    retries={"max_attempts": 3, "mode": "standard"},
    connect_timeout=3,
    read_timeout=10,
    # signature_version は指定しないこと。boto3 の既定が正しい SigV4 であり、
    # レガシーな "s3v4" を明示すると署名の組み立てが変わり、
    # 署名付き URL への PUT が SignatureDoesNotMatch で 403 になる。
)


@lru_cache(maxsize=1)
def client() -> Any:
    """Lambda 実行環境ごとに1回だけ生成する（設計書 §6.1）。"""
    return boto3.client("s3", config=_BOTO_CONFIG)


def part_size_for(file_size: int) -> int:
    """ファイルサイズからパートサイズを決める（設計書 §6.2）。

        partSize = max(8MiB, ceil(fileSize / 9000))

    9000 は上限 10,000 に対する余裕。8 MiB を下限にするのは、
    小さすぎるパートに分けるとリクエスト数が増えて遅くなるため。
    """
    return max(8 * 1024 * 1024, math.ceil(file_size / 9000))


def part_count_for(file_size: int, part_size: int) -> int:
    return max(1, math.ceil(file_size / part_size))


def create_multipart_upload(bucket: str, key: str, content_type: str) -> str:
    response = client().create_multipart_upload(
        Bucket=bucket, Key=key, ContentType=content_type
    )
    return response["UploadId"]


def presign_get_url(bucket: str, key: str, expires_in: int) -> str:
    """読み取り用の署名付き URL を発行する。

    ffmpeg / ffprobe は `s3://` を扱えないため、HTTP で読ませるのに使う。
    HTTP の Range リクエストに対応しているので、数十GBの原盤でも
    必要な部分（先頭・末尾の数MB）しか転送されない（§6.5）。
    """
    return client().generate_presigned_url(
        ClientMethod="get_object",
        Params={"Bucket": bucket, "Key": key},
        ExpiresIn=expires_in,
    )


def presign_part_urls(
    bucket: str, key: str, upload_id: str, part_numbers: list[int]
) -> list[dict[str, Any]]:
    """指定したパート番号ぶんの署名付き PUT URL を発行する。"""
    urls = []
    for number in part_numbers:
        url = client().generate_presigned_url(
            ClientMethod="upload_part",
            Params={"Bucket": bucket, "Key": key, "UploadId": upload_id, "PartNumber": number},
            ExpiresIn=PRESIGNED_URL_EXPIRY_SECONDS,
        )
        urls.append({"part_number": number, "url": url})
    return urls


def complete_multipart_upload(
    bucket: str, key: str, upload_id: str, parts: list[dict[str, Any]]
) -> None:
    """分割されたパートを1つのオブジェクトにまとめる。

    parts の ETag はブラウザが各 PUT の応答ヘッダから取得したもの。
    S3 の CORS で ExposeHeaders に ETag が無いとブラウザ側で読めず、
    ここに到達できない（設計書 §6.2 が「最も頻出する事故」とする箇所）。
    """
    client().complete_multipart_upload(
        Bucket=bucket,
        Key=key,
        UploadId=upload_id,
        MultipartUpload={
            "Parts": [
                {"PartNumber": int(p["part_number"]), "ETag": str(p["etag"])}
                for p in sorted(parts, key=lambda p: int(p["part_number"]))
            ]
        },
    )
