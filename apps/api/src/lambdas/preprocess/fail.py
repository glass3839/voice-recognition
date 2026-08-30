"""前処理の失敗を記録する（設計書 §4.2）。

ステートマシンの全状態から Catch で流れてくる。Step Functions が直接呼ぶため
`@handle_api_errors` も `ok()` も使わない。

**非対応の素材を数十GB上げ切ってから落ちるのが最も痛い経路**なので、
利用者が何をすればよいか分かる日本語を必ず残す。

失敗理由には2つの出所がある。

  1. probe.py が自分で書いたもの（対応外の形式など）— 具体的な文言がある
  2. それ以外（Lambda のタイムアウト、MediaConvert のジョブ失敗など）
     — ここで汎用の文言を補う

1 を上書きしないよう、既に `failure_reason` があればそのまま残す。
"""

import json
import logging
from typing import Any

from common import clock, dynamo
from common.config import Config
from common.models import AssetStatus, asset_meta_sk, asset_pk

_CONFIG = Config.from_env()
_LOGGER = logging.getLogger(__name__)
_LOGGER.setLevel(logging.INFO)

#: 生の失敗内容は英語のスタックトレースを含みうる。画面には出さず、
#: 調査用に切り詰めて保存する。DynamoDB の項目サイズを圧迫させない。
_MAX_DETAIL_LENGTH = 1000


def _detail(error: dict[str, Any]) -> str:
    """Step Functions の Catch が渡す {Error, Cause} を1行にまとめる。

    Lambda が例外で終わると Cause は errorType / errorMessage / trace を持つ
    JSON 文字列になる。読めれば errorMessage だけを使い、読めなければ生のまま残す。
    """
    name = str(error.get("Error", "")).strip()
    cause = str(error.get("Cause", "")).strip()
    try:
        parsed = json.loads(cause)
    except (ValueError, TypeError):
        pass
    else:
        if isinstance(parsed, dict):
            cause = str(parsed.get("errorMessage") or cause)
    return f"{name}: {cause}"[:_MAX_DETAIL_LENGTH]


def handler(event: dict[str, Any], context: Any) -> dict[str, Any]:  # noqa: ARG001
    asset_id = str(event["asset_id"])
    detail = _detail(event.get("error") or {})

    attributes: dict[str, Any] = {
        "status": AssetStatus.FAILED.value,
        "failure_detail": detail,
        "failed_at": clock.iso(clock.now()),
    }

    # probe.py が具体的な理由を既に書いていれば、それを尊重する。
    current = dynamo.get_item(_CONFIG.table_name, asset_pk(asset_id), asset_meta_sk()) or {}
    if not current.get("failure_reason"):
        attributes["failure_code"] = "PREPROCESS_FAILED"
        attributes["failure_reason"] = (
            "前処理に失敗しました。素材が壊れていないかご確認のうえ、"
            "担当者にお問い合わせください"
        )

    dynamo.update_item(_CONFIG.table_name, asset_pk(asset_id), asset_meta_sk(), attributes)

    _LOGGER.error("前処理が失敗 asset_id=%s detail=%s", asset_id, detail)
    return {"asset_id": asset_id, **attributes}
