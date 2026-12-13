# Use the same Speaches runtime as the CUDA worker, including its model cache and TTL.
FROM ghcr.io/speaches-ai/speaches:latest-cuda-12.6.3@sha256:c0da392c37e76a01ba479239b43124c67baf8913ae0f491071d6ac544641dad7
RUN uv pip install --no-cache --no-deps sentencepiece==0.2.1
COPY recognition.py server.py ./
ENV ENABLE_UI=false LOG_LEVEL=warning
CMD ["uvicorn", "--factory", "server:create_app"]
