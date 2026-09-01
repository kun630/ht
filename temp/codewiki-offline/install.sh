#!/bin/bash
# ============================================================
# CodeWiki 离线安装脚本
# 用法: bash install.sh [venv_path]
# 默认 venv 路径: ./codewiki-venv
# ============================================================
set -e

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
WHEELS_DIR="$SCRIPT_DIR/wheels"
VENV_PATH="${1:-$SCRIPT_DIR/codewiki-venv}"

echo "=========================================="
echo "  CodeWiki 离线安装"
echo "=========================================="
echo "  安装目录: $VENV_PATH"
echo "  Wheel 目录: $WHEELS_DIR"
echo ""

# ---- 1. 检查 Python 版本 ----
echo "[1/5] 检查 Python 版本..."
if command -v python3.12 &>/dev/null; then
    PYTHON=python3.12
elif command -v python3.13 &>/dev/null; then
    PYTHON=python3.13
else
    PYTHON=$(python3 -c "import sys; print(sys.executable)" 2>/dev/null)
    if [ -z "$PYTHON" ]; then
        echo "错误: 未找到 Python，请先安装 Python 3.12+"
        echo "  macOS:  brew install python@3.12"
        echo "  或 uv:  uv python install 3.12"
        echo "  Ubuntu: sudo apt install python3.12"
        exit 1
    fi
fi

PY_VERSION=$($PYTHON -c "import sys; print(f'{sys.version_info.major}.{sys.version_info.minor}')")
PY_MAJOR=$($PYTHON -c "import sys; print(sys.version_info.major)")
PY_MINOR=$($PYTHON -c "import sys; print(sys.version_info.minor)")

if [ "$PY_MAJOR" -lt 3 ] || ([ "$PY_MAJOR" -eq 3 ] && [ "$PY_MINOR" -lt 12 ]); then
    echo "错误: CodeWiki 需要 Python 3.12+，当前为 Python $PY_VERSION"
    echo "  macOS:  brew install python@3.12"
    echo "  或 uv:  uv python install 3.12"
    echo "  Ubuntu: sudo apt install python3.12"
    exit 1
fi
echo "  ✓ Python $PY_VERSION ($PYTHON)"

# ---- 2. 创建虚拟环境 ----
echo ""
echo "[2/5] 创建虚拟环境..."
if [ -d "$VENV_PATH" ]; then
    echo "  虚拟环境已存在，跳过创建"
else
    $PYTHON -m venv "$VENV_PATH"
    echo "  ✓ 虚拟环境创建成功"
fi

# 激活虚拟环境
source "$VENV_PATH/bin/activate"

echo "  pip 版本: $(pip --version)"

# ---- 3. 安装所有依赖 wheel ----
echo ""
echo "[3/5] 安装依赖包..."
pip install --no-index --find-links "$WHEELS_DIR" --no-deps "$WHEELS_DIR"/*.whl 2>&1 | tail -5
echo "  ✓ 依赖包安装完成"

# ---- 4. 验证安装 ----
echo ""
echo "[4/5] 验证安装..."
if codewiki --version &>/dev/null; then
    echo "  ✓ codewiki $(codewiki --version)"
else
    echo "  ⚠ codewiki 命令不可用，尝试直接导入..."
    if python -c "import codewiki; print('import OK')" 2>/dev/null; then
        echo "  ✓ 模块导入成功"
    else
        echo "  ✗ 安装验证失败"
        echo "  请检查错误信息并手动排查"
        exit 1
    fi
fi

# ---- 5. 输出使用说明 ----
echo ""
echo "[5/5] 安装完成！"
echo "=========================================="
echo ""
echo "  虚拟环境路径: $VENV_PATH"
echo ""
echo "  使用方法:"
echo "    source $VENV_PATH/bin/activate"
echo "    codewiki --version"
echo "    codewiki config set --provider <provider> --api-key <key> ..."
echo "    codewiki generate"
echo ""
echo "  注意事项:"
echo "    1. 需要 Node.js (用于 Mermaid 图表验证)"
echo "    2. 需要配置 LLM API (Anthropic/OpenAI/Azure/Bedrock 等)"
echo "    3. 需要 Git (用于分支创建功能)"
echo ""
echo "=========================================="
