import json
from datetime import datetime

import pytest
from conftest import event_with_groups


def _call(groups, body_dict):
    from lambdas.ingest.create_token import handler

    body = json.dumps(body_dict) if body_dict is not None else None
    return handler(event_with_groups(groups, body), None)


def _parse(response):
    return json.loads(response["body"])


# --- 権限（設計書 §7.3）---


@pytest.mark.parametrize("group", ["administrators", "production-managers"])
def test_発行できるロール(dynamodb_table, group):
    res = _call([group], {"client_name": "テレビ局A", "ingest_method": "CLIENT"})
    assert res["statusCode"] == 201


@pytest.mark.parametrize("group", ["reviewers", "subtitlers"])
def test_発行できないロールは403(dynamodb_table, group):
    res = _call([group], {"client_name": "テレビ局A", "ingest_method": "CLIENT"})
    assert res["statusCode"] == 403
    assert _parse(res)["code"] == "FORBIDDEN"


def test_グループ無しは403(dynamodb_table):
    res = _call([], {"client_name": "テレビ局A", "ingest_method": "CLIENT"})
    assert res["statusCode"] == 403


# --- 入力検証 ---


@pytest.mark.parametrize(
    "body",
    [
        {"ingest_method": "CLIENT"},  # client_name 無し
        {"client_name": "  ", "ingest_method": "CLIENT"},  # 空白のみ
        {"client_name": "A"},  # ingest_method 無し
        {"client_name": "A", "ingest_method": "UNKNOWN"},  # 不正な値
    ],
)
def test_不正な入力は400(dynamodb_table, body):
    res = _call(["administrators"], body)
    assert res["statusCode"] == 400
    assert _parse(res)["code"] == "INVALID_BODY"


def test_ボディ無しは400(dynamodb_table):
    res = _call(["administrators"], None)
    assert res["statusCode"] == 400


# --- 有効期限は経路で変わる（設計書 §6.2）---


def _hours_until_expiry(response) -> float:
    expires = datetime.fromisoformat(_parse(response)["expires_at"].replace("Z", "+00:00"))
    from common import clock

    return (expires - clock.now()).total_seconds() / 3600


def test_CLIENT経路は72時間(dynamodb_table):
    res = _call(["administrators"], {"client_name": "A", "ingest_method": "CLIENT"})
    assert 71.9 < _hours_until_expiry(res) <= 72.0


def test_INTERNAL経路は24時間(dynamodb_table):
    res = _call(["administrators"], {"client_name": "A", "ingest_method": "INTERNAL"})
    assert 23.9 < _hours_until_expiry(res) <= 24.0


# --- 保存内容（設計書 §5.1）---


def test_素材とトークンが保存される(dynamodb_table):
    res = _call(
        ["administrators"],
        {"client_name": "テレビ局A", "ingest_method": "CLIENT", "source_note": "メール受領"},
    )
    body = _parse(res)

    asset = dynamodb_table.get_item(Key={"pk": f"ASSET#{body['asset_id']}", "sk": "META"})["Item"]
    assert asset["client_name"] == "テレビ局A"
    assert asset["status"] == "AWAITING_UPLOAD"  # §4.2 の初期状態
    assert asset["ingest_method"] == "CLIENT"
    assert asset["source_note"] == "メール受領"

    token = dynamodb_table.get_item(Key={"pk": f"TOKEN#{body['token']}", "sk": "META"})["Item"]
    assert token["kind"] == "INGEST"
    assert token["asset_id"] == body["asset_id"]
    assert token["used_at"] is None
    # 発行者が必ず記録される（内部搬入でも由来が空にならない、§6.2）
    assert token["issued_by"] == "sub-1"


def test_TTLが付与される(dynamodb_table):
    # DynamoDB の TTL は Number 型・Unix 秒でなければ無視される（AWS 仕様）。
    # boto3 は Number 型を Decimal で返すため、数値として扱えることを確認する。
    from decimal import Decimal

    from common import clock

    res = _call(["administrators"], {"client_name": "A", "ingest_method": "CLIENT"})
    body = _parse(res)
    now = clock.epoch_seconds(clock.now())
    seven_days = 7 * 24 * 3600

    token = dynamodb_table.get_item(Key={"pk": f"TOKEN#{body['token']}", "sk": "META"})["Item"]
    asset = dynamodb_table.get_item(Key={"pk": f"ASSET#{body['asset_id']}", "sk": "META"})["Item"]

    for label, item in (("token", token), ("asset", asset)):
        ttl = item["ttl"]
        assert isinstance(ttl, Decimal), f"{label} の ttl が Number 型でない: {type(ttl)}"
        assert int(ttl) == ttl, f"{label} の ttl が秒精度の整数でない"
        # 未来であり、dev の上限（7日）を超えない
        assert now < int(ttl) <= now + seven_days + 60, f"{label} の ttl が想定範囲外"

    # CLIENT の期限は 72 時間 + 1 日 = 96 時間だが、
    # dev の 7 日上限より短いのでトークン側の値が採られる
    assert int(token["ttl"]) < int(asset["ttl"])


def test_トークンは毎回異なり推測困難な長さを持つ(dynamodb_table):
    tokens = {
        _parse(_call(["administrators"], {"client_name": "A", "ingest_method": "CLIENT"}))["token"]
        for _ in range(5)
    }
    assert len(tokens) == 5
    # secrets.token_urlsafe(32) は 43 文字前後になる
    assert all(len(t) >= 40 for t in tokens)
