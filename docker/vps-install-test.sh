#!/bin/bash
# `install.sh --server` in a clean container of one release, with a stub HTTPS names registry.
# Usage: docker/vps-install-test.sh [IMAGE]   (debian:12, debian:13, ubuntu:22.04, ubuntu:24.04 or ubuntu:26.04)
# The packages are real: they come from the same sources a new server uses. Then docker, caddy and systemctl are
# stubbed (a container has no daemons) while setup-server runs: clone, name claim, setup code, OPENFLOW_RESULT, re-run.
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
IMAGE="${1:-debian:12}"

docker run --rm \
  -v "${REPO_ROOT}:/src:ro" \
  "$IMAGE" \
  bash -euo pipefail -c '
export DEBIAN_FRONTEND=noninteractive
# A new server has none of what OpenFlow needs. Git, Python and cryptography are added here only to build the test
# fixtures below; Docker, Compose and Caddy are left for install.sh, which is what this checks.
apt-get update -qq
apt-get install -y -qq git python3 python3-cryptography ca-certificates curl >/dev/null
! command -v docker && ! command -v caddy

# Prepare local origin git repo from mounted source working tree
mkdir -p /tmp/work
cp -a /src/install.sh /src/scripts /src/docker /src/docker-compose.yml /tmp/work/
# setup-server is wrapped: first it proves the installed programs run, then it puts the daemon stubs in front.
mv /tmp/work/scripts/setup-server /tmp/work/scripts/setup-server.real
cat >/tmp/work/scripts/setup-server <<'"'"'SH'"'"'
#!/bin/sh
set -eu
/usr/bin/docker --version
/usr/bin/docker compose version
/usr/bin/docker buildx version
/usr/bin/caddy version
echo REAL_SERVER_PACKAGES_OK
PATH="/tmp/fake-bin:$PATH" exec "$(dirname "$0")/setup-server.real" "$@"
SH
chmod +x /tmp/work/scripts/setup-server
git -C /tmp/work init -q -b main
git -C /tmp/work config user.name "Test"
git -C /tmp/work config user.email "test@example.com"
git -C /tmp/work add .
git -C /tmp/work commit -q -m "snapshot"
git clone -q --bare /tmp/work /tmp/origin.git

# Generate a self-signed cert for 127.0.0.1 so setup-name.py keeps strict HTTPS validation
python3 - <<'"'"'PY'"'"'
import datetime, ipaddress
from pathlib import Path
from cryptography import x509
from cryptography.x509.oid import NameOID
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import rsa

key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
subject = issuer = x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, "127.0.0.1")])
now = datetime.datetime.now(datetime.timezone.utc)
cert = (
    x509.CertificateBuilder()
    .subject_name(subject)
    .issuer_name(issuer)
    .public_key(key.public_key())
    .serial_number(x509.random_serial_number())
    .not_valid_before(now - datetime.timedelta(minutes=5))
    .not_valid_after(now + datetime.timedelta(days=1))
    .add_extension(x509.SubjectAlternativeName([x509.IPAddress(ipaddress.IPv4Address("127.0.0.1"))]), critical=False)
    .sign(key, hashes.SHA256())
)
Path("/tmp/stub-key.pem").write_bytes(key.private_bytes(serialization.Encoding.PEM, serialization.PrivateFormat.TraditionalOpenSSL, serialization.NoEncryption()))
Path("/tmp/stub-cert.pem").write_bytes(cert.public_bytes(serialization.Encoding.PEM))
PY

# Stub HTTPS names registry on https://127.0.0.1:18787
cat >/tmp/stub_registry.py <<'"'"'PY'"'"'
import json, ssl
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path

LOG = Path("/tmp/registry-calls.jsonl")
STATE = {"claims": 0, "state": "pending", "name": "calm-otter-4821.my.openflow-ai.com"}

class Handler(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass
    def _send(self, code, payload):
        body = json.dumps(payload).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)
    def do_GET(self):
        if self.path == "/v1/health":
            self._send(200, {"ok": True})
        elif self.path.startswith("/v1/status"):
            self._send(200, {"name": STATE["name"], "state": STATE["state"], "ip": "9.9.9.9"})
        else:
            self._send(404, {"error": "not found"})
    def do_POST(self):
        length = int(self.headers.get("Content-Length", "0"))
        body = json.loads(self.rfile.read(length).decode() or "{}")
        with LOG.open("a") as f:
            f.write(json.dumps({"path": self.path, "body": body}) + "\n")
        if self.path == "/v1/claim":
            STATE["claims"] += 1
            STATE["state"] = "pending"
            self._send(200, {
                "name": STATE["name"],
                "token": "stub-challenge-token-0123456789abcdef",
                "expires_in": 600,
                "state": "pending",
            })
        elif self.path == "/v1/confirm":
            STATE["state"] = "active"
            self._send(200, {"name": STATE["name"], "state": "active"})
        elif self.path == "/v1/update":
            self._send(200, {"name": STATE["name"], "state": "active"})
        else:
            self._send(404, {"error": "unknown"})

server = HTTPServer(("127.0.0.1", 18787), Handler)
ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
ctx.load_cert_chain("/tmp/stub-cert.pem", "/tmp/stub-key.pem")
server.socket = ctx.wrap_socket(server.socket, server_side=True)
server.serve_forever()
PY
python3 /tmp/stub_registry.py &
REG_PID=$!
trap "kill $REG_PID 2>/dev/null || true" EXIT
export SSL_CERT_FILE="/tmp/stub-cert.pem"

# Stub docker, caddy, systemctl so the full install.sh --server -> setup-server -> server-address -> setup-code chain runs inside the container
mkdir -p /tmp/fake-bin /tmp/appdata /etc/caddy /run/lock
cat >/tmp/fake-bin/caddy <<'"'"'SH'"'"'
#!/bin/sh
exit 0
SH
cat >/tmp/fake-bin/systemctl <<'"'"'SH'"'"'
#!/bin/sh
exit 0
SH
cat >/tmp/fake-bin/docker <<'"'"'SH'"'"'
#!/bin/sh
case "$1 $2" in
  "compose version") echo "Docker Compose version v2.29.0"; exit 0 ;;
  "volume create") mkdir -p /tmp/appdata; exit 0 ;;
  "volume inspect") echo "/tmp/appdata"; exit 0 ;;
  "build "*) exit 0 ;;
  "run "*) exit 0 ;;
  "compose "*) exit 0 ;;
esac
exit 0
SH
chmod +x /tmp/fake-bin/caddy /tmp/fake-bin/systemctl /tmp/fake-bin/docker

# Override only the public-port-443 TLS check for the stub host (keeps registry TLS real via SSL_CERT_FILE)
mkdir -p /tmp/pyhook
cat >/tmp/pyhook/sitecustomize.py <<'"'"'PY'"'"'
import socket, ssl
_orig_getaddrinfo = socket.getaddrinfo
def _fake_getaddrinfo(host, port, *args, **kwargs):
    if host == "calm-otter-4821.my.openflow-ai.com" and port == 443:
        return [(socket.AF_INET, socket.SOCK_STREAM, 6, "", ("9.9.9.9", 443))]
    return _orig_getaddrinfo(host, port, *args, **kwargs)
socket.getaddrinfo = _fake_getaddrinfo

class _DummySock:
    def __enter__(self): return self
    def __exit__(self, *a): return False
_orig_create = socket.create_connection
def _fake_create(addr, *args, **kwargs):
    if addr == ("9.9.9.9", 443):
        return _DummySock()
    return _orig_create(addr, *args, **kwargs)
socket.create_connection = _fake_create

_orig_ctx = ssl.create_default_context
def _fake_ctx(*a, **kw):
    real = _orig_ctx(*a, **kw)
    orig_wrap = real.wrap_socket
    def wrap(sock, server_hostname=None, **wkw):
        if isinstance(sock, _DummySock) and server_hostname == "calm-otter-4821.my.openflow-ai.com":
            return _DummySock()
        return orig_wrap(sock, server_hostname=server_hostname, **wkw)
    real.wrap_socket = wrap
    return real
ssl.create_default_context = _fake_ctx
PY
export PYTHONPATH="/tmp/pyhook"

# Run 1: bare install
OUT1=$(OPENFLOW_REPO_URL="file:///tmp/origin.git" OPENFLOW_DIR="/opt/openflow-ai" \
  sh /src/install.sh --server --image openflow-ai:test --registry https://127.0.0.1:18787 --ip 9.9.9.9)
echo "$OUT1"
echo "$OUT1" | grep -qx REAL_SERVER_PACKAGES_OK
LINE1=$(echo "$OUT1" | grep "^OPENFLOW_RESULT " | tail -n 1)
python3 - "$LINE1" <<'"'"'PY'"'"'
import json, sys
from pathlib import Path
payload = json.loads(sys.argv[1].split(" ", 1)[1])
assert payload["url"] == "https://calm-otter-4821.my.openflow-ai.com", payload
assert isinstance(payload["setupCode"], str) and len(payload["setupCode"]) >= 20, payload
code_file = Path("/tmp/appdata/setup-code.json")
assert code_file.exists() and (code_file.stat().st_mode & 0o777) == 0o600
calls = [json.loads(l) for l in Path("/tmp/registry-calls.jsonl").read_text().splitlines()]
assert sum(1 for c in calls if c["path"] == "/v1/claim") == 1, calls
PY

# The weekly renewal timer is installed, and one run of its command checks in with the registry and records the result.
UNIT=/etc/systemd/system/openflow-address-renew-openflow-ai
grep -qx "OnCalendar=weekly" "$UNIT.timer"
grep -q -- "--renew" "$UNIT.service"
EXEC=$(sed -n "s/^ExecStart=//p" "$UNIT.service")
$EXEC --ip 9.9.9.9
python3 - <<'"'"'PY'"'"'
import json
from pathlib import Path
calls = [json.loads(l) for l in Path("/tmp/registry-calls.jsonl").read_text().splitlines()]
assert sum(1 for c in calls if c["path"] == "/v1/update") >= 1, calls
renewal = json.loads(Path("/tmp/appdata/install-address.json").read_text())["renewal"]
assert renewal["ok"] is True, renewal
print("ADDRESS_RENEWAL_OK")
PY

# The dashboard update path/service units and initial idle status file are installed.
UPDATE_UNIT=/etc/systemd/system/openflow-update-openflow-ai
grep -qx "PathChanged=/tmp/appdata/update-request.json" "$UPDATE_UNIT.path"
grep -q -- "scripts/server-update.py" "$UPDATE_UNIT.service"
! grep -q -- "--image" "$UPDATE_UNIT.service"
python3 - <<'"'"'PY'"'"'
import json
from pathlib import Path
status = json.loads(Path("/tmp/appdata/update-status.json").read_text())
assert status["updater"] == 1 and status["state"] == "idle", status
print("SERVER_UPDATE_UNITS_OK")
PY

# Run 2: idempotent rerun must reuse the existing claim (still only 1 /v1/claim call)
OUT2=$(OPENFLOW_REPO_URL="file:///tmp/origin.git" OPENFLOW_DIR="/opt/openflow-ai" \
  sh /src/install.sh --server --image openflow-ai:test --registry https://127.0.0.1:18787 --ip 9.9.9.9)
echo "$OUT2"
echo "$OUT2" | grep -q "Required server packages are already installed"
LINE2=$(echo "$OUT2" | grep "^OPENFLOW_RESULT " | tail -n 1)
python3 - "$LINE2" <<'"'"'PY'"'"'
import json, sys
from pathlib import Path
payload = json.loads(sys.argv[1].split(" ", 1)[1])
assert payload["url"] == "https://calm-otter-4821.my.openflow-ai.com", payload
calls = [json.loads(l) for l in Path("/tmp/registry-calls.jsonl").read_text().splitlines()]
assert sum(1 for c in calls if c["path"] == "/v1/claim") == 1, f"expected 1 claim, got {calls}"
print("VPS_INSTALL_SMOKE_OK")
PY
'