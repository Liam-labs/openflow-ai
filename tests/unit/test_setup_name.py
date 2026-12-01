import base64
import importlib.util
import io
import json
from pathlib import Path
import tempfile
import time
import unittest
from unittest.mock import patch
import urllib.error

from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PublicKey

spec = importlib.util.spec_from_file_location('setup_name', Path(__file__).parents[2] / 'scripts/setup-name.py')
client = importlib.util.module_from_spec(spec)
spec.loader.exec_module(client)


class SetupNameTests(unittest.TestCase):
    def test_claim_confirm_and_signed_update_preserve_key_without_publishing_token(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            state, web, public = root / 'private', root / 'web', root / 'address.json'
            token = 'one_time_proof_token_with_32_characters'
            name = 'calm-otter-4821.my.openflow-ai.com'
            captured = {}

            def api(registry, endpoint, payload=None):
                if endpoint == '/v1/claim':
                    captured['key'] = Ed25519PublicKey.from_public_bytes(base64.urlsafe_b64decode(payload['public_key'] + '='))
                    return {'name': name, 'token': token, 'expires_in': 600}
                if endpoint.startswith('/v1/status'):
                    return {'name': name, 'state': 'active' if captured.get('active') else 'pending', 'pointed': True}
                signature = base64.urlsafe_b64decode(payload['signature'] + '==')
                if endpoint == '/v1/confirm':
                    self.assertEqual((web / '.well-known/openflow-claim').read_text(), token)
                    captured['key'].verify(signature, f'openflow-names/confirm\n{name}\n{token}'.encode())
                    captured['active'] = True
                else:
                    captured['key'].verify(signature, f"openflow-names/update\n{name}\n{payload['ip']}\n{payload['ts']}\n{payload['nonce']}".encode())
                return {'name': name, 'state': 'active'}

            def run(action, ip='8.8.8.8'):
                return client.run(action, state, web, public, 'https://names.example.com', 'my.openflow-ai.com', ip, api)

            self.assertEqual(run('claim')['state'], 'pending')
            key = (state / 'install-key.pem').read_bytes()
            self.assertNotIn(token, public.read_text())
            self.assertEqual((state / 'install-key.pem').stat().st_mode & 0o777, 0o600)
            self.assertEqual(run('confirm')['state'], 'active')
            self.assertFalse((web / '.well-known/openflow-claim').exists())
            self.assertNotIn('token', json.loads((state / 'claim.json').read_text()))
            # A retry reconciles the active claim without another confirm or name request.
            self.assertEqual(run('confirm')['state'], 'active')
            self.assertEqual(run('update', '1.1.1.1')['ip'], '1.1.1.1')
            self.assertEqual((state / 'install-key.pem').read_bytes(), key)

    def test_interrupted_claim_is_not_replayed(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            calls = []

            def api(*args):
                calls.append(args)
                raise TimeoutError('request timed out')

            args = ('claim', root / 'private', root / 'web', root / 'address.json',
                    'https://names.example.com', 'my.openflow-ai.com', '8.8.8.8', api)
            with self.assertRaises(TimeoutError):
                client.run(*args)
            with self.assertRaisesRegex(ValueError, 'outcome unknown'):
                client.run(*args)
            self.assertEqual(len(calls), 1)

    def claim_args(self, root, api, action='claim'):
        return (action, root / 'private', root / 'web', root / 'address.json',
                'https://names.example.com', 'my.openflow-ai.com', '8.8.8.8', api)

    @staticmethod
    def accepting(*args):
        return {'name': 'calm-otter-4821.my.openflow-ai.com', 'token': 'x' * 32, 'expires_in': 600}

    def test_each_refusal_says_why_and_what_to_do_without_repeating_the_servers_text(self):
        cases = [(429, 'rate_limited', 'source_limit', 'Wait a day, then run the same install command again'),
                 (429, 'rate_limited', 'full', 'paused because many were made this week. Wait a few days'),
                 (400, 'unreachable', '', "Open ports 80 and 443 in your provider's firewall"),
                 (403, 'token_mismatch', '', 'Stop the other web server'),
                 (403, 'suspended', '', 'open an issue at https://github.com/'),
                 (500, 'server_error', '', 'refused the request (HTTP 500). Wait an hour')]
        for status, code, reason, expected in cases:
            with self.subTest(code=code, reason=reason):
                body = json.dumps({'error': {'code': code, 'reason': reason, 'message': 'SECRET-SERVER-TEXT'}}).encode()
                failure = urllib.error.HTTPError('https://names.example.com/v1/claim', status, 'no', {}, io.BytesIO(body))
                with patch.object(client.urllib.request.OpenerDirector, 'open', side_effect=failure), \
                     self.assertRaises(client.Refused) as raised:
                    client.request('https://names.example.com', '/v1/claim', {})
                self.assertIn(expected, str(raised.exception))
                self.assertNotIn('SECRET-SERVER-TEXT', str(raised.exception))

    def test_a_refused_claim_can_be_run_again(self):
        for refusal in (client.Refused(429, 'rate_limited', 'source_limit'), client.Refused(429, 'rate_limited', 'full'),
                        client.Refused(503, 'no_name')):
            with self.subTest(refusal=refusal.reason or refusal.code), tempfile.TemporaryDirectory() as temporary:
                root = Path(temporary)

                def refused(*args):
                    raise refusal

                with self.assertRaises(client.Refused):
                    client.run(*self.claim_args(root, refused))
                self.assertEqual(client.run(*self.claim_args(root, self.accepting))['state'], 'pending')

    def test_a_cut_off_claim_is_asked_again_only_after_the_service_has_dropped_it(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)

            def cut_off(*args):
                raise TimeoutError('request timed out')

            with self.assertRaises(TimeoutError):
                client.run(*self.claim_args(root, cut_off))
            with self.assertRaisesRegex(ValueError, 'Wait 15 minutes'):
                client.run(*self.claim_args(root, self.accepting))
            with patch.object(client.time, 'time', return_value=time.time() + client.CLAIM_RETRY_AFTER + 1):
                self.assertEqual(client.run(*self.claim_args(root, self.accepting))['state'], 'pending')

    def test_a_claim_that_ran_out_is_replaced_unless_it_became_active(self):
        for current, claims in (({'state': 'expired'}, 2), (client.Refused(404, 'unknown_name'), 2), ({'state': 'active'}, 1)):
            with self.subTest(current=str(current)), tempfile.TemporaryDirectory() as temporary:
                root = Path(temporary)
                calls = []

                def api(registry, endpoint, payload=None):
                    calls.append(endpoint)
                    if endpoint == '/v1/claim':
                        return self.accepting()
                    if isinstance(current, Exception):
                        raise current
                    return current

                client.run(*self.claim_args(root, api))
                with patch.object(client.time, 'time', return_value=time.time() + 601):
                    client.run(*self.claim_args(root, api))
                self.assertEqual(calls.count('/v1/claim'), claims)

    def test_active_claim_unknown_or_released_on_service_is_replaced_with_same_key(self):
        for service_reply in (client.Refused(404, 'unknown_name'), {'state': 'released'}):
            with self.subTest(reply=str(service_reply)), tempfile.TemporaryDirectory() as temporary:
                root = Path(temporary)
                state, web, public = root / 'private', root / 'web', root / 'address.json'
                issued = [
                    {'name': 'calm-otter-4821.my.openflow-ai.com', 'token': 'a' * 32, 'expires_in': 600},
                    {'name': 'bright-cedar-9012.my.openflow-ai.com', 'token': 'b' * 32, 'expires_in': 600},
                ]
                claim_keys = []
                lost = {'flag': False}

                def api(registry, endpoint, payload=None):
                    if endpoint == '/v1/claim':
                        claim_keys.append(payload['public_key'])
                        return issued[len(claim_keys) - 1]
                    if endpoint.startswith('/v1/status'):
                        if lost['flag'] and 'calm-otter-4821' in endpoint:
                            if isinstance(service_reply, Exception):
                                raise service_reply
                            return service_reply
                        return {'name': issued[len(claim_keys) - 1]['name'], 'state': 'pending', 'pointed': False}
                    if endpoint == '/v1/confirm':
                        return {'name': payload['name'], 'state': 'active'}
                    raise AssertionError(f'unexpected endpoint {endpoint}')

                def run(action):
                    return client.run(action, state, web, public, 'https://names.example.com', 'my.openflow-ai.com', '8.8.8.8', api)

                self.assertEqual(run('claim')['name'], 'calm-otter-4821.my.openflow-ai.com')
                self.assertEqual(run('confirm')['state'], 'active')
                key_bytes = (state / 'install-key.pem').read_bytes()

                # Service loses or releases the old name: rerunning claim+confirm gets a new name with the same key.
                lost['flag'] = True
                reclaimed = run('claim')
                self.assertEqual(reclaimed['name'], 'bright-cedar-9012.my.openflow-ai.com')
                self.assertEqual(reclaimed['state'], 'pending')
                self.assertEqual(run('confirm')['state'], 'active')
                self.assertEqual(len(claim_keys), 2)
                self.assertEqual(claim_keys[0], claim_keys[1])
                self.assertEqual((state / 'install-key.pem').read_bytes(), key_bytes)

    def test_active_claim_suspended_on_service_is_not_dropped(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            state, web, public = root / 'private', root / 'web', root / 'address.json'
            calls = []

            def api(registry, endpoint, payload=None):
                calls.append(endpoint)
                if endpoint == '/v1/claim':
                    return self.accepting()
                if endpoint.startswith('/v1/status'):
                    return {'name': 'calm-otter-4821.my.openflow-ai.com', 'state': 'suspended' if calls.count('/v1/confirm') else 'pending'}
                if endpoint == '/v1/confirm':
                    return {'name': payload['name'], 'state': 'active'}
                raise AssertionError(endpoint)

            client.run('claim', state, web, public, 'https://names.example.com', 'my.openflow-ai.com', '8.8.8.8', api)
            client.run('confirm', state, web, public, 'https://names.example.com', 'my.openflow-ai.com', '8.8.8.8', api)
            res = client.run('claim', state, web, public, 'https://names.example.com', 'my.openflow-ai.com', '8.8.8.8', api)
            self.assertEqual(res['name'], 'calm-otter-4821.my.openflow-ai.com')
            self.assertEqual(calls.count('/v1/claim'), 1)

    def test_registry_cannot_put_an_arbitrary_name_in_installer_state(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            with self.assertRaisesRegex(ValueError, 'outside'):
                client.run('claim', root / 'private', root / 'web', root / 'address.json',
                           'https://names.example.com', 'my.openflow-ai.com', '8.8.8.8',
                           lambda *args: {'name': 'evil.example.com', 'token': 'x' * 32, 'expires_in': 600})
            self.assertFalse((root / 'address.json').exists())


if __name__ == '__main__':
    unittest.main()
