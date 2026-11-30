import hashlib
import importlib.util
import json
import shutil
import tempfile
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
SPEC = importlib.util.spec_from_file_location('setup_code', ROOT / 'scripts/setup-code.py')
module = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(module)


def test_issued_code_is_hashed_private_expiring_and_never_replaces_password():
    with tempfile.TemporaryDirectory() as temp:
        repo = Path(temp)
        (repo / 'scripts').mkdir()
        shutil.copy(ROOT / 'scripts/setup.py', repo / 'scripts/setup.py')
        (repo / '.env').write_text('DEVFLOW_APP_DATA_DIR=.AppData\n')
        (repo / '.AppData').mkdir()
        code = module.issue(repo)
        target = repo / '.AppData/setup-code.json'
        issued = json.loads(target.read_text())
        assert issued['hash'] == hashlib.sha256(code.encode()).hexdigest()
        assert code not in target.read_text()
        assert 3590000 < issued['expiresAt'] - time.time() * 1000 <= 3600000
        assert target.stat().st_mode & 0o777 == 0o600
        (repo / '.AppData/dashboard-auth.json').write_text(json.dumps({'password': {'hash': 'existing'}}))
        before = target.read_bytes()
        assert module.issue(repo) is None
        assert target.read_bytes() == before


def test_issued_code_supports_explicit_data_dir_without_env():
    with tempfile.TemporaryDirectory() as temp:
        data_dir = Path(temp) / 'appdata'
        code = module.issue(ROOT, data_dir=data_dir)
        assert isinstance(code, str) and len(code) >= 20
        target = data_dir / 'setup-code.json'
        issued = json.loads(target.read_text())
        assert issued['hash'] == hashlib.sha256(code.encode()).hexdigest()
        assert target.stat().st_mode & 0o777 == 0o600
        (data_dir / 'dashboard-auth.json').write_text(json.dumps({'password': {'hash': 'existing'}}))
        assert module.issue(ROOT, data_dir=data_dir) is None


def test_if_missing_keeps_an_unexpired_code_and_replaces_an_expired_one():
    with tempfile.TemporaryDirectory() as temp:
        data_dir = Path(temp) / 'appdata'
        first = module.issue(ROOT, data_dir=data_dir)
        target = data_dir / 'setup-code.json'
        before = target.read_bytes()
        # The container start: the installer's code is still valid, so it is kept.
        assert module.issue(ROOT, data_dir=data_dir, if_missing=True) is None
        assert target.read_bytes() == before
        assert json.loads(before)['hash'] == hashlib.sha256(first.encode()).hexdigest()
        # Without the option (the documented way to get a new code), it is replaced.
        second = module.issue(ROOT, data_dir=data_dir)
        assert second and second != first
        # Expired: the container start issues a fresh one.
        target.write_text(json.dumps({'hash': json.loads(target.read_text())['hash'], 'expiresAt': int(time.time() * 1000) - 1}))
        third = module.issue(ROOT, data_dir=data_dir, if_missing=True)
        assert third and json.loads(target.read_text())['hash'] == hashlib.sha256(third.encode()).hexdigest()


def test_if_missing_treats_a_damaged_file_as_no_code_and_never_issues_after_a_password():
    with tempfile.TemporaryDirectory() as temp:
        data_dir = Path(temp) / 'appdata'
        data_dir.mkdir()
        (data_dir / 'setup-code.json').write_text('{not json')
        assert module.issue(ROOT, data_dir=data_dir, if_missing=True)
        (data_dir / 'dashboard-auth.json').write_text(json.dumps({'password': {'hash': 'existing'}}))
        (data_dir / 'setup-code.json').unlink()
        assert module.issue(ROOT, data_dir=data_dir, if_missing=True) is None
        assert not (data_dir / 'setup-code.json').exists()
