# 轻量生产级镜像：基于 Node 22 slim，预编译 WebUI 产物 + 官方 @earendil-works/pi-coding-agent CLI
# 不拷贝、不修改 pi 内核源码；通过卷挂载持久化 ~/.pi 数据目录。

FROM node:22-slim AS builder
WORKDIR /app

RUN corepack enable && corepack prepare pnpm@12.10.1 --activate || npm install -g pnpm@12.10.1

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.json tsconfig.server.json tsconfig.test.json vite.config.ts index.ts ./
COPY bin ./bin
COPY src ./src

RUN pnpm install --frozen-lockfile && pnpm run build

FROM node:22-slim AS runtime
WORKDIR /app

ENV NODE_ENV=production \
    HOST=127.0.0.1 \
    PORT=5174 \
    PI_CODING_AGENT_DIR=/root/.pi/agent

# 安装官方 pi CLI（不内置修改内核源码）及最小运行时工具 git
# 可选 PDF / 解压支持：构建时传入 --build-arg INSTALL_OPTIONAL_TOOLS=1
ARG INSTALL_OPTIONAL_TOOLS=0
RUN apt-get update && apt-get install -y --no-install-recommends git ca-certificates \
  && if [ "$INSTALL_OPTIONAL_TOOLS" = "1" ]; then apt-get install -y --no-install-recommends poppler-utils unzip; fi \
  && rm -rf /var/lib/apt/lists/* \
  && npm install -g @earendil-works/pi-coding-agent@latest --no-audit --no-fund \
  && npm cache clean --force

COPY --from=builder /app/package.json ./package.json
COPY --from=builder /app/bin ./bin
COPY --from=builder /app/dist ./dist
COPY --from=builder /app/LICENSE ./LICENSE
COPY --from=builder /app/README.md ./README.md

RUN mkdir -p /root/.pi/agent

VOLUME ["/root/.pi"]
EXPOSE 5174

# 默认仅监听回环地址；若需容器外访问，请显式传入 --host 0.0.0.0 --token <secret>
ENTRYPOINT ["node", "/app/bin/pi-codex-webui.mjs", "--no-open"]
CMD ["--host", "127.0.0.1", "--port", "5174"]
