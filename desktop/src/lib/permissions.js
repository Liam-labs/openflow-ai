/**
 * Permission rules for the OpenFlow site window (Electron 45 `persist:openflow-site` session).
 *
 * - `clipboard-sanitized-write` is always allowed.
 * - `media` is allowed for audio only (microphone), and only for the main frame of the saved address.
 *   The first request asks the user once and stores the answer per address in openflow.json.
 * - Camera (`video`), subframes, other origins, and every other permission are refused.
 */

export function originOf(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    return parsed.origin;
  } catch {
    return null;
  }
}

function matchesOrigin(allowedOrigin, ...candidates) {
  const present = candidates.filter((value) => typeof value === 'string' && value.trim() !== '');
  if (present.length === 0) return false;
  return present.every((value) => originOf(value) === allowedOrigin);
}

function isAudioOnlyRequest(details) {
  const types = details?.mediaTypes;
  return Array.isArray(types) && types.length > 0 && types.every((type) => type === 'audio');
}

export function createPermissionHandlers({ allowedOrigin, store, ask }) {
  const targetOrigin = originOf(allowedOrigin);
  const pending = new Map();

  const check = (_webContents, permission, requestingOrigin, details) => {
    if (permission === 'clipboard-sanitized-write') return true;
    if (permission !== 'media' || !targetOrigin) return false;
    if (details?.isMainFrame !== true) return false;
    if (details?.mediaType !== 'audio') return false;
    if (!matchesOrigin(targetOrigin, details?.securityOrigin, details?.requestingUrl, requestingOrigin)) return false;
    return store.microphone(targetOrigin) === true;
  };

  const request = (_webContents, permission, callback, details) => {
    if (permission === 'clipboard-sanitized-write') { callback(true); return; }
    if (permission !== 'media' || !targetOrigin) { callback(false); return; }
    if (details?.isMainFrame !== true) { callback(false); return; }
    if (!isAudioOnlyRequest(details)) { callback(false); return; }
    if (!matchesOrigin(targetOrigin, details?.securityOrigin, details?.requestingUrl)) { callback(false); return; }

    const saved = store.microphone(targetOrigin);
    if (typeof saved === 'boolean') { callback(saved); return; }

    let inFlight = pending.get(targetOrigin);
    if (!inFlight) {
      inFlight = Promise.resolve()
        .then(() => ask(targetOrigin))
        .then((granted) => {
          if (typeof granted === 'boolean') {
            store.saveMicrophone(targetOrigin, granted);
            return granted;
          }
          return false;
        })
        .catch(() => false)
        .finally(() => { pending.delete(targetOrigin); });
      pending.set(targetOrigin, inFlight);
    }
    void inFlight.then((granted) => callback(granted));
  };

  return { check, request };
}
