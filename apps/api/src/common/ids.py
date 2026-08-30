"""識別子とトークンの生成。

トークンは推測不能でなければならない（設計書 §6.2）。
外部クライアントにとってこれが唯一の資格情報であり、
推測されるとアップロード権限を奪われる。
"""

import secrets
import uuid


def new_asset_id() -> str:
    return f"asset_{uuid.uuid4().hex}"


def new_job_id() -> str:
    return f"job_{uuid.uuid4().hex}"


def new_token() -> str:
    """搬入／納品トークン。

    secrets は暗号学的に安全な乱数を使う。random モジュールは使わないこと。
    token_urlsafe(32) は 32 バイトの乱数を URL 安全な文字列にしたもので、
    設計書 §6.2 の「UUIDv4 または 32バイト乱数」を満たす。
    """
    return secrets.token_urlsafe(32)
