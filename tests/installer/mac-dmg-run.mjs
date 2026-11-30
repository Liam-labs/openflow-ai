// Drives the installed OpenFlow Desktop app on a GitHub macOS runner against a real test VPS.
// Prints only timings and the pass or fail result. It never prints the server address, password, setup link or code.
import { _electron as electron } from 'playwright';

const app = process.env.OPENFLOW_APP;
const server = process.env.VPS_ADDRESS;
const password = process.env.VPS_ROOT_PW;
if (!app || !server || !password) { console.log('FAIL: missing OPENFLOW_APP, VPS_ADDRESS or VPS_ROOT_PW'); process.exit(2); }

const t0 = Date.now();
const mark = (step) => console.log(`T+${((Date.now() - t0) / 1000).toFixed(1)}s ${step}`);
const mask = (v) => { if (v) console.log(`::add-mask::${v}`); };
const scrub = (s) => [server, password].reduce((t, v) => t.split(v).join('***'), String(s)).replace(/https?:\/\/\S+/g, '<link>').replace(/#code=\S+/g, '#code=***');

let electronApp;
let code = 1;
try {
  electronApp = await electron.launch({ executablePath: app, args: [] });
  const win = await electronApp.firstWindow();
  await win.locator('#ask').waitFor({ state: 'visible', timeout: 60_000 });
  mark('screen 1 shown');
  await win.locator('#server').fill(server);
  await win.locator('#password').fill(password);
  await win.locator('#form button[type="submit"]').click();
  await win.locator('#working').waitFor({ state: 'visible', timeout: 30_000 });
  mark('install started');
  const ready = win.locator('#ready:not([hidden])');
  const failed = win.locator('#work-error:not([hidden])');
  const outcome = await Promise.race([
    ready.waitFor({ timeout: 1_200_000 }).then(() => 'ready'),
    failed.waitFor({ timeout: 1_200_000 }).then(() => 'error'),
  ]);
  if (outcome === 'error') {
    mark('installer showed an error');
    console.log('ERROR TEXT:', scrub(await failed.innerText()));
    throw new Error('installer error');
  }
  const title = (await win.locator('#ready-title').innerText()).trim();
  const link = (await win.locator('#link').innerText()).trim();
  const origin = new URL(link).origin;
  mask(origin); mask(new URL(link).host); mask(link);
  mark(`screen 3 shown: "${title}"`);
  if (!/Your OpenFlow is ready/i.test(title)) throw new Error('ready title did not match');
  const res = await fetch(`${origin}/login`, { redirect: 'manual' });
  mark(`/login answered ${res.status}`);
  if (res.status !== 200) throw new Error('/login was not 200');
  console.log('PASS');
  code = 0;
} catch (err) {
  console.log('FAIL:', scrub(err?.message || err));
} finally {
  await electronApp?.close().catch(() => {});
  process.exit(code);
}
