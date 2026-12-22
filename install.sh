#!/usr/bin/env bash
# Gem installer (MIT) — https://github.com/iolmoapp/gem
set -euo pipefail

REPO="${GEM_REPO:-iolmoapp/gem}"
REF="${GEM_REF:-main}"
INSTALL_DIR="${GEM_INSTALL_DIR:-$HOME/.local/share/gem}"
BIN_DIR="${GEM_BIN_DIR:-$HOME/.local/bin}"

mkdir -p "$INSTALL_DIR" "$BIN_DIR"

TMP_DIR="$(mktemp -d)"
trap 'rm -rf "$TMP_DIR"' EXIT

TARBALL_URL="https://codeload.github.com/${REPO}/tar.gz/refs/heads/${REF}"
curl -fsSL "$TARBALL_URL" -o "$TMP_DIR/gem.tar.gz"
tar -xzf "$TMP_DIR/gem.tar.gz" -C "$TMP_DIR"

SRC_DIR="$(find "$TMP_DIR" -mindepth 1 -maxdepth 1 -type d | head -n 1)"
if [ -z "$SRC_DIR" ] || [ ! -f "$SRC_DIR/bin/gem.mjs" ]; then
  echo "gem install error: downloaded archive did not contain bin/gem.mjs" >&2
  exit 1
fi

rm -rf "$INSTALL_DIR/src" "$INSTALL_DIR/bin"
cp -R "$SRC_DIR/src" "$INSTALL_DIR/src"
cp -R "$SRC_DIR/bin" "$INSTALL_DIR/bin"
cp "$SRC_DIR/package.json" "$INSTALL_DIR/package.json"
cp "$SRC_DIR/LICENSE" "$INSTALL_DIR/LICENSE"
chmod 755 "$INSTALL_DIR/bin/gem.mjs"

NODE_FALLBACK="${GEM_NODE_FALLBACK:-}"
cat > "$BIN_DIR/gem" <<EOF
#!/bin/sh
# antigravitly-gem-cli (https://github.com/${REPO})
if command -v node >/dev/null 2>&1; then
  exec node '${INSTALL_DIR}/bin/gem.mjs' "\$@"
fi
if [ -n '${NODE_FALLBACK}' ] && [ -x '${NODE_FALLBACK}' ]; then
  exec env ELECTRON_RUN_AS_NODE=1 '${NODE_FALLBACK}' '${INSTALL_DIR}/bin/gem.mjs' "\$@"
fi
echo "gem requires Node.js >=22.5 on PATH." >&2
exit 1
EOF
chmod 755 "$BIN_DIR/gem"

echo "Installed gem to $BIN_DIR/gem ($INSTALL_DIR)"
"$BIN_DIR/gem" --version || true
