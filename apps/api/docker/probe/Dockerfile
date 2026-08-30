# メタデータ取得用の Lambda（設計書 §6.5 ①）
#
# ffprobe / ffmpeg の実行ファイルが要るため、zip ではなくコンテナイメージで配布する。
# AWS は ffmpeg の公式 Lambda レイヤを提供しておらず、コミュニティ製のレイヤは
# 中身を検証できない。**Debian の公式パッケージ**を使うことで出所を追えるようにする。
#
# ベースは AWS Lambda の公式イメージではなく Debian にする。Amazon Linux 2023 の
# 標準リポジトリに ffmpeg が無いため。Lambda Runtime Interface Client（awslambdaric）
# を入れれば、任意のイメージを Lambda で動かせる。
#
# GPU の ASR コンテナ（§6.4）とは別イメージ。あちらは数GB になるうえ更新の
# タイミングも違う。ヘッダを読むだけの処理を GPU インスタンスで動かさない。

FROM public.ecr.aws/docker/library/python:3.14-slim-trixie

# ffmpeg（ffprobe を含む）。Debian のパッケージなので署名で検証される。
# --no-install-recommends で GUI 関連の依存を持ち込まない。
RUN apt-get update \
    && apt-get install -y --no-install-recommends ffmpeg \
    && rm -rf /var/lib/apt/lists/*

# Lambda のイベントループを担う公式クライアント。
# これがあれば公式ベースイメージでなくても Lambda で動く。
RUN pip install --no-cache-dir awslambdaric

# apps/api/src をそのまま置く。zip の Lambda と同じ配置にして、
# ハンドラの指定（lambdas/preprocess/probe.handler）を揃える。
WORKDIR /var/task
COPY src/ /var/task/

ENTRYPOINT ["/usr/local/bin/python", "-m", "awslambdaric"]
CMD ["lambdas.preprocess.probe.handler"]
