#!/usr/bin/env sh
# Berth 无头单二进制一行安装脚本（支持 Linux / macOS、x86_64 / aarch64，带 SHA256 校验）。
# 用法：
#   curl -fsSL https://raw.githubusercontent.com/<owner>/<repo>/main/scripts/install.sh | sh
# 环境变量（可选）：
#   BERTH_REPO          GitHub 仓库（默认：berth-dev/berth）
#   BERTH_VERSION       指定版本号（如 0.40.2，默认取 latest）
#   BERTH_INSTALL_DIR   安装目录（默认：$HOME/.local/bin）
#   BERTH_DOWNLOAD_URL  自定义直链（镜像/内网分发）

set -eu

REPO="${BERTH_REPO:-berth-dev/berth}"
INSTALL_DIR="${BERTH_INSTALL_DIR:-$HOME/.local/bin}"
VERSION="${BERTH_VERSION:-latest}"

log() {
  printf '%s\n' "$*" >&2
}

fail() {
  log "error: $*"
  exit 1
}

need_cmd() {
  command -v "$1" >/dev/null 2>&1 || fail "required command not found: $1"
}

detect_os() {
  os="$(uname -s | tr '[:upper:]' '[:lower:]')"
  case "$os" in
    linux) printf 'linux' ;;
    darwin) printf 'darwin' ;;
    *) fail "unsupported operating system: $os" ;;
  esac
}

detect_arch() {
  arch="$(uname -m)"
  case "$arch" in
    x86_64|amd64) printf 'x86_64' ;;
    aarch64|arm64) printf 'aarch64' ;;
    *) fail "unsupported architecture: $arch" ;;
  esac
}

detect_target() {
  os="$1"
  arch="$2"
  case "${os}-${arch}" in
    linux-x86_64) printf 'x86_64-unknown-linux-gnu' ;;
    linux-aarch64) printf 'aarch64-unknown-linux-gnu' ;;
    darwin-x86_64) printf 'x86_64-apple-darwin' ;;
    darwin-aarch64) printf 'aarch64-apple-darwin' ;;
    *) fail "unsupported platform: ${os}-${arch}" ;;
  esac
}

download() {
  url="$1"
  dest="$2"
  if command -v curl >/dev/null 2>&1; then
    curl -fL --retry 3 --retry-delay 1 -o "$dest" "$url"
  elif command -v wget >/dev/null 2>&1; then
    wget -qO "$dest" "$url"
  else
    fail "curl or wget is required"
  fi
}

compute_sha256() {
  file="$1"
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$file" | awk '{print $1}'
  elif command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$file" | awk '{print $1}'
  elif command -v openssl >/dev/null 2>&1; then
    openssl dgst -sha256 "$file" | awk '{print $NF}'
  else
    fail "sha256sum, shasum, or openssl is required for checksum verification"
  fi
}

resolve_version() {
  if [ "$VERSION" != "latest" ]; then
    printf '%s' "${VERSION#v}"
    return
  fi
  api="https://api.github.com/repos/${REPO}/releases/latest"
  tmp_json="$TMP_DIR/release.json"
  download "$api" "$tmp_json" || fail "failed to query latest release from $api"
  tag="$(sed -n 's/.*"tag_name"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "$tmp_json" | head -n 1)"
  [ -n "$tag" ] || fail "could not determine latest release tag"
  printf '%s' "${tag#v}"
}

main() {
  need_cmd uname
  need_cmd mktemp
  need_cmd chmod
  need_cmd mkdir

  OS="$(detect_os)"
  ARCH="$(detect_arch)"
  TARGET="$(detect_target "$OS" "$ARCH")"

  TMP_DIR="$(mktemp -d)"
  trap 'rm -rf "$TMP_DIR"' EXIT INT TERM

  if [ -n "${BERTH_DOWNLOAD_URL:-}" ]; then
    BIN_URL="$BERTH_DOWNLOAD_URL"
    SHA_URL="${BERTH_SHA256_URL:-${BIN_URL}.sha256}"
  else
    VER="$(resolve_version)"
    ASSET="berth-headless-${VER}-${TARGET}"
    BASE_URL="https://github.com/${REPO}/releases/download/v${VER}"
    BIN_URL="${BASE_URL}/${ASSET}"
    SHA_URL="${BIN_URL}.sha256"
  fi

  BIN_TMP="$TMP_DIR/berth"
  SHA_TMP="$TMP_DIR/berth.sha256"

  log "Downloading Berth (${OS}/${ARCH})..."
  download "$BIN_URL" "$BIN_TMP" || fail "failed to download $BIN_URL"

  if download "$SHA_URL" "$SHA_TMP" 2>/dev/null; then
    expected="$(awk '{print $1}' "$SHA_TMP" | tr '[:upper:]' '[:lower:]')"
    actual="$(compute_sha256 "$BIN_TMP" | tr '[:upper:]' '[:lower:]')"
    if [ -z "$expected" ] || [ "$expected" != "$actual" ]; then
      fail "SHA256 mismatch: expected=${expected:-<empty>} actual=${actual}"
    fi
    log "SHA256 verified: $actual"
  else
    log "Warning: checksum file not found at $SHA_URL; skipping SHA256 verification"
  fi

  mkdir -p "$INSTALL_DIR"
  chmod 0755 "$BIN_TMP"
  mv -f "$BIN_TMP" "$INSTALL_DIR/berth"

  log "Installed berth to $INSTALL_DIR/berth"
  case ":$PATH:" in
    *":$INSTALL_DIR:"*) ;;
    *)
      log "Add $INSTALL_DIR to your PATH, e.g.:"
      log "  export PATH=\"$INSTALL_DIR:\$PATH\""
      ;;
  esac
  log "Next step: run \`berth remote setup\` to configure remote access and background service."
}

main "$@"
