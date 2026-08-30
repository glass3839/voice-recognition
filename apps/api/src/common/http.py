"""API Gateway (HTTP API) との入出力を扱う。

エラー応答の形は OpenAPI の Error スキーマ（code / message）に合わせる。
"""

import json
from typing import Any

_JSON_HEADERS = {"content-type": "application/json"}


class ApiError(Exception):
    """ハンドラから投げると、対応する HTTP 応答に変換される。"""

    def __init__(self, status: int, code: str, message: str) -> None:
        super().__init__(message)
        self.status = status
        self.code = code
        self.message = message


def handle_api_errors(func):
    """ハンドラを包み、ApiError を対応する HTTP 応答に変換する。

    try/except をハンドラ内に書くと、その範囲外で ApiError が投げられたときに
    500 になる。実際にその取りこぼしが起きたため、ハンドラ全体を覆う形にした。
    """

    def wrapper(event: dict[str, Any], context: Any) -> dict[str, Any]:
        try:
            return func(event, context)
        except ApiError as exc:
            return error(exc.status, exc.code, exc.message)

    wrapper.__name__ = func.__name__
    wrapper.__doc__ = func.__doc__
    return wrapper


def ok(body: Any, status: int = 200) -> dict[str, Any]:
    return {
        "statusCode": status,
        "headers": _JSON_HEADERS,
        "body": json.dumps(body, ensure_ascii=False),
    }


def error(status: int, code: str, message: str) -> dict[str, Any]:
    return ok({"code": code, "message": message}, status=status)


def parse_json_body(event: dict[str, Any]) -> dict[str, Any]:
    raw = event.get("body")
    if not raw:
        raise ApiError(400, "INVALID_BODY", "リクエストボディが空です")
    try:
        parsed = json.loads(raw)
    except json.JSONDecodeError as exc:
        raise ApiError(400, "INVALID_BODY", "リクエストボディが JSON ではありません") from exc
    if not isinstance(parsed, dict):
        raise ApiError(400, "INVALID_BODY", "リクエストボディはオブジェクトである必要があります")
    return parsed


def claims(event: dict[str, Any]) -> dict[str, Any]:
    """API Gateway が検証済みの JWT クレームを取り出す。

    ここに値があるということは、署名と有効期限の検証を
    API Gateway が済ませているということ（設計書 §7.4 の1段目）。
    """
    authorizer = event.get("requestContext", {}).get("authorizer", {})
    return authorizer.get("jwt", {}).get("claims", {})


def groups(claim_set: dict[str, Any]) -> list[str]:
    """cognito:groups を配列で返す（設計書 §7.2）。

    JSON 配列で来る場合と "[a b]" 形式の文字列で来る場合があるため両対応する。
    """
    raw = claim_set.get("cognito:groups")
    if raw is None:
        return []
    if isinstance(raw, list):
        return [str(g) for g in raw]
    return [g for g in str(raw).strip("[]").replace(",", " ").split() if g]


def require_groups(event: dict[str, Any], allowed: set[str]) -> dict[str, Any]:
    """指定グループのいずれかに所属していることを確認し、クレームを返す。

    これは設計書 §7.4 の2段目のうち「粗いロール判定」にあたる。
    担当者本人かどうかの判定（assignee_id と sub の照合）は
    対象リソースを取得しないと行えないため、各ハンドラ側で別途行う。
    """
    claim_set = claims(event)
    if not claim_set:
        # Authorizer が通っていればクレームは必ず存在する。
        # 空なら設定ミスなので、成功として扱わない。
        raise ApiError(500, "NO_CLAIMS", "JWT クレームを取得できませんでした")
    if not (set(groups(claim_set)) & allowed):
        raise ApiError(403, "FORBIDDEN", "この操作を行う権限がありません")
    return claim_set
