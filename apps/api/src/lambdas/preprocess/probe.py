"""前処理 ① 素材のメタデータを取得する（設計書 §3.1.1 / §4.1 / §6.5）。

**ffprobe を使う。MediaConvert の Probe API では足りない。**
実際の放送用原盤で比較したところ、Probe は MXF のドロップフレームフラグを
表記に反映しなかった（ファイル内には立っているのに `;` にならない）。
DF と NDF は同じ文字列が 108 フレーム違うフレームを指すため、ここを誤ると
タイムコードの表示と入力が 3.6 秒ずれる。

**このハンドラは API Gateway 経由ではない。Step Functions が直接呼ぶ。**
`@handle_api_errors` も `ok()` も使わない。`{"statusCode": ...}` の封筒を返すと
ステートマシンの次の状態がそれを入力として受け取ってしまう。素の dict を返す。

ここで取得した情報から**次の変換の設定まで決めて渡す**。解像度も走査方式も
音声トラックの構成も制作会社によって変わるため、固定値を IaC に書くと
素材が変わるたびに CDK を触ることになる。

入力  {"asset_id": ..., "s3_key": ...}
出力  上記 + メタデータ + 変換設定（proxy_height / deinterlace_control / audio_tracks）
"""

import logging
from typing import Any

from common import clock, dynamo, ffprobe, s3, timecode
from common.config import Config
from common.http import ApiError
from common.models import AssetStatus, asset_meta_sk, asset_pk

_CONFIG = Config.from_env()
_LOGGER = logging.getLogger(__name__)
_LOGGER.setLevel(logging.INFO)

#: 搬入を受け付けるコンテナ（設計書 §2.4）。
#: ffprobe の format_name は複数の別名をカンマで並べて返す。
#: MOV と MP4 は同じデマルチプレクサのため "mov,mp4,m4a,3gp,3g2,mj2" となり、
#: この 2 つは区別できない。どちらも受け入れるため問題にならない。
_SUPPORTED_FORMATS = {
    "mxf": "MXF",
    "mov": "QuickTime (MOV)",
    "mp4": "MP4",
}

#: ffprobe の field_order。progressive 以外はインターレース扱いにする。
_PROGRESSIVE = "progressive"

#: 署名付き URL の寿命。ffprobe が読み終わるまで持てばよい。
_URL_EXPIRY_SECONDS = 15 * 60


class PreprocessError(Exception):
    """前処理を続行できない状態。ステートマシンの Catch で拾われる。"""


def _video_stream(streams: list[dict[str, Any]]) -> dict[str, Any]:
    for s in streams:
        if s.get("codec_type") == "video":
            return s
    raise PreprocessError("映像トラックが見つかりません。音声だけのファイルではありませんか")


def _container_format(format_name: str) -> str:
    """ffprobe の format_name を、当システムが扱う名前に寄せる。"""
    names = {n.strip().lower() for n in format_name.split(",")}
    for key in _SUPPORTED_FORMATS:
        if key in names:
            return key
    supported = " / ".join(_SUPPORTED_FORMATS.values())
    raise PreprocessError(
        f"対応していないコンテナ形式です（{format_name or '判別不能'}）。"
        f"{supported} のいずれかで搬入してください"
    )


def _fraction(text: str) -> tuple[int, int]:
    """`30000/1001` のような分数を (分子, 分母) にする。"""
    numerator, _, denominator = str(text).partition("/")
    try:
        return int(numerator), int(denominator or 1)
    except ValueError:
        return 0, 0


def _embedded_timecode(probe_result: dict[str, Any]) -> str | None:
    """埋め込みタイムコードを探す。

    MXF はコンテナのタグに入る。MOV は tmcd トラックのタグに入るため、
    format と streams の両方を見る（設計書 §3.1.1）。
    """
    tags = (probe_result.get("format") or {}).get("tags") or {}
    if tags.get("timecode"):
        return str(tags["timecode"])
    for stream in probe_result.get("streams") or []:
        value = (stream.get("tags") or {}).get("timecode")
        if value:
            return str(value)
    return None


def build_metadata(probe_result: dict[str, Any]) -> dict[str, Any]:
    """ffprobe の出力を Asset の属性へ変換する。

    **subprocess も boto3 も呼ばない純粋関数**。実ファイルを用意せずに
    単体テストできるよう、ハンドラから切り離してある。
    """
    fmt = probe_result.get("format") or {}
    streams = probe_result.get("streams") or []

    container_format = _container_format(str(fmt.get("format_name", "")))
    video = _video_stream(streams)

    fps_num, fps_den = _fraction(video.get("r_frame_rate", ""))
    if fps_num <= 0 or fps_den <= 0:
        raise PreprocessError("フレームレートを取得できませんでした")

    warnings: list[str] = []

    # 動画長。取れなかったときに 0 で先へ進めない。
    # 尺 0 の素材が誰にも気づかれないまま次の工程へ流れる方が害が大きい。
    duration_seconds = video.get("duration") or fmt.get("duration")
    if not duration_seconds:
        raise PreprocessError("動画の長さを取得できませんでした")
    duration_frames = timecode.seconds_to_frames(float(duration_seconds), fps_num, fps_den)

    width = int(video.get("width") or 0)
    height = int(video.get("height") or 0)
    if width <= 0 or height <= 0:
        raise PreprocessError("解像度を取得できませんでした")

    # 走査方式。放送用原盤はインターレースが一般的だが制作会社によって異なる。
    # ffprobe は tt / bb / tb / bt（フィールドの順序）または progressive を返す。
    field_order = str(video.get("field_order", "")).lower()
    if not field_order or field_order == "unknown":
        warnings.append("走査方式を判別できませんでした")
        scan_type = "UNKNOWN"
    else:
        scan_type = "PROGRESSIVE" if field_order == _PROGRESSIVE else "INTERLACED"

    # 開始タイムコードと DF/NDF（設計書 §3.1.1 / §3.1.2）。
    # 区切り文字がそのまま DF かどうかを示す。`;` なら DF、`:` なら NDF。
    start_timecode = _embedded_timecode(probe_result)
    drop_frame = False
    start_tc_frame = 0
    if not start_timecode:
        # 埋め込みタイムコードが無いファイルには取り違える対象が無いため、
        # NDF の 0 起点として扱うのが安全側になる。
        warnings.append("開始タイムコードが埋め込まれていないため 00:00:00:00 として扱いました")
    else:
        try:
            start_tc_frame = timecode.timecode_to_frames(start_timecode, fps_num, fps_den)
            drop_frame = ";" in start_timecode
        except ApiError as exc:
            # ここで前処理全体を止めない。start_tc_frame が要るのは
            # 原盤タイムコード基準の書き出しだけ（§3.1.2）であり、
            # プロキシと字幕制作は 0 起点のまま進められる。
            warnings.append(f"開始タイムコード「{start_timecode}」を解釈できませんでした")
            _LOGGER.warning("開始タイムコードの解釈に失敗: %s", exc.message)

    audio_track_count = sum(1 for s in streams if s.get("codec_type") == "audio")
    if audio_track_count == 0:
        warnings.append("音声トラックがありません。自動文字起こしは行えません")

    metadata: dict[str, Any] = {
        "fps_num": fps_num,
        "fps_den": fps_den,
        "drop_frame": drop_frame,
        "start_tc_frame": start_tc_frame,
        "duration_frames": duration_frames,
        "width": width,
        "height": height,
        "scan_type": scan_type,
        "container_format": container_format,
        "video_codec": str(video.get("codec_name", "")),
        "audio_track_count": audio_track_count,
    }
    if warnings:
        metadata["probe_warning"] = " / ".join(warnings)
    return metadata


def select_audio_tracks(levels: list[float]) -> tuple[list[int], str | None]:
    """使用する音声トラックを決める。戻り値は (1始まりの番号, 警告)。

    **どのトラックにセリフが入っているかは制作会社によって変わる。**
    ファイルにもラベルが無い（実素材で確認済み）ため、音が入っているかどうかで
    判断する。放送用原盤では未使用のトラックが完全な無音になっているため、
    これで実用的に絞り込める。

    先頭の「音があるトラック」と、それに続く 1 本を選ぶ。ステレオの完パケが
    2 本並んでいる構成を想定している。MediaConvert に 2 本渡すと
    ダウンミックスされる（実測で確認済み）。

    **これで全ての構成を当てられるわけではない。** ch1/2 が M&E（音楽・効果
    のみでセリフなし）で ch3/4 が完パケ、という原盤なら外す。測定値を Asset に
    保存して画面に出し、後から選び直せるようにする（別ステップ）。
    """
    active = [i for i, db in enumerate(levels) if db > ffprobe.SILENCE_THRESHOLD_DBFS]
    if not active:
        # 全部無音。処理は止めないが、文字起こしは空になる可能性が高い。
        return ([1] if levels else []), "すべての音声トラックが無音です"

    first = active[0]
    tracks = [first + 1]
    if first + 1 in active:
        tracks.append(first + 2)

    warning = None
    if first > 0:
        warning = (
            f"先頭の音声トラックが無音のため ch{tracks[0]} 以降を使用します。"
            "セリフが入っているか確認してください"
        )
    return tracks, warning


def build_proxy_settings(metadata: dict[str, Any], max_height: int) -> dict[str, Any]:
    """素材のメタデータから、プロキシ生成の設定を組み立てる（設計書 §6.5）。

    **変換の判断はここに集約する。** MediaConvert のジョブ定義（CDK 側）には
    出力の器（コンテナ・コーデック）だけを置き、素材ごとに変わる値はここで決めて
    ステートマシン経由で渡す。

    `build_metadata` と同じく **subprocess も boto3 も呼ばない純粋関数**。
    """
    source_height = int(metadata["height"])

    # 元素材より大きくしない。SD 素材を引き伸ばしても情報は増えず、
    # ファイルだけ重くなってエディタの読み込みが遅くなる。
    height = min(source_height, max_height)
    # H.264 は縦横が偶数である必要がある。奇数なら1つ下げる。
    height -= height % 2

    # インターレース素材をそのまま H.264 にすると、動きのある場面で
    # 櫛状のノイズ（コーミング）が出てスポッティングの精度が落ちる。
    #
    #   FORCE_ALL_FRAMES : 全フレームを変換する。素材がインターレースと分かっている場合
    #   NORMAL           : progressive とタグ付けされたフレームは変換しない
    #
    # 判別できなかった場合も NORMAL にしておけば、タグがインターレースの
    # フレームだけが変換される。何もしないより安全側に倒れる。
    interlaced = metadata.get("scan_type") == "INTERLACED"

    return {
        "proxy_height": height,
        "deinterlace_control": "FORCE_ALL_FRAMES" if interlaced else "NORMAL",
    }


def handler(event: dict[str, Any], context: Any) -> dict[str, Any]:  # noqa: ARG001
    asset_id = str(event["asset_id"])
    s3_key = str(event["s3_key"])

    dynamo.update_item(
        _CONFIG.table_name,
        asset_pk(asset_id),
        asset_meta_sk(),
        {"status": AssetStatus.PROCESSING.value, "preprocess_started_at": clock.iso(clock.now())},
    )

    # ffmpeg は s3:// を扱えないため署名付き URL を渡す。
    # HTTP の Range リクエストで必要な部分だけを読む（全体の数%）。
    url = s3.presign_get_url(_CONFIG.masters_bucket, s3_key, _URL_EXPIRY_SECONDS)

    try:
        metadata = build_metadata(ffprobe.probe(url))

        # どのトラックにセリフがあるかは素材ごとに違う。音量から判定する。
        levels = ffprobe.audio_levels(url, int(metadata["audio_track_count"]))
        tracks, track_warning = select_audio_tracks(levels)
        # DynamoDB は float を受け付けないため整数にする。
        # 用途は「どのトラックに音が入っているか」を人が見ることなので、
        # dBFS の小数点以下は要らない。無音（-inf）は None にする。
        metadata["audio_levels_dbfs"] = [
            int(round(db)) if db > -900 else None for db in levels
        ]
        metadata["audio_tracks"] = tracks
        if track_warning:
            existing = metadata.get("probe_warning")
            metadata["probe_warning"] = (
                f"{existing} / {track_warning}" if existing else track_warning
            )
    except (PreprocessError, ffprobe.FfprobeError) as exc:
        # 理由を知っているのはここだけ。失敗理由の記録を fail.py に任せず、
        # 利用者に見せる日本語をこの場で書く（fail.py は補えない）。
        dynamo.update_item(
            _CONFIG.table_name,
            asset_pk(asset_id),
            asset_meta_sk(),
            {"failure_code": "UNSUPPORTED_SOURCE", "failure_reason": str(exc)},
        )
        raise

    dynamo.update_item(_CONFIG.table_name, asset_pk(asset_id), asset_meta_sk(), metadata)

    # 素材の性質から変換設定を決めて次の状態へ渡す。
    # これは素材の属性ではなくジョブの引数なので、DynamoDB には保存しない。
    proxy = build_proxy_settings(metadata, _CONFIG.proxy_max_height)

    _LOGGER.info("probe 完了 asset_id=%s メタデータ=%s プロキシ設定=%s", asset_id, metadata, proxy)
    return {
        "asset_id": asset_id,
        "s3_key": s3_key,
        **metadata,
        **proxy,
        "audio_tracks": metadata["audio_tracks"],
    }
