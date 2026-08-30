from common.s3 import MAX_PARTS, MIN_PART_SIZE, part_count_for, part_size_for

MiB = 1024 * 1024
GiB = 1024**3


def test_小さいファイルでも下限の8MiBになる():
    assert part_size_for(1 * MiB) == 8 * MiB
    assert part_size_for(100 * MiB) == 8 * MiB


def test_パートサイズはS3の最小5MiBを常に上回る():
    for size in (1, 1 * MiB, 1 * GiB, 100 * GiB, 1024 * GiB):
        assert part_size_for(size) >= MIN_PART_SIZE


def test_パート数が上限1万を超えない():
    # 設計書 §6.2 の式は 9000 で割ることで上限 10,000 に余裕を持たせている
    for size in (1 * GiB, 24 * GiB, 100 * GiB, 1024 * GiB, 5 * 1024 * GiB):
        part_size = part_size_for(size)
        assert part_count_for(size, part_size) <= MAX_PARTS, f"{size} で上限超過"


def test_実際の原盤サイズでの分割数():
    # 24GB の原盤（想定される規模）
    size = 24 * GiB
    part_size = part_size_for(size)
    count = part_count_for(size, part_size)
    assert part_size == 8 * MiB
    assert count == 3072
    # 50個ずつ発行するので、62回に分けて取得することになる
    assert -(-count // 50) == 62


def test_巨大ファイルではパートサイズが増える():
    # 9000 パートを超えるサイズになると、パートサイズ側が大きくなる
    size = 100 * GiB
    part_size = part_size_for(size)
    assert part_size > 8 * MiB
    assert part_count_for(size, part_size) <= 9000 + 1
