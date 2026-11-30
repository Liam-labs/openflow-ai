import importlib.util
import json
import tempfile
from pathlib import Path
from unittest.mock import patch

import pytest

ROOT = Path(__file__).resolve().parent.parent
SPEC = importlib.util.spec_from_file_location('server_address', ROOT / 'scripts/server-address.py')
sa = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(sa)


def setup_dirs(tmp: Path, source='managed'):
    state = tmp / 'state'
    state.mkdir()
    (state / 'claim.json').write_text('{}')
    public = tmp / 'install-address.json'
    public.write_text(json.dumps({'url': 'https://calm-otter-4821.my.openflow-ai.com', 'state': 'ready', 'source': source}))
    return state, public


def test_a_successful_renewal_is_recorded_and_keeps_the_address():
    with tempfile.TemporaryDirectory() as t:
        state, public = setup_dirs(Path(t))
        calls = []
        with patch.object(sa.names, 'run', side_effect=lambda *a, **k: calls.append(a[0]) or {}):
            result = sa.renew(state, public, 'https://names.openflow-ai.com', 'my.openflow-ai.com', '9.9.9.9', now=lambda: 0)
        assert calls == ['update']
        assert result == {'at': '1970-01-01T00:00:00Z', 'ok': True}
        saved = json.loads(public.read_text())
        assert saved['renewal'] == result and saved['url'].startswith('https://') and saved['state'] == 'ready'


def test_a_failed_renewal_is_recorded_with_its_reason_never_swallowed():
    with tempfile.TemporaryDirectory() as t:
        state, public = setup_dirs(Path(t))
        with patch.object(sa.names, 'run', side_effect=RuntimeError('Registry refused the request (HTTP 429)')):
            result = sa.renew(state, public, 'https://names.openflow-ai.com', 'my.openflow-ai.com', '9.9.9.9')
        assert result['ok'] is False and 'HTTP 429' in result['reason']
        assert json.loads(public.read_text())['renewal'] == result


def test_a_fallback_address_has_nothing_to_renew():
    with tempfile.TemporaryDirectory() as t:
        state, public = setup_dirs(Path(t), source='fallback')
        with patch.object(sa.names, 'run') as run:
            assert sa.renew(state, public, 'https://names.openflow-ai.com', 'my.openflow-ai.com', '9.9.9.9') == {'skipped': True}
        run.assert_not_called()


def test_the_weekly_timer_is_written_and_started():
    with tempfile.TemporaryDirectory() as t:
        units = Path(t) / 'units'
        commands = []
        unit = sa.install_renewal(Path('/var/lib/openflow-install-name/openflow-ai'), Path('/var/lib/docker/volumes/x/_data/install-address.json'),
                                  'https://names.openflow-ai.com', 'my.openflow-ai.com', unit_dir=units,
                                  run=lambda cmd, **k: commands.append(cmd))
        assert unit == 'openflow-address-renew-openflow-ai'
        timer = (units / f'{unit}.timer').read_text()
        assert 'OnCalendar=weekly' in timer and 'Persistent=true' in timer
        service = (units / f'{unit}.service').read_text()
        assert '--renew --state-dir /var/lib/openflow-install-name/openflow-ai' in service
        assert commands == [['systemctl', 'daemon-reload'], ['systemctl', 'enable', '--now', f'{unit}.timer']]


@pytest.mark.parametrize('state_dir,registry', [(Path('/tmp/a b'), 'https://names.openflow-ai.com'),
                                                (Path('/tmp/ok'), 'https://names.openflow-ai.com/;rm -rf /')])
def test_the_timer_refuses_unsafe_paths_and_registries(state_dir, registry):
    with tempfile.TemporaryDirectory() as t, pytest.raises(ValueError):
        sa.install_renewal(state_dir, Path('/tmp/x.json'), registry, 'my.openflow-ai.com', unit_dir=Path(t), run=lambda *a, **k: None)
