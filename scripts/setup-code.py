#!/usr/bin/env python3
"""Issue a first-login code on the server. Only its hash is stored. Run before startup or to renew an expired code."""
import argparse
import hashlib
import importlib.util
import json
from pathlib import Path
import secrets
import time


def _installer(repo: Path):
    spec = importlib.util.spec_from_file_location("installer", repo / "scripts/setup.py")
    installer = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(installer)
    return installer


def _data_dir(repo: Path, installer, data_dir: Path | None) -> Path:
    if data_dir is not None:
        return data_dir
    values = installer.parse_env((repo / ".env").read_text())
    data = Path(values.get("DEVFLOW_APP_DATA_DIR") or ".AppData")
    return data if data.is_absolute() else repo / data


def has_password(data: Path) -> bool:
    auth = data / "dashboard-auth.json"
    return auth.exists() and bool(json.loads(auth.read_text()).get("password"))


def has_unexpired_code(data: Path, now_ms: int | None = None) -> bool:
    """True while setup-code.json holds a code that has not expired. A missing or unreadable file counts as no code."""
    try:
        stored = json.loads((data / "setup-code.json").read_text())
    except (OSError, ValueError):
        return False
    if not isinstance(stored, dict) or not isinstance(stored.get("hash"), str) or not isinstance(stored.get("expiresAt"), (int, float)):
        return False
    return stored["expiresAt"] > (time.time() * 1000 if now_ms is None else now_ms)


def issue(repo: Path, data_dir: Path | None = None, if_missing: bool = False) -> str | None:
    """A new code, or None when the owner already has a password.

    With if_missing, also None while an unexpired code exists. Only a code's hash is stored, so it cannot be shown again,
    and replacing it would break the code the installer already printed. The container runs this on every start.
    """
    installer = _installer(repo)
    data = _data_dir(repo, installer, data_dir)
    data.mkdir(parents=True, exist_ok=True)
    if has_password(data) or (if_missing and has_unexpired_code(data)):
        return None
    code = secrets.token_urlsafe(32)
    installer.write_private(data / "setup-code.json", json.dumps({"hash": hashlib.sha256(code.encode()).hexdigest(), "expiresAt": int(time.time() * 1000) + 3600000}))
    return code


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--repo", type=Path, default=Path(__file__).resolve().parent.parent)
    parser.add_argument("--data-dir", type=Path, help="Issue the setup code directly into this appdata directory (no .env required)")
    parser.add_argument("--if-missing", action="store_true", help="Keep an unexpired code instead of replacing it (the container runs this on every start)")
    args = parser.parse_args()
    code = issue(args.repo, data_dir=args.data_dir, if_missing=args.if_missing)
    if code:
        print(code)
    elif has_password(_data_dir(args.repo, _installer(args.repo), args.data_dir)):
        print("A login already exists. No setup code issued.")
    else:
        print("The setup code from the installer is still valid. Use that code.")
        print("If you no longer have it, run: docker compose exec openflow python3 scripts/setup-code.py")
