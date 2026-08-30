"""素材一覧のテスト（設計書 §5.3 / §7.3）。

権限による見え方の違いと、シングルテーブルから素材だけを取り出せることを確認する。
"""

import json

import pytest
from conftest import event_with_groups


def _call(groups, query=None, sub="sub-1"):
    from lambdas.assets.list_assets import handler

    event = event_with_groups(groups, sub=sub)
    event["queryStringParameters"] = query
    return handler(event, None)


def _items(response):
    return json.loads(response["body"])["items"]


@pytest.fixture
def seeded(dynamodb_table):
    """素材・トークン・案件を混在させる。シングルテーブル構成の実態に合わせる。"""
    table = dynamodb_table
    table.put_item(
        Item={
            "pk": "ASSET#a1", "sk": "META", "asset_id": "a1",
            "client_name": "A社", "original_filename": "番組A.mxf",
            "status": "INGESTED", "created_at": "2026-08-01T00:00:00Z",
            "file_size": 1024, "ttl": 1790000000,
        }
    )
    table.put_item(
        Item={
            "pk": "ASSET#a2", "sk": "META", "asset_id": "a2",
            "client_name": "B社", "original_filename": "番組B.mxf",
            "status": "READY", "created_at": "2026-08-02T00:00:00Z",
        }
    )
    table.put_item(
        Item={
            "pk": "ASSET#a3", "sk": "META", "asset_id": "a3",
            "client_name": "C社", "status": "AWAITING_UPLOAD",
            "ingest_method": "CLIENT", "created_at": "2026-07-31T00:00:00Z",
            "ingest_token": "tok-for-a3",
            "ingest_token_expires_at": "2026-08-05T00:00:00Z",
        }
    )
    # 素材以外のアイテム。一覧に混ざってはいけない
    table.put_item(
        Item={"pk": "TOKEN#secret-token", "sk": "META", "kind": "INGEST", "asset_id": "a1"}
    )
    table.put_item(
        Item={
            "pk": "ASSET#a1", "sk": "JOB#j1", "job_id": "j1", "asset_id": "a1",
            "assignee_id": "sub-worker", "status": "IN_PROGRESS",
            "gsi2pk": "USER#sub-worker", "gsi2sk": "IN_PROGRESS#2026-08-10",
        }
    )
    return table


# --- 権限（設計書 §7.3）---


@pytest.mark.parametrize("group", ["administrators", "production-managers", "reviewers"])
def test_全件を見られるロール(seeded, group):
    res = _call([group])
    assert res["statusCode"] == 200
    assert {i["asset_id"] for i in _items(res)} == {"a1", "a2", "a3"}


def test_グループ無しは403(seeded):
    res = _call([])
    assert res["statusCode"] == 403


# --- シングルテーブルからの絞り込み ---


def test_トークンや案件は一覧に含めない(seeded):
    # これを外すとトークンの値まで API から漏れる
    res = _call(["administrators"])
    body = json.dumps(_items(res), ensure_ascii=False)
    assert "secret-token" not in body
    assert "j1" not in body


def test_内部キーを応答に含めない(seeded):
    res = _call(["administrators"])
    for item in _items(res):
        assert "pk" not in item
        assert "sk" not in item
        assert "ttl" not in item


def test_新しい順に並ぶ(seeded):
    res = _call(["administrators"])
    assert [i["asset_id"] for i in _items(res)] == ["a2", "a1", "a3"]


def test_元のファイル名を返す(seeded):
    res = _call(["administrators"])
    names = {i["asset_id"]: i.get("original_filename") for i in _items(res)}
    assert names["a1"] == "番組A.mxf"
    # 搬入待ちの素材はまだファイルを受け取っていないので入っていない
    assert names["a3"] is None


# --- 絞り込み ---


def test_ステータスで絞り込む(seeded):
    res = _call(["administrators"], {"status": "READY"})
    assert [i["asset_id"] for i in _items(res)] == ["a2"]


def test_不正なステータスは400(seeded):
    res = _call(["administrators"], {"status": "BOGUS"})
    assert res["statusCode"] == 400


def test_クライアント名で絞り込む(seeded):
    res = _call(["administrators"], {"client_name": "A社"})
    assert [i["asset_id"] for i in _items(res)] == ["a1"]


# --- 字幕制作者の制限（設計書 §7.3 の △）---


def test_字幕制作者は担当案件の素材だけ見える(seeded):
    # sub-worker は a1 の案件 j1 を担当している
    res = _call(["subtitlers"], sub="sub-worker")
    assert res["statusCode"] == 200
    assert [i["asset_id"] for i in _items(res)] == ["a1"]


def test_担当が無い字幕制作者には何も見えない(seeded):
    res = _call(["subtitlers"], sub="sub-nobody")
    assert res["statusCode"] == 200
    assert _items(res) == []


# --- 搬入用リンクの再表示 ---


def test_搬入待ちの素材にはトークンを返す(seeded):
    # 発行画面を閉じた後でも、一覧から搬入用リンクを辿れるようにする
    res = _call(["administrators"])
    a3 = next(i for i in _items(res) if i["asset_id"] == "a3")
    assert a3["ingest_token"] == "tok-for-a3"
    assert a3["ingest_token_expires_at"] == "2026-08-05T00:00:00Z"


def test_アップロード済みの素材にはトークンを返さない(seeded):
    # 使用済みのトークンを返し続ける意味は無く、露出範囲を広げるだけ
    res = _call(["administrators"])
    for item in _items(res):
        if item["status"] != "AWAITING_UPLOAD":
            assert "ingest_token" not in item
