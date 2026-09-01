# CodeWiki 离线安装包

## 概述

本包包含 CodeWiki v1.0.1 及其全部 Python 依赖的预编译 wheel 文件，可在无网络环境下安装。

## 内容

```
codewiki-offline/
├── install.sh          # 离线安装脚本
├── README.md           # 本文件
├── wheels/             # 所有 wheel 文件 (174个, ~115MB)
│   ├── codewiki-1.0.1-py3-none-any.whl
│   ├── coding_agent_wrapper-0.1.10-*.whl
│   ├── ... (168 个依赖包)
├── requirements_final.txt   # 依赖版本清单
└── cleanup_duplicates.py    # 清理脚本(参考)
```

## 前置要求

- **Python 3.12+** (必须)
  - macOS: `brew install python@3.12` 或 `uv python install 3.12`
  - Ubuntu: `sudo apt install python3.12 python3.12-venv`
- **Node.js >= 14** (可选, 用于 Mermaid 图表验证)
- **Git** (可选, 用于分支创建功能)
- **LLM API 访问** (Anthropic/OpenAI/Azure/Bedrock 等)

## 安装方法

```bash
# 1. 解压安装包
tar xzf codewiki-offline.tar.gz
cd codewiki-offline

# 2. 运行安装脚本 (自动创建虚拟环境)
bash install.sh

# 或指定虚拟环境路径
bash install.sh /path/to/venv

# 3. 激活虚拟环境
source codewiki-venv/bin/activate

# 4. 验证安装
codewiki --version
```

## 配置 LLM

```bash
# OpenAI-compatible
codewiki config set \
  --provider openai-compatible \
  --api-key YOUR_API_KEY \
  --base-url https://api.anthropic.com \
  --main-model claude-sonnet-4 \
  --cluster-model claude-sonnet-4 \
  --fallback-model glm-4p5

# 其他 provider 见: codewiki config set --help
```

## 使用

```bash
cd /path/to/your/project
codewiki generate
codewiki generate --github-pages --create-branch
```

## 平台说明

本包在 **macOS (arm64)** + **Python 3.12** 环境下构建，包含的平台相关 wheel:
- `cp312-cp312-macosx_11_0_arm64` - macOS arm64 原生二进制
- `py3-none-any` - 纯 Python (跨平台)
- `py2.py3-none-any` - Python 2/3 兼容纯包

如需其他平台 (Linux x86_64 等), 请在对应平台上重新构建。

## 已排除的包

以下包不在 requirements.txt 中但被移除:
- `pminit` - 无预编译 wheel, 已从源码编译为 wheel 包含在内
- `pythonmonkey` - 同上
- `mermaid-parser-py` - 依赖上述包, 已包含

## 来源

- CodeWiki: https://github.com/FSoft-AI4Code/CodeWiki
- caw (coding-agent-wrapper): https://github.com/anhnh2002/caw (fix/codex-exec-robustness 分支)
