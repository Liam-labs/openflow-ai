'use client';

import React, { useId, useState } from 'react';
import { AlertTriangle, Bell, Check, ChevronDown, Clock, Copy, ExternalLink, Mail } from 'lucide-react';
import {
  SYSTEM_KIND_META,
  summarizeOutlookNotification,
  summarizeSystemMessage,
  type OutlookNotificationView,
  type SystemMessageKind,
} from '@/lib/system-message-kind';

export interface SystemKindPillProps {
  kind: SystemMessageKind;
  content: string;
  label?: string;
  timeLabel?: string;
  defaultExpanded?: boolean;
  renderedBody: React.ReactNode;
  outlookEvent?: OutlookNotificationView | null;
}

function KindIcon({ kind, isEmail }: { kind: SystemMessageKind; isEmail?: boolean }) {
  if (isEmail) return <Mail size={12} aria-hidden="true" />;
  if (kind === 'error') return <AlertTriangle size={12} aria-hidden="true" />;
  if (kind === 'reminder') return <Clock size={12} aria-hidden="true" />;
  return <Bell size={12} aria-hidden="true" />;
}

function formatOutlookFrom(event: OutlookNotificationView): string | null {
  if (event.fromName && event.fromAddress && event.fromName !== event.fromAddress) {
    return `${event.fromName} <${event.fromAddress}>`;
  }
  return event.fromName || event.fromAddress || null;
}

function formatOutlookTimestamp(iso?: string): string | null {
  if (!iso) return null;
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString(undefined, {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

function OutlookDrawerDetails({ event }: { event: OutlookNotificationView }) {
  const fromLine = formatOutlookFrom(event);
  const receivedLabel = formatOutlookTimestamp(event.receivedAt);

  return (
    <div className="collab-sys-outlook">
      <div className="collab-sys-outlook__subject">{event.subject}</div>
      <dl className="collab-sys-outlook__meta">
        {fromLine && (
          <>
            <dt>From</dt>
            <dd>{fromLine}</dd>
          </>
        )}
        {event.parentFolderName && (
          <>
            <dt>Folder</dt>
            <dd>{event.parentFolderName}</dd>
          </>
        )}
        {receivedLabel && (
          <>
            <dt>Received</dt>
            <dd>{receivedLabel}</dd>
          </>
        )}
        {event.importance && event.importance !== 'normal' && (
          <>
            <dt>Importance</dt>
            <dd>{event.importance}</dd>
          </>
        )}
        {event.hasAttachments && (
          <>
            <dt>Attachments</dt>
            <dd>Yes</dd>
          </>
        )}
      </dl>

      {event.bodyPreview && (
        <p className="collab-sys-outlook__preview">{event.bodyPreview}</p>
      )}

      {event.webLink && (
        <div className="collab-sys-outlook__links">
          <a
            href={event.webLink}
            target="_blank"
            rel="noopener noreferrer"
            className="collab-sys-outlook__open"
          >
            <span>Open in Outlook</span>
            <ExternalLink size={12} aria-hidden="true" />
          </a>
        </div>
      )}

      <details className="collab-sys-outlook__raw">
        <summary>Technical details</summary>
        <div className="collab-sys-outlook__raw-body">
          {event.emailId && (
            <div className="collab-sys-outlook__id">
              <span>Email ID:</span> <code>{event.emailId}</code>
            </div>
          )}
          {event.watchId && (
            <div className="collab-sys-outlook__id">
              <span>Watch:</span> <code>{event.watchId}</code>
              {event.source && <span> ({event.source})</span>}
            </div>
          )}
          {event.rawJson && (
            <pre className="collab-sys-outlook__json">{event.rawJson}</pre>
          )}
        </div>
      </details>
    </div>
  );
}

export function SystemKindPill({
  kind,
  content,
  label,
  timeLabel,
  defaultExpanded = false,
  renderedBody,
  outlookEvent,
}: SystemKindPillProps) {
  const [expanded, setExpanded] = useState(defaultExpanded);
  const [copied, setCopied] = useState(false);
  const drawerId = useId();
  const isOpen = expanded || defaultExpanded;
  const isEmail = Boolean(outlookEvent);
  const kindLabel = isEmail ? 'Email' : SYSTEM_KIND_META[kind].label;
  const summary = outlookEvent
    ? summarizeOutlookNotification(outlookEvent)
    : summarizeSystemMessage(content, label);
  const hoverFrom = outlookEvent ? formatOutlookFrom(outlookEvent) : null;

  const handleCopy = () => {
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      void navigator.clipboard.writeText(content).catch(() => undefined);
    }
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1400);
  };

  return (
    <div
      className={`collab-sys-pill-wrap${isOpen ? ' is-open' : ''}`}
      data-system-kind={kind}
    >
      <button
        type="button"
        className="collab-sys-pill"
        data-system-kind={kind}
        aria-expanded={isOpen}
        aria-controls={drawerId}
        onClick={() => setExpanded(prev => !prev)}
      >
        <span className="collab-sys-pill__badge">
          <KindIcon kind={kind} isEmail={isEmail} />
          <span>{kindLabel}</span>
        </span>
        <span className="collab-sys-pill__summary">{summary}</span>
        {timeLabel && <span className="collab-sys-pill__time">{timeLabel}</span>}
        <ChevronDown size={13} className="collab-sys-pill__chev" aria-hidden="true" />
      </button>

      {!isOpen && (
        <div className="collab-sys-hover-pop" role="tooltip">
          <div className="collab-sys-hover-pop__head">
            <span>{kindLabel}</span>
            <span>Click to expand</span>
          </div>
          {outlookEvent ? (
            <div className="collab-sys-hover-pop__body">
              <div><strong>{outlookEvent.subject}</strong></div>
              {hoverFrom && <div>From: {hoverFrom}</div>}
              {outlookEvent.parentFolderName && <div>Folder: {outlookEvent.parentFolderName}</div>}
              {outlookEvent.bodyPreview && <div>{outlookEvent.bodyPreview}</div>}
            </div>
          ) : (
            <div className="collab-sys-hover-pop__body">{content}</div>
          )}
        </div>
      )}

      {isOpen && (
        <div id={drawerId} className="collab-sys-drawer" data-system-kind={kind}>
          <div className="collab-sys-drawer__head">
            <span className="collab-sys-drawer__meta">
              <KindIcon kind={kind} isEmail={isEmail} />
              <span>{kindLabel}</span>
              {timeLabel && <span>· {timeLabel}</span>}
            </span>
            <span className="collab-sys-drawer__actions">
              <button type="button" className="collab-sys-drawer__btn" onClick={handleCopy}>
                {copied ? <Check size={12} aria-hidden="true" /> : <Copy size={12} aria-hidden="true" />}
                <span>{copied ? 'Copied' : 'Copy'}</span>
              </button>
              <button type="button" className="collab-sys-drawer__btn" onClick={() => setExpanded(false)}>
                Hide
              </button>
            </span>
          </div>
          <div className="collab-sys-drawer__body">
            {outlookEvent ? <OutlookDrawerDetails event={outlookEvent} /> : renderedBody}
          </div>
        </div>
      )}
    </div>
  );
}

export interface SystemKindStackItem {
  id: string;
  kind: SystemMessageKind;
  content: string;
  label?: string;
  timeLabel?: string;
  isSearchTarget?: boolean;
  renderedBody: React.ReactNode;
  outlookEvent?: OutlookNotificationView | null;
}

export interface SystemKindStackProps {
  items: SystemKindStackItem[];
  defaultExpanded?: boolean;
}

function pluralKindLabel(kind: SystemMessageKind, count: number): string {
  const base = SYSTEM_KIND_META[kind].label;
  return count === 1 ? base : `${base}s`;
}

export function SystemKindStack({
  items,
  defaultExpanded = false,
}: SystemKindStackProps) {
  const [expanded, setExpanded] = useState(defaultExpanded);
  const listId = useId();
  const isOpen = expanded || defaultExpanded;

  if (items.length === 0) return null;
  if (items.length === 1) {
    const only = items[0];
    return (
      <SystemKindPill
        kind={only.kind}
        content={only.content}
        label={only.label}
        timeLabel={only.timeLabel}
        defaultExpanded={Boolean(only.isSearchTarget || defaultExpanded)}
        renderedBody={only.renderedBody}
        outlookEvent={only.outlookEvent}
      />
    );
  }

  const oldest = items[0];
  const latest = items[items.length - 1];
  const primaryKind = latest.kind;
  const counts: Record<SystemMessageKind, number> = {
    reminder: 0,
    notification: 0,
    error: 0,
  };
  for (const item of items) counts[item.kind] += 1;

  const isMixedRoutine = counts.reminder > 0 && counts.notification > 0;
  const secondaryKind: SystemMessageKind | null = isMixedRoutine
    ? (primaryKind === 'reminder' ? 'notification' : 'reminder')
    : null;

  const summary = latest.outlookEvent
    ? summarizeOutlookNotification(latest.outlookEvent)
    : summarizeSystemMessage(latest.content, latest.label);
  const timeRange = oldest.timeLabel && latest.timeLabel && oldest.timeLabel !== latest.timeLabel
    ? `${oldest.timeLabel} – ${latest.timeLabel}`
    : (latest.timeLabel ?? oldest.timeLabel);

  const breakdownText = (['reminder', 'notification', 'error'] as const)
    .filter(k => counts[k] > 0)
    .map(k => `${counts[k]} ${pluralKindLabel(k, counts[k])}`)
    .join(', ');

  const previewItems = items.slice(-3);
  const hiddenPreviewCount = Math.max(0, items.length - previewItems.length);

  return (
    <div
      className={`collab-sys-pill-wrap collab-sys-stack-wrap${isOpen ? ' is-open' : ''}`}
      data-system-kind={primaryKind}
      data-stack-count={items.length}
    >
      <div
        className={`collab-sys-stack-deck${isOpen ? ' is-open' : ''}`}
        data-system-kind={primaryKind}
        data-stack-depth={items.length >= 3 ? 'deep' : 'pair'}
      >
        {!isOpen && (
          <>
            {items.length >= 3 && (
              <span
                aria-hidden="true"
                className="collab-sys-stack-layer collab-sys-stack-layer--2"
                data-system-kind={primaryKind}
              />
            )}
            <span
              aria-hidden="true"
              className="collab-sys-stack-layer collab-sys-stack-layer--1"
              data-system-kind={primaryKind}
            />
          </>
        )}

        <button
          type="button"
          className="collab-sys-pill collab-sys-stack-trigger"
          data-system-kind={primaryKind}
          aria-expanded={isOpen}
          aria-controls={listId}
          onClick={() => setExpanded(prev => !prev)}
        >
          <span className="collab-sys-pill__badge">
            <KindIcon kind={primaryKind} />
            <span>{SYSTEM_KIND_META[primaryKind].label}</span>
          </span>
          <span
            className="collab-sys-stack-count"
            data-system-kind={primaryKind}
            aria-label={breakdownText}
          >
            ×{isMixedRoutine ? counts[primaryKind] : items.length}
          </span>
          {secondaryKind && (
            <span
              className="collab-sys-stack-secondary"
              data-system-kind={secondaryKind}
            >
              <KindIcon kind={secondaryKind} />
              <span>×{counts[secondaryKind]}</span>
            </span>
          )}
          <span className="collab-sys-pill__summary">
            {isOpen ? breakdownText : summary}
          </span>
          {timeRange && (
            <span className="collab-sys-pill__time">
              {oldest.timeLabel && latest.timeLabel && oldest.timeLabel !== latest.timeLabel ? (
                <>
                  <span className="collab-sys-stack-time-start">{oldest.timeLabel} – </span>
                  <span>{latest.timeLabel}</span>
                </>
              ) : (
                timeRange
              )}
            </span>
          )}
          <ChevronDown size={13} className="collab-sys-pill__chev" aria-hidden="true" />
        </button>
      </div>

      {!isOpen && (
        <div className="collab-sys-hover-pop" role="tooltip">
          <div className="collab-sys-hover-pop__head">
            <span>{breakdownText}</span>
            <span>Click to expand</span>
          </div>
          <div className="collab-sys-hover-pop__body collab-sys-stack-preview">
            {hiddenPreviewCount > 0 && (
              <div className="collab-sys-stack-preview__more">
                +{hiddenPreviewCount} earlier in this stack
              </div>
            )}
            {previewItems.map(item => (
              <div key={item.id} className="collab-sys-stack-preview__row">
                <span className="collab-sys-stack-preview__kind">
                  {item.outlookEvent ? 'Email' : SYSTEM_KIND_META[item.kind].label}
                </span>
                <span className="collab-sys-stack-preview__text">
                  {item.outlookEvent
                    ? summarizeOutlookNotification(item.outlookEvent)
                    : summarizeSystemMessage(item.content, item.label)}
                </span>
                {item.timeLabel && (
                  <span className="collab-sys-stack-preview__time">{item.timeLabel}</span>
                )}
              </div>
            ))}
          </div>
        </div>
      )}

      {isOpen && (
        <div id={listId} className="collab-sys-stack-list" role="list">
          {items.map(item => (
            <div
              key={item.id}
              id={`msg-${item.id}`}
              role="listitem"
              tabIndex={item.isSearchTarget ? -1 : undefined}
              data-search-target={item.isSearchTarget || undefined}
              className={`collab-sys-stack-item${item.isSearchTarget ? ' ring-1 ring-yellow-400/60 rounded-lg bg-yellow-500/[0.06]' : ''}`}
            >
              <SystemKindPill
                kind={item.kind}
                content={item.content}
                label={item.label}
                timeLabel={item.timeLabel}
                defaultExpanded={Boolean(item.isSearchTarget)}
                renderedBody={item.renderedBody}
                outlookEvent={item.outlookEvent}
              />
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
