"""前処理ワークフローの単体テスト（設計書 §3.1.1 / §4.1 / §4.2 / §6.5）。

ffprobe の出力は実際の放送用原盤（1920x1080i 29.97 / 音声8トラック /
開始TC 00:59:50;00 の DF）に対して得られた形をもとに組み立てている。
"""

import json
import struct
import wave
from io import BytesIO

import pytest
from conftest import event_with_token

from common.models import AssetStatus, asset_meta_sk, asset_pk

# --- ffprobe の出力を組み立てる ---


def ffprobe_result(
    *,
    format_name: str = "mxf",
    codec: str = "mpeg2video",
    fps: str = "30000/1001",
    timecode: str | None = "00:59:50;00",
    duration: str | None = "18.018000",
    width: int = 1920,
    height: int = 1080,
    field_order: str | None = "tt",
    audio_tracks: int = 8,
    with_video: bool = True,
) -> dict:
    streams: list[dict] = []
    if with_video:
        video: dict = {
            "codec_type": "video",
            "codec_name": codec,
            "r_frame_rate": fps,
            "width": width,
            "height": height,
        }
        if duration is not None:
            video["duration"] = duration
        if field_order is not None:
            video["field_order"] = field_order
        streams.append(video)
    for _ in range(audio_tracks):
        streams.append({"codec_type": "audio", "codec_name": "pcm_s24le", "channels": 1})

    fmt: dict = {"format_name": format_name}
    if duration is not None:
        fmt["duration"] = duration
    if timecode is not None:
        fmt["tags"] = {"timecode": timecode}
    return {"streams": streams, "format": fmt}


# --- build_metadata ---


def test_実MXFの構成からすべての項目を取れる():
    from lambdas.preprocess.probe import build_metadata

    meta = build_metadata(ffprobe_result())

    assert meta["container_format"] == "mxf"
    assert meta["fps_num"] == 30000
    assert meta["fps_den"] == 1001
    # ffprobe は MXF でも DF をセミコロンで返す（Probe API との決定的な違い）
    assert meta["drop_frame"] is True
    assert meta["start_tc_frame"] == 107_592
    assert meta["duration_frames"] == 540
    assert meta["width"] == 1920
    assert meta["height"] == 1080
    assert meta["scan_type"] == "INTERLACED"
    assert meta["audio_track_count"] == 8
    assert "probe_warning" not in meta


def test_MXFのドロップフレームを表記から判定できる():
    """MediaConvert Probe では取れなかった項目（§3.1.1）。"""
    from lambdas.preprocess.probe import build_metadata

    df = build_metadata(ffprobe_result(timecode="00:59:50;00"))
    ndf = build_metadata(ffprobe_result(timecode="00:59:46:12"))

    assert df["drop_frame"] is True
    assert ndf["drop_frame"] is False
    # どちらも同じフレームを指す。誤るのは表記だけ
    assert df["start_tc_frame"] == ndf["start_tc_frame"] == 107_592


def test_MOVとMP4は同じformat_nameで返る():
    # ffprobe は同じデマルチプレクサを使う形式を並べて返す。
    # MOV と MP4 は区別できないが、どちらも受け入れるので問題にならない。
    from lambdas.preprocess.probe import build_metadata

    meta = build_metadata(
        ffprobe_result(
            format_name="mov,mp4,m4a,3gp,3g2,mj2", codec="h264", field_order="progressive"
        )
    )
    assert meta["container_format"] in ("mov", "mp4")
    assert meta["scan_type"] == "PROGRESSIVE"


@pytest.mark.parametrize("format_name", ["matroska,webm", "avi", "mpegts", ""])
def test_対応外のコンテナは前処理を止める(format_name):
    from lambdas.preprocess.probe import PreprocessError, build_metadata

    with pytest.raises(PreprocessError) as exc:
        build_metadata(ffprobe_result(format_name=format_name))
    assert "MXF" in str(exc.value)


def test_映像トラックが無ければ止める():
    from lambdas.preprocess.probe import PreprocessError, build_metadata

    with pytest.raises(PreprocessError) as exc:
        build_metadata(ffprobe_result(with_video=False))
    assert "映像トラック" in str(exc.value)


def test_動画長が取れなければ0で進めずに止める():
    from lambdas.preprocess.probe import PreprocessError, build_metadata

    with pytest.raises(PreprocessError) as exc:
        build_metadata(ffprobe_result(duration=None))
    assert "長さ" in str(exc.value)


def test_解像度が取れなければ止める():
    from lambdas.preprocess.probe import PreprocessError, build_metadata

    with pytest.raises(PreprocessError) as exc:
        build_metadata(ffprobe_result(width=0))
    assert "解像度" in str(exc.value)


def test_フレームレートが取れなければ止める():
    from lambdas.preprocess.probe import PreprocessError, build_metadata

    with pytest.raises(PreprocessError):
        build_metadata(ffprobe_result(fps="0/0"))


# --- 開始タイムコードが無い／読めない場合は止めずに警告する ---


def test_開始タイムコードが無い場合は0起点として続行する():
    from lambdas.preprocess.probe import build_metadata

    meta = build_metadata(ffprobe_result(timecode=None))
    assert meta["start_tc_frame"] == 0
    assert meta["drop_frame"] is False
    assert "開始タイムコード" in meta["probe_warning"]


def test_解釈できない開始タイムコードでも前処理は続ける():
    # start_tc_frame が要るのは原盤タイムコード基準の書き出しだけ（§3.1.2）。
    # ここで止めるとプロキシも作られず、字幕制作に着手できなくなる。
    from lambdas.preprocess.probe import build_metadata

    meta = build_metadata(ffprobe_result(timecode="99:99:99:99"))
    assert meta["start_tc_frame"] == 0
    assert "probe_warning" in meta


def test_MOVのタイムコードはストリームのタグから拾う():
    # MOV は tmcd トラックのタグに入る（設計書 §3.1.1）
    from lambdas.preprocess.probe import build_metadata

    result = ffprobe_result(format_name="mov,mp4", timecode=None)
    result["streams"].append({"codec_type": "data", "tags": {"timecode": "01:00:00;00"}})
    meta = build_metadata(result)
    assert meta["start_tc_frame"] == 107_892
    assert meta["drop_frame"] is True


@pytest.mark.parametrize(
    ("field_order", "expected"),
    [("tt", "INTERLACED"), ("bb", "INTERLACED"), ("progressive", "PROGRESSIVE")],
)
def test_走査方式を判定する(field_order, expected):
    from lambdas.preprocess.probe import build_metadata

    assert build_metadata(ffprobe_result(field_order=field_order))["scan_type"] == expected


@pytest.mark.parametrize("field_order", [None, "unknown"])
def test_走査方式が不明なら警告する(field_order):
    from lambdas.preprocess.probe import build_metadata

    meta = build_metadata(ffprobe_result(field_order=field_order))
    assert meta["scan_type"] == "UNKNOWN"
    assert "走査方式" in meta["probe_warning"]


def test_音声トラックが無ければ警告する():
    from lambdas.preprocess.probe import build_metadata

    meta = build_metadata(ffprobe_result(audio_tracks=0))
    assert meta["audio_track_count"] == 0
    assert "音声トラック" in meta["probe_warning"]


# --- 音声トラックの選択（制作会社によって構成が変わる）---


def test_実素材の構成では先頭のステレオ対を選ぶ():
    """実 MXF は ch1/ch2 に完パケ、ch3〜ch8 が完全な無音だった。"""
    from lambdas.preprocess.probe import select_audio_tracks

    levels = [-26.0, -26.0] + [float("-inf")] * 6
    tracks, warning = select_audio_tracks(levels)
    assert tracks == [1, 2]
    assert warning is None


def test_先頭が無音なら次のペアを選び警告する():
    # ch1/ch2 が未使用で ch3/ch4 に入っている構成
    from lambdas.preprocess.probe import select_audio_tracks

    levels = [float("-inf"), float("-inf"), -20.0, -20.0]
    tracks, warning = select_audio_tracks(levels)
    assert tracks == [3, 4]
    assert warning is not None and "確認してください" in warning


def test_モノラル1本だけならそれを使う():
    from lambdas.preprocess.probe import select_audio_tracks

    tracks, warning = select_audio_tracks([-18.0])
    assert tracks == [1]
    assert warning is None


def test_2本目が無音なら1本だけ使う():
    from lambdas.preprocess.probe import select_audio_tracks

    tracks, _ = select_audio_tracks([-18.0, float("-inf"), -18.0])
    assert tracks == [1]


def test_全部無音なら警告して止めない():
    # 文字起こしは空になるが、プロキシは作れるので前処理は通す
    from lambdas.preprocess.probe import select_audio_tracks

    tracks, warning = select_audio_tracks([float("-inf")] * 8)
    assert tracks == [1]
    assert warning is not None and "無音" in warning


# --- 多チャンネル WAV から各チャンネルの音量を測る ---


def make_wav(channels: list[list[int]], sample_rate: int = 8000) -> bytes:
    buf = BytesIO()
    with wave.open(buf, "wb") as w:
        w.setnchannels(len(channels))
        w.setsampwidth(2)
        w.setframerate(sample_rate)
        frames = b"".join(
            struct.pack("<" + "h" * len(channels), *[c[i] for c in channels])
            for i in range(len(channels[0]))
        )
        w.writeframes(frames)
    return buf.getvalue()


def test_チャンネルごとに音量を測れる():
    from common.ffprobe import rms_per_channel

    loud = [10000, -10000] * 100
    quiet = [10, -10] * 100
    silent = [0] * 200

    levels = rms_per_channel(make_wav([loud, quiet, silent]))
    assert len(levels) == 3
    assert levels[0] > -15
    assert -80 < levels[1] < -60
    assert levels[2] == float("-inf")


def test_無音チャンネルは判定でも無音扱いになる():
    from common.ffprobe import SILENCE_THRESHOLD_DBFS, rms_per_channel
    from lambdas.preprocess.probe import select_audio_tracks

    levels = rms_per_channel(make_wav([[8000, -8000] * 100, [0] * 200]))
    assert levels[1] < SILENCE_THRESHOLD_DBFS
    assert select_audio_tracks(levels)[0] == [1]


# --- プロキシ設定を素材ごとに決める（設計書 §6.5）---


@pytest.mark.parametrize(
    ("source_height", "max_height", "expected"),
    [
        (1080, 540, 540),  # HD 原盤 → 540 に縮小
        (2160, 540, 540),  # 4K 原盤 → 540 に縮小
        (486, 540, 486),  # SD(NTSC) 原盤 → 引き伸ばさない
        (360, 540, 360),
        (540, 540, 540),
        (487, 540, 486),  # 奇数 → H.264 のために偶数へ落とす
    ],
)
def test_プロキシの高さは元素材を超えない(source_height, max_height, expected):
    from lambdas.preprocess.probe import build_proxy_settings

    settings = build_proxy_settings({"height": source_height}, max_height)
    assert settings["proxy_height"] == expected
    assert settings["proxy_height"] % 2 == 0


@pytest.mark.parametrize(
    ("scan_type", "expected"),
    [
        ("INTERLACED", "FORCE_ALL_FRAMES"),
        ("PROGRESSIVE", "NORMAL"),
        ("UNKNOWN", "NORMAL"),  # 判別できなくても安全側に倒れる
    ],
)
def test_デインターレースは走査方式で決める(scan_type, expected):
    from lambdas.preprocess.probe import build_proxy_settings

    settings = build_proxy_settings({"height": 1080, "scan_type": scan_type}, 540)
    assert settings["deinterlace_control"] == expected


def test_実MXFから変換設定まで一貫して決まる():
    from lambdas.preprocess.probe import build_metadata, build_proxy_settings

    meta = build_metadata(ffprobe_result())
    assert build_proxy_settings(meta, 540) == {
        "proxy_height": 540,
        "deinterlace_control": "FORCE_ALL_FRAMES",
    }


# --- ハンドラ（DynamoDB への書き込み）---


def _seed_asset(table, asset_id: str = "asset_1", status: str = "INGESTED") -> None:
    table.put_item(
        Item={
            "pk": asset_pk(asset_id),
            "sk": asset_meta_sk(),
            "asset_id": asset_id,
            "client_name": "A社",
            "status": status,
        }
    )


def _asset(table, asset_id: str = "asset_1") -> dict:
    return table.get_item(Key={"pk": asset_pk(asset_id), "sk": asset_meta_sk()})["Item"]


@pytest.fixture
def fake_ffprobe(monkeypatch):
    """ffprobe / ffmpeg の呼び出しを差し替える。"""
    from common import ffprobe as mod

    state = {
        "result": ffprobe_result(),
        "levels": [-26.0, -26.0] + [float("-inf")] * 6,
    }
    monkeypatch.setattr(mod, "probe", lambda url: state["result"])
    monkeypatch.setattr(mod, "audio_levels", lambda url, count, **kw: state["levels"])
    return state


def test_probeはPROCESSINGにしてからメタデータを書く(aws_stack, fake_ffprobe):
    from lambdas.preprocess import probe as probe_module

    _seed_asset(aws_stack["table"])
    result = probe_module.handler(
        {"asset_id": "asset_1", "s3_key": "assets/asset_1/master.mxf"}, None
    )

    item = _asset(aws_stack["table"])
    assert item["status"] == AssetStatus.PROCESSING.value
    assert int(item["fps_num"]) == 30000
    assert item["drop_frame"] is True
    assert int(item["start_tc_frame"]) == 107_592
    assert [int(t) for t in item["audio_tracks"]] == [1, 2]
    assert "preprocess_started_at" in item

    # 次の状態が使う値を返す
    assert result["proxy_height"] == 540
    assert result["deinterlace_control"] == "FORCE_ALL_FRAMES"
    assert result["audio_tracks"] == [1, 2]


def test_probeの戻り値はステータスコードの封筒を持たない(aws_stack, fake_ffprobe):
    # Step Functions が直接呼ぶため、API Gateway 形式で返すと
    # 次の状態が {"statusCode": ...} を入力として受け取ってしまう
    from lambdas.preprocess import probe as probe_module

    _seed_asset(aws_stack["table"])
    result = probe_module.handler({"asset_id": "asset_1", "s3_key": "k"}, None)
    assert "statusCode" not in result
    assert "body" not in result


def test_対応外の素材は失敗理由を日本語で残す(aws_stack, fake_ffprobe):
    from lambdas.preprocess import probe as probe_module

    _seed_asset(aws_stack["table"])
    fake_ffprobe["result"] = ffprobe_result(format_name="avi")

    with pytest.raises(probe_module.PreprocessError):
        probe_module.handler({"asset_id": "asset_1", "s3_key": "k"}, None)

    item = _asset(aws_stack["table"])
    assert item["failure_code"] == "UNSUPPORTED_SOURCE"
    assert "MXF" in item["failure_reason"]


def test_ffprobeが失敗しても理由を残す(aws_stack, fake_ffprobe, monkeypatch):
    from common import ffprobe as mod
    from lambdas.preprocess import probe as probe_module

    _seed_asset(aws_stack["table"])

    def boom(url):
        raise mod.FfprobeError("ffprobe が失敗しました: Invalid data found")

    monkeypatch.setattr(mod, "probe", boom)
    with pytest.raises(mod.FfprobeError):
        probe_module.handler({"asset_id": "asset_1", "s3_key": "k"}, None)

    assert _asset(aws_stack["table"])["failure_code"] == "UNSUPPORTED_SOURCE"


# --- finish ---


def test_finishはREADYではなくPENDING_FFOAにする(dynamodb_table):
    # 本編開始位置は人が確認して確定させる工程（§3.1.2）。
    # ここで READY にすると FFOA 未設定のまま制作に進んでしまう。
    from lambdas.preprocess.finish import handler

    _seed_asset(dynamodb_table, status="PROCESSING")
    handler({"asset_id": "asset_1"}, None)

    item = _asset(dynamodb_table)
    assert item["status"] == AssetStatus.PENDING_FFOA.value
    assert item["proxy_key"] == "assets/asset_1/proxy.mp4"
    assert item["audio_key"] == "assets/asset_1/audio.wav"


# --- fail ---


def test_failは汎用の理由を補う(dynamodb_table):
    from lambdas.preprocess.fail import handler

    _seed_asset(dynamodb_table, status="PROCESSING")
    handler(
        {
            "asset_id": "asset_1",
            "error": {
                "Error": "States.TaskFailed",
                "Cause": json.dumps({"errorMessage": "job failed", "errorType": "X"}),
            },
        },
        None,
    )

    item = _asset(dynamodb_table)
    assert item["status"] == AssetStatus.FAILED.value
    assert item["failure_code"] == "PREPROCESS_FAILED"
    assert "前処理に失敗" in item["failure_reason"]
    assert "job failed" in item["failure_detail"]
    assert "failed_at" in item


def test_failは既にある具体的な理由を上書きしない(dynamodb_table):
    from lambdas.preprocess.fail import handler

    _seed_asset(dynamodb_table, status="PROCESSING")
    dynamodb_table.update_item(
        Key={"pk": asset_pk("asset_1"), "sk": asset_meta_sk()},
        UpdateExpression="SET failure_reason = :r, failure_code = :c",
        ExpressionAttributeValues={
            ":r": "対応していないコンテナ形式です",
            ":c": "UNSUPPORTED_SOURCE",
        },
    )

    handler({"asset_id": "asset_1", "error": {"Error": "E", "Cause": "boom"}}, None)

    item = _asset(dynamodb_table)
    assert item["failure_reason"] == "対応していないコンテナ形式です"
    assert item["failure_code"] == "UNSUPPORTED_SOURCE"


def test_Causeが壊れていても記録できる(dynamodb_table):
    from lambdas.preprocess.fail import handler

    _seed_asset(dynamodb_table, status="PROCESSING")
    handler({"asset_id": "asset_1", "error": {"Error": "E", "Cause": "not json"}}, None)
    assert _asset(dynamodb_table)["failure_detail"] == "E: not json"


def test_失敗内容は長さを切り詰める(dynamodb_table):
    from lambdas.preprocess.fail import handler

    _seed_asset(dynamodb_table, status="PROCESSING")
    handler({"asset_id": "asset_1", "error": {"Error": "E", "Cause": "x" * 5000}}, None)
    assert len(_asset(dynamodb_table)["failure_detail"]) == 1000


# --- 起動（multipart_complete）---


def test_アップロード完了後にワークフローを起動する(aws_stack, monkeypatch):
    """DynamoDB の更新がすべて済んでから起動されること（§4.1）。"""
    from common import stepfunctions
    from lambdas.ingest.multipart_complete import handler

    table = aws_stack["table"]
    started: list[dict] = []

    def fake_start(arn, name, payload):
        # 起動時点で INGESTED になっていること。S3 イベント経由だと
        # ここが未更新のまま前処理が走り、ステータスが競合する。
        item = table.get_item(Key={"pk": asset_pk("asset_1"), "sk": asset_meta_sk()})["Item"]
        started.append({"arn": arn, "name": name, "payload": payload, "status": item["status"]})
        return "arn:execution"

    monkeypatch.setattr(stepfunctions, "start_execution", fake_start)
    _upload_and_complete(aws_stack, handler)

    assert len(started) == 1
    assert started[0]["status"] == AssetStatus.INGESTED.value
    assert started[0]["payload"] == {
        "asset_id": "asset_1",
        "s3_key": "assets/asset_1/master.mxf",
    }
    assert started[0]["name"].startswith("asset_1-")


def test_起動に失敗しても搬入は成功として返す(aws_stack, monkeypatch):
    # ファイルは既に S3 にあり、トークンも使用済み。ここで 500 を返すと
    # クライアントが数十GBの再アップロードを試みることになる。
    from common import stepfunctions
    from lambdas.ingest.multipart_complete import handler

    def boom(*args, **kwargs):
        raise RuntimeError("state machine is gone")

    monkeypatch.setattr(stepfunctions, "start_execution", boom)
    response = _upload_and_complete(aws_stack, handler)

    assert response["statusCode"] == 200
    item = aws_stack["table"].get_item(
        Key={"pk": asset_pk("asset_1"), "sk": asset_meta_sk()}
    )["Item"]
    assert item["status"] == AssetStatus.INGESTED.value


def _upload_and_complete(aws_stack, handler) -> dict:
    """原盤を1パートだけ上げて完了 API を叩く。"""
    table = aws_stack["table"]
    s3client = aws_stack["s3"]
    key = "assets/asset_1/master.mxf"

    table.put_item(
        Item={
            "pk": asset_pk("asset_1"),
            "sk": asset_meta_sk(),
            "asset_id": "asset_1",
            "client_name": "A社",
            "status": AssetStatus.UPLOADING.value,
            "s3_key": key,
        }
    )
    created = s3client.create_multipart_upload(Bucket=aws_stack["bucket"], Key=key)
    upload_id = created["UploadId"]
    part = s3client.upload_part(
        Bucket=aws_stack["bucket"], Key=key, UploadId=upload_id, PartNumber=1, Body=b"x" * 16
    )
    table.update_item(
        Key={"pk": asset_pk("asset_1"), "sk": asset_meta_sk()},
        UpdateExpression="SET upload_id = :u",
        ExpressionAttributeValues={":u": upload_id},
    )
    table.put_item(
        Item={
            "pk": "TOKEN#tok-1",
            "sk": "META",
            "kind": "INGEST",
            "asset_id": "asset_1",
            "expires_at": "2099-01-01T00:00:00Z",
        }
    )

    body = json.dumps(
        {"upload_id": upload_id, "parts": [{"part_number": 1, "etag": part["ETag"]}]}
    )
    return handler(event_with_token("tok-1", body), None)


def test_ARNが未設定なら起動をスキップする(aws_stack, monkeypatch):
    """前処理スタックを立てる前でも搬入だけは動くようにしておく。"""
    import dataclasses

    from common import stepfunctions
    from lambdas.ingest import multipart_complete

    calls: list = []
    monkeypatch.setattr(stepfunctions, "start_execution", lambda *a, **k: calls.append(a))
    # Config は frozen dataclass のため、複製してモジュール側の参照を差し替える
    monkeypatch.setattr(
        multipart_complete,
        "_CONFIG",
        dataclasses.replace(multipart_complete._CONFIG, preprocess_state_machine_arn=None),
    )

    response = _upload_and_complete(aws_stack, multipart_complete.handler)
    assert response["statusCode"] == 200
    assert calls == []
