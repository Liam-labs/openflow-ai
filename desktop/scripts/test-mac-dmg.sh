#!/usr/bin/env bash
# Proves the built Apple Silicon .dmg with Homebrew hidden from PATH:
# mounts the .dmg, checks the app signature, unpacks the bundled runtime into a clean folder,
# starts OpenFlow, verifies /login, /setup, one stub agent in bundled tmux, and offline memory embedding.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
DMG="${1:-$(ls "$ROOT"/desktop/dist/OpenFlow-*.dmg | head -n 1)}"
[ -f "$DMG" ] || { echo "No .dmg found at $DMG" >&2; exit 1; }

WORK="$(mktemp -d "${RUNNER_TEMP:-/tmp}/openflow-mac-dmg-test.XXXXXX")"
MNT="$WORK/mnt"
mkdir -p "$MNT"
cleanup() {
  hdiutil detach "$MNT" -force >/dev/null 2>&1 || true
  rm -rf "$WORK"
}
trap cleanup EXIT

echo "==> Mount $DMG"
hdiutil attach -nobrowse -readonly -mountpoint "$MNT" "$DMG"
cp -R "$MNT/OpenFlow.app" "$WORK/OpenFlow.app"
hdiutil detach "$MNT"

echo "==> Verify signature and architecture"
codesign --verify --deep --strict --verbose=2 "$WORK/OpenFlow.app"
ARCHS="$(lipo -archs "$WORK/OpenFlow.app/Contents/MacOS/OpenFlow")"
echo "Architectures: $ARCHS"
echo "$ARCHS" | grep -q "arm64"

BUNDLE="$WORK/OpenFlow.app/Contents/Resources/bundle/openflow-macos-arm64.tar.gz"
[ -f "$BUNDLE" ] || { echo "Missing bundled archive: $BUNDLE" >&2; exit 1; }

# Stub claude binary so we can prove agent launch without an AI account.
mkdir -p "$WORK/stub-bin"
cat > "$WORK/stub-bin/claude" <<'EOF'
#!/usr/bin/env bash
trap 'exit 0' TERM INT
printf 'stub-claude ready (? for shortcuts)\n'
while true; do sleep 5; done
EOF
chmod 755 "$WORK/stub-bin/claude"

# Run the entire proof with Homebrew hidden from PATH.
DATA_DIR="$WORK/Application Support/OpenFlow"
NODE_BIN="$(command -v node)"

echo "==> Run local-mac proof with Homebrew hidden from PATH"
cd "$ROOT"
env -i \
  HOME="$WORK/home" \
  PATH="$WORK/stub-bin:/usr/bin:/bin:/usr/sbin:/sbin" \
  OPENFLOW_SKIP_AI_FETCH=1 \
  TEST_ROOT="$ROOT" \
  TEST_RESOURCES="$WORK/OpenFlow.app/Contents/Resources" \
  TEST_DATA_DIR="$DATA_DIR" \
  TEST_WORK="$WORK" \
  "$NODE_BIN" --input-type=module - <<'EOF'
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { freePort, waitReady } from './desktop/src/lib/local-wsl.js';
import { findMacArchive, macLocalState, macRuntimeEnv, prepareMacRuntime, startMacApp, stopMacApp, unpackMacBundle } from './desktop/src/lib/local-mac.js';

const resources = process.env.TEST_RESOURCES;
const dataDir = process.env.TEST_DATA_DIR;
const home = process.env.HOME;
mkdirSync(home, { recursive: true });

assert.equal(macLocalState({ dataDir }), 'new');
const archive = await findMacArchive({ resources, cache: path.join(dataDir, 'download') });
assert.ok(archive.startsWith(resources), `expected bundled archive, got ${archive}`);

const unpacked = await unpackMacBundle({ archive, dataDir });
assert.equal(unpacked, true);
assert.equal(macLocalState({ dataDir }), 'ready');

const port = await freePort(3000);
const base = `http://127.0.0.1:${port}`;
const logs = [];
const onLine = (line) => { logs.push(line); };

await prepareMacRuntime({ dataDir, port, onLine, home, basePath: process.env.PATH, skipAiFetch: true });

// Offline memory proof: bundled Qdrant runs and bundled Python embeds with the Light model offline.
const env = macRuntimeEnv({ dataDir, port, home, basePath: process.env.PATH });
const qv = execFileSync(env.OPENFLOW_QDRANT_BIN, ['--version'], { env, encoding: 'utf8' });
console.log('Bundled Qdrant:', qv.trim());
const emb = execFileSync(
  path.join(dataDir, 'runtime', 'python', 'bin', 'python'),
  ['-c', "import pexpect; from fastembed import TextEmbedding; v = list(TextEmbedding('sentence-transformers/all-MiniLM-L6-v2').embed(['hello']))[0]; print(len(v))"],
  { env: { ...env, HF_HUB_OFFLINE: '1' }, encoding: 'utf8' },
);
assert.equal(Number(emb.trim()), 384, `expected 384-dim Light embedding, got ${emb}`);
console.log('Offline Light model embedding dim:', emb.trim());

const child = startMacApp({ dataDir, port, onLine, home, basePath: process.env.PATH });
try {
  await waitReady(base, { alive: () => child.exitCode === null });

  const login = await fetch(`${base}/login`);
  assert.equal(login.status, 200);
  assert.match(await login.text(), /OpenFlow/);

  const setup = await fetch(`${base}/setup`);
  assert.equal(setup.status, 200);
  assert.match(await setup.text(), /OpenFlow/);

  const ops = await fetch(`${base}/operations`, { redirect: 'manual' });
  assert.equal(ops.status, 307);
  assert.equal(ops.headers.get('location'), '/setup');

  // Start one stub agent using bundled tmux + Python + pexpect.
  const startRes = await fetch(`${base}/api/setup/first-team`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ agents: ['McKay'], agentType: 'claude' }),
  });
  const startBody = await startRes.json();
  console.log('first-team:', JSON.stringify(startBody));
  assert.equal(startBody.agents?.[0]?.started, true);

  let ready = false;
  const tmux = path.join(dataDir, 'runtime', 'bin', 'tmux');
  for (let i = 0; i < 30; i++) {
    try {
      const ls = execFileSync(tmux, ['ls'], { env, encoding: 'utf8' });
      if (ls.includes('collab-agent-')) {
        const pty = await (await fetch(`${base}/api/collab/pty`)).text();
        if (pty.includes('"status":"ready"')) { ready = true; break; }
      }
    } catch { /* wait */ }
    await new Promise((r) => setTimeout(r, 1000));
  }
  assert.equal(ready, true, `stub agent did not become ready. Logs:\n${logs.slice(-40).join('\n')}`);
  console.log('Stub agent ready in bundled tmux.');
} catch (error) {
  console.error('Last OpenFlow logs:\n' + logs.slice(-50).join('\n'));
  throw error;
} finally {
  try { execFileSync(path.join(dataDir, 'runtime', 'bin', 'tmux'), ['kill-server'], { env }); } catch { /* ignore */ }
  await stopMacApp(child);
}
EOF
