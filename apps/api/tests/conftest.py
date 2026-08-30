import os

import pytest

TABLE_NAME = "test-table"

# Config はモジュール読み込み時に環境変数を読むため、import より前に設定する
os.environ.setdefault("ENV_NAME", "dev")
os.environ.setdefault("TABLE_NAME", TABLE_NAME)
os.environ.setdefault("MASTERS_BUCKET", "test-masters-bucket")
os.environ.setdefault("WORK_BUCKET", "test-work-bucket")
os.environ.setdefault("INGEST_TOKEN_CLIENT_HOURS", "72")
os.environ.setdefault("INGEST_TOKEN_INTERNAL_HOURS", "24")
os.environ.setdefault("ITEM_TTL_DAYS", "7")
os.environ.setdefault("PROXY_MAX_HEIGHT", "540")
os.environ.setdefault(
    "PREPROCESS_STATE_MACHINE_ARN",
    "arn:aws:states:ap-northeast-1:123456789012:stateMachine:test-preprocess",
)
os.environ.setdefault("AWS_DEFAULT_REGION", "ap-northeast-1")
# moto を使うため、実際の認証情報を拾わないようダミーを入れる
os.environ.setdefault("AWS_ACCESS_KEY_ID", "testing")
os.environ.setdefault("AWS_SECRET_ACCESS_KEY", "testing")
os.environ.setdefault("AWS_SESSION_TOKEN", "testing")


@pytest.fixture
def dynamodb_table():
    """本番と同じキー構成のテーブルを moto 上に作る（設計書 §5.1 / §5.2）。"""
    import boto3
    from moto import mock_aws

    from common import dynamo

    with mock_aws():
        client = boto3.resource("dynamodb", region_name="ap-northeast-1")
        client.create_table(
            TableName=TABLE_NAME,
            KeySchema=[
                {"AttributeName": "pk", "KeyType": "HASH"},
                {"AttributeName": "sk", "KeyType": "RANGE"},
            ],
            AttributeDefinitions=[
                {"AttributeName": "pk", "AttributeType": "S"},
                {"AttributeName": "sk", "AttributeType": "S"},
                {"AttributeName": "gsi2pk", "AttributeType": "S"},
                {"AttributeName": "gsi2sk", "AttributeType": "S"},
            ],
            ProvisionedThroughput={"ReadCapacityUnits": 10, "WriteCapacityUnits": 10},
            GlobalSecondaryIndexes=[
                {
                    "IndexName": "GSI2",
                    "KeySchema": [
                        {"AttributeName": "gsi2pk", "KeyType": "HASH"},
                        {"AttributeName": "gsi2sk", "KeyType": "RANGE"},
                    ],
                    "Projection": {"ProjectionType": "ALL"},
                    "ProvisionedThroughput": {"ReadCapacityUnits": 5, "WriteCapacityUnits": 5},
                }
            ],
        )
        # クライアントはモジュールスコープでキャッシュされるため、
        # moto の有効範囲ごとに作り直す
        dynamo._resource.cache_clear()
        dynamo.table.cache_clear()
        yield client.Table(TABLE_NAME)
        dynamo._resource.cache_clear()
        dynamo.table.cache_clear()


MASTERS_BUCKET = "test-masters-bucket"


@pytest.fixture
def aws_stack():
    """DynamoDB と S3 の両方を moto 上に用意する。

    搬入 API は両方を触るため、テーブルとバケットを1つの moto 範囲で立てる。
    """
    import boto3
    from moto import mock_aws

    from common import dynamo, stepfunctions
    from common import s3 as s3mod

    with mock_aws():
        ddb = boto3.resource("dynamodb", region_name="ap-northeast-1")
        ddb.create_table(
            TableName=TABLE_NAME,
            KeySchema=[
                {"AttributeName": "pk", "KeyType": "HASH"},
                {"AttributeName": "sk", "KeyType": "RANGE"},
            ],
            AttributeDefinitions=[
                {"AttributeName": "pk", "AttributeType": "S"},
                {"AttributeName": "sk", "AttributeType": "S"},
                {"AttributeName": "gsi2pk", "AttributeType": "S"},
                {"AttributeName": "gsi2sk", "AttributeType": "S"},
            ],
            ProvisionedThroughput={"ReadCapacityUnits": 10, "WriteCapacityUnits": 10},
            GlobalSecondaryIndexes=[
                {
                    "IndexName": "GSI2",
                    "KeySchema": [
                        {"AttributeName": "gsi2pk", "KeyType": "HASH"},
                        {"AttributeName": "gsi2sk", "KeyType": "RANGE"},
                    ],
                    "Projection": {"ProjectionType": "ALL"},
                    "ProvisionedThroughput": {"ReadCapacityUnits": 5, "WriteCapacityUnits": 5},
                }
            ],
        )
        s3client = boto3.client("s3", region_name="ap-northeast-1")
        s3client.create_bucket(
            Bucket=MASTERS_BUCKET,
            CreateBucketConfiguration={"LocationConstraint": "ap-northeast-1"},
        )

        # @lru_cache しているクライアントはすべてここで作り直す。
        # 増やしたときにここへ足し忘れると、moto の範囲外のクライアントを
        # 使い回して実 AWS を叩きに行く。
        caches = (
            dynamo._resource,
            dynamo.table,
            s3mod.client,
            stepfunctions.client,
        )
        for cache in caches:
            cache.cache_clear()
        yield {"table": ddb.Table(TABLE_NAME), "s3": s3client, "bucket": MASTERS_BUCKET}
        for cache in caches:
            cache.cache_clear()


def event_with_token(token: str, body: str | None = None) -> dict:
    """トークンをヘッダで送るイベント。**URL パスには置かない**（設計書 §6.2）。"""
    return {"headers": {"x-ingest-token": token}, "body": body}


def event_with_groups(groups: list[str], body: str | None = None, sub: str = "sub-1") -> dict:
    """API Gateway (HTTP API) + JWT Authorizer が渡してくるイベントを模す。"""
    return {
        "requestContext": {
            "authorizer": {"jwt": {"claims": {"sub": sub, "cognito:groups": groups}}}
        },
        "body": body,
    }
