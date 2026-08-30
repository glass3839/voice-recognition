"""搬入マルチパート 3 本の結合テスト（設計書 §6.2）。

トークン発行から完了までを moto 上の DynamoDB / S3 で通しで検証する。
"""

import json

import pytest
from conftest import event_with_groups, event_with_token

MiB = 1024 * 1024


def _issue_token(group="production-managers", method="CLIENT"):
    from lambdas.ingest.create_token import handler

    res = handler(
        event_with_groups(
            [group], json.dumps({"client_name": "テレビ局A", "ingest_method": method})
        ),
        None,
    )
    assert res["statusCode"] == 201
    return json.loads(res["body"])


def _start(token, body):
    from lambdas.ingest.multipart_start import handler

    return handler(event_with_token(token, json.dumps(body)), None)


def _urls(token, body):
    from lambdas.ingest.multipart_urls import handler

    return handler(event_with_token(token, json.dumps(body)), None)


def _complete(token, body):
    from lambdas.ingest.multipart_complete import handler

    return handler(event_with_token(token, json.dumps(body)), None)


def _body(res):
    return json.loads(res["body"])


# --- トークン検証（設計書 §6.2）---


def test_トークン無しは404(aws_stack):
    from lambdas.ingest.multipart_start import handler

    res = handler({"headers": {}, "body": json.dumps({})}, None)
    assert res["statusCode"] == 404
    assert _body(res)["code"] == "TOKEN_NOT_FOUND"


def test_存在しないトークンは404(aws_stack):
    res = _start("nonexistent-token", {"filename": "a.mxf", "content_type": "video/mp4",
                                       "file_size": 100 * MiB})
    assert res["statusCode"] == 404


def test_期限切れトークンは410(aws_stack):
    from common.models import token_meta_sk, token_pk

    issued = _issue_token()
    aws_stack["table"].update_item(
        Key={"pk": token_pk(issued["token"]), "sk": token_meta_sk()},
        UpdateExpression="SET expires_at = :e",
        ExpressionAttributeValues={":e": "2020-01-01T00:00:00Z"},
    )
    res = _start(issued["token"], {"filename": "a.mxf", "content_type": "video/mp4",
                                   "file_size": 100 * MiB})
    assert res["statusCode"] == 410
    assert _body(res)["code"] == "TOKEN_EXPIRED"


def test_納品トークンでは搬入できない(aws_stack):
    # 搬入用と納品用は同じ PK 形式で共存するため、kind の確認は必須（§5.1）
    from common.models import token_meta_sk, token_pk

    issued = _issue_token()
    aws_stack["table"].update_item(
        Key={"pk": token_pk(issued["token"]), "sk": token_meta_sk()},
        UpdateExpression="SET kind = :k",
        ExpressionAttributeValues={":k": "DELIVERY"},
    )
    res = _start(issued["token"], {"filename": "a.mxf", "content_type": "video/mp4",
                                   "file_size": 100 * MiB})
    assert res["statusCode"] == 404


# --- start ---


def test_開始するとS3キーが日本語を含まない(aws_stack):
    issued = _issue_token()
    res = _start(
        issued["token"],
        {"filename": "番組A_本編（完パケ）.MXF", "content_type": "application/mxf",
         "file_size": 24 * 1024 * MiB},
    )
    assert res["statusCode"] == 200

    asset = aws_stack["table"].get_item(
        Key={"pk": f"ASSET#{issued['asset_id']}", "sk": "META"}
    )["Item"]
    # 元のファイル名は加工せず保存する（§5.5）
    assert asset["original_filename"] == "番組A_本編（完パケ）.MXF"
    # S3 キーは半角英数のみ
    assert asset["s3_key"] == f"assets/{issued['asset_id']}/master.mxf"
    assert asset["s3_key"].isascii()
    assert asset["status"] == "UPLOADING"


def test_24GBの分割数(aws_stack):
    issued = _issue_token()
    res = _start(issued["token"], {"filename": "a.mxf", "content_type": "application/mxf",
                                   "file_size": 24 * 1024 * MiB})
    body = _body(res)
    assert body["part_size"] == 8 * MiB
    assert body["part_count"] == 3072
    # 一括発行はしない。最初は 50 個だけ（§6.2）
    assert len(body["part_urls"]) == 50
    assert body["part_urls"][0]["part_number"] == 1
    assert body["part_urls"][-1]["part_number"] == 50


def test_小さいファイルはパート数ぶんだけ発行する(aws_stack):
    issued = _issue_token()
    res = _start(issued["token"], {"filename": "a.mp4", "content_type": "video/mp4",
                                   "file_size": 10 * MiB})
    body = _body(res)
    assert body["part_count"] == 2
    assert len(body["part_urls"]) == 2


@pytest.mark.parametrize(
    "body",
    [
        {"content_type": "video/mp4", "file_size": 100},  # filename 無し
        {"filename": "拡張子なし", "content_type": "video/mp4", "file_size": 100},
        {"filename": "a.mxf", "file_size": 100},  # content_type 無し
        {"filename": "a.mxf", "content_type": "video/mp4"},  # file_size 無し
        {"filename": "a.mxf", "content_type": "video/mp4", "file_size": 0},
        {"filename": "a.mxf", "content_type": "video/mp4", "file_size": -1},
        {"filename": "dir/a.mxf", "content_type": "video/mp4", "file_size": 100},
    ],
)
def test_不正な入力は400(aws_stack, body):
    issued = _issue_token()
    res = _start(issued["token"], body)
    assert res["statusCode"] == 400


# --- urls ---


def test_追加URLを取得できる(aws_stack):
    issued = _issue_token()
    start = _body(_start(issued["token"], {"filename": "a.mxf", "content_type": "application/mxf",
                                           "file_size": 24 * 1024 * MiB}))
    res = _urls(issued["token"], {"upload_id": start["upload_id"],
                                  "part_numbers": [51, 52, 53]})
    assert res["statusCode"] == 200
    assert [u["part_number"] for u in _body(res)["part_urls"]] == [51, 52, 53]


def test_他の搬入のupload_idは拒否する(aws_stack):
    # 有効なトークンで別の搬入に URL を発行できてしまわないことを確認する
    a = _issue_token()
    b = _issue_token()
    _start(a["token"], {"filename": "a.mxf", "content_type": "application/mxf",
                        "file_size": 100 * MiB})
    start_b = _body(_start(b["token"], {"filename": "b.mxf", "content_type": "application/mxf",
                                        "file_size": 100 * MiB}))
    res = _urls(a["token"], {"upload_id": start_b["upload_id"], "part_numbers": [1]})
    assert res["statusCode"] == 400
    assert _body(res)["code"] == "INVALID_UPLOAD_ID"


def test_一度に51件以上は拒否する(aws_stack):
    issued = _issue_token()
    start = _body(_start(issued["token"], {"filename": "a.mxf", "content_type": "application/mxf",
                                           "file_size": 24 * 1024 * MiB}))
    res = _urls(issued["token"], {"upload_id": start["upload_id"],
                                  "part_numbers": list(range(1, 52))})
    assert res["statusCode"] == 400


# --- complete（通しの流れ）---


def test_開始から完了まで通しで動く(aws_stack):
    import requests

    issued = _issue_token()
    start = _body(_start(issued["token"], {"filename": "番組A.mxf",
                                           "content_type": "application/mxf",
                                           "file_size": 10 * MiB}))

    # 署名付き URL で実際に S3 へ PUT する（ブラウザが行う操作）
    parts = []
    for entry in start["part_urls"]:
        chunk = b"x" * (5 * MiB)
        response = requests.put(entry["url"], data=chunk, timeout=10)
        assert response.status_code == 200
        # ETag は応答ヘッダから取る。CORS の ExposeHeaders が必要な理由（§6.2）
        parts.append({"part_number": entry["part_number"], "etag": response.headers["ETag"]})

    res = _complete(issued["token"], {"upload_id": start["upload_id"], "parts": parts})
    assert res["statusCode"] == 200

    # S3 に1つのオブジェクトとして着地している
    key = _body(res)["s3_key"]
    head = aws_stack["s3"].head_object(Bucket=aws_stack["bucket"], Key=key)
    assert head["ContentLength"] == 10 * MiB

    asset = aws_stack["table"].get_item(
        Key={"pk": f"ASSET#{issued['asset_id']}", "sk": "META"}
    )["Item"]
    assert asset["status"] == "INGESTED"

    token_item = aws_stack["table"].get_item(
        Key={"pk": f"TOKEN#{issued['token']}", "sk": "META"}
    )["Item"]
    assert token_item["used_at"] is not None


def test_使用済みトークンは再利用できない(aws_stack):
    from common.models import token_meta_sk, token_pk

    issued = _issue_token()
    aws_stack["table"].update_item(
        Key={"pk": token_pk(issued["token"]), "sk": token_meta_sk()},
        UpdateExpression="SET used_at = :u",
        ExpressionAttributeValues={":u": "2026-01-01T00:00:00Z"},
    )
    res = _start(issued["token"], {"filename": "a.mxf", "content_type": "application/mxf",
                                   "file_size": 100 * MiB})
    assert res["statusCode"] == 404


def test_ETagが空なら原因を示すエラーを返す(aws_stack):
    issued = _issue_token()
    start = _body(_start(issued["token"], {"filename": "a.mxf", "content_type": "application/mxf",
                                           "file_size": 10 * MiB}))
    res = _complete(issued["token"],
                    {"upload_id": start["upload_id"],
                     "parts": [{"part_number": 1, "etag": ""}]})
    assert res["statusCode"] == 400
    assert "ExposeHeaders" in _body(res)["message"]


def test_パート番号の重複を拒否する(aws_stack):
    issued = _issue_token()
    start = _body(_start(issued["token"], {"filename": "a.mxf", "content_type": "application/mxf",
                                           "file_size": 10 * MiB}))
    res = _complete(issued["token"],
                    {"upload_id": start["upload_id"],
                     "parts": [{"part_number": 1, "etag": "x"},
                               {"part_number": 1, "etag": "y"}]})
    assert res["statusCode"] == 400
