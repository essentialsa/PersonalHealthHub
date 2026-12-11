# ============================================
# 本地开发环境一键启动：OCR 后端 + 前端
# 用法：./start_local.sh          （无 API key 时自动进入 mock 模式）
#       VISION_LLM_API_KEY=xxx ./start_local.sh   （真实视觉识别）
#       指标归类另需 TEXT_LLM_*，见 .env.example
# ============================================
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"

# OCR 后端：优先用项目 venv
PYBIN="$SCRIPT_DIR/report-parser/.venv/bin/python"
if [ ! -x "$PYBIN" ]; then
  echo "❌ 未找到 report-parser/.venv，请先运行: cd report-parser && python3 -m venv .venv && .venv/bin/pip install -r requirements.txt"
  exit 1
fi

# 从 .env 读取单个服务端变量（已在环境里设置的不覆盖）
load_env_var() {
  VAR_NAME="$1"
  CURRENT_VALUE=$(eval "printf '%s' \"\${$VAR_NAME}\"")
  if [ -n "$CURRENT_VALUE" ] || [ ! -f "$SCRIPT_DIR/.env" ]; then
    return 0
  fi
  ENV_LINE=$(grep -E "^${VAR_NAME}=." "$SCRIPT_DIR/.env" | head -1 | cut -d= -f2-)
  if [ -n "$ENV_LINE" ]; then
    export "$VAR_NAME=$ENV_LINE"
  fi
}

load_env_var VISION_LLM_API_KEY
load_env_var VISION_LLM_BASE_URL
load_env_var VISION_LLM_MODEL

if [ -z "$VISION_LLM_API_KEY" ]; then
  export USE_MOCK=true
  echo "⚠️  未配置 VISION_LLM_API_KEY，OCR 后端以 USE_MOCK 模式启动（返回固定样例数据）"
else
  echo "🚀 OCR 后端：真实模式，视觉模型 ${VISION_LLM_MODEL:-deepseek-flash}"
fi

# 未匹配指标归类：独立文本模型配置，缺失时不回退视觉配置，只降级手动命名
for TEXT_VAR in TEXT_LLM_BASE_URL TEXT_LLM_API_KEY TEXT_LLM_MODEL TEXT_LLM_TIMEOUT_SECONDS TEXT_LLM_MAX_TOKENS TEXT_LLM_DISABLE_THINKING; do
  load_env_var "$TEXT_VAR"
done
if [ -n "$TEXT_LLM_BASE_URL" ] && [ -n "$TEXT_LLM_API_KEY" ] && [ -n "$TEXT_LLM_MODEL" ]; then
  echo "🏷️  指标归类：文本模型 ${TEXT_LLM_MODEL}"
else
  echo "ℹ️  未配置完整 TEXT_LLM_*，未匹配指标归类降级为手动命名（不影响 OCR 与导入）"
fi

# 清理端口占用
lsof -ti :8000 | xargs kill -9 2>/dev/null
lsof -ti :5173 | xargs kill -9 2>/dev/null

echo "▶️  启动 OCR 后端: http://localhost:8000 （API 文档 /docs）"
(cd "$SCRIPT_DIR/report-parser" && ALLOWED_ORIGINS='*' CORS_ALLOW_CREDENTIALS=false "$PYBIN" -m uvicorn main:app --port 8000 > /tmp/ph-ocr.log 2>&1) &

for i in $(seq 1 20); do
  curl -sf -o /dev/null http://localhost:8000/api/healthz && break
  sleep 0.5
done
curl -s http://localhost:8000/api/healthz | head -c 200 && echo ""

echo "▶️  启动前端: http://localhost:5173"
cd "$SCRIPT_DIR"
node node_modules/vite/bin/vite.js --port 5173
