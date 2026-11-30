#!/usr/bin/env bash
# Checks the image CI publishes (Dockerfile --target published) the way a stranger meets it:
#   1. Claude Code and Antigravity are not in the image, and the start fetches them from their makers.
#   2. The setup page answers with nothing built on this machine.
#   3. With the network switched off, the app still starts and shared memory turns on and finds a memory.
#   docker/published-test.sh IMAGE
# Uses its own container names (openflow-published-test-*) and removes them at the end.
set -uo pipefail
cd "$(dirname "$0")/.."
image=${1:?usage: docker/published-test.sh IMAGE}
name="openflow-published-test-$$"
fail=0
ok()  { echo "  ok    $*"; }
bad() { echo "  FAIL  $*"; fail=1; }
cleanup() { docker rm -f "$name-online" "$name-offline" >/dev/null 2>&1; docker volume rm "$name-data" >/dev/null 2>&1; }
trap cleanup EXIT
seccomp=(--security-opt "seccomp=$PWD/docker/chromium-seccomp.json")

# Bounded wait for the start to finish, read inside the container so it also works with no network.
wait_setup() {
  local _
  for _ in $(seq 1 100); do
    [ "$(docker exec "$1" curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:3000/setup 2>/dev/null)" = 200 ] && return 0
    [ "$(docker inspect --format '{{.State.Running}}' "$1" 2>/dev/null)" = true ] || return 1
    sleep 3
  done
  return 1
}

absent=$(docker run --rm --entrypoint sh "$image" -c 'command -v claude; command -v agy; true')
[ -z "$absent" ] && ok "Claude Code and Antigravity are not in the image" || bad "the image carries: $absent"
docker run --rm --entrypoint sh "$image" -c 'command -v codex >/dev/null' && ok "Codex is in the image" || bad "Codex is missing"

docker run -d --name "$name-online" -v "$name-data:/data" "${seccomp[@]}" "$image" >/dev/null
if wait_setup "$name-online"; then
  ok "the setup page answers"
  docker exec "$name-online" sh -c 'claude --version && agy --version' >/dev/null 2>&1 && ok "the first start fetched Claude Code and Antigravity" \
    || bad "Claude Code or Antigravity is missing after the first start: $(docker logs "$name-online" 2>&1 | grep -E 'Fetching|Could not' | tr '\n' ' ')"
  docker exec "$name-online" bash -lc 'command -v claude && command -v agy' >/dev/null && ok "both are found from a login shell" || bad "not on a login shell's PATH"
else
  bad "the setup page did not answer"; docker logs --tail 30 "$name-online"
fi

docker run -d --name "$name-offline" --network none "${seccomp[@]}" "$image" >/dev/null
if wait_setup "$name-offline"; then
  ok "with no network the app still starts"
  post() { docker exec "$name-offline" curl -s -X POST http://127.0.0.1:3000/api/wizards/memory -H 'Content-Type: application/json' -H 'Origin: http://127.0.0.1:3000' --data "$1"; }
  enabled=$(post '{"action":"enable"}')
  grep -q '"success":true' <<< "$enabled" && grep -q '"model":"light"' <<< "$enabled" && ok "shared memory turns on with no network" || bad "memory enable: ${enabled:0:300}"
  proved=$(post '{"action":"prove"}')
  grep -q '"ok":true' <<< "$proved" && ok "a real search finds the right memory with no network" || bad "memory proof: ${proved:0:400}"
else
  bad "with no network the app did not start"; docker logs --tail 30 "$name-offline"
fi
exit "$fail"
