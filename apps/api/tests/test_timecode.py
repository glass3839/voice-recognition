"""タイムコード変換の境界値テスト（設計書 §3.1.1）。

設計書は「境界値（毎分の頭、10分の倍数、日跨ぎ）の単体テストは必須」としている。

**このテーブルは TypeScript 側の実装にもそのまま移植する。**
言語が分かれるため実装は2つになるが、同じ入力に同じ答えを返すことを
両方で保証しないと、フロントと書き出しでフレームがずれる（CLAUDE.md）。
"""

import pytest

from common.http import ApiError
from common.timecode import (
    frames_to_timecode,
    nominal_fps,
    parse_timecode,
    seconds_to_frames,
    supports_drop_frame,
    timecode_to_frames,
)

# 主要なフレームレート
NTSC_30 = (30000, 1001)  # 29.97
NTSC_60 = (60000, 1001)  # 59.94
NTSC_24 = (24000, 1001)  # 23.976
PAL_25 = (25, 1)
FILM_24 = (24, 1)


# --- 公称フレームレートと DF の成立可否 ---


@pytest.mark.parametrize(
    ("fps", "expected"),
    [(NTSC_30, 30), (NTSC_60, 60), (NTSC_24, 24), (PAL_25, 25), (FILM_24, 24)],
)
def test_公称フレームレート(fps, expected):
    assert nominal_fps(*fps) == expected


@pytest.mark.parametrize(
    ("fps", "expected"),
    [
        (NTSC_30, True),
        (NTSC_60, True),
        # ドロップフレームは 29.97 / 59.94 系にのみ存在する
        (NTSC_24, False),
        (PAL_25, False),
        (FILM_24, False),
    ],
)
def test_DFが成立するフレームレート(fps, expected):
    assert supports_drop_frame(*fps) is expected


# --- 設計書が繰り返し警告している 108 フレームの差 ---


def test_同じ見た目のタイムコードが108フレーム違う():
    ndf = timecode_to_frames("01:00:00:00", *NTSC_30)
    df = timecode_to_frames("01:00:00;00", *NTSC_30)
    assert ndf == 108_000
    assert df == 107_892
    assert ndf - df == 108  # 約3.6秒。字幕1枚が丸ごとズレる量


# --- NDF ---


@pytest.mark.parametrize(
    ("text", "fps", "expected"),
    [
        ("00:00:00:00", NTSC_30, 0),
        ("00:00:00:29", NTSC_30, 29),
        ("00:00:01:00", NTSC_30, 30),
        ("00:01:00:00", NTSC_30, 1_800),
        ("00:10:00:00", NTSC_30, 18_000),
        ("01:00:00:00", NTSC_30, 108_000),
        ("23:59:59:29", NTSC_30, 2_591_999),  # 日跨ぎ直前
        ("01:00:00:00", PAL_25, 90_000),
        ("00:00:01:00", FILM_24, 24),
        ("01:00:00:00", NTSC_60, 216_000),
    ],
)
def test_NDFのタイムコードをフレーム番号に変換する(text, fps, expected):
    assert timecode_to_frames(text, *fps) == expected


# --- DF。毎分の頭で 2 個飛ばし、10 分の倍数の分だけ飛ばさない ---


@pytest.mark.parametrize(
    ("text", "expected"),
    [
        ("00:00:00;00", 0),
        ("00:00:59;29", 1_799),
        # 1分ちょうど。;00 と ;01 は存在しないため ;02 が最初の番号
        ("00:01:00;02", 1_800),
        ("00:01:00;03", 1_801),
        ("00:01:59;29", 3_597),
        ("00:02:00;02", 3_598),
        # 10 分の倍数の分は飛ばさない
        ("00:09:59;29", 17_981),
        ("00:10:00;00", 17_982),
        ("00:10:00;01", 17_983),
        ("00:11:00;02", 19_782),
        ("00:20:00;00", 35_964),
        ("01:00:00;00", 107_892),
        ("23:59:59;29", 2_589_407),  # 日跨ぎ直前
    ],
)
def test_DFのタイムコードをフレーム番号に変換する(text, expected):
    assert timecode_to_frames(text, *NTSC_30) == expected


@pytest.mark.parametrize(
    ("text", "expected"),
    [
        ("00:00:00;00", 0),
        ("00:01:00;04", 3_600),  # 59.94 は 4 個飛ばす
        ("00:10:00;00", 35_964),
        ("01:00:00;00", 215_784),
    ],
)
def test_5994のDFは4個飛ばす(text, expected):
    assert timecode_to_frames(text, *NTSC_60) == expected


# --- DF に定義上存在しない値を弾く ---


@pytest.mark.parametrize("text", ["00:01:00;00", "00:01:00;01", "00:59:00;00", "01:01:00;01"])
def test_DFの欠番は拒否する(text):
    with pytest.raises(ApiError) as exc:
        timecode_to_frames(text, *NTSC_30)
    assert exc.value.code == "INVALID_TIMECODE"


@pytest.mark.parametrize("text", ["00:10:00;00", "00:20:00;01", "00:00:00;00", "01:00:00;00"])
def test_10分の倍数と0秒以外は欠番ではない(text):
    # 例外が出ないことだけ確認する
    timecode_to_frames(text, *NTSC_30)


def test_5994では4個目までが欠番():
    for frame in ("00", "01", "02", "03"):
        with pytest.raises(ApiError):
            timecode_to_frames(f"00:01:00;{frame}", *NTSC_60)
    timecode_to_frames("00:01:00;04", *NTSC_60)


# --- 往復（フレーム → タイムコード → フレーム）---


@pytest.mark.parametrize("drop_frame", [True, False])
@pytest.mark.parametrize(
    "frames",
    [0, 1, 29, 30, 1_799, 1_800, 17_981, 17_982, 35_964, 107_892, 108_000, 1_000_000],
)
def test_往復して元のフレーム番号に戻る(frames, drop_frame):
    text = frames_to_timecode(frames, *NTSC_30, drop_frame=drop_frame)
    assert timecode_to_frames(text, *NTSC_30) == frames


@pytest.mark.parametrize("fps", [PAL_25, FILM_24, NTSC_24])
@pytest.mark.parametrize("frames", [0, 1, 23, 24, 25, 1_500, 90_000, 999_999])
def test_NDFのみのフレームレートでも往復する(frames, fps):
    text = frames_to_timecode(frames, *fps, drop_frame=False)
    assert timecode_to_frames(text, *fps) == frames


@pytest.mark.parametrize(
    ("frames", "drop_frame", "expected"),
    [
        (0, False, "00:00:00:00"),
        (108_000, False, "01:00:00:00"),
        (107_892, True, "01:00:00;00"),
        (1_800, True, "00:01:00;02"),  # 欠番を飛ばした先が返る
        (17_982, True, "00:10:00;00"),
        (2_591_999, False, "23:59:59:29"),
    ],
)
def test_フレーム番号をタイムコードに変換する(frames, drop_frame, expected):
    assert frames_to_timecode(frames, *NTSC_30, drop_frame=drop_frame) == expected


def test_区切り文字はSMPTEの慣例に従う():
    assert frames_to_timecode(0, *NTSC_30, drop_frame=True) == "00:00:00;00"
    assert frames_to_timecode(0, *NTSC_30, drop_frame=False) == "00:00:00:00"


# --- 日跨ぎ ---


def test_24時間で一周する():
    one_day = 24 * 60 * 60 * 30
    assert frames_to_timecode(one_day, *NTSC_30, drop_frame=False) == "00:00:00:00"
    assert frames_to_timecode(one_day + 1, *NTSC_30, drop_frame=False) == "00:00:00:01"


# --- 不正な入力 ---


@pytest.mark.parametrize(
    "text",
    [
        "",
        "01:00:00",  # フレームが無い
        "1:00:00:00",  # 桁が足りない
        "01:60:00:00",  # 分が範囲外
        "01:00:60:00",  # 秒が範囲外
        "01;00;00;00",  # 区切りはフレームの前だけ
        "01:00:00.00",
        "あ:い:う:え",
    ],
)
def test_形式が不正なタイムコードは拒否する(text):
    with pytest.raises(ApiError) as exc:
        timecode_to_frames(text, *NTSC_30)
    assert exc.value.code == "INVALID_TIMECODE"


def test_フレーム番号が公称fps以上なら拒否する():
    with pytest.raises(ApiError):
        timecode_to_frames("00:00:00:30", *NTSC_30)
    with pytest.raises(ApiError):
        timecode_to_frames("00:00:00:25", *PAL_25)


def test_DFが存在しないフレームレートでセミコロンは拒否する():
    with pytest.raises(ApiError) as exc:
        timecode_to_frames("00:00:00;00", *PAL_25)
    assert exc.value.code == "INVALID_TIMECODE"


def test_parse_timecodeは区切り文字でDFを返す():
    assert parse_timecode("01:02:03;04") == (1, 2, 3, 4, True)
    assert parse_timecode("01:02:03:04") == (1, 2, 3, 4, False)


# --- 秒 → フレーム（設計書 §3.1 の一方通行ルール）---


@pytest.mark.parametrize(
    ("seconds", "fps", "expected"),
    [
        (0.0, NTSC_30, 0),
        (1.0, NTSC_30, 30),  # 29.97fps でも 1 秒は約 30 フレーム
        (3600.0, NTSC_30, 107_892),  # 1時間ちょうどは DF のフレーム数と一致する
        (1.0, PAL_25, 25),
        (10.0, NTSC_24, 240),
    ],
)
def test_秒をフレーム番号に変換する(seconds, fps, expected):
    assert seconds_to_frames(seconds, *fps) == expected


@pytest.mark.parametrize(
    ("seconds", "expected"),
    [
        # 浮動小数点で厳密に .5 になる値だけを使う（0.5 / 1.5 / 2.5 は2進で表せる）
        (0.5, 13),  # 12.5 → 13。Python の round() なら 12
        (1.5, 38),  # 37.5 → 38
        (2.5, 63),  # 62.5 → 63。Python の round() なら 62
    ],
)
def test_ちょうど半分は切り上げる(seconds, expected):
    # Python の round() は偶数丸めのため round(12.5) == 12 になるが、
    # JavaScript の Math.round(12.5) は 13。TypeScript 側と答えが変わらないよう
    # 四捨五入に固定している（common/timecode.py の docstring 参照）
    assert seconds_to_frames(seconds, *PAL_25) == expected


def test_負の秒は拒否する():
    with pytest.raises(ApiError):
        seconds_to_frames(-0.1, *NTSC_30)
