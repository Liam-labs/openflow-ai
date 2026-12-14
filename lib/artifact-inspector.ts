/**
 * The sandboxed page of an HTML artifact: its Content-Security-Policy, and the small inspector script added to it.
 *
 * The page is agent-made, so it is untrusted code. It is shown with `sandbox allow-scripts` and no `allow-same-origin`, which gives it an
 * opaque origin: no cookies, no storage, no DevFlow pages. `connect-src 'none'` also stops it calling DevFlow's own API, which would
 * otherwise treat a request from the owner's browser as trusted. (next.config.ts sends this CSP for `/api/artifacts/:id/page`: the global
 * CSP rule there would replace one set by the route.)
 *
 * The inspector lets the owner pick one or several elements in the page (both sandboxed HTML artifacts and allow-listed live dev apps
 * via `/devflow-inspector.js`). It talks to the panel with postMessage only. Messages are `{ devflow: 'artifact', v: 1, type, ... }`.
 * Frame to panel: `ready`, `select`, `inspect-ended`, `zoomed`. Panel to frame: `inspect`, `highlight`, `zoom`, `zoom-reset`.
 * The script also zooms the page: Ctrl + wheel (or a trackpad pinch) inside the frame changes the page zoom between 50% and 800%.
 */

export const ARTIFACT_PAGE_CSP = [
  'sandbox allow-scripts',
  "default-src 'none'",
  "script-src 'unsafe-inline' 'unsafe-eval' https:",
  "style-src 'unsafe-inline' https:",
  'img-src data: blob: https:',
  'media-src data: blob: https:',
  'font-src data: https:',
  "connect-src 'none'",
  "frame-src 'none'",
  "form-action 'none'",
  "base-uri 'none'",
  "frame-ancestors 'self'",
].join('; ');

export const INSPECTOR_SCRIPT = `(function (win, doc) {
  var P = win.parent;
  if (!P || P === win) return;
  if (win.__devflowInspectorLoaded) return;
  win.__devflowInspectorLoaded = true;
  var VERSION = 1, SELECT_MAX = 200, ROUTE_MAX = 200;
  function send(m) { m.devflow = 'artifact'; m.v = VERSION; try { P.postMessage(m, '*'); } catch (e) {} }
  function box(colour) {
    var d = doc.createElement('div');
    d.setAttribute('data-devflow-inspector', '');
    d.style.cssText = 'position:fixed;pointer-events:none;z-index:2147483647;box-sizing:border-box;display:none;border:2px solid ' + colour + ';background:' + colour + '22;border-radius:3px';
    doc.documentElement.appendChild(d);
    return d;
  }
  function place(d, el) {
    if (!el || el.nodeType !== 1) { d.style.display = 'none'; return; }
    var r = el.getBoundingClientRect();
    var z = zoom || 1;
    d.style.display = 'block';
    d.style.left = (r.left / z) + 'px'; d.style.top = (r.top / z) + 'px'; d.style.width = (r.width / z) + 'px'; d.style.height = (r.height / z) + 'px';
    d.style.borderWidth = (2 / z) + 'px';
  }
  function esc(s) { return win.CSS && win.CSS.escape ? win.CSS.escape(s) : String(s).replace(/[^a-zA-Z0-9_-]/g, '\\\\$&'); }
  function attrVal(s) { return String(s).replace(/\\\\/g, '\\\\\\\\').replace(/"/g, '\\\\"'); }
  function selectorOf(el) {
    var parts = [];
    while (el && el.nodeType === 1 && el !== doc.documentElement) {
      if (el.id && doc.querySelectorAll('#' + esc(el.id)).length === 1) { parts.unshift('#' + esc(el.id)); break; }
      var dfId = el.getAttribute && el.getAttribute('data-devflow-id');
      if (dfId) {
        var dfSel = '[data-devflow-id="' + attrVal(dfId) + '"]';
        if (doc.querySelectorAll(dfSel).length === 1) { parts.unshift(dfSel); break; }
      }
      var testId = el.getAttribute && el.getAttribute('data-testid');
      if (testId) {
        var tidSel = '[data-testid="' + attrVal(testId) + '"]';
        if (doc.querySelectorAll(tidSel).length === 1) { parts.unshift(tidSel); break; }
      }
      var tag = el.tagName.toLowerCase();
      if (tag === 'body') { parts.unshift('body'); break; }
      var n = 1, sib = el;
      while ((sib = sib.previousElementSibling)) if (sib.tagName === el.tagName) n++;
      parts.unshift(tag + ':nth-of-type(' + n + ')');
      el = el.parentElement;
    }
    return parts.join(' > ');
  }
  function currentRoute() {
    try {
      if (!win.location || win.location.origin === 'null' || !win.location.pathname) return undefined;
      return String(win.location.pathname + (win.location.search || '')).slice(0, ROUTE_MAX);
    } catch (e) { return undefined; }
  }
  var hover = box('#3b82f6'), on = false, multi = false;
  var pinned = [];
  var pinBoxes = [];
  function syncPins() {
    for (var i = 0; i < pinned.length; i++) {
      if (!pinBoxes[i]) pinBoxes[i] = box('#f59e0b');
      place(pinBoxes[i], pinned[i]);
    }
    for (var j = pinned.length; j < pinBoxes.length; j++) place(pinBoxes[j], null);
  }
  function mine(el) { return el && el.closest && el.closest('[data-devflow-inspector]'); }
  function over(e) { var el = doc.elementFromPoint(e.clientX, e.clientY); if (el && !mine(el)) place(hover, el); }
  function click(e) {
    e.preventDefault(); e.stopPropagation();
    var el = doc.elementFromPoint(e.clientX, e.clientY);
    if (!el || mine(el)) return;
    var r = el.getBoundingClientRect();
    var route = currentRoute();
    var payload = {
      type: 'select', selector: selectorOf(el), tag: el.tagName.toLowerCase(),
      text: (el.innerText || el.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, SELECT_MAX),
      rect: { x: r.left + win.scrollX, y: r.top + win.scrollY, w: r.width, h: r.height },
      page: { w: doc.documentElement.scrollWidth, h: doc.documentElement.scrollHeight, scrollX: win.scrollX, scrollY: win.scrollY }
    };
    if (route) payload.route = route;
    if (!multi) { pinned = [el]; syncPins(); }
    send(payload);
  }
  function key(e) { if (e.key === 'Escape') setInspect(false, true); }
  function setInspect(next, tell, nextMulti) {
    if (typeof nextMulti === 'boolean') multi = nextMulti;
    if (next === on) return;
    on = next;
    if (on) {
      doc.addEventListener('mousemove', over, true); doc.addEventListener('click', click, true); doc.addEventListener('keydown', key, true);
      doc.documentElement.style.cursor = 'crosshair';
    } else {
      doc.removeEventListener('mousemove', over, true); doc.removeEventListener('click', click, true); doc.removeEventListener('keydown', key, true);
      doc.documentElement.style.cursor = ''; place(hover, null);
      if (tell) send({ type: 'inspect-ended' });
    }
  }
  function highlight(sel, sels) {
    pinned = [];
    var list = Array.isArray(sels) ? sels : (typeof sel === 'string' && sel ? [sel] : []);
    for (var i = 0; i < list.length && i < 20; i++) {
      if (typeof list[i] !== 'string') continue;
      try {
        var found = doc.querySelector(list[i]);
        if (found) pinned.push(found);
      } catch (e) {}
    }
    if (pinned.length === 1 && typeof pinned[0].scrollIntoView === 'function') {
      try { pinned[0].scrollIntoView({ behavior: 'smooth', block: 'center', inline: 'nearest' }); } catch (e) {}
    }
    syncPins();
  }
  win.addEventListener('scroll', function () { if (pinned.length) syncPins(); }, true);
  win.addEventListener('resize', function () { if (pinned.length) syncPins(); });
  var zoom = 1;
  function setZoom(z, mx, my) {
    z = Math.max(0.3, Math.min(8, z));
    if (z === zoom) return;
    var el = doc.scrollingElement || doc.documentElement, r = z / zoom, sl = el.scrollLeft, st = el.scrollTop;
    doc.documentElement.style.zoom = z === 1 ? '' : String(z);
    el.scrollLeft = (sl + mx) * r - mx; el.scrollTop = (st + my) * r - my;
    zoom = z; if (pinned.length) syncPins(); send({ type: 'zoomed', value: z });
  }
  // A page made for a desktop is shown whole on a phone: zoomed out until its width fits. Reset returns to this fit. Wide screens are left alone.
  function fit() {
    zoom = 1; doc.documentElement.style.zoom = '';
    if (pinned.length) syncPins();
    if (win.innerWidth > 800) { send({ type: 'zoomed', value: 1 }); return; }
    var w = doc.documentElement.scrollWidth, v = win.innerWidth;
    if (w > v + 2) setZoom(Math.max(0.3, v / w), 0, 0); else send({ type: 'zoomed', value: 1 });
  }
  if (doc.readyState === 'complete') setTimeout(fit, 200); else win.addEventListener('load', function () { setTimeout(fit, 200); });
  win.addEventListener('wheel', function (e) {
    if (!e.ctrlKey && !e.metaKey) return;
    e.preventDefault();
    var px = e.deltaMode === 1 ? e.deltaY * 16 : e.deltaMode === 2 ? e.deltaY * 400 : e.deltaY;
    setZoom(zoom * Math.exp(-Math.max(-120, Math.min(120, px)) * 0.0022), e.clientX, e.clientY);
  }, { passive: false });
  win.addEventListener('message', function (e) {
    if (e.source !== P) return;
    var m = e.data;
    if (!m || m.devflow !== 'artifact' || m.v !== VERSION) return;
    if (m.type === 'inspect') setInspect(!!m.on, false, !!m.multi);
    else if (m.type === 'highlight') highlight(m.selector, m.selectors);
    else if (m.type === 'zoom' && typeof m.factor === 'number') setZoom(zoom * m.factor, win.innerWidth / 2, win.innerHeight / 2);
    else if (m.type === 'zoom-reset') fit();
  });
  send({ type: 'ready' });
})(window, document);`;

const ARTIFACT_SCROLLBAR_STYLE =
  '<style data-devflow-scrollbar>' +
  'html{scrollbar-width:thin;scrollbar-color:rgba(125,165,232,0.28) transparent}' +
  '::-webkit-scrollbar{width:7px;height:7px}' +
  '::-webkit-scrollbar-track{background:transparent}' +
  '::-webkit-scrollbar-thumb{background:rgba(125,165,232,0.24);border-radius:999px;border:2px solid transparent;background-clip:padding-box}' +
  '::-webkit-scrollbar-thumb:hover{background:rgba(125,165,232,0.44);border-radius:999px;border:2px solid transparent;background-clip:padding-box}' +
  '</style>';

/** The page with DevFlow's thin scrollbar style (when a document has <head> or <!DOCTYPE>) and the inspector added. */
export function injectInspector(html: string): string {
  let out = html;
  const headMatch = out.match(/<head(?:\s[^>]*)?>/i);
  if (headMatch && headMatch.index !== undefined) {
    const pos = headMatch.index + headMatch[0].length;
    out = out.slice(0, pos) + ARTIFACT_SCROLLBAR_STYLE + out.slice(pos);
  } else {
    const doctypeMatch = out.match(/<!doctype\b[^>]*>/i);
    if (doctypeMatch && doctypeMatch.index !== undefined) {
      const pos = doctypeMatch.index + doctypeMatch[0].length;
      out = out.slice(0, pos) + ARTIFACT_SCROLLBAR_STYLE + out.slice(pos);
    }
  }
  const tag = `<script>${INSPECTOR_SCRIPT.replace(/<\/script/gi, '<\\/script')}</script>`;
  const i = out.search(/<\/body\s*>/i);
  return i === -1 ? out + tag : out.slice(0, i) + tag + out.slice(i);
}
