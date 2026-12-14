/** Phases a manager may report once a cross-harness switch is actually in progress. */
export const SEAT_SWITCH_PHASES = ['migrating_context', 'starting_model', 'restoring_context'] as const;
export type SeatSwitchPhase = typeof SEAT_SWITCH_PHASES[number];

export function isSeatSwitchPhase(value: unknown): value is SeatSwitchPhase {
  return SEAT_SWITCH_PHASES.some(phase => phase === value);
}

export const SEAT_SWITCH_REQUESTED_EVENT = 'devflow:seat-switch-requested';
export const SEAT_SWITCH_FAILED_EVENT = 'devflow:seat-switch-failed';

export interface SeatSwitchRequest {
  channelId: string;
  agentId: string;
  seatId: string;
  model?: string;
  fromRuntime?: string;
  toRuntime?: string;
}

export interface SeatSwitchRequestFailure {
  channelId: string;
  agentId: string;
  seatId: string;
  reason?: string;
}

export interface CardSeatSwitch {
  seatId: string;
  model?: string;
  detail?: string;
  fromRuntime?: string;
  toRuntime?: string;
  phase: SeatSwitchPhase | 'requested' | 'queued' | 'applied' | 'restored' | 'refused' | 'cancelled';
}

export function seatSwitchBusy(switching: CardSeatSwitch | undefined) {
  return switching?.phase === 'requested' || switching?.phase === 'queued' || isSeatSwitchPhase(switching?.phase);
}

export function seatSwitchCardCopy(switching: CardSeatSwitch, modelLabel: string) {
  const target = modelLabel ? ` to ${modelLabel}` : '';
  switch (switching.phase) {
    case 'requested': return { status: 'Checking switch…', message: `Requested model change${target}` };
    case 'queued': return {
      status: 'Switch queued',
      message: `Waiting to switch${target}`,
      detail: switching.detail || 'The agent will switch when its current work finishes.',
    };
    case 'migrating_context': return { status: 'Switching session…', message: `Migrating context${target}` };
    case 'starting_model': return { status: 'Switching session…', message: modelLabel ? `Starting ${modelLabel}` : 'Starting the new model' };
    case 'restoring_context': return { status: 'Switching session…', message: 'Restoring conversation context' };
    case 'applied': return { status: 'Switch complete', message: modelLabel ? `${modelLabel} is ready` : 'The new model is ready' };
    case 'restored': return { status: 'Previous model restored', message: 'The agent is back on its previous model.', detail: switching.detail };
    case 'refused': return { status: 'Switch refused', message: 'The model switch did not complete.', detail: switching.detail };
    case 'cancelled': return { status: 'Switch cancelled', message: 'The queued switch was cancelled.', detail: switching.detail };
  }
}

const FEED_PHASES: Partial<Record<string, CardSeatSwitch['phase']>> = {
  'seat.switch_queued': 'queued',
  'seat.switch_applied': 'applied',
  'seat.switch_refused': 'refused',
  'seat.switch_restored': 'restored',
  'seat.switch_cancelled': 'cancelled',
};

export function cardSwitchFromFeed(event: {
  kind: string; seatId: string; model?: string; runtime?: string; want?: { agentType?: string; model?: string }; reason?: string; phase?: SeatSwitchPhase;
}, previous?: CardSeatSwitch): CardSeatSwitch | undefined {
  const phase = event.kind === 'seat.switch_progress' ? event.phase : FEED_PHASES[event.kind];
  if (!phase) return undefined;
  if (phase === 'refused' && previous?.phase === 'restored' && previous.seatId === event.seatId) {
    return { ...previous, detail: event.reason ?? previous.detail };
  }
  return {
    seatId: event.seatId,
    phase,
    model: event.want?.model ?? event.model ?? previous?.model,
    detail: event.reason,
    fromRuntime: previous?.fromRuntime,
    toRuntime: event.want?.agentType ?? event.runtime ?? previous?.toRuntime,
  };
}
