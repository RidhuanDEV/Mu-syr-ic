# Musyric server image: Go API (server/) + Python download engine (musyric/) + FFmpeg + Deno.
# Build from the repository root:  docker build -f deploy/server.Dockerfile -t musyric-server .
# yt-dlp is installed at its newest version on every build on purpose: YouTube changes often, and CI
# rebuilds the image weekly so downloads keep working.

FROM golang:1.27.5-alpine@sha256:373193bcdbf03ded14f4fce730caddd5fd877bebf719d7829c50a75589e45c8d AS build
ENV GOMAXPROCS=2 GOMEMLIMIT=512MiB
WORKDIR /src
COPY server/go.mod server/go.sum ./
RUN go mod download
COPY server/ ./
RUN --mount=type=cache,id=musyric-go-build,target=/root/.cache/go-build \
    CGO_ENABLED=0 go build -p 1 -trimpath -o /out/api ./cmd/api && \
    CGO_ENABLED=0 go build -p 1 -trimpath -o /out/migrate ./cmd/migrate && \
    CGO_ENABLED=0 go build -p 1 -trimpath -o /out/seed ./cmd/seed

# Deno is the JavaScript runtime yt-dlp uses for YouTube's challenges (enabled by default in yt-dlp).
FROM denoland/deno:bin-2.9.9@sha256:74bca2de49326b26819757c96ba4f88a1dc38e4e63e02793a34891a5f5e704b9 AS deno

FROM python:3.13-slim-bookworm@sha256:f0fa218d5b06f9b9235024fa061cde2cb141f726de52134471053d2d9b5324a3
RUN apt-get update \
 && apt-get install -y --no-install-recommends ffmpeg ca-certificates tzdata wget \
 && rm -rf /var/lib/apt/lists/* \
 && groupadd --system --gid 10001 app \
 && useradd --system --uid 10001 --gid app --home-dir /data --no-create-home app \
 && mkdir -p /data/users && chown -R app:app /data
COPY --from=deno /deno /usr/local/bin/deno
COPY requirements.txt /opt/musyric/requirements.txt
RUN pip install --no-cache-dir -r /opt/musyric/requirements.txt "yt-dlp[default]" \
 && python -m yt_dlp --version
COPY musyric/ /opt/musyric/musyric/
COPY --from=build /out/ /usr/local/bin/
ENV MUSIC_PYTHON=python3 \
    MUSIC_ENGINE_DIR=/opt/musyric \
    MUSIC_DATA_DIR=/data/users \
    PYTHONDONTWRITEBYTECODE=1
WORKDIR /opt/musyric
USER app
VOLUME ["/data"]
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=5s --retries=3 CMD wget -q -O /dev/null http://127.0.0.1:8080/ready || exit 1
ENTRYPOINT ["api"]
