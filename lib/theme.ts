// Themes. Midnight Glass is the look. A theme is its palette: one file in app/themes/ plus one line in THEMES below.
// The preference (a theme id, or 'auto' to follow the device) is kept per device in localStorage. The inline script at the
// bottom runs before the first paint, so a reload never flashes the wrong theme. How to add a theme: app/themes/README.md.
export interface ThemeDef {
  id: string;                 // the value of html[data-theme] and the selector in app/themes/<id>.css
  label: string;              // shown in Settings > Appearance
  kind: 'dark' | 'light';     // decides color-scheme, the browser bar colour and which theme Auto picks
  description: string;
}

export const THEMES: ThemeDef[] = [
  { id: 'dark', label: 'Dark', kind: 'dark', description: 'Dark Midnight Glass' },
  { id: 'light', label: 'Light', kind: 'light', description: 'Light Midnight Glass, neutral grey' },
];

export type ThemePref = string;   // a ThemeDef id or 'auto'
export const THEME_KEY = 'devflow-theme';
export type ChatStylePref = 'theme' | 'bubbles' | 'flat';
export const CHAT_STYLE_KEY = 'devflow-chat-style';
export function readChatStylePref(): ChatStylePref {
  try { const v = localStorage.getItem(CHAT_STYLE_KEY); return v === 'flat' || v === 'bubbles' ? v : 'theme'; }
  catch { return 'theme'; }
}
export function applyChatStylePref(pref: ChatStylePref): void {
  const root = document.documentElement;
  const fallback = getComputedStyle(root).getPropertyValue('--chat-style-default').trim();
  root.dataset.chatStyle = pref === 'theme' ? (fallback === 'flat' ? 'flat' : 'bubbles') : pref;
}
export function saveChatStylePref(pref: ChatStylePref): void {
  try { localStorage.setItem(CHAT_STYLE_KEY, pref); } catch { /* session only */ }
  applyChatStylePref(pref);
}

export const PARTICIPANT_COLOURS_KEY = 'devflow-participant-colours';
export function readParticipantColours(): boolean {
  try { return localStorage.getItem(PARTICIPANT_COLOURS_KEY) !== 'off'; } catch { return true; }
}
export function saveParticipantColours(on: boolean): void {
  try { localStorage.setItem(PARTICIPANT_COLOURS_KEY, on ? 'on' : 'off'); } catch { /* session only */ }
  document.documentElement.dataset.participantColours = on ? 'on' : 'off';
}
export const DEFAULT_THEME_ID = 'dark';
const BAR_COLOUR: Record<ThemeDef['kind'], string> = { dark: '#060b14', light: '#eef0f3' };

function resolve(pref: string, deviceIsLight: boolean): ThemeDef {
  const wanted = pref === 'auto' ? THEMES.find(t => t.kind === (deviceIsLight ? 'light' : 'dark')) : THEMES.find(t => t.id === pref);
  return wanted ?? THEMES.find(t => t.id === DEFAULT_THEME_ID)!;
}

export function readThemePref(): ThemePref {
  try {
    const v = window.localStorage.getItem(THEME_KEY);
    return v === 'auto' || THEMES.some(t => t.id === v) ? (v as string) : DEFAULT_THEME_ID;
  } catch { return DEFAULT_THEME_ID; }
}

export function applyThemePref(pref: ThemePref): void {
  const theme = resolve(pref, window.matchMedia('(prefers-color-scheme: light)').matches);
  const root = document.documentElement;
  root.setAttribute('data-theme', theme.id);
  root.classList.toggle('dark', theme.kind === 'dark');
  applyChatStylePref(readChatStylePref());
  document.querySelector('meta[name="theme-color"]')?.setAttribute('content', BAR_COLOUR[theme.kind]);
}

export function saveThemePref(pref: ThemePref): void {
  try { window.localStorage.setItem(THEME_KEY, pref); } catch { /* private window: the choice lasts until reload */ }
  applyThemePref(pref);
}

// The same logic as applyThemePref, as a string, generated from the registry above so the two cannot drift apart.
export const THEME_INIT_SCRIPT = `(function(){try{var T=${JSON.stringify(THEMES.map(t => ({ id: t.id, kind: t.kind })))},K='${THEME_KEY}',D='${DEFAULT_THEME_ID}',B=${JSON.stringify(BAR_COLOUR)};function p(){var v=localStorage.getItem(K);return v==='auto'||T.some(function(t){return t.id===v})?v:D}function a(){var v=p(),m=window.matchMedia('(prefers-color-scheme: light)').matches,k=m?'light':'dark',t;if(v==='auto'){t=T.filter(function(x){return x.kind===k})[0]}else{t=T.filter(function(x){return x.id===v})[0]}if(!t)t=T.filter(function(x){return x.id===D})[0];var r=document.documentElement;r.setAttribute('data-theme',t.id);r.classList.toggle('dark',t.kind==='dark');r.dataset.participantColours=localStorage.getItem('devflow-participant-colours')==='off'?'off':'on';var s=localStorage.getItem('${CHAT_STYLE_KEY}'),f=getComputedStyle(r).getPropertyValue('--chat-style-default').trim();r.dataset.chatStyle=s==='flat'||s==='bubbles'?s:(f==='flat'?'flat':'bubbles');var c=document.querySelector('meta[name="theme-color"]');if(c)c.setAttribute('content',B[t.kind])}a();document.addEventListener('DOMContentLoaded',a,{once:true});window.matchMedia('(prefers-color-scheme: light)').addEventListener('change',function(){if(p()==='auto')a()});window.addEventListener('storage',function(e){if(e.key==='devflow-participant-colours'||e.key===K||e.key==='${CHAT_STYLE_KEY}')a()})}catch(e){}})();`;
