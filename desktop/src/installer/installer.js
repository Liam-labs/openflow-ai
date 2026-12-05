/* global window, document */
const $ = (id) => document.getElementById(id);
const ORDER = ['connect', 'secure', '1', '2', '3', 'lock'];
const logLines = [];
let warningText = '';

function show(id) {
  for (const section of ['choose', 'existing', 'wsl', 'local', 'ask', 'working', 'ready']) $(section).hidden = section !== id;
  if (id !== 'ask' && id !== 'existing') $(`${id}-title`).focus();
}

/** Everything before `key` is done, `key` is in progress. */
function tick(key) {
  const at = ORDER.indexOf(key);
  for (const item of $('ticks').children) {
    const index = ORDER.indexOf(item.dataset.key);
    item.dataset.state = index < at ? 'done' : index === at ? 'active' : '';
  }
}

const LOCAL = ['unpack', 'start'];
function localTick(key, state = 'active') {
  const at = LOCAL.indexOf(key);
  for (const item of $('local-ticks').children) {
    const index = LOCAL.indexOf(item.dataset.key);
    item.dataset.state = index < at ? 'done' : index === at ? state : '';
  }
}

window.openflow.onProgress((update) => {
  if (update.type === 'stage' && LOCAL.includes(update.stage)) localTick(update.stage);
  if (update.type === 'download') $('download').textContent = `(downloading, ${update.percent}%)`;
  if (update.type === 'log' && !$('local').hidden) { const log = $('local-log'); log.textContent = (log.textContent + update.line + '\n').slice(-8000); return; }
  if (update.type === 'stage' && update.stage !== 'install') tick(update.stage);
  if (update.type === 'stage' && update.stage === 'install') tick('1');
  if (update.type === 'step' && ORDER.includes(String(update.step))) tick(String(update.step));
  if (update.type === 'fingerprint') { $('fingerprint').hidden = false; $('fingerprint').querySelector('code').textContent = update.fingerprint; }
  if (update.type === 'warning') { warningText = update.message; $('warning').hidden = false; $('warning').textContent = update.message; }
  if (update.type === 'log') {
    logLines.push(update.line);
    if (logLines.length > 200) logLines.shift();
    $('log').textContent = logLines.join('\n');
    $('log').scrollTop = $('log').scrollHeight;
  }
});

$('form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const server = $('server').value;
  const password = $('password').value;
  $('password').value = '';
  $('ask-error').hidden = true;
  $('work-error').hidden = true;
  $('warning').hidden = true;
  $('back').hidden = true;
  warningText = '';
  logLines.length = 0;
  $('log').textContent = '';
  show('working');
  tick('connect');
  const result = await window.openflow.install(server, password).catch((error) => ({ ok: false, error: error.message }));
  if (result.ok) {
    $('link').textContent = result.url;
    $('ready-warning').hidden = result.passwordOff;
    $('ready-warning').textContent = result.passwordOff ? '' : warningText;
    show('ready');
    return;
  }
  const active = $('ticks').querySelector('[data-state=active]');
  if (active) active.dataset.state = 'failed';
  $('work-error').textContent = result.error;
  $('work-error').hidden = false;
  if (result.log?.length) { $('log').textContent = result.log.join('\n'); $('details').open = true; }
  $('back').hidden = false;
});

$('back').addEventListener('click', () => { show('ask'); $('server').focus(); });
$('open').addEventListener('click', () => { void window.openflow.openApp(); });
$('link').addEventListener('click', () => { void window.openflow.openLink(); });

async function startLocal() {
  show('local');
  $('local-error').hidden = true;
  $('local-back').hidden = true;
  localTick('unpack');
  const result = await window.openflow.startLocal().catch((error) => ({ ok: false, error: error.message }));
  if (result.ok) { localTick('start', 'done'); return window.openflow.openLocal(); }
  const active = $('local-ticks').querySelector('[data-state=active]');
  if (active) active.dataset.state = 'failed';
  $('local-error').textContent = result.error;
  $('local-error').hidden = false;
  $('local-back').hidden = false;
}

$('pick-local').addEventListener('click', async () => {
  if ((await window.openflow.localState()) === 'no-wsl') return show('wsl');
  void startLocal();
});
$('pick-server').addEventListener('click', () => { $('ask-back').hidden = false; show('ask'); $('server').focus(); });
$('pick-existing').addEventListener('click', () => { $('existing-error').hidden = true; show('existing'); $('existing-url').focus(); });
$('ask-back').addEventListener('click', () => show('choose'));
$('existing-back').addEventListener('click', () => show('choose'));
$('wsl-back').addEventListener('click', () => show('choose'));
$('local-back').addEventListener('click', () => show('choose'));
$('existing-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  $('existing-error').hidden = true;
  $('existing-submit').disabled = true;
  $('existing-submit').textContent = 'Checking…';
  const result = await window.openflow.connectExisting($('existing-url').value).catch((error) => ({ ok: false, error: error.message }));
  $('existing-submit').disabled = false;
  $('existing-submit').textContent = 'Open OpenFlow';
  if (!result.ok) {
    $('existing-error').textContent = result.error;
    $('existing-error').hidden = false;
    $('existing-url').focus();
  }
});
$('wsl-go').addEventListener('click', async () => {
  $('wsl-go').disabled = true;
  $('wsl-error').hidden = true;
  const result = await window.openflow.installWsl();
  $('wsl-go').disabled = false;
  if (result.ok) { $('wsl-done').hidden = false; $('wsl-go').hidden = true; return; }
  $('wsl-error').textContent = result.error;
  $('wsl-error').hidden = false;
});

// Windows and Apple Silicon Macs offer local install too. Elsewhere, hide that choice.
void window.openflow.localState().then((state) => {
  if (state === 'unsupported') $('pick-local').hidden = true;
});
void window.openflow.localChoiceDescription().then((text) => {
  if (text) $('pick-local-desc').textContent = text;
});
