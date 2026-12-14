/** OpenFlow stand-in for DevFlow's error-board log reporter. */

export interface ReportDevflowErrorInput {
  source?: string;
  system?: string;
  summary?: string;
  detail?: unknown;
  fingerprint?: string;
}

export function incidentsFromLogsEnabled(): boolean {
  return false;
}

export function mapLogSourceToSystem(source?: string, _extra?: unknown): string {
  return typeof source === 'string' && source.trim() ? source.trim() : 'openflow';
}

export function buildStableFingerprint(...parts: unknown[]): string {
  return parts
    .map((p) => (typeof p === 'string' ? p.trim() : ''))
    .filter(Boolean)
    .join(':')
    .slice(0, 160) || 'openflow:event';
}

export function reportDevflowError(_input: ReportDevflowErrorInput): void {
  // No-op in OpenFlow.
}
