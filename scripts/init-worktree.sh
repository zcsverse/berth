#!/bin/bash
# Worktree 初始化脚本
# 用法: ./scripts/init-worktree.sh

set -e

echo "🚀 初始化 worktree..."

# 1. 安装 Node.js 依赖
echo "📦 安装 pnpm 依赖..."
pnpm install --frozen-lockfile

# 2. 构建 Next.js（生成 out/ 目录）
echo "🔨 构建 Next.js..."
pnpm build

# 3. 准备桌面端宿主与 CLI 二进制文件
echo "⚙️  准备宿主与 CLI 二进制文件..."
npm --prefix electron run prepare:host

echo "✅ Worktree 初始化完成！"
echo ""
echo "现在可以运行:"
echo "  - pnpm electron:start        (Electron 开发模式)"
echo "  - pnpm electron:build:linux  (Linux 生产构建)"
echo "  - cd src-tauri && cargo build -p berth-desktop-host  (仅编译桌面端宿主)"
