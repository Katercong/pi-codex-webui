#!/usr/bin/env bash
set -euo pipefail

# pi-codex-webui 一键安装脚本（Linux / macOS）
# - 校验 Node.js >= 22.5
# - 安装/确认官方 @earendil-works/pi-coding-agent（不拷贝、不修改内核源码）
# - 安装/确认 pi-codex-webui
# - 可选：通过 --with-gemini-purge 或交互提示挂载 Katercong/pi-gemini-purge

PI_PKG="@earendil-works/pi-coding-agent"
WEBUI_PKG="pi-codex-webui"
GEMINI_PURGE_SRC="git:github.com/Katercong/pi-gemini-purge"
MIN_NODE_MAJOR=22
MIN_NODE_MINOR=5

WITH_GEMINI_PURGE="ask"
SKIP_WEBUI_INSTALL=0
AGENT_DIR="${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}"

print_help() {
  cat <<'EOF'
pi-codex-webui 一键安装脚本

用法:
  bash scripts/install.sh [选项]

选项:
  --with-gemini-purge      同时安装并挂载 Katercong/pi-gemini-purge 到个人全局
  --without-gemini-purge   跳过挂载 pi-gemini-purge
  --skip-webui             仅准备 pi 内核（跳过全局安装 pi-codex-webui）
  --agent-dir <path>       指定 pi 配置目录（默认 ~/.pi/agent）
  -h, --help               显示帮助信息
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --with-gemini-purge)
      WITH_GEMINI_PURGE="yes"
      shift
      ;;
    --without-gemini-purge)
      WITH_GEMINI_PURGE="no"
      shift
      ;;
    --skip-webui)
      SKIP_WEBUI_INSTALL=1
      shift
      ;;
    --agent-dir)
      if [[ $# -lt 2 ]]; then
        echo "错误：--agent-dir 缺少目录参数" >&2
        exit 1
      fi
      AGENT_DIR="$2"
      shift 2
      ;;
    -h|--help)
      print_help
      exit 0
      ;;
    *)
      echo "错误：未知参数 $1" >&2
      print_help >&2
      exit 1
      ;;
  esac
done

log() {
  printf '%s\n' "$*"
}

warn() {
  printf '提示：%s\n' "$*" >&2
}

if ! command -v node >/dev/null 2>&1; then
  echo "错误：未检测到 Node.js，请先安装 Node.js >= ${MIN_NODE_MAJOR}.${MIN_NODE_MINOR}" >&2
  exit 1
fi

NODE_VER="$(node -p "process.versions.node")"
NODE_MAJOR="${NODE_VER%%.*}"
NODE_REST="${NODE_VER#*.}"
NODE_MINOR="${NODE_REST%%.*}"

if (( NODE_MAJOR < MIN_NODE_MAJOR || (NODE_MAJOR == MIN_NODE_MAJOR && NODE_MINOR < MIN_NODE_MINOR) )); then
  echo "错误：当前 Node.js 版本为 v${NODE_VER}，需要 >= v${MIN_NODE_MAJOR}.${MIN_NODE_MINOR}" >&2
  exit 1
fi

if ! command -v npm >/dev/null 2>&1; then
  echo "错误：未检测到 npm，请随 Node.js 一并安装 npm。" >&2
  exit 1
fi

log "已检测到 Node.js v${NODE_VER}"

install_global_pkg() {
  local pkg="$1"
  log "正在安装 ${pkg} ..."
  if ! npm install -g "${pkg}" --no-audit --no-fund; then
    echo "错误：安装 ${pkg} 失败。若提示权限不足，请改用 nvm/fnm/volta 或检查 npm 全局目录权限后重试。" >&2
    exit 1
  fi
}

if command -v pi >/dev/null 2>&1; then
  CURRENT_PI="$(pi --version 2>/dev/null | head -n 1 || true)"
  log "已检测到 pi：${CURRENT_PI:-可用}"
else
  install_global_pkg "${PI_PKG}@latest"
fi

if (( SKIP_WEBUI_INSTALL == 0 )); then
  if command -v pi-codex-webui >/dev/null 2>&1; then
    log "已检测到 pi-codex-webui，如需升级可执行：npm install -g ${WEBUI_PKG}@latest"
  else
    install_global_pkg "${WEBUI_PKG}@latest"
  fi
fi

if [[ "${WITH_GEMINI_PURGE}" == "ask" ]]; then
  if [[ -t 0 && -t 1 ]]; then
    printf '是否一并挂载 Katercong/pi-gemini-purge 到个人全局？[y/N]: '
    read -r reply || true
    case "${reply}" in
      y|Y|yes|YES) WITH_GEMINI_PURGE="yes" ;;
      *) WITH_GEMINI_PURGE="no" ;;
    esac
  else
    WITH_GEMINI_PURGE="no"
    log "非交互环境默认跳过 pi-gemini-purge；如需挂载请传入 --with-gemini-purge。"
  fi
fi

if [[ "${WITH_GEMINI_PURGE}" == "yes" ]]; then
  if ! command -v pi >/dev/null 2>&1; then
    warn "未检测到 pi，跳过挂载 pi-gemini-purge。"
  elif ! command -v git >/dev/null 2>&1; then
    warn "未检测到 git，跳过挂载 pi-gemini-purge。"
  else
    log "正在挂载 ${GEMINI_PURGE_SRC} ..."
    PI_CODING_AGENT_DIR="${AGENT_DIR}" pi install "${GEMINI_PURGE_SRC}" --no-approve
    node -e '
      const fs = require("node:fs");
      const path = require("node:path");
      const dir = process.argv[1];
      const file = path.join(dir, "webui-swarm.json");
      const key = "pi-gemini-purge";
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      let cfg = {
        blockedModels: [],
        allowedExtensions: [],
        roleModelPreferences: {},
        maxConcurrencyByTier: { low: 2, standard: 3, high: 4 },
        idleReapSec: 30,
        allowWorktree: true,
      };
      if (fs.existsSync(file)) {
        cfg = JSON.parse(fs.readFileSync(file, "utf8"));
      }
      const list = Array.isArray(cfg.allowedExtensions) ? cfg.allowedExtensions : [];
      if (!list.includes(key)) list.push(key);
      cfg.allowedExtensions = [...new Set(list)];
      fs.writeFileSync(file, JSON.stringify(cfg, null, 2) + "\n", { mode: 0o600 });
    ' "${AGENT_DIR}"
    log "已挂载 pi-gemini-purge 并加入 Swarm 白名单。"
  fi
fi

log ""
log "安装完成。启动方式："
log "  本地使用：pi-codex-webui"
log "  远程服务器：pi-codex-webui --host 127.0.0.1 --port 5174 --no-open"
log "  可选依赖（PDF/压缩包工具）：Debian/Ubuntu 可执行 sudo apt-get install -y poppler-utils unzip"
