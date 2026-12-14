'use client';

import React, { useEffect, useState, useCallback, useMemo, useRef } from 'react';
import {
  AlertTriangle, ArrowLeft, Brain, Download, Loader2, MessageSquare,
  MoreHorizontal, Power, PowerOff, RefreshCw, Search, Send, Settings, Trash2, X,
} from 'lucide-react';
import { LocalAIModelSettings } from './LocalAIModelSettings';

// ─── Types ────────────────────────────────────────────────────────────────────

interface OllamaModel {
  name: string;
  size: number;
  modified_at: string;
  digest: string;
  details?: {
    family?: string;
    parameter_size?: string;
    quantization_level?: string;
  };
}

interface RunningModel {
  name: string;
  size_vram?: number;
  expires_at?: string;
}

interface LoadingState {
  model: string;
  startedAt: number;
  action: 'load' | 'unload';
}

interface LocalAISectionProps {
  onSummaryChange?: (summary: { version: string | null; count: number; size: string } | null) => void;
}

type ChatMessage = { role: 'user' | 'assistant'; content: string };
type StatusFilter = 'all' | 'loaded';

const CHAT_STORAGE_KEY = 'devflow.localai.chat.v1';
const SELECTED_KEY = 'devflow.localai.selected.v1';

// ─── Format helpers ───────────────────────────────────────────────────────────

function formatBytes(n: number): string {
  if (!n) return '—';
  if (n >= 1e9) return `${(n / 1e9).toFixed(1)} GB`;
  if (n >= 1e6) return `${(n / 1e6).toFixed(0)} MB`;
  return `${(n / 1e3).toFixed(0)} KB`;
}

function formatDate(s: string): string {
  try {
    const d = new Date(s);
    const ms = Date.now() - d.getTime();
    const days = Math.floor(ms / 86_400_000);
    if (days === 0) return 'today';
    if (days === 1) return '1 day ago';
    if (days < 30) return `${days} days ago`;
    const months = Math.floor(days / 30);
    if (months === 1) return '1 month ago';
    return `${months} months ago`;
  } catch {
    return s;
  }
}

function formatDateShort(s: string): string {
  try {
    const d = new Date(s);
    const ms = Date.now() - d.getTime();
    const days = Math.floor(ms / 86_400_000);
    if (days === 0) return 'today';
    if (days < 30) return `${days}d`;
    const months = Math.floor(days / 30);
    return `${months}mo`;
  } catch {
    return s;
  }
}

function formatModelMeta(m: OllamaModel): string {
  const parts = [m.details?.parameter_size, m.details?.quantization_level].filter(Boolean);
  return parts.length > 0 ? parts.join(' · ') : '—';
}

// ─── Component ────────────────────────────────────────────────────────────────

export function LocalAISection({ onSummaryChange }: LocalAISectionProps = {}) {
  const [models, setModels] = useState<OllamaModel[]>([]);
  const [running, setRunning] = useState<RunningModel[]>([]);
  const [version, setVersion] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [selected, setSelected] = useState<string | null>(null);

  const [search, setSearch] = useState('');
  const [filter, setFilter] = useState<StatusFilter>('all');
  const [openMenuModel, setOpenMenuModel] = useState<string | null>(null);
  const [pullOpen, setPullOpen] = useState(false);

  // Mobile sheet states
  const [mobileSheetModel, setMobileSheetModel] = useState<OllamaModel | null>(null);
  const [mobileChatOpen, setMobileChatOpen] = useState(false);

  // Chat state — multi-turn message log persisted to localStorage
  const [prompt, setPrompt] = useState('');
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [streamingResponse, setStreamingResponse] = useState<string>('');
  const [chatBusy, setChatBusy] = useState(false);
  const [chatStats, setChatStats] = useState<{ ms?: number | null; tokens?: number | null } | null>(null);

  // Pull state
  const [pullName, setPullName] = useState('');
  const [pullStatus, setPullStatus] = useState<string>('');
  const [pullBusy, setPullBusy] = useState(false);

  // Load/unload state
  const [loadingState, setLoadingState] = useState<LoadingState | null>(null);
  const [loadElapsed, setLoadElapsed] = useState(0);

  // Settings modal
  const [settingsModel, setSettingsModel] = useState<OllamaModel | null>(null);

  const abortRef = useRef<AbortController | null>(null);
  const transcriptRef = useRef<HTMLDivElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const pullPopRef = useRef<HTMLDivElement | null>(null);

  // Hydrate chat + selected model from localStorage on mount (client-only)
  useEffect(() => {
    try {
      const raw = window.localStorage.getItem(CHAT_STORAGE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw) as { messages?: ChatMessage[] };
        if (Array.isArray(parsed.messages)) setMessages(parsed.messages);
      }
      const sel = window.localStorage.getItem(SELECTED_KEY);
      if (sel) setSelected(sel);
    } catch { /* ignore */ }
  }, []);

  useEffect(() => {
    try {
      window.localStorage.setItem(CHAT_STORAGE_KEY, JSON.stringify({ messages }));
    } catch { /* ignore quota errors */ }
  }, [messages]);

  useEffect(() => {
    if (!selected) return;
    try { window.localStorage.setItem(SELECTED_KEY, selected); } catch { /* ignore */ }
  }, [selected]);

  useEffect(() => {
    const el = transcriptRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [messages, streamingResponse]);

  useEffect(() => {
    if (!openMenuModel && !pullOpen) return;
    const onDown = (e: MouseEvent) => {
      const target = e.target as Node;
      if (openMenuModel && menuRef.current && !menuRef.current.contains(target)) {
        setOpenMenuModel(null);
      }
      if (pullOpen && pullPopRef.current && !pullPopRef.current.contains(target)) {
        setPullOpen(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setOpenMenuModel(null);
        setPullOpen(false);
      }
    };
    document.addEventListener('mousedown', onDown);
    window.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      window.removeEventListener('keydown', onKey);
    };
  }, [openMenuModel, pullOpen]);

  const refresh = useCallback(async (manual = false) => {
    if (manual) setRefreshing(true);
    setError(null);
    try {
      const [modelsR, versionR, runningR] = await Promise.all([
        fetch('/api/ollama?action=list', { cache: 'no-store' }),
        fetch('/api/ollama?action=version', { cache: 'no-store' }),
        fetch('/api/ollama?action=running', { cache: 'no-store' }),
      ]);
      const modelsJ = await modelsR.json();
      const versionJ = await versionR.json();
      const runningJ = await runningR.json();
      if (modelsJ.ok) {
        setModels(modelsJ.models);
      } else {
        setError(modelsJ.error ?? 'Ollama not reachable');
      }
      if (versionJ.ok) setVersion(versionJ.version);
      const runningList: RunningModel[] = (runningJ.ok ? runningJ.models ?? [] : []) as RunningModel[];
      if (runningJ.ok) setRunning(runningList);

      if (!selected) {
        if (runningList.length > 0) setSelected(runningList[0].name);
        else if (modelsJ.ok && modelsJ.models.length > 0) setSelected(modelsJ.models[0].name);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Network error');
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }, [selected]);

  useEffect(() => {
    refresh();
    const id = setInterval(() => {
      if (typeof document === 'undefined' || !document.hidden) {
        refresh();
      }
    }, 15_000);
    return () => clearInterval(id);
  }, [refresh]);

  useEffect(() => {
    if (!loadingState) return;
    const tick = setInterval(() => {
      setLoadElapsed(Math.round((Date.now() - loadingState.startedAt) / 100) / 10);
    }, 100);
    const poll = setInterval(async () => {
      try {
        const r = await fetch('/api/ollama?action=running', { cache: 'no-store' });
        const j = await r.json();
        if (j.ok) setRunning(j.models ?? []);
      } catch { /* ignore */ }
    }, 800);
    return () => {
      clearInterval(tick);
      clearInterval(poll);
    };
  }, [loadingState]);

  const runningSet = useMemo(() => new Set(running.map(m => m.name)), [running]);
  const totalSize = useMemo(() => models.reduce((sum, m) => sum + (m.size ?? 0), 0), [models]);

  useEffect(() => {
    if (!loading) {
      onSummaryChange?.({ version, count: models.length, size: formatBytes(totalSize) });
    } else {
      onSummaryChange?.(null);
    }
  }, [loading, version, models.length, totalSize, onSummaryChange]);

  const filteredModels = useMemo(() => {
    const q = search.trim().toLowerCase();
    return models.filter(m => {
      if (filter === 'loaded' && !runningSet.has(m.name)) return false;
      if (!q) return true;
      return (
        m.name.toLowerCase().includes(q)
        || (m.details?.family || '').toLowerCase().includes(q)
        || (m.details?.parameter_size || '').toLowerCase().includes(q)
        || (m.details?.quantization_level || '').toLowerCase().includes(q)
      );
    });
  }, [models, filter, runningSet, search]);

  const selectedModel = useMemo(
    () => models.find(m => m.name === selected) ?? null,
    [models, selected],
  );

  const handleLoad = async (name: string, num_ctx?: number) => {
    if (loadingState) return;
    setLoadingState({ model: name, startedAt: Date.now(), action: 'load' });
    setLoadElapsed(0);
    try {
      const r = await fetch('/api/ollama', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'load', model: name, ...(num_ctx ? { num_ctx } : {}) }),
      });
      const j = await r.json();
      if (!j.ok) {
        alert(`Load failed: ${j.error}`);
      }
    } catch (err) {
      alert(`Load error: ${err instanceof Error ? err.message : 'unknown'}`);
    } finally {
      setLoadingState(null);
      refresh();
    }
  };

  const handleUnload = async (name: string) => {
    if (loadingState) return;
    setLoadingState({ model: name, startedAt: Date.now(), action: 'unload' });
    setLoadElapsed(0);
    try {
      const r = await fetch('/api/ollama', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'unload', model: name }),
      });
      const j = await r.json();
      if (!j.ok) {
        alert(`Unload failed: ${j.error}`);
      }
    } catch (err) {
      alert(`Unload error: ${err instanceof Error ? err.message : 'unknown'}`);
    } finally {
      setLoadingState(null);
      refresh();
    }
  };

  const handleSend = async () => {
    if (!selected || !prompt.trim() || chatBusy) return;
    const userMessage: ChatMessage = { role: 'user', content: prompt.trim() };
    const conversation = [...messages, userMessage];
    setMessages(conversation);
    setPrompt('');
    setChatBusy(true);
    setStreamingResponse('');
    setChatStats(null);
    abortRef.current = new AbortController();
    const startedAt = Date.now();
    let acc = '';
    let tokenCount = 0;
    let gotStats = false;
    try {
      const r = await fetch('/api/ollama', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'chat-stream', model: selected, messages: conversation }),
        signal: abortRef.current.signal,
      });
      if (!r.ok || !r.body) {
        const txt = await r.text().catch(() => '');
        acc = `Error: ${txt || r.statusText}`;
        setStreamingResponse(acc);
      } else {
        const reader = r.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';
        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          const lines = buffer.split('\n');
          buffer = lines.pop() ?? '';
          for (const line of lines) {
            if (!line.trim()) continue;
            try {
              const obj = JSON.parse(line);
              const piece = obj.message?.content ?? '';
              if (piece) {
                acc += piece;
                tokenCount += 1;
                setStreamingResponse(acc);
              }
              if (obj.done && obj.total_duration) {
                setChatStats({ ms: Math.round(obj.total_duration / 1_000_000), tokens: obj.eval_count ?? tokenCount });
                gotStats = true;
              }
            } catch { /* ignore partial line */ }
          }
        }
      }
      const final = acc.trim();
      if (final) {
        setMessages([...conversation, { role: 'assistant', content: final }]);
      }
      setStreamingResponse('');
      if (!gotStats) {
        setChatStats({ ms: Date.now() - startedAt, tokens: tokenCount });
      }
    } catch (err) {
      if (err instanceof Error && err.name !== 'AbortError') {
        const msg = `Error: ${err.message}`;
        setMessages([...conversation, { role: 'assistant', content: msg }]);
        setStreamingResponse('');
      }
    } finally {
      setChatBusy(false);
    }
  };

  const handleClearChat = () => {
    setMessages([]);
    setStreamingResponse('');
    setChatStats(null);
  };

  const handlePull = async () => {
    if (!pullName.trim() || pullBusy) return;
    setPullBusy(true);
    setPullStatus('Starting…');
    try {
      const r = await fetch('/api/ollama', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'pull', model: pullName.trim() }),
      });
      if (!r.ok || !r.body) {
        setPullStatus(`Pull failed (${r.status})`);
        setPullBusy(false);
        return;
      }
      const reader = r.body.getReader();
      const decoder = new TextDecoder();
      let buf = '';
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        const lines = buf.split('\n');
        buf = lines.pop() ?? '';
        for (const line of lines) {
          if (!line.trim()) continue;
          try {
            const obj = JSON.parse(line);
            if (obj.error) {
              setPullStatus(`Error: ${obj.error}`);
            } else if (obj.total && obj.completed) {
              const pct = ((obj.completed / obj.total) * 100).toFixed(1);
              setPullStatus(`${obj.status ?? 'downloading'} — ${pct}%`);
            } else if (obj.status) {
              setPullStatus(obj.status);
            }
          } catch { /* ignore */ }
        }
      }
      setPullStatus('Complete');
      setPullName('');
      await refresh();
    } catch (err) {
      setPullStatus(`Error: ${err instanceof Error ? err.message : 'Unknown'}`);
    } finally {
      setPullBusy(false);
    }
  };

  const handleDelete = async (name: string) => {
    setOpenMenuModel(null);
    if (!confirm(`Delete model "${name}"? This frees disk space but you'll need to re-pull to use it again.`)) return;
    const r = await fetch('/api/ollama', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'delete', model: name }),
    });
    if (r.ok) {
      if (selected === name) setSelected(null);
      if (mobileSheetModel?.name === name) setMobileSheetModel(null);
      await refresh();
    } else {
      alert('Delete failed');
    }
  };

  const selectedIsLoaded = selected ? runningSet.has(selected) : false;
  const hasPrompt = prompt.trim().length > 0;
  const hasPullName = pullName.trim().length > 0;

  return (
    <div className="mg-panel ops-svc-shell ops-lai-shell ops-fade-in">
      {/* Services-style toolbar */}
      <div className="ops-svc-toolbar">
        <div className="ops-svc-toolbar__top">
          <div className="ops-svc-search">
            <Search size={14} strokeWidth={1.6} aria-hidden="true" />
            <input
              type="text"
              value={search}
              onChange={e => setSearch(e.target.value)}
              placeholder="Search models"
              aria-label="Search models"
            />
            {search && (
              <button
                type="button"
                className="mg-act"
                onClick={() => setSearch('')}
                aria-label="Clear search"
                title="Clear search"
              >
                <X size={13} />
              </button>
            )}
          </div>
          <button
            type="button"
            className="mg-act ops-svc-toolbar__refresh-mobile"
            onClick={() => refresh(true)}
            disabled={refreshing}
            title="Refresh models"
            aria-label="Refresh models"
          >
            <RefreshCw size={14} className={refreshing ? 'ops-spin' : undefined} />
          </button>
        </div>

        <div className="ops-svc-filters" role="tablist" aria-label="Filter models">
          <button
            type="button"
            role="tab"
            aria-selected={filter === 'all'}
            className={`ops-filter-pill${filter === 'all' ? ' ops-filter-pill--active' : ''}`}
            onClick={() => setFilter('all')}
          >
            All <span className="ops-filter-pill__count">{models.length}</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={filter === 'loaded'}
            className={`ops-filter-pill${filter === 'loaded' ? ' ops-filter-pill--active' : ''}`}
            onClick={() => setFilter('loaded')}
          >
            Loaded <span className="ops-filter-pill__count">{running.length}</span>
          </button>
        </div>

        <div className="ops-sched-toolbar__right">
          <div className="ops-lai-pull-wrap" ref={pullPopRef}>
            <button
              type="button"
              className="ops-btn ops-btn--primary ops-sched-new-btn ops-lai-pull-trigger"
              aria-expanded={pullOpen}
              onClick={() => setPullOpen(v => !v)}
            >
              <Download size={13} />
              Pull model
            </button>

            {pullOpen && (
              <div className="mg-menu ops-lai-pull-pop" role="dialog" aria-label="Pull model">
                <div className="ops-fw-controls-pop__hdr">
                  <span>Pull model</span>
                  <button
                    type="button"
                    className="mg-act"
                    onClick={() => setPullOpen(false)}
                    aria-label="Close pull dialog"
                  >
                    <X size={13} />
                  </button>
                </div>
                <div className="ops-lai-pull-pop__body">
                  <div className="ops-lai-pull-pop__row">
                    <input
                      type="text"
                      className="ops-lai-pull-input"
                      value={pullName}
                      onChange={e => setPullName(e.target.value)}
                      onKeyDown={e => { if (e.key === 'Enter') handlePull(); }}
                      placeholder="e.g. gemma4:e4b"
                      disabled={pullBusy}
                      autoFocus
                    />
                    <button
                      type="button"
                      className={`ops-btn${hasPullName ? ' ops-btn--primary' : ''}`}
                      onClick={handlePull}
                      disabled={pullBusy || !hasPullName}
                    >
                      {pullBusy ? 'Pulling…' : 'Pull'}
                    </button>
                  </div>
                  {pullStatus && (
                    <div className="ops-lai-pull-status">{pullStatus}</div>
                  )}
                  <div className="ops-lai-pull-hint">
                    Browse models at{' '}
                    <a href="https://ollama.com/library" target="_blank" rel="noreferrer">
                      ollama.com/library
                    </a>
                  </div>
                </div>
              </div>
            )}
          </div>

          <button
            type="button"
            className="mg-act ops-svc-toolbar__refresh"
            onClick={() => refresh(true)}
            disabled={refreshing}
            title="Refresh models"
            aria-label="Refresh models"
          >
            <RefreshCw size={14} className={refreshing ? 'ops-spin' : undefined} />
          </button>
        </div>
      </div>

      {/* Ollama offline error banner */}
      {error && (
        <div className="ops-lai-err-wrap">
          <div className="ops-sb-error-box" role="alert">
            <AlertTriangle size={16} className="ops-sb-error-box__icon" aria-hidden="true" />
            <div className="ops-sb-error-box__body">
              <div className="ops-sb-error-box__title">Ollama unreachable</div>
              <p className="ops-sb-error-box__msg">{error}. Make sure Ollama is running.</p>
            </div>
            <button type="button" className="ops-btn" onClick={() => refresh(true)}>
              Retry
            </button>
          </div>
        </div>
      )}

      {/* Master-detail split */}
      <div className="ops-lai-split">
        {/* Left: model list */}
        <div className="ops-lai-master" role="region" aria-label="Installed models">
          {loading && models.length === 0 ? (
            <div aria-busy="true">
              {Array.from({ length: 7 }).map((_, i) => (
                <div key={i} className="ops-sb-row-skel">
                  <span className="ops-skel" style={{ width: 8, height: 8, borderRadius: 999 }} />
                  <div style={{ flex: 1, display: 'flex', flexDirection: 'column', gap: 6 }}>
                    <span className="ops-skel" style={{ width: '56%', height: 13 }} />
                    <span className="ops-skel" style={{ width: '36%', height: 11 }} />
                  </div>
                  <span className="ops-skel" style={{ width: 52, height: 12 }} />
                  <span className="ops-skel" style={{ width: 68, height: 12 }} />
                </div>
              ))}
            </div>
          ) : filteredModels.length === 0 ? (
            <div className="ops-wd-empty">
              <div className="ops-wd-empty__icon">
                <Brain size={20} strokeWidth={1.5} />
              </div>
              <h2 className="ops-wd-empty__title">
                {models.length === 0 ? 'No models installed' : 'No models match'}
              </h2>
              <p className="ops-wd-empty__body">
                {models.length === 0
                  ? 'Use Pull model above to download an Ollama model.'
                  : 'Try another search term or switch back to All.'}
              </p>
              {models.length > 0 && (search || filter !== 'all') && (
                <button
                  type="button"
                  className="ops-btn"
                  onClick={() => { setSearch(''); setFilter('all'); }}
                >
                  Clear filters
                </button>
              )}
            </div>
          ) : (
            filteredModels.map(m => {
              const isSelected = selected === m.name;
              const isRunning = runningSet.has(m.name);
              const isBusy = loadingState?.model === m.name;
              const otherBusy = loadingState !== null && !isBusy;
              const isMenuOpen = openMenuModel === m.name;
              const meta = formatModelMeta(m);
              const sizeStr = formatBytes(m.size);
              const ageStr = formatDate(m.modified_at);
              const shortAge = formatDateShort(m.modified_at);

              return (
                <React.Fragment key={m.digest || m.name}>
                  {/* Desktop 56px row */}
                  <div
                    role="button"
                    tabIndex={0}
                    className={`mg-row ops-lai-row${isSelected ? ' ops-lai-row--selected' : ''}${isMenuOpen ? ' ops-lai-row--menu-open' : ''}${otherBusy ? ' ops-lai-row--dim' : ''}`}
                    onClick={() => setSelected(m.name)}
                    onKeyDown={e => {
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault();
                        setSelected(m.name);
                      }
                    }}
                  >
                    <span
                      className={`ops-svc-dot ${isRunning ? 'ops-svc-dot--ok' : 'ops-svc-dot--hollow'}`}
                      aria-hidden="true"
                    />
                    <div className="ops-lai-row__text">
                      <span className="ops-lai-row__name" title={m.name}>{m.name}</span>
                      <span className="ops-lai-row__meta">
                        {isBusy
                          ? `${loadingState?.action === 'load' ? 'Loading' : 'Unloading'} · ${loadElapsed.toFixed(1)}s`
                          : meta}
                      </span>
                    </div>

                    {isRunning && !isBusy ? (
                      <span className="ops-lai-loaded-pill">Loaded</span>
                    ) : null}

                    <span className="ops-lai-row__size">{sizeStr}</span>
                    <span className="ops-lai-row__age">{ageStr}</span>

                    {/* Hover/focus actions */}
                    <div
                      className="ops-lai-row__acts"
                      ref={isMenuOpen ? menuRef : undefined}
                      onClick={e => e.stopPropagation()}
                    >
                      {!isRunning && (
                        <button
                          type="button"
                          className="ops-btn ops-lai-load-btn"
                          disabled={loadingState !== null}
                          onClick={() => handleLoad(m.name)}
                          title="Load model into memory"
                        >
                          {isBusy ? <Loader2 size={12} className="ops-spin" /> : <Power size={12} />}
                          Load
                        </button>
                      )}
                      <div className="ops-lai-more-wrap">
                        <button
                          type="button"
                          className="mg-act"
                          aria-label={`More actions for ${m.name}`}
                          aria-expanded={isMenuOpen}
                          onClick={() => setOpenMenuModel(isMenuOpen ? null : m.name)}
                        >
                          <MoreHorizontal size={14} />
                        </button>
                        {isMenuOpen && (
                          <div className="mg-menu ops-sb-row-menu" role="menu">
                            {isRunning && (
                              <button
                                type="button"
                                className="mg-menu-item"
                                role="menuitem"
                                disabled={loadingState !== null}
                                onClick={() => { setOpenMenuModel(null); handleUnload(m.name); }}
                              >
                                <PowerOff size={12} /> Unload
                              </button>
                            )}
                            <button
                              type="button"
                              className="mg-menu-item"
                              role="menuitem"
                              onClick={() => { setOpenMenuModel(null); setSettingsModel(m); }}
                            >
                              <Settings size={12} /> Model settings
                            </button>
                            <button
                              type="button"
                              className="mg-menu-item ops-sb-menu-danger"
                              role="menuitem"
                              disabled={loadingState !== null}
                              onClick={() => handleDelete(m.name)}
                            >
                              <Trash2 size={12} /> Delete
                            </button>
                          </div>
                        )}
                      </div>
                    </div>

                    {isBusy && (
                      <div className="ops-lai-progress">
                        <div className="ops-lai-progress__bar" />
                      </div>
                    )}
                  </div>

                  {/* Mobile 56px two-line row */}
                  <button
                    type="button"
                    className={`ops-lai-mobile-row${isSelected ? ' ops-lai-row--selected' : ''}`}
                    onClick={() => {
                      setSelected(m.name);
                      setMobileSheetModel(m);
                    }}
                  >
                    <span className="ops-lai-mobile-row__top">
                      <span
                        className={`ops-svc-dot ${isRunning ? 'ops-svc-dot--ok' : 'ops-svc-dot--hollow'}`}
                        aria-hidden="true"
                      />
                      <span className="ops-lai-row__name">{m.name}</span>
                      {isRunning && <span className="ops-lai-loaded-pill">Loaded</span>}
                    </span>
                    <span className="ops-lai-mobile-row__meta">
                      {meta !== '—' ? `${meta} · ` : ''}{sizeStr} · {shortAge}
                    </span>
                  </button>
                </React.Fragment>
              );
            })
          )}
        </div>

        {/* Right: Chat panel (desktop split, mobile full-height sheet when open) */}
        <div className={`ops-lai-chat${mobileChatOpen ? ' ops-lai-chat--mobile-open' : ''}`}>
          <div className="ops-lai-chat__hdr">
            <div className="ops-lai-chat__hdr-left">
              <button
                type="button"
                className="mg-act ops-lai-chat-back"
                onClick={() => setMobileChatOpen(false)}
                aria-label="Back to models"
              >
                <ArrowLeft size={16} />
              </button>
              <div className="ops-lai-chat__titles">
                <div className="ops-lai-chat__title-row">
                  <span
                    className={`ops-svc-dot ${selectedIsLoaded ? 'ops-svc-dot--ok' : 'ops-svc-dot--hollow'}`}
                    aria-hidden="true"
                  />
                  <h3 className="ops-lai-chat__name">
                    {selectedModel ? selectedModel.name : 'Select a model'}
                  </h3>
                </div>
                <div className="ops-lai-chat__sub">
                  {selectedModel ? (
                    <>
                      <span>{selectedIsLoaded ? 'Loaded' : 'Not loaded'}</span>
                      <span>·</span>
                      <span className="ops-ports-tabular">{formatBytes(selectedModel.size)}</span>
                      {selectedModel.details?.quantization_level && (
                        <>
                          <span>·</span>
                          <span>{selectedModel.details.quantization_level}</span>
                        </>
                      )}
                    </>
                  ) : (
                    <span>Pick a model on the left to start chatting</span>
                  )}
                </div>
              </div>
            </div>

            <div className="ops-lai-chat__hdr-right">
              {chatStats && (chatStats.ms || chatStats.tokens) && (
                <span className="ops-lai-chat__stats">
                  {chatStats.tokens ? `${chatStats.tokens} tokens` : ''}
                  {chatStats.tokens && chatStats.ms ? ' · ' : ''}
                  {chatStats.ms ? `${chatStats.ms} ms` : ''}
                </span>
              )}
              {messages.length > 0 && (
                <button
                  type="button"
                  className="ops-btn ops-lai-clear-btn"
                  onClick={handleClearChat}
                  disabled={chatBusy}
                >
                  New chat
                </button>
              )}
            </div>
          </div>

          <div ref={transcriptRef} className="ops-lai-chat__messages">
            {messages.length === 0 && !chatBusy ? (
              <div className="ops-wd-empty">
                <div className="ops-wd-empty__icon">
                  <MessageSquare size={20} strokeWidth={1.5} />
                </div>
                <p className="ops-wd-empty__body">
                  Pick a model and send a message. Conversation is kept across reloads.
                </p>
              </div>
            ) : (
              <>
                {messages.map((m, i) => (
                  <div key={i} className={`ops-lai-msg ops-lai-msg--${m.role}`}>
                    <span className="ops-lai-msg__role">
                      {m.role === 'user' ? 'You' : 'Assistant'}
                    </span>
                    <div className="ops-lai-msg__body">{m.content}</div>
                  </div>
                ))}
                {chatBusy && (
                  <div className="ops-lai-msg ops-lai-msg--assistant">
                    <span className="ops-lai-msg__role">Assistant</span>
                    <div className="ops-lai-msg__body">
                      {streamingResponse}
                      <span className="ops-lai-caret" />
                    </div>
                  </div>
                )}
              </>
            )}
          </div>

          <div className="ops-lai-composer-wrap">
            <div className="ops-lai-composer">
              <textarea
                value={prompt}
                onChange={e => setPrompt(e.target.value)}
                onKeyDown={e => {
                  if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
                    e.preventDefault();
                    handleSend();
                  }
                }}
                placeholder="Ask the model something… (Ctrl+Enter to send)"
                rows={2}
                disabled={!selected}
              />
              <button
                type="button"
                className={`ops-lai-send-btn${hasPrompt && selected && !chatBusy ? ' ops-lai-send-btn--ready' : ''}`}
                onClick={handleSend}
                disabled={!selected || !hasPrompt || chatBusy}
                aria-label="Send message"
                title="Send (Ctrl+Enter)"
              >
                {chatBusy ? <Loader2 size={15} className="ops-spin" /> : <Send size={15} />}
              </button>
            </div>
          </div>
        </div>
      </div>

      {/* Mobile sticky bottom action bar — hidden while full-screen Chat sheet is open */}
      {!mobileChatOpen && (
        <div className="ops-lai-mobile-bar">
          <button
            type="button"
            className="ops-btn ops-btn--primary"
            onClick={() => setPullOpen(true)}
          >
            <Download size={14} /> Pull model
          </button>
        </div>
      )}

      {/* Mobile model detail bottom sheet */}
      {mobileSheetModel && (
        <div
          className="ops-lai-sheet-overlay"
          role="presentation"
          onClick={e => { if (e.target === e.currentTarget) setMobileSheetModel(null); }}
        >
          <div className="ops-lai-sheet" role="dialog" aria-label={mobileSheetModel.name}>
            <div className="ops-lai-sheet__hdr">
              <div className="ops-lai-sheet__title-row">
                <span
                  className={`ops-svc-dot ${runningSet.has(mobileSheetModel.name) ? 'ops-svc-dot--ok' : 'ops-svc-dot--hollow'}`}
                  aria-hidden="true"
                />
                <h3 className="ops-lai-sheet__name">{mobileSheetModel.name}</h3>
              </div>
              <button
                type="button"
                className="mg-act"
                onClick={() => setMobileSheetModel(null)}
                aria-label="Close"
              >
                <X size={15} />
              </button>
            </div>

            <div className="ops-sched-sheet-card" style={{ marginTop: 0 }}>
              <div className="ops-sched-sheet-row">
                <span className="ops-sched-sheet-k">Status</span>
                <span className="ops-sched-sheet-v">
                  {runningSet.has(mobileSheetModel.name) ? 'Loaded' : 'Not loaded'}
                </span>
              </div>
              <div className="ops-sched-sheet-row">
                <span className="ops-sched-sheet-k">Parameters</span>
                <span className="ops-sched-sheet-v">{mobileSheetModel.details?.parameter_size ?? '—'}</span>
              </div>
              <div className="ops-sched-sheet-row">
                <span className="ops-sched-sheet-k">Quantisation</span>
                <span className="ops-sched-sheet-v">{mobileSheetModel.details?.quantization_level ?? '—'}</span>
              </div>
              <div className="ops-sched-sheet-row">
                <span className="ops-sched-sheet-k">Size</span>
                <span className="ops-sched-sheet-v ops-ports-tabular">{formatBytes(mobileSheetModel.size)}</span>
              </div>
              <div className="ops-sched-sheet-row">
                <span className="ops-sched-sheet-k">Updated</span>
                <span className="ops-sched-sheet-v">{formatDate(mobileSheetModel.modified_at)}</span>
              </div>
            </div>

            <div className="ops-lai-sheet__acts">
              {runningSet.has(mobileSheetModel.name) ? (
                <button
                  type="button"
                  className="ops-btn"
                  disabled={loadingState !== null}
                  onClick={() => {
                    const name = mobileSheetModel.name;
                    setMobileSheetModel(null);
                    handleUnload(name);
                  }}
                >
                  <PowerOff size={14} /> Unload
                </button>
              ) : (
                <button
                  type="button"
                  className="ops-btn ops-btn--primary"
                  disabled={loadingState !== null}
                  onClick={() => {
                    const name = mobileSheetModel.name;
                    setMobileSheetModel(null);
                    handleLoad(name);
                  }}
                >
                  <Power size={14} /> Load
                </button>
              )}
              <button
                type="button"
                className="ops-btn"
                onClick={() => {
                  setSelected(mobileSheetModel.name);
                  setMobileSheetModel(null);
                  setMobileChatOpen(true);
                }}
              >
                <MessageSquare size={14} /> Chat
              </button>
              <button
                type="button"
                className="ops-btn"
                onClick={() => {
                  const target = mobileSheetModel;
                  setMobileSheetModel(null);
                  setSettingsModel(target);
                }}
              >
                <Settings size={14} /> Settings
              </button>
              <button
                type="button"
                className="ops-btn ops-ds-delete-btn"
                disabled={loadingState !== null}
                onClick={() => handleDelete(mobileSheetModel.name)}
              >
                <Trash2 size={14} /> Delete
              </button>
            </div>
          </div>
        </div>
      )}

      {settingsModel && (
        <LocalAIModelSettings
          modelName={settingsModel.name}
          modelSize={settingsModel.size}
          isLoaded={runningSet.has(settingsModel.name)}
          onClose={() => setSettingsModel(null)}
          onLoadWithCtx={(ctx) => handleLoad(settingsModel.name, ctx)}
          onUnload={() => handleUnload(settingsModel.name)}
          loadingState={loadingState ? { model: loadingState.model, action: loadingState.action } : null}
        />
      )}
    </div>
  );
}
