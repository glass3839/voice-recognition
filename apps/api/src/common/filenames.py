"""ファイル名の扱い（設計書 §5.5）。

**S3 のキーに元のファイル名を使わない。** 搬入ファイル名は日本語を含みうるため、
キーは `assets/<asset_id>/master.<拡張子>` の形で半角英数のみで組み立てる。
元のファイル名は Asset の original_filename に**加工せず**保存し、
画面表示と納品時のファイル名にはそちらを使う。
"""

import re

from .http import ApiError

#: 拡張子として受け付ける文字。想定外の文字が入ったキーは
#: 署名付き URL・CORS・ログ・CLI のそれぞれで扱いが問題になるため弾く。
_EXTENSION_PATTERN = re.compile(r"^[A-Za-z0-9]{1,16}$")

#: 極端に長い名前は DynamoDB の項目サイズと画面表示の双方で扱いづらい
_MAX_FILENAME_LENGTH = 255

#: 搬入を受け付けるコンテナ（設計書 §2.4）。
#: MediaConvert が入力として対応し、かつ実際に届く形式に限る。
#: **アップロード開始の時点で弾く。** 数十GBを上げ切ってから前処理で
#: 「非対応でした」となるのが最も痛いため、入口で止める。
_ALLOWED_SOURCE_EXTENSIONS = frozenset({"mxf", "mov", "mp4"})


def normalized_extension(filename: str) -> str:
    """元のファイル名から拡張子を取り出し、小文字の半角英数字で返す。

    拡張子が無い、または半角英数字以外を含む場合は 400 を返す。
    推測して補うと、後段の MediaConvert が想定外の入力を掴むため。
    """
    _, dot, extension = filename.rpartition(".")
    if not dot or not extension:
        raise ApiError(400, "INVALID_FILENAME", "ファイル名に拡張子がありません")
    if not _EXTENSION_PATTERN.match(extension):
        raise ApiError(
            400,
            "INVALID_FILENAME",
            f"拡張子は半角英数字のみ使用できます（受け取った拡張子: {extension}）",
        )
    return extension.lower()


def validate_original_filename(filename: str) -> str:
    """搬入されたファイル名を検証して返す。値そのものは加工しない。

    日本語を含んでよい。ただしパス区切りや制御文字は、
    表示やログで問題を起こすため拒否する。
    """
    name = filename.strip()
    if not name:
        raise ApiError(400, "INVALID_FILENAME", "filename は必須です")
    if len(name) > _MAX_FILENAME_LENGTH:
        raise ApiError(
            400,
            "INVALID_FILENAME",
            f"ファイル名は {_MAX_FILENAME_LENGTH} 文字以内にしてください",
        )
    if "/" in name or "\\" in name:
        raise ApiError(400, "INVALID_FILENAME", "ファイル名にパス区切りは使用できません")
    if any(ord(c) < 0x20 or ord(c) == 0x7F for c in name):
        raise ApiError(400, "INVALID_FILENAME", "ファイル名に制御文字は使用できません")
    return name


def validate_source_extension(filename: str) -> str:
    """搬入される映像の拡張子が対応形式か検証して返す。

    許可リストは `normalized_extension` には入れない。あちらは
    プロキシや音声など**こちらが生成するファイル**のキー組み立てにも使う汎用関数で、
    そこに搬入形式の制約を混ぜると意味が二重になる。
    """
    extension = normalized_extension(filename)
    if extension not in _ALLOWED_SOURCE_EXTENSIONS:
        allowed = " / ".join(sorted(_ALLOWED_SOURCE_EXTENSIONS))
        raise ApiError(
            400,
            "UNSUPPORTED_FORMAT",
            f"対応していない形式です（.{extension}）。{allowed} のいずれかで搬入してください",
        )
    return extension


def master_key(asset_id: str, original_filename: str) -> str:
    """原盤の S3 キーを組み立てる（設計書 §5.5）。

    元のファイル名は使わず、asset_id と正規化した拡張子だけで作る。
    """
    return f"assets/{asset_id}/master.{normalized_extension(original_filename)}"


def proxy_key(asset_id: str) -> str:
    """編集用プロキシ動画の S3 キー（work バケット、設計書 §3.2 / §5.5）。"""
    return f"assets/{asset_id}/proxy.mp4"


def audio_key(asset_id: str) -> str:
    """自動文字起こし用に抽出した音声の S3 キー（work バケット）。

    WhisperX の入力に合わせてモノラル 16kHz の WAV で出す。
    波形データ（peaks.json）の生成元にもなる。
    """
    return f"assets/{asset_id}/audio.wav"
