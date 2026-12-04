/**
 * Paused channels: a channel the owner stopped on purpose, or whose agents are deliberately offline, is never nudged, woken, handed a task or sent an event by
 * the driver, S1, S4, the empty-board event, the idle reminder, the two-hour safety net or the long-turn watchdog. ONLY the explicit flag `channel.settings.paused` pauses a
 * channel: a quiet channel whose agents are stopped or asleep with open sprint tasks is NOT paused, it gets an owner woken to finish them. Each change
 * leaves one audit line. The rollout never clears the flag: only the owner (signed-in screen) or Riley Voice (own token), on purpose.
 */
import { VOICE_TOKEN } from '@/lib/agent-goal';
import { mutateChannels, saveChannels } from '@/lib/collab-channel-store';
import { logEvent } from '@/lib/log-writer';

type PausableChannel = { id?: string; settings?: { paused?: boolean } } | undefined | null;

/** The reason a channel is paused, or null. */
export function pausedBecause(channel: PausableChannel): 'flag' | null {
  return channel?.settings?.paused === true ? 'flag' : null;
}

export const isChannelPaused = (channel: PausableChannel): boolean => pausedBecause(channel) !== null;

/** Verified caller identity (`session` = signed-in browser user; `token` = validated API token). */
export type ChannelPausedCaller = { kind: 'session' } | { kind: 'token'; tokenName: string; createdBy: string };

export const CHANNEL_PAUSED_REFUSAL =
  "Only a person at the DevFlow screen, or Riley Voice on the owner's word, may set or clear a channel paused flag. An agent cannot.";

/** Verified actor name (`Owner` or `Riley Voice`), or null when the caller is not permitted. */
export function resolveChannelPausedActor(caller: ChannelPausedCaller | null | undefined): string | null {
  if (caller?.kind === 'session') return process.env.NEXT_PUBLIC_DEVFLOW_OWNER_NAME?.trim() || 'Owner';
  if (caller?.kind === 'token' && caller.tokenName === VOICE_TOKEN.tokenName && caller.createdBy === VOICE_TOKEN.createdBy) {
    return 'Riley Voice';
  }
  return null;
}

/** Plain refusal reason when this caller may not set or clear the paused flag, or null when permitted. */
export function channelPausedCallerRefusal(caller: ChannelPausedCaller | null | undefined): string | null {
  return resolveChannelPausedActor(caller) === null ? CHANNEL_PAUSED_REFUSAL : null;
}

export type PauseResult = { ok: true; paused: boolean; changed: boolean } | { ok: false; status: number; error: string };

/** Set or clear the flag. A change is written to the audit log once naming the verified caller; setting what is already set changes nothing and logs nothing. */
export async function setChannelPaused(channelId: string, paused: boolean, by: string, reason?: string, note?: string): Promise<PauseResult> {
  let found = false; let changed = false; let name = channelId;
  await mutateChannels('channel-paused:set', async data => {
    const c = data.channels.find(x => x.id === channelId);
    if (!c) return;
    found = true; name = c.name ?? channelId;
    const was = c.settings?.paused === true;
    if (was === paused) return;
    changed = true;
    c.settings = { ...c.settings, paused };
    await saveChannels(data);
  });
  if (!found) return { ok: false, status: 404, error: 'Channel not found' };
  if (changed) {
    const cleanNote = note?.trim() || undefined;
    const noteSuffix = cleanNote && cleanNote.toLowerCase() !== by.toLowerCase() ? ` [note: ${cleanNote}]` : '';
    await logEvent(
      'agent',
      'info',
      `Channel ${name} ${paused ? 'paused' : 'resumed'} by ${by}${reason ? `: ${reason}` : ''}${noteSuffix}`,
      { event: 'channel-paused', channelId, channelName: name, paused, by, note: cleanNote ?? null, reason: reason ?? null },
    ).catch(() => undefined);
  }
  return { ok: true, paused, changed };
}
