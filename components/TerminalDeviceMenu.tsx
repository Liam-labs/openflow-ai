'use client';

import { useEffect, useState } from 'react';
import { X } from 'lucide-react';
import { createEnrolCode, getViewerDeviceId, loadViewerDevices, removeViewerDevice, setViewerDeviceId, type ViewerDevicesState } from '@/lib/viewer-devices/client';

// Where "Open terminal" opens (task 43cfa861). Tailscale only. The choice is remembered in this browser.
export function TerminalDeviceMenu({ onClose, top, right }: { onClose: () => void; top: number; right: number }) {
  const [state, setState] = useState<ViewerDevicesState | null>(null);
  const [chosen, setChosen] = useState<string | null>(getViewerDeviceId());
  const [code, setCode] = useState<{ code: string; expiresAt: string } | null>(null);
  const origin = typeof window !== 'undefined' ? window.location.origin : '';
  const reload = () => { void loadViewerDevices().then(setState); };
  useEffect(reload, []);

  const pick = (id: string | null) => { setViewerDeviceId(id); setChosen(id); };
  const row = 'mg-mi';
  return (
    <div className="mg-scope mg-menu mg-menu--compact mg-menu--float mg-menu--switch" style={{ top, right }} role="dialog" aria-label="Where terminals open" data-a="terminal-device-menu">
      <div className="mg-menu__head"><b>Open terminals on</b><button type="button" onClick={onClose} aria-label="Close" className="mg-tool"><X className="h-3.5 w-3.5" /></button></div>
      <button type="button" className={row} onClick={() => pick(null)} data-a="terminal-device-pc">
        <span>The PC (default)</span>{chosen === null && <small>chosen</small>}
      </button>
      {state?.devices.map(d => (
        <div key={d.id} className="flex items-center gap-1">
          <button type="button" className={row} onClick={() => pick(d.id)} data-a="terminal-device-option">
            <span>{d.name} <small>{d.online ? 'online' : 'not answering'}</small></span>
            {chosen === d.id && <span className="text-xs text-emerald-300">chosen</span>}
          </button>
          <button type="button" aria-label={`Remove ${d.name}`} title="Remove this device" className="mg-tool"
            onClick={() => { void removeViewerDevice(d.id).then(() => { if (chosen === d.id) pick(null); reload(); }); }}><X className="h-3.5 w-3.5" /></button>
        </div>
      ))}
      <p className="mg-more">Agents on the Remote server open on the device you choose. Agents on the desktop always open on the PC.</p>
      {state && state.devices.length === 0 && <p className="mg-more">No device added yet.</p>}
      {state && !state.onTailnet && <p className="mg-more">This browser is not on the tailnet. Terminals open on the PC.</p>}
      <div>
        {!code ? (
          <button type="button" className={row} data-a="terminal-device-add" onClick={() => { void createEnrolCode().then(setCode); }}><span>Add a device…</span></button>
        ) : (
          <div className="mg-more" data-a="terminal-device-code">
            <p>On the new device (it must be on the tailnet, with Python 3), run this once in PowerShell:</p>
            <code style={{ display: 'block', userSelect: 'all', wordBreak: 'break-all', margin: '4px 0' }}>
              Invoke-WebRequest {origin}/api/viewer-devices/opener -OutFile devflow-opener.py; python devflow-opener.py enrol --server {origin} --code {code.code} --name &quot;My device&quot;
            </code>
            <p>The code works once and expires in 10 minutes. Then run <code>devflow-opener.py run</code> and leave it running.</p>
          </div>
        )}
      </div>
    </div>
  );
}
