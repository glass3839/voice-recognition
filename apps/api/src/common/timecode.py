"""タイムコード ⇔ フレーム番号の変換（設計書 §3.1.1）。

**変換の実装をここ以外に置かないこと。** フロント・API・書き出しのそれぞれで
書くと、DF の扱いが少しずつ違う実装が生まれ、納品時にフレーム単位のズレが出る。

DF（ドロップフレーム）と NDF は**フレームレートの違いではなく番号の振り方の違い**。
同じ文字列 `01:00:00;00` と `01:00:00:00` は 108 フレーム（約3.6秒）違うフレームを指す。

    NDF 01:00:00:00 → 108,000 フレーム
    DF  01:00:00;00 → 107,892 フレーム

表示の区切り文字は SMPTE の慣例に従う。

    DF  → セミコロン  01:00:00;00
    NDF → コロン      01:00:00:00

`ApiError` を投げるのは、搬入 API とステートマシンの双方から使うため。
前者はそのまま HTTP 応答になり、後者は code と日本語 message を
失敗理由として Asset に記録する（lambdas/preprocess/fail.py）。
"""

import math
import re

from .http import ApiError

#: HH:MM:SS の区切りはコロン固定。フレームの前だけが `:`（NDF）か `;`（DF）になる。
_TIMECODE_PATTERN = re.compile(r"^(\d{2,3}):([0-5]\d):([0-5]\d)([:;])(\d{2})$")

#: DF が存在する公称フレームレートと、1分あたりに飛ばす番号の数。
#: 29.97 / 59.94 系にのみ存在する概念であり、23.98fps や 25fps には無い。
_DROP_FRAMES_PER_MINUTE = {30: 2, 60: 4}

#: タイムコードは 24 時間で一周する
_HOURS_PER_DAY = 24


def nominal_fps(fps_num: int, fps_den: int) -> int:
    """タイムコードの計算に使う公称フレームレートを返す。

    29.97fps（30000/1001）のタイムコードは 30 フレームで 1 秒を刻む。
    実時間との差は DF が番号を飛ばすことで吸収される。
    """
    if fps_num <= 0 or fps_den <= 0:
        raise ApiError(400, "INVALID_FPS", f"不正なフレームレートです（{fps_num}/{fps_den}）")
    return round(fps_num / fps_den)


def supports_drop_frame(fps_num: int, fps_den: int) -> bool:
    """このフレームレートで DF が成立するか。

    1001 分母の 29.97 / 59.94 系のみ。整数フレームレートには DF は存在しない。
    """
    return fps_den == 1001 and nominal_fps(fps_num, fps_den) in _DROP_FRAMES_PER_MINUTE


def _drop_frames(fps_num: int, fps_den: int) -> int:
    if not supports_drop_frame(fps_num, fps_den):
        raise ApiError(
            400,
            "INVALID_TIMECODE",
            f"このフレームレートにドロップフレームは存在しません（{fps_num}/{fps_den}）",
        )
    return _DROP_FRAMES_PER_MINUTE[nominal_fps(fps_num, fps_den)]


def parse_timecode(text: str) -> tuple[int, int, int, int, bool]:
    """タイムコード文字列を分解する。

    戻り値は (時, 分, 秒, フレーム, DF か)。
    フレーム番号が公称フレームレート未満かどうかはここでは見ない
    （フレームレートを知らないため）。timecode_to_frames が検証する。
    """
    match = _TIMECODE_PATTERN.match(text.strip())
    if match is None:
        raise ApiError(
            400,
            "INVALID_TIMECODE",
            f"タイムコードの形式が不正です（受け取った値: {text}）",
        )
    hours, minutes, seconds, separator, frames = match.groups()
    return int(hours), int(minutes), int(seconds), int(frames), separator == ";"


def timecode_to_frames(text: str, fps_num: int, fps_den: int) -> int:
    """タイムコード文字列をフレーム番号へ変換する。"""
    hours, minutes, seconds, frames, drop_frame = parse_timecode(text)
    nominal = nominal_fps(fps_num, fps_den)

    if frames >= nominal:
        raise ApiError(
            400,
            "INVALID_TIMECODE",
            f"フレーム番号が範囲外です（{text} / 公称 {nominal}fps）",
        )
    if hours >= _HOURS_PER_DAY:
        raise ApiError(400, "INVALID_TIMECODE", f"時が 24 以上です（{text}）")

    if not drop_frame:
        return ((hours * 60 + minutes) * 60 + seconds) * nominal + frames

    dropped = _drop_frames(fps_num, fps_den)

    # DF には**定義上存在しない番号**がある。毎分の頭で先頭 2 個（60fps なら 4 個）が
    # 飛ばされ、10 分の倍数の分だけは飛ばさない。00:01:00;00 や 00:01:00;01 は
    # 存在しない値であり、受け取った時点で誤りなので弾く。
    if seconds == 0 and minutes % 10 != 0 and frames < dropped:
        raise ApiError(
            400,
            "INVALID_TIMECODE",
            f"ドロップフレームには存在しないタイムコードです（{text}）",
        )

    total_minutes = hours * 60 + minutes
    # 10 分の倍数の分は飛ばさないため、その回数を引く
    skipped = dropped * (total_minutes - total_minutes // 10)
    return ((hours * 60 + minutes) * 60 + seconds) * nominal + frames - skipped


def frames_to_timecode(frames: int, fps_num: int, fps_den: int, *, drop_frame: bool) -> str:
    """フレーム番号をタイムコード文字列へ変換する。

    24 時間で一周する。区切り文字は DF なら `;`、NDF なら `:`。
    """
    if frames < 0:
        raise ApiError(400, "INVALID_FRAME", f"フレーム番号が負です（{frames}）")
    nominal = nominal_fps(fps_num, fps_den)

    if drop_frame:
        dropped = _drop_frames(fps_num, fps_den)
        # 10 分ブロックの中では、先頭の 1 分だけ番号を飛ばさない
        frames_per_10min = nominal * 600 - 9 * dropped
        frames_per_minute = nominal * 60 - dropped

        blocks, remainder = divmod(frames, frames_per_10min)
        # 飛ばされた番号を戻して、NDF と同じ数え方に直す
        frames += 9 * dropped * blocks
        if remainder >= dropped:
            frames += dropped * ((remainder - dropped) // frames_per_minute)

    total_seconds, frame = divmod(frames, nominal)
    total_minutes, second = divmod(total_seconds, 60)
    hour, minute = divmod(total_minutes, 60)
    separator = ";" if drop_frame else ":"
    return f"{hour % _HOURS_PER_DAY:02d}:{minute:02d}:{second:02d}{separator}{frame:02d}"


def seconds_to_frames(seconds: float, fps_num: int, fps_den: int) -> int:
    """秒をフレーム番号へ変換する（設計書 §3.1 の一方通行ルールの入口）。

    **秒からフレームへの変換はここだけで行う。** ASR の出力も動画長も秒で来るが、
    システム内部では整数のフレーム番号だけを持つ。29.97fps では秒で持ち回ると
    丸め誤差が累積し、納品時にフレーム単位のズレになる。

    丸めは `round()` を使わず `floor(x + 0.5)`（四捨五入）で行う。
    Python の `round()` は偶数丸めのため `round(12.5) == 12` となるが、
    JavaScript の `Math.round(12.5)` は 13 を返す。**同じ入力で TypeScript 側と
    答えが変わる**ため、両方の言語で同じ結果になる書き方に固定する。
    """
    if seconds < 0:
        raise ApiError(400, "INVALID_DURATION", f"秒が負です（{seconds}）")
    return math.floor(seconds * fps_num / fps_den + 0.5)
