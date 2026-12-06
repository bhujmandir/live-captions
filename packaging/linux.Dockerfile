# Builds the Linux packages (AppImage, deb) and the Linux CLI tarball from any
# machine with Docker. Run through `node scripts/dist.mjs --linux-docker`, which
# also checks the result on a bare ubuntu:22.04.
#
# Ubuntu 22.04 is the base on purpose: the engine links against the build
# machine's glibc, so this is the OLDEST glibc the output runs on (2.35).
# Building on something newer would quietly drop 22.04 halls.

FROM ubuntu:22.04

ARG NODE_VERSION=22.23.1
ENV DEBIAN_FRONTEND=noninteractive \
    # electron-builder's bundled fpm is x86_64 only; use the gem on every arch.
    USE_SYSTEM_FPM=true \
    COREPACK_ENABLE_DOWNLOAD_PROMPT=0

# libportaudio2: bundled INTO the engine (users need nothing installed).
# binutils: PyInstaller's dependency analysis. ruby + fpm: the .deb.
# xvfb + the GTK/NSS stack: the packaged app's --selftest.
RUN apt-get update && apt-get install -y --no-install-recommends \
        ca-certificates curl xz-utils git binutils libportaudio2 \
        ruby ruby-dev build-essential \
        xvfb xauth libgtk-3-0 libnss3 libasound2 libgbm1 libxss1 libxtst6 libnotify4 \
        libsecret-1-0 libatspi2.0-0 libdrm2 libxkbcommon0 libxrandr2 libxcomposite1 \
        libxdamage1 libcups2 libpango-1.0-0 libcairo2 \
    && gem install --no-document fpm -v 1.15.1 \
    && rm -rf /var/lib/apt/lists/*

RUN set -eu; \
    case "$(dpkg --print-architecture)" in amd64) a=x64 ;; arm64) a=arm64 ;; *) echo "unsupported arch"; exit 1 ;; esac; \
    curl -fsSL "https://nodejs.org/dist/v${NODE_VERSION}/node-v${NODE_VERSION}-linux-${a}.tar.xz" -o /tmp/node.tar.xz; \
    curl -fsSL "https://nodejs.org/dist/v${NODE_VERSION}/SHASUMS256.txt" -o /tmp/SHASUMS256.txt; \
    (cd /tmp && grep " node-v${NODE_VERSION}-linux-${a}.tar.xz\$" SHASUMS256.txt | sed "s#node-v.*#node.tar.xz#" | sha256sum -c -); \
    tar -xJf /tmp/node.tar.xz -C /usr/local --strip-components=1; \
    rm /tmp/node.tar.xz /tmp/SHASUMS256.txt; \
    node --version

WORKDIR /src
# The working tree as it is (uncommitted changes included), minus what
# linux.Dockerfile.dockerignore keeps out: secrets, logs, host node_modules.
COPY . /src

CMD ["node", "scripts/dist.mjs", "--yes", "--in-docker", "--out", "/out"]
