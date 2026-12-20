# rucloud 單機映像：下載 GitHub Release 的 musl 執行檔 + Node.js（跑 Worker 程式碼）
# rupm install docker:rucloud 或 docker compose up -d --build
FROM node:24-bookworm-slim
ARG RUCLOUD_VERSION=v1.9.0
RUN apt-get update && apt-get install -y --no-install-recommends curl ca-certificates \
    && arch="$(dpkg --print-architecture)" \
    && case "$arch" in amd64) target=x86_64-unknown-linux-musl ;; arm64) target=aarch64-unknown-linux-musl ;; *) echo "不支援的架構 $arch"; exit 1 ;; esac \
    && curl -fsSL "https://github.com/ccc-claude-opus/rucloud/releases/download/${RUCLOUD_VERSION}/rucloud-${RUCLOUD_VERSION}-${target}.tar.gz" -o /tmp/rucloud.tar.gz \
    && tar -xzf /tmp/rucloud.tar.gz -C /usr/local/bin --strip-components=1 "rucloud-${RUCLOUD_VERSION}-${target}/rucloud" \
    && chmod +x /usr/local/bin/rucloud \
    && rm /tmp/rucloud.tar.gz \
    && apt-get purge -y curl && apt-get autoremove -y && rm -rf /var/lib/apt/lists/*
COPY rucloud.toml /etc/rucloud/rucloud.toml
COPY apps /apps
VOLUME /data
EXPOSE 8700 8799
ENTRYPOINT ["rucloud"]
CMD ["serve", "/etc/rucloud/rucloud.toml"]
