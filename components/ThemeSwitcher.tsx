'use client';

import { useEffect, useState } from 'react';
import { Moon, Sun, MonitorSmartphone, Palette } from 'lucide-react';
import { THEMES, readThemePref, saveThemePref, type ThemePref, readChatStylePref, saveChatStylePref, type ChatStylePref, readParticipantColours, saveParticipantColours } from '@/lib/theme';

// Appearance switch for Settings. It lists every theme registered in lib/theme.ts, plus Auto (follow the device).
export function ThemeSwitcher() {
  const [nameColours, setNameColours] = useState(true);
  const [pref, setPref] = useState<ThemePref>('dark');
  const [chatStyle, setChatStyle] = useState<ChatStylePref>('theme');
  useEffect(() => { setNameColours(readParticipantColours()); setPref(readThemePref()); setChatStyle(readChatStylePref()); }, []);
  const choose = (next: ThemePref) => { setPref(next); saveThemePref(next); };
  const options = [
    ...THEMES.map(t => ({ id: t.id, label: t.label, Icon: t.kind === 'light' ? Sun : t.id === 'dark' ? Moon : Palette })),
    { id: 'auto', label: 'Auto', Icon: MonitorSmartphone },
  ];
  const note = pref === 'auto' ? 'Follows this device' : THEMES.find(t => t.id === pref)?.description ?? '';
  return (
    <>
    <div className="mg-scope mg-theme">
      <div className="mg-theme__label">
        <strong>Appearance</strong>
        <small>{note}</small>
      </div>
      <div role="radiogroup" aria-label="Appearance" className="mg-theme__group">
        {options.map(({ id, label, Icon }) => (
          <button key={id} type="button" role="radio" aria-checked={pref === id} className={pref === id ? 'is-on' : ''} onClick={() => choose(id)}>
            <Icon size={14} strokeWidth={1.5} aria-hidden />{label}
          </button>
        ))}
      </div>
    </div>
    <div className="mg-scope mg-theme">
      <div className="mg-theme__label"><strong>Chat style</strong><small>Independent of colour theme · saved on this device</small></div>
      <div role="radiogroup" aria-label="Chat style" className="mg-theme__group">
        {(['theme', 'bubbles', 'flat'] as const).map(value => (
          <button key={value} type="button" role="radio" aria-checked={chatStyle === value} className={chatStyle === value ? 'is-on' : ''}
            onClick={() => { setChatStyle(value); saveChatStylePref(value); }}>
            {value === 'theme' ? 'Theme default' : value === 'flat' ? 'Flat' : 'Bubbles'}
          </button>
        ))}
      </div>
    </div>
    <div className="mg-scope mg-theme">
      <div className="mg-theme__label"><strong>Participant name colours</strong><small>Distinct chat names · saved on this device</small></div>
      <button type="button" role="switch" aria-checked={nameColours} aria-label="Participant name colours" className={nameColours ? 'is-on' : ''}
        onClick={() => { setNameColours(!nameColours); saveParticipantColours(!nameColours); }}>{nameColours ? 'On' : 'Off'}</button>
    </div>
    </>
  );
}
