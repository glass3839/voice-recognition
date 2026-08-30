"""ffprobe / ffmpeg の呼び出し（設計書 §3.1.1 / §6.5）。

**MediaConvert の Probe API では足りないため ffprobe を使う。**
実際の放送用原盤で比較した結果、Probe は MXF のドロップフレームフラグを
表記に反映しなかった（ファイル内には立っているのに `;` にならない）。
ffprobe は `00:59:50;00` とセミコロン付きで返す。

このモジュールは **`ffprobe` / `ffmpeg` の実行ファイルを必要とする**。
そのため、このコードを動かす Lambda はコンテナイメージで配布する
（zip の Lambda ランタイムにこれらは含まれない）。

**S3 のオブジェクトは署名付き URL 経由で読む。** ffmpeg は `s3://` を
扱えないが、HTTP の Range リクエストには対応している。実測では 128MB の
MXF に対して読んだのは 6.8%（先頭・末尾・中盤の 7 リクエスト）だった。
数十GBの原盤でも読む量はほぼ一定になる。
"""

import array
import json
import math
import subprocess
import wave
from io import BytesIO
from typing import Any

#: コンテナイメージに含める実行ファイル。Debian のパッケージを使う。
FFPROBE = "ffprobe"
FFMPEG = "ffmpeg"

#: 1回の呼び出しの上限。壊れたファイルで無限に待たない。
_TIMEOUT_SECONDS = 120

#: 音量測定に使うサンプリングレート。無音かどうかの判定にしか使わないため低くてよい
_ANALYSIS_SAMPLE_RATE = 8000

#: この値より小さいトラックは無音とみなす（dBFS）
SILENCE_THRESHOLD_DBFS = -60.0


class FfprobeError(RuntimeError):
    """ffprobe / ffmpeg が失敗した。"""


def _run(args: list[str]) -> bytes:
    try:
        completed = subprocess.run(
            args, capture_output=True, timeout=_TIMEOUT_SECONDS, check=False
        )
    except subprocess.TimeoutExpired as exc:
        raise FfprobeError(f"{args[0]} が {_TIMEOUT_SECONDS} 秒以内に終わりませんでした") from exc
    if completed.returncode != 0:
        # stderr は英語のうえ長い。失敗理由の記録用に末尾だけ残す。
        tail = completed.stderr.decode("utf-8", "replace").strip().splitlines()[-3:]
        raise FfprobeError(f"{args[0]} が失敗しました: {' / '.join(tail)}")
    return completed.stdout


def probe(url: str) -> dict[str, Any]:
    """メタデータを取得する。

    `-show_format` にコンテナのタグ（MXF のタイムコードはここに入る）、
    `-show_streams` に各トラックの情報が入る。
    """
    raw = _run(
        [
            FFPROBE,
            "-v",
            "error",
            "-show_format",
            "-show_streams",
            "-of",
            "json",
            url,
        ]
    )
    try:
        return json.loads(raw)
    except ValueError as exc:
        raise FfprobeError("ffprobe の出力を解釈できませんでした") from exc


def audio_levels(url: str, track_count: int, *, seconds: int = 30) -> list[float]:
    """各音声トラックの音量（dBFS）を返す。無音のトラックを見分けるために使う。

    **全トラックを1パスで多チャンネルにまとめて測る。** トラックごとに
    ffmpeg を起動すると、その回数だけ音声をデコードすることになる。

    先頭 `seconds` 秒だけを見る。「どのトラックに音が入っているか」を知るのが
    目的であり、全長を解析する必要はない。
    """
    if track_count <= 0:
        return []
    if track_count == 1:
        # amerge は入力が1つだと使えない
        chain = "[0:a:0]anull[m]"
    else:
        inputs = "".join(f"[0:a:{i}]" for i in range(track_count))
        chain = f"{inputs}amerge=inputs={track_count}[m]"

    raw = _run(
        [
            FFMPEG,
            "-v",
            "error",
            "-t",
            str(seconds),
            "-i",
            url,
            "-filter_complex",
            chain,
            "-map",
            "[m]",
            "-ar",
            str(_ANALYSIS_SAMPLE_RATE),
            "-c:a",
            "pcm_s16le",
            "-f",
            "wav",
            "-",
        ]
    )
    return rms_per_channel(raw)


def rms_per_channel(wav_bytes: bytes) -> list[float]:
    """多チャンネル WAV のバイト列から、チャンネルごとの RMS（dBFS）を返す。

    **subprocess を呼ばない純粋関数**。単体テストはここに対して書く。
    """
    with wave.open(BytesIO(wav_bytes)) as w:
        channels = w.getnchannels()
        samples = array.array("h")
        samples.frombytes(w.readframes(w.getnframes()))

    levels: list[float] = []
    for c in range(channels):
        chunk = samples[c::channels]
        if not chunk:
            levels.append(-math.inf)
            continue
        mean_square = sum(float(x) * x for x in chunk) / len(chunk)
        rms = math.sqrt(mean_square)
        levels.append(-math.inf if rms <= 0 else 20 * math.log10(rms / 32768.0))
    return levels
