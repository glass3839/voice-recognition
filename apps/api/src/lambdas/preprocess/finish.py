"""前処理 ③ 完了を記録する（設計書 §4.1 / §4.2）。

Step Functions が直接呼ぶ。`@handle_api_errors` も `ok()` も使わない。

ここで `PROCESSING` → `PENDING_FFOA` へ遷移する。**`READY` にはしない。**
本編開始位置（FFOA）は人が確認して確定させる工程であり（§3.1.2）、
自動処理の完了とは別物。ここを飛ばすと 3.6 秒ズレの温床になる。
"""

import logging
from typing import Any

from common import clock, dynamo, filenames
from common.config import Config
from common.models import AssetStatus, asset_meta_sk, asset_pk

_CONFIG = Config.from_env()
_LOGGER = logging.getLogger(__name__)
_LOGGER.setLevel(logging.INFO)


def handler(event: dict[str, Any], context: Any) -> dict[str, Any]:  # noqa: ARG001
    asset_id = str(event["asset_id"])

    # 生成物のキーは MediaConvert の出力先と同じ規約で組み立てる。
    # ジョブ設定側（infra/cdk/lib/preprocess-stack.ts）と対で変更すること。
    attributes = {
        "status": AssetStatus.PENDING_FFOA.value,
        "proxy_key": filenames.proxy_key(asset_id),
        "audio_key": filenames.audio_key(asset_id),
        "preprocess_finished_at": clock.iso(clock.now()),
    }
    dynamo.update_item(_CONFIG.table_name, asset_pk(asset_id), asset_meta_sk(), attributes)

    _LOGGER.info("前処理完了 asset_id=%s", asset_id)
    return {"asset_id": asset_id, **attributes}
