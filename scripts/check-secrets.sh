#!/usr/bin/env bash
# 推送前检查：仓库里不能出现真实格式的 Anthropic 密钥。
set -euo pipefail
cd "$(dirname "$0")/.."
if git ls-files -co --exclude-standard | xargs grep -nE 'sk-ant-(api|admin)[0-9]{2}-[A-Za-z0-9_-]{20,}' 2>/dev/null; then
  echo "发现疑似 API 密钥，停止。" >&2
  exit 1
fi
echo "未发现密钥"
