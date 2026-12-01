#!/usr/bin/env bash
# Packs OpenFlow and its Apple Silicon macOS runtime (Node 22, Codex, relocatable Python 3.12 with pexpect and
# mcp-server-qdrant, the Light shared-memory model, relocated tmux, and Qdrant) into desktop/bundle/openflow-macos-arm64.tar.gz.
# Leaves out Claude Code and Antigravity, which we may not pass on; the app fetches them on first start.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
OUT="${1:-$ROOT/desktop/bundle/openflow-macos-arm64.tar.gz}"
mkdir -p "$(dirname "$OUT")"

STAGE="$(mktemp -d "${RUNNER_TEMP:-/tmp}/openflow-mac-bundle.XXXXXX")"
cleanup() { rm -rf "$STAGE"; }
trap cleanup EXIT

PYTHON_URL="https://github.com/astral-sh/python-build-standalone/releases/download/20261124/cpython-3.12.16%2B20261124-aarch64-apple-darwin-install_only_stripped.tar.gz"
QDRANT_URL="https://github.com/qdrant/qdrant/releases/download/v1.20.2/qdrant-aarch64-apple-darwin.tar.gz"

mkdir -p "$STAGE/app" "$STAGE/runtime/bin" "$STAGE/runtime/lib" "$STAGE/runtime/memory/models"

echo "==> 1. Build OpenFlow app"
git -C "$ROOT" archive HEAD | tar -x -C "$STAGE/app"
rm -rf "$STAGE/app/desktop"
(
  cd "$STAGE/app"
  npm ci --include=dev --no-audit --no-fund
  NEXT_TELEMETRY_DISABLED=1 NODE_ENV=production npm run build:local
  npm prune --omit=dev
  npm cache clean --force
  rm -rf .AppData .UserData logs .next/cache
  mkdir -p .AppData .UserData logs
)

echo "==> 2. Bundle Node 22 (arm64) and Codex (Apache 2.0)"
NODE_PREFIX="$(cd "$(dirname "$(command -v node)")/.." && pwd)"
cp -R "$NODE_PREFIX" "$STAGE/runtime/node"
PATH="$STAGE/runtime/node/bin:$PATH" "$STAGE/runtime/node/bin/npm" install -g --prefix "$STAGE/runtime/node" --no-audit --no-fund @openai/codex
PATH="$STAGE/runtime/node/bin:$PATH" "$STAGE/runtime/node/bin/npm" cache clean --force
rm -rf "$STAGE/runtime/node/include" "$STAGE/runtime/node/share/doc" "$STAGE/runtime/node/share/man"

echo "==> 3. Bundle relocatable Python 3.12 (arm64), pexpect, mcp-server-qdrant and the Light search model"
curl -fsSL "$PYTHON_URL" | tar -xz -C "$STAGE/runtime"
ln -sf python3 "$STAGE/runtime/python/bin/python"
"$STAGE/runtime/python/bin/python3" -m pip install --no-cache-dir --disable-pip-version-check pexpect "mcp-server-qdrant==0.8.1"
# Rewrite script shebangs so bundled Python tools work from any unpack path (including paths with spaces).
for script in "$STAGE/runtime/python/bin/"*; do
  [ -f "$script" ] || continue
  head -n 1 "$script" | grep -q '^#!.*python' || continue
  tmp="${script}.shebang"
  { printf '#!/usr/bin/env python3\n'; tail -n +2 "$script"; } > "$tmp"
  chmod 755 "$tmp"
  mv "$tmp" "$script"
done
FASTEMBED_CACHE_PATH="$STAGE/runtime/memory/models" \
  "$STAGE/runtime/python/bin/python3" -c "from fastembed import TextEmbedding; list(TextEmbedding('sentence-transformers/all-MiniLM-L6-v2', cache_dir='$STAGE/runtime/memory/models').embed(['ready']))"
find "$STAGE/runtime/python" -name '__pycache__' -prune -exec rm -rf {} +

echo "==> 4. Bundle tmux (arm64) with relocated dylibs"
if ! command -v tmux >/dev/null 2>&1; then
  brew install tmux
fi
TMUX_SRC="$(command -v tmux)"
cp "$TMUX_SRC" "$STAGE/runtime/bin/tmux"
chmod 755 "$STAGE/runtime/bin/tmux"

relocate_macho() {
  local target="$1"
  local prefix="$2"
  local dep base dest
  while IFS= read -r dep; do
    [ -n "$dep" ] || continue
    case "$dep" in
      /usr/lib/*|/System/*|@*) continue ;;
    esac
    base="$(basename "$dep")"
    dest="$STAGE/runtime/lib/$base"
    if [ ! -f "$dest" ]; then
      cp -L "$dep" "$dest"
      chmod 755 "$dest"
      install_name_tool -id "@loader_path/$base" "$dest"
      relocate_macho "$dest" "@loader_path"
    fi
    install_name_tool -change "$dep" "$prefix/$base" "$target"
  done < <(otool -L "$target" | tail -n +2 | awk '{print $1}')
}

relocate_macho "$STAGE/runtime/bin/tmux" "@executable_path/../lib"
for dylib in "$STAGE/runtime/lib/"*.dylib; do
  [ -f "$dylib" ] || continue
  codesign --force --sign - "$dylib"
done
codesign --force --sign - "$STAGE/runtime/bin/tmux"

if otool -L "$STAGE/runtime/bin/tmux" "$STAGE/runtime/lib/"*.dylib | grep -E '/opt/homebrew|/usr/local'; then
  echo "ERROR: non-system dylib reference left in bundled tmux" >&2
  exit 1
fi

echo "==> 5. Bundle Qdrant (arm64)"
QDRANT_TMP="$STAGE/qdrant-dl"
mkdir -p "$QDRANT_TMP"
curl -fsSL "$QDRANT_URL" | tar -xz -C "$QDRANT_TMP"
QDRANT_BIN="$(find "$QDRANT_TMP" -type f -name qdrant | head -n 1)"
[ -n "$QDRANT_BIN" ]
cp "$QDRANT_BIN" "$STAGE/runtime/bin/openflow-qdrant"
chmod 755 "$STAGE/runtime/bin/openflow-qdrant"
codesign --force --sign - "$STAGE/runtime/bin/openflow-qdrant"
"$STAGE/runtime/bin/openflow-qdrant" --version

echo "==> 6. Verify licensing guard (no Claude Code or Antigravity bundled)"
if [ -e "$STAGE/runtime/node/bin/claude" ] || [ -e "$STAGE/runtime/bin/claude" ] || [ -e "$STAGE/runtime/bin/agy" ]; then
  echo "ERROR: Claude Code or Antigravity must not be bundled" >&2
  exit 1
fi

echo "==> 7. Pack $OUT"
tar -czf "$OUT" -C "$STAGE" app runtime
size="$(stat -f %z "$OUT")"
echo "openflow-macos-arm64.tar.gz: $size bytes"
if [ -n "${GITHUB_STEP_SUMMARY:-}" ]; then
  echo "openflow-macos-arm64.tar.gz: $size bytes" >> "$GITHUB_STEP_SUMMARY"
fi
# GitHub refuses a release asset of 2 GiB or more.
[ "$size" -lt 2147483648 ]
