/* global window, document */
const $ = (id) => document.getElementById(id);
const ORDER = ['connect', 'secure', '1', '2', '3', 'lock'];
const logLines = [];
let warningText = '';

function show(id) {
  for (const section of ['ask', 'working', 'ready']) $(section).hidden = section !== id;
  if (id !== 'ask') $(`${id}-title`).focus();
}

/** Everything before `key` is done, `key` is in progress. */
function tick(key) {
  const at = ORDER.indexOf(key);
  for (const item of $('ticks').children) {
    const index = ORDER.indexOf(item.dataset.key);
    item.dataset.state = index < at ? 'done' : index === at ? 'active' : '';
  }
}

window.openflow.onProgress((update) => {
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
