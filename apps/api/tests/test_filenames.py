import pytest

from common.filenames import (
    audio_key,
    master_key,
    normalized_extension,
    proxy_key,
    validate_original_filename,
    validate_source_extension,
)
from common.http import ApiError

# --- 拡張子の正規化（設計書 §5.5）---


@pytest.mark.parametrize(
    ("filename", "expected"),
    [
        ("番組A_本編.mxf", "mxf"),
        ("MASTER.MXF", "mxf"),  # 小文字にそろえる
        ("素材.MP4", "mp4"),
        ("a.b.c.mov", "mov"),  # 最後のドットで判定する
        ("番組 A（第1話）.mxf", "mxf"),  # 日本語も空白も括弧も許容する
    ],
)
def test_拡張子を半角英数小文字で取り出す(filename, expected):
    assert normalized_extension(filename) == expected


@pytest.mark.parametrize("filename", ["拡張子なし", "trailing.", ".mxf.", "file.m x f"])
def test_不正な拡張子は400(filename):
    with pytest.raises(ApiError) as exc:
        normalized_extension(filename)
    assert exc.value.status == 400
    assert exc.value.code == "INVALID_FILENAME"


def test_日本語の拡張子は拒否する():
    # 半角英数以外がキーに入ると署名付きURL・CORS・ログの扱いで問題になる
    with pytest.raises(ApiError):
        normalized_extension("動画.動画")


# --- S3 キーの組み立て ---


def test_S3キーに元のファイル名を使わない():
    key = master_key("asset_abc123", "番組A_本編（完パケ）.MXF")
    assert key == "assets/asset_abc123/master.mxf"
    # 日本語が一切含まれないことを確認する
    assert key.isascii()


def test_生成物のキーは素材IDだけで決まる():
    assert proxy_key("asset_abc123") == "assets/asset_abc123/proxy.mp4"
    assert audio_key("asset_abc123") == "assets/asset_abc123/audio.wav"


# --- 搬入を受け付ける形式（設計書 §2.4）---


@pytest.mark.parametrize(
    ("filename", "expected"),
    [
        ("番組A.mxf", "mxf"),
        ("番組A.MXF", "mxf"),
        ("番組B.mov", "mov"),
        ("番組C.mp4", "mp4"),
    ],
)
def test_対応形式は受け付ける(filename, expected):
    assert validate_source_extension(filename) == expected


@pytest.mark.parametrize("filename", ["番組A.avi", "番組A.mkv", "番組A.wmv", "番組A.mts"])
def test_非対応形式はアップロード開始前に弾く(filename):
    # 数十GBを上げ切ってから前処理で落ちるのを避けるため、入口で止める
    with pytest.raises(ApiError) as exc:
        validate_source_extension(filename)
    assert exc.value.status == 400
    assert exc.value.code == "UNSUPPORTED_FORMAT"
    # 何を送ればよいか分かる文言にする
    assert "mxf" in exc.value.message


# --- 元のファイル名の検証（加工しない）---


def test_元のファイル名はそのまま返す():
    name = "番組A_本編（第1話）.mxf"
    assert validate_original_filename(name) == name


def test_前後の空白だけは取り除く():
    assert validate_original_filename("  番組A.mxf  ") == "番組A.mxf"


@pytest.mark.parametrize(
    "filename",
    [
        "",
        "   ",
        "dir/file.mxf",  # パス区切り
        "dir\\file.mxf",
        "file\x00.mxf",  # 制御文字
        "file\n.mxf",
        "あ" * 256 + ".mxf",  # 長すぎる
    ],
)
def test_不正なファイル名は400(filename):
    with pytest.raises(ApiError) as exc:
        validate_original_filename(filename)
    assert exc.value.status == 400
