// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { SetupEntry } from '@/components/setup/SetupEntry';
vi.mock('@/components/SetupWizard', () => ({ SetupWizard: () => createElement('h1', null, 'Protected wizard') }));
let host: HTMLDivElement;
let root: Root;
const fetchMock = vi.fn();
const reply = (body: unknown, ok = true) => ({ ok, json: async () => body });
beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  fetchMock.mockReset();
  vi.stubGlobal('fetch', fetchMock);
  host = document.createElement('div'); document.body.append(host); root = createRoot(host);
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); vi.unstubAllGlobals(); });
async function render() { await act(async () => root.render(createElement(SetupEntry))); }
async function input(id: string, value: string) {
  await act(async () => {
    const element = host.querySelector<HTMLInputElement>(`#${id}`)!;
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(element, value);
    element.dispatchEvent(new Event('input', { bubbles: true }));
  });
}
async function submit() {
  await input('setup-code', 'sample-code');
  await input('setup-password', 'several ordinary words');
  await input('setup-password-confirm', 'several ordinary words');
  await act(async () => { host.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })); });
}
it('loads the ordinary wizard for local installs', async () => {
  fetchMock.mockResolvedValue(reply({ serverMode: false, needsSetup: true }));
  await render(); expect(host.textContent).toContain('Protected wizard');
});
it('requires the first login before mounting a server wizard', async () => {
  fetchMock.mockResolvedValue(reply({ serverMode: true, needsSetup: true }));
  await render(); expect(host.textContent).toContain('Create your login'); expect(host.textContent).not.toContain('Protected wizard');
});
it('directs a configured server to sign in, and allows an existing session', async () => {
  fetchMock.mockResolvedValueOnce(reply({ serverMode: true, needsSetup: false })).mockResolvedValueOnce(reply({ signedIn: false }));
  await render(); expect(host.querySelector('a')?.getAttribute('href')).toBe('/login?next=%2Fsetup');
});
it('resumes a server wizard with an existing session', async () => {
  fetchMock.mockResolvedValueOnce(reply({ serverMode: true, needsSetup: false })).mockResolvedValueOnce(reply({ signedIn: true }));
  await render(); expect(host.textContent).toContain('Protected wizard');
});
it('does not bypass a failed status check and lets the person retry', async () => {
  fetchMock.mockResolvedValueOnce(reply({}, false)).mockResolvedValueOnce(reply({ serverMode: false, needsSetup: true }));
  await render(); expect(host.textContent).not.toContain('Protected wizard');
  await act(async () => host.querySelector('button')!.click());
  expect(host.textContent).toContain('Protected wizard');
});
it('posts the agreed contract and opens the wizard only with a verified session', async () => {
  fetchMock.mockResolvedValueOnce(reply({ serverMode: true, needsSetup: true })).mockResolvedValueOnce(reply({ ok: true })).mockResolvedValueOnce(reply({ signedIn: true }));
  await render(); await submit();
  expect(fetchMock.mock.calls[1][0]).toBe('/api/auth/setup');
  expect(JSON.parse(fetchMock.mock.calls[1][1].body)).toEqual({ code: 'sample-code', newPassword: 'several ordinary words' });
  expect(host.textContent).toContain('Protected wizard');
});
it('does not advance when the browser did not retain its session cookie', async () => {
  fetchMock.mockResolvedValueOnce(reply({ serverMode: true, needsSetup: true })).mockResolvedValueOnce(reply({ ok: true })).mockResolvedValueOnce(reply({ signedIn: false }));
  await render(); await submit();
  expect(host.textContent).not.toContain('Protected wizard'); expect(host.textContent).toContain('could not start a session');
  expect(host.querySelector('a')?.getAttribute('href')).toBe('/login?next=%2Fsetup');
});
it.each([
  ['invalid_code', 'invalid or has expired'],
  ['already_configured', 'A login already exists'],
  ['throttled', 'Wait 90 seconds'],
  ['bad_password', 'Use a longer password.'],
])('keeps %s refusal on the login screen', async (code, expected) => {
  fetchMock.mockResolvedValueOnce(reply({ serverMode: true, needsSetup: true })).mockResolvedValueOnce(reply({ code, error: 'Use a longer password.', retryAfterSeconds: 90 }, false));
  await render(); await submit(); expect(host.textContent).toContain(expected); expect(host.textContent).not.toContain('Protected wizard');
});

it('protects a shared Connections child and retains its sign-in return address', async () => {
  fetchMock.mockResolvedValueOnce(reply({serverMode:true,needsSetup:false})).mockResolvedValueOnce(reply({signedIn:false}));
  await act(async () => root.render(createElement(SetupEntry, {nextPath:'/setup/connections'}, createElement('p',null,'Protected connections'))));
  expect(host.textContent).not.toContain('Protected connections');
  expect(host.querySelector('a')?.getAttribute('href')).toBe('/login?next=%2Fsetup%2Fconnections');
});

it('shows the shared Connections child after authenticated setup checks', async () => {
  fetchMock.mockResolvedValueOnce(reply({serverMode:true,needsSetup:false})).mockResolvedValueOnce(reply({signedIn:true}));
  await act(async () => root.render(createElement(SetupEntry, {nextPath:'/setup/connections'}, createElement('p',null,'Protected connections'))));
  expect(host.textContent).toContain('Protected connections');
});

// The first-login link: <server>/setup#code=<code>
const LINK_CODE = 'A1b2-C3d4_E5f6g7H8i9J0k1L2m3N4o5P6q7R8s9T0u';
const field = (id: string) => host.querySelector<HTMLInputElement>(`#${id}`)!;
it('fills the code from the link, clears it from the address bar and needs only a password', async () => {
  window.history.replaceState(null, '', `/setup#code=${LINK_CODE}`);
  fetchMock.mockResolvedValueOnce(reply({ serverMode: true, needsSetup: true })).mockResolvedValueOnce(reply({ ok: true })).mockResolvedValueOnce(reply({ signedIn: true }));
  await render();
  expect(window.location.hash).toBe('');
  expect(field('setup-code').value).toBe(LINK_CODE);
  expect(host.textContent).toContain('Filled in from your link');
  expect(document.activeElement).toBe(field('setup-password'));
  await input('setup-password', 'several ordinary words');
  await input('setup-password-confirm', 'several ordinary words');
  await act(async () => { host.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })); });
  expect(JSON.parse(fetchMock.mock.calls[1][1].body).code).toBe(LINK_CODE);
  expect(host.textContent).toContain('Protected wizard');
});
it('says an expired link code is invalid or has expired and stays on the login step', async () => {
  window.history.replaceState(null, '', `/setup#code=${LINK_CODE}`);
  fetchMock.mockResolvedValueOnce(reply({ serverMode: true, needsSetup: true })).mockResolvedValueOnce(reply({ code: 'invalid_code' }, false));
  await render();
  await input('setup-password', 'several ordinary words');
  await input('setup-password-confirm', 'several ordinary words');
  await act(async () => { host.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })); });
  expect(host.textContent).toContain('This setup code is invalid or has expired');
  expect(host.textContent).not.toContain('Protected wizard');
});
it('asks for sign-in when a spent link is opened on a server that already has a login', async () => {
  window.history.replaceState(null, '', `/setup#code=${LINK_CODE}`);
  fetchMock.mockResolvedValueOnce(reply({ serverMode: true, needsSetup: false })).mockResolvedValueOnce(reply({ signedIn: false }));
  await render();
  expect(window.location.hash).toBe('');
  expect(host.textContent).toContain('This server already has a login.');
  expect(host.querySelector('form')).toBeNull();
});
it('ignores a malformed link code', async () => {
  window.history.replaceState(null, '', '/setup#code=not%20a%20code');
  fetchMock.mockResolvedValueOnce(reply({ serverMode: true, needsSetup: true }));
  await render();
  expect(field('setup-code').value).toBe('');
  expect(window.location.hash).toBe('');
});
it('shows the command for a new setup code when the code is refused', async () => {
  fetchMock
    .mockResolvedValueOnce(reply({ serverMode: true, needsSetup: true, commands: { setupCode: 'docker exec openflow python3 scripts/setup-code.py', inFolder: false } }))
    .mockResolvedValueOnce(reply({ code: 'invalid_code' }, false));
  await render(); await submit();
  expect(host.querySelector('[role=alert]')?.textContent).toContain('invalid or has expired');
  expect(host.querySelector('details')?.open).toBe(true);
  expect(host.querySelector('details code')?.textContent).toBe('docker exec openflow python3 scripts/setup-code.py');
});
