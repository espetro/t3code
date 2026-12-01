#!/bin/sh
# Build a native macOS arm64 `t3` and install it under ~/.local/opt/t3-native.
# Default data dir is ~/.t3-native so this does not open the official ~/.t3 database.
set -eu

if test "$(uname -s)" != "Darwin" || test "$(uname -m)" != "arm64"; then
  echo "This installer builds a native macOS arm64 binary. Use Apple silicon." >&2
  exit 1
fi

if ! command -v node >/dev/null || ! command -v npm >/dev/null; then
  echo "Node.js and npm are required (Node 22+)." >&2
  exit 1
fi
if ! command -v git >/dev/null; then
  echo "git is required." >&2
  exit 1
fi

HERE=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
SERVER=""
CLONE=""
vendor="${TMPDIR:-/tmp}/t3-native-sqlite-$$"
mkdir -p "$vendor"
if test -f "$HERE/../src/binScriptc.ts"; then
  SERVER=$(CDPATH= cd -- "$HERE/.." && pwd)
else
  CLONE="${TMPDIR:-/tmp}/t3-native-macos-$$"
  REPO="${NATIVE_REPO_URL:-https://github.com/espetro/t3code.git}"
  REF="${NATIVE_REF:-cursor/native-core-workflows-4807}"
  mkdir -p "$CLONE"
  echo "Cloning $REPO ($REF) ..."
  git clone --depth 1 --branch "$REF" --filter=blob:none --sparse "$REPO" "$CLONE/src"
  git -C "$CLONE/src" sparse-checkout set apps/server packages/shared
  SERVER="$CLONE/src/apps/server"
fi
trap 'rm -rf "$CLONE" "$vendor"' EXIT

echo "Installing scriptc ..."
npm install -g --allow-scripts=scriptc scriptc @scriptc/libnode-darwin-arm64
root="$(npm root -g)"
if test -d "$root/@scriptc/libnode-darwin-arm64"; then
  export SCRIPTC_LIBNODE="$root/@scriptc/libnode-darwin-arm64"
fi

(
  cd "$vendor"
  npm init -y >/dev/null 2>&1
  npm install --silent @cutils/sqlite
)
mkdir -p "$SERVER/node_modules/@cutils"
rm -rf "$SERVER/node_modules/@cutils/sqlite"
cp -R "$vendor/node_modules/@cutils/sqlite" "$SERVER/node_modules/@cutils/sqlite"
ffi="$SERVER/node_modules/@cutils/sqlite/ffi.json"
test -f "$ffi"

mkdir -p "$SERVER/dist"
scriptc build "$SERVER/src/binScriptc.ts" \
  --optimization release \
  --npm-static @cutils/sqlite \
  --ffi "$ffi" \
  -o "$SERVER/dist/t3"
chmod +x "$SERVER/dist/t3"
if command -v codesign >/dev/null; then
  codesign --sign - --force "$SERVER/dist/t3" >/dev/null
fi
xattr -cr "$SERVER/dist/t3" 2>/dev/null || true

T3_PACKAGE_NODE_RUNTIME=0 T3_PACKAGE_FALLBACK=0 T3_PACKAGE_CLIENT=0 \
  node --experimental-strip-types "$SERVER/scripts/package-scriptc.ts"

pkg="$(ls -d "$SERVER"/dist/t3-native-darwin-arm64-* | head -n 1)"
DEST="${HOME}/.local/opt/t3-native"
mkdir -p "$DEST"
cp -R "$pkg"/. "$DEST/"
chmod +x "$DEST/t3" "$DEST/t3-native"
xattr -cr "$DEST" 2>/dev/null || true
if command -v codesign >/dev/null; then
  codesign --sign - --force "$DEST/t3-native" >/dev/null
fi

cat <<EOF

Installed native t3 at $DEST/t3

This uses ~/.t3-native by default. It does not open ~/.t3.

1. npm i -g t3@0.1.13   # optional: islands fall back to that CLI
2. Stop any other t3 service first.
3. Serve the webapp:
   $DEST/t3 serve

Open the printed pairingUrl. The web client downloads on first serve
from the scriptc-native GitHub release.
To use an existing home: T3CODE_HOME="\$HOME/.t3" $DEST/t3 serve
EOF
