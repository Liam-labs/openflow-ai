'use client';

import React, { useEffect, useRef, useState } from 'react';
import { ArrowLeft, Check, MessageSquare, Pencil, Send, X } from 'lucide-react';
import type { CollabChannel, CollabMessage, CollabParticipant } from './colab-types';
import { isOwnerDisplayParticipant, HUMAN_ROUTING_NAME } from '@/lib/human-identity';
import { participantNameColour } from '@/lib/participant-name-colour';
import { renderMessageContent } from '@/lib/message-renderer';
import { splitCrossChannelHeader } from '@/lib/hidden-messages';
import { formatThreadReplyCount, getThreadTitle, MAX_THREAD_TITLE_LENGTH } from '@/lib/collab-thread-view';
import { matchMentionSuggestions, type MentionSuggestion } from '@/lib/mention-validation';

export interface ColabThreadPanelProps {
  rootMessage: CollabMessage;
  replies: CollabMessage[];
  activeChannel: CollabChannel | null;
  participantId: string | null;
  accountDisplayName?: string;
  isMobile: boolean;
  sending?: boolean;
  error?: string | null;
  onSendReply: (content: string) => Promise<boolean> | boolean;
  onUpdateTitle?: (title: string) => Promise<boolean> | boolean;
  onClose: () => void;
  getRelativeTime: (timestamp: string) => string;
}

function formatShortTime(timestamp: string): string {
  const d = new Date(timestamp);
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

function formatMentionToken(name: string): string {
  return /\s/.test(name) ? `@"${name}" ` : `@${name} `;
}

export function ColabThreadPanel({
  rootMessage,
  replies,
  activeChannel,
  participantId,
  accountDisplayName,
  isMobile,
  sending = false,
  error = null,
  onSendReply,
  onUpdateTitle,
  onClose,
  getRelativeTime,
}: ColabThreadPanelProps) {
  const [draft, setDraft] = useState('');
  const [editingTitle, setEditingTitle] = useState(false);
  const [titleDraft, setTitleDraft] = useState('');
  const [savingTitle, setSavingTitle] = useState(false);
  const [mentionSuggestions, setMentionSuggestions] = useState<MentionSuggestion[]>([]);
  const [mentionSelectedIndex, setMentionSelectedIndex] = useState(0);
  const inputRef = useRef<HTMLTextAreaElement | null>(null);
  const titleInputRef = useRef<HTMLInputElement | null>(null);
  const bottomRef = useRef<HTMLDivElement | null>(null);
  const prevCountRef = useRef<number>(replies.length);

  const threadTitle = getThreadTitle(rootMessage, 72);

  const displayName = (p: CollabParticipant) =>
    isOwnerDisplayParticipant(p)
      ? accountDisplayName || p.displayName || HUMAN_ROUTING_NAME
      : p.displayName || p.name;

  // Focus composer when opening or switching to a thread
  useEffect(() => {
    setDraft('');
    setEditingTitle(false);
    setTitleDraft(rootMessage.threadTitle?.trim() || '');
    setMentionSuggestions([]);
    setMentionSelectedIndex(0);
    const timer = window.setTimeout(() => {
      inputRef.current?.focus();
    }, 0);
    return () => window.clearTimeout(timer);
  }, [rootMessage.id]);

  const startEditingTitle = () => {
    if (!onUpdateTitle) return;
    setTitleDraft(rootMessage.threadTitle?.trim() || (threadTitle !== 'Thread' ? threadTitle : ''));
    setEditingTitle(true);
    window.setTimeout(() => {
      titleInputRef.current?.focus();
      titleInputRef.current?.select();
    }, 0);
  };

  const saveTitle = async () => {
    if (!onUpdateTitle || savingTitle) return;
    const cleaned = titleDraft.replace(/\s+/g, ' ').trim().slice(0, MAX_THREAD_TITLE_LENGTH);
    setSavingTitle(true);
    try {
      const ok = await onUpdateTitle(cleaned);
      if (ok) setEditingTitle(false);
    } finally {
      setSavingTitle(false);
    }
  };

  // Keep latest live reply in view as replies stream in
  useEffect(() => {
    if (replies.length > prevCountRef.current) {
      bottomRef.current?.scrollIntoView?.({ behavior: 'smooth', block: 'end' });
    }
    prevCountRef.current = replies.length;
  }, [replies.length]);

  const updateMentionsForValue = (value: string, cursorPos?: number | null) => {
    const pos = typeof cursorPos === 'number' ? cursorPos : value.length;
    const beforeCursor = value.slice(0, pos);
    const mentionMatch = beforeCursor.match(/@([\w']*)$/);
    if (mentionMatch && activeChannel) {
      const query = mentionMatch[1].toLowerCase();
      const matches = matchMentionSuggestions(
        query,
        activeChannel.participants,
        activeChannel.roster?.agents,
      );
      setMentionSuggestions(matches);
      setMentionSelectedIndex(0);
    } else {
      setMentionSuggestions([]);
    }
  };

  const insertMention = (name: string) => {
    const el = inputRef.current;
    const cursorPos = el && typeof el.selectionStart === 'number' ? el.selectionStart : draft.length;
    const before = draft.slice(0, cursorPos);
    const after = draft.slice(cursorPos);
    const replacedBefore = before.replace(/@[\w']*$/, formatMentionToken(name));
    const nextValue = replacedBefore + after;
    setDraft(nextValue);
    setMentionSuggestions([]);
    setMentionSelectedIndex(0);
    window.setTimeout(() => {
      if (inputRef.current) {
        inputRef.current.focus();
        const nextCursor = replacedBefore.length;
        inputRef.current.setSelectionRange?.(nextCursor, nextCursor);
      }
    }, 0);
  };

  const submit = async () => {
    const trimmed = draft.trim();
    if (!trimmed || sending) return;
    setMentionSuggestions([]);
    const ok = await onSendReply(trimmed);
    if (ok) {
      setDraft('');
      window.setTimeout(() => inputRef.current?.focus(), 0);
    }
  };

  const handlePanelKeyDown = (e: React.KeyboardEvent<HTMLElement>) => {
    if (e.key === 'Escape') {
      e.stopPropagation();
      if (editingTitle) {
        setEditingTitle(false);
        return;
      }
      if (mentionSuggestions.length > 0) {
        setMentionSuggestions([]);
        return;
      }
      onClose();
    }
  };

  const handleTextareaKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (mentionSuggestions.length > 0) {
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        setMentionSelectedIndex(prev => (prev + 1) % mentionSuggestions.length);
        return;
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault();
        setMentionSelectedIndex(prev => (prev - 1 + mentionSuggestions.length) % mentionSuggestions.length);
        return;
      }
      if (e.key === 'Tab' || (e.key === 'Enter' && !e.shiftKey)) {
        e.preventDefault();
        const picked = mentionSuggestions[mentionSelectedIndex] ?? mentionSuggestions[0];
        if (picked) insertMention(picked.name);
        return;
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        setMentionSuggestions([]);
        return;
      }
    }

    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      void submit();
    }
  };

  const renderBody = (msg: CollabMessage) => {
    const split = msg.metadata?.crossChannel ? splitCrossChannelHeader(msg.content) : null;
    const body = split ? split.body : msg.content;
    return (
      <>
        {split && <div className="collab-xchannel-header">{split.header}</div>}
        {renderMessageContent(body || '', activeChannel?.participants || [], activeChannel?.projectPath)}
      </>
    );
  };

  const renderEntry = (msg: CollabMessage, isRoot: boolean) => {
    const authorName = displayName(msg.from);
    const isOwn = Boolean(participantId && msg.from.id === participantId);
    const avatarBg = msg.from.color || (isOwn ? '#2563eb' : '#334155');
    return (
      <div
        key={msg.id}
        data-thread-message={msg.id}
        data-thread-role={isRoot ? 'root' : 'reply'}
        className={`collab-thread-entry ${isRoot ? 'collab-thread-entry--root' : 'collab-thread-entry--reply'}`}
      >
        <div
          className="collab-thread-avatar"
          style={{ backgroundColor: avatarBg }}
          aria-hidden="true"
        >
          {authorName.charAt(0).toUpperCase()}
        </div>
        <div className="collab-thread-entry-body">
          <div className="collab-thread-entry-meta">
            <span
              className="collab-thread-author"
              style={{
                color: msg.from.color,
                ['--participant-name-colour' as string]: participantNameColour(authorName),
              }}
            >
              {authorName}
            </span>
            <span
              className="collab-thread-time"
              title={new Date(msg.timestamp).toLocaleString()}
            >
              {getRelativeTime(msg.timestamp)}
              {formatShortTime(msg.timestamp) ? ` · ${formatShortTime(msg.timestamp)}` : ''}
            </span>
          </div>
          <div className="collab-thread-text text-sm whitespace-pre-wrap break-words">
            {renderBody(msg)}
          </div>
        </div>
      </div>
    );
  };

  const countLabel = replies.length > 0 ? formatThreadReplyCount(replies.length) : 'No replies yet';
  const backLabel = activeChannel?.name ? `Back to #${activeChannel.name}` : 'Back to channel';

  return (
    <section
      aria-label="Message thread"
      data-thread-panel={rootMessage.id}
      data-thread-layout="full-chat"
      data-mobile={isMobile ? 'true' : 'false'}
      onKeyDown={handlePanelKeyDown}
      className={`collab-thread-panel collab-thread-panel--full ${isMobile ? 'collab-thread-panel--mobile' : ''}`}
    >
      <header className="collab-thread-header">
        <button
          type="button"
          onClick={onClose}
          className="collab-thread-back"
          data-a="thread-back"
          aria-label={backLabel}
          title={`${backLabel} (Esc)`}
        >
          <ArrowLeft className="w-4 h-4 shrink-0" aria-hidden="true" />
          <span>{backLabel}</span>
        </button>
        <div className="collab-thread-header-title">
          <MessageSquare className="w-4 h-4 shrink-0" aria-hidden="true" />
          {editingTitle ? (
            <div className="collab-thread-title-editor">
              <input
                ref={titleInputRef}
                type="text"
                value={titleDraft}
                maxLength={MAX_THREAD_TITLE_LENGTH}
                onChange={(e) => setTitleDraft(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    void saveTitle();
                  } else if (e.key === 'Escape') {
                    e.preventDefault();
                    e.stopPropagation();
                    setEditingTitle(false);
                  }
                }}
                placeholder="Name this thread…"
                aria-label="Thread title"
                className="collab-thread-title-input"
                disabled={savingTitle}
              />
              <button
                type="button"
                onClick={() => void saveTitle()}
                disabled={savingTitle}
                className="collab-thread-title-action"
                aria-label="Save thread title"
                title="Save thread title"
                data-a="thread-title-save"
              >
                <Check className="w-3.5 h-3.5" />
              </button>
              <button
                type="button"
                onClick={() => setEditingTitle(false)}
                disabled={savingTitle}
                className="collab-thread-title-action"
                aria-label="Cancel editing title"
                title="Cancel"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            </div>
          ) : (
            <button
              type="button"
              onClick={startEditingTitle}
              disabled={!onUpdateTitle}
              className="collab-thread-title-btn"
              data-thread-title={threadTitle}
              data-a="thread-title-edit"
              title={onUpdateTitle ? 'Click to rename thread' : threadTitle}
            >
              <span className="collab-thread-title-text">{threadTitle}</span>
              {onUpdateTitle && <Pencil className="w-3 h-3 shrink-0 opacity-60" aria-hidden="true" />}
            </button>
          )}
          <span className="collab-thread-header-count" data-thread-count={replies.length}>
            {countLabel}
          </span>
        </div>
      </header>

      <div className="collab-thread-scroll">
        <div className="collab-thread-inner">
          {renderEntry(rootMessage, true)}

          <div className="collab-thread-divider" role="separator">
            <span>{countLabel}</span>
          </div>

          <div className="collab-thread-replies">
            {replies.map(reply => renderEntry(reply, false))}
          </div>
          <div ref={bottomRef} />
        </div>
      </div>

      <form
        className="collab-thread-composer relative"
        onSubmit={(e) => {
          e.preventDefault();
          void submit();
        }}
      >
        {mentionSuggestions.length > 0 && (
          <div
            className="mention-popup collab-thread-mention-popup absolute bottom-full left-0 right-0 mb-1 mx-3 bg-[#1a1a2e] border border-white/10 rounded-lg shadow-lg overflow-hidden z-20"
            role="listbox"
            aria-label="Mention suggestions"
          >
            {mentionSuggestions.map((participant, index) => (
              <button
                key={participant.id}
                type="button"
                role="option"
                aria-selected={index === mentionSelectedIndex}
                onClick={() => insertMention(participant.name)}
                data-mention-selected={index === mentionSelectedIndex}
                className={`w-full px-3 text-left flex items-center gap-3 transition-colors ${
                  isMobile ? 'py-3' : 'py-2'
                } ${
                  index === mentionSelectedIndex
                    ? 'bg-blue-500/30 text-white'
                    : 'text-white/70 hover:bg-white/10'
                }`}
              >
                <div
                  className={`rounded-full flex items-center justify-center text-xs font-bold shrink-0 ${isMobile ? 'w-8 h-8' : 'w-6 h-6'}`}
                  style={{ backgroundColor: participant.color }}
                >
                  {participant.name.charAt(0).toUpperCase()}
                </div>
                <div className="flex-1 min-w-0">
                  <div className="text-sm font-medium truncate">@{participant.name}</div>
                  {participant.source && (
                    <div className="text-xs text-muted opacity-60 truncate">{participant.source}</div>
                  )}
                </div>
              </button>
            ))}
          </div>
        )}

        <div className="collab-thread-composer-inner">
          {error && (
            <div className="collab-thread-error" role="alert">
              {error}
            </div>
          )}
          <div className="collab-thread-input-row">
            <textarea
              ref={inputRef}
              value={draft}
              onChange={(e) => {
                const val = e.target.value;
                setDraft(val);
                updateMentionsForValue(val, e.target.selectionStart);
              }}
              onKeyDown={handleTextareaKeyDown}
              rows={2}
              placeholder="Reply in thread… (type @ to mention)"
              aria-label="Reply in thread"
              className="collab-thread-textarea"
              disabled={sending}
            />
            <button
              type="submit"
              disabled={sending || !draft.trim()}
              className="collab-thread-send"
              aria-label="Send thread reply"
              title="Send thread reply (Enter)"
            >
              <Send className="w-4 h-4" />
            </button>
          </div>
        </div>
      </form>
    </section>
  );
}
