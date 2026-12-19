#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "$0")" && pwd)"
cd "$ROOT_DIR"

# Load .env without extra dependencies
if [ -f "$ROOT_DIR/.env" ]; then
  set -a
  # shellcheck disable=SC1091
  source "$ROOT_DIR/.env"
  set +a
fi

APP_PORT="${APP_PORT:-8000}"
DATA_DIR="${DATA_DIR:-$ROOT_DIR/data}"
export APP_PORT DATA_DIR

# Choose Python >= 3.11
PY_BIN=""
for cand in python3.12 python3.11 python3; do
  if command -v "$cand" >/dev/null 2>&1; then
    if "$cand" -c "import sys; raise SystemExit(0 if sys.version_info >= (3, 11) else 1)" 2>/dev/null; then
      PY_BIN="$cand"
      break
    fi
  fi
done
if [ -z "$PY_BIN" ]; then
  echo "[ERROR] 需要 Python >= 3.11，请先安装 python3.11 或 python3.12"
  exit 1
fi

echo "[INFO] 使用 Python: $("$PY_BIN" --version)"

# Prepare venv & deps
if [ ! -d "$ROOT_DIR/.venv" ]; then
  "$PY_BIN" -m venv "$ROOT_DIR/.venv"
fi
# shellcheck disable=SC1091
source "$ROOT_DIR/.venv/bin/activate"
pip install -q --upgrade pip
pip install -q -r "$ROOT_DIR/backend/requirements.txt"

# Build frontend if dist missing
if [ ! -f "$ROOT_DIR/frontend/dist/index.html" ]; then
  if command -v npm >/dev/null 2>&1; then
    echo "[INFO] 构建前端静态资源..."
    (cd "$ROOT_DIR/frontend" && npm install --no-audit --no-fund && npm run build)
  else
    echo "[WARN] 未检测到 frontend/dist 且无 npm，仅启动后端 API"
  fi
fi

mkdir -p "$DATA_DIR/storage" "$DATA_DIR/backups" "$DATA_DIR/inbox/fixed" "$DATA_DIR/inbox/processed"

SSL_ARGS=()
if [ "${1:-}" = "--https" ]; then
  CERT="$ROOT_DIR/cert.pem"
  KEY="$ROOT_DIR/key.pem"
  if [ ! -f "$CERT" ] || [ ! -f "$KEY" ]; then
    echo "[INFO] 生成自签 HTTPS 证书..."
    openssl req -x509 -newkey rsa:2048 -nodes -keyout "$KEY" -out "$CERT" -days 30 -subj "/CN=localhost" 2>/dev/null
  fi
  SSL_ARGS=(--ssl-certfile "$CERT" --ssl-keyfile "$KEY")
  echo "[INFO] 启动 HTTPS 服务: https://localhost:${APP_PORT}"
else
  echo "[INFO] 启动 HTTP 服务: http://localhost:${APP_PORT}"
fi

echo "[INFO] 演示账号: adminB / admin123 (管理员 B) | userA / a123456 (普通 A) | userA2 / a123456 (普通 A)"

cd "$ROOT_DIR/backend"
exec uvicorn app.main:app --host 0.0.0.0 --port "$APP_PORT" --workers 1 ${SSL_ARGS[@]+"${SSL_ARGS[@]}"}
