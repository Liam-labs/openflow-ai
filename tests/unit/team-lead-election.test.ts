import { describe, it, expect } from 'vitest';
import { isCurrentTeamLeadRetained, pickDefaultTeamLead } from '@/app/api/collab/_handlers/lifecycle';
import { TEAM_LEAD_ROLE_ID } from '@/lib/hibernation-rules';
import type { CollabParticipant } from '@/lib/types';

function makeAgent(id: string, name: string, joinedAt: string, status?: CollabParticipant['status']): CollabParticipant {
  return {
    id,
    name,
    type: 'claude-terminal',
    joinedAt,
    lastSeen: joinedAt,
    ...(status ? { status } : {}),
  };
}

describe('pickDefaultTeamLead (SG-1-PSS7M-0269)', () => {
  it('prefers the roster TEAM_LEAD_ROLE_ID agent over an earlier-joined non-lead', () => {
    const heimdall = makeAgent('roster-c30ab315', 'Heimdall', '2026-12-01T08:00:00Z');
    const jack = makeAgent('roster-b1c0ce60', 'Jack', '2026-12-04T19:00:00Z');
    const picked = pickDefaultTeamLead(
      {
        roster: {
          agents: [
            { id: 'c30ab315', participantId: 'roster-c30ab315', name: 'Heimdall', roleId: 'e6134857-4657-42e8-894c-7bf3fd1330db' } as never,
            { id: 'b1c0ce60', participantId: 'roster-b1c0ce60', name: 'Jack', roleId: TEAM_LEAD_ROLE_ID } as never,
          ],
        },
      },
      [heimdall, jack],
    );
    expect(picked?.id).toBe('roster-b1c0ce60');
    expect(picked?.name).toBe('Jack');
  });

  it('falls back to the earliest-joined agent when no roster Team Lead is present', () => {
    const backend = makeAgent('roster-4b0e809a', 'Backend', '2026-12-01T09:00:00Z');
    const architect = makeAgent('e00794c7', 'Architect', '2026-12-01T08:00:00Z');
    const picked = pickDefaultTeamLead(
      { roster: { agents: [] } },
      [backend, architect],
    );
    expect(picked?.id).toBe('e00794c7');
  });

  it('prefers an online agent over an earlier-joined offline agent when falling back', () => {
    const zelenka = makeAgent('roster-91e6c5f1', 'Zelenka', '2026-11-27T08:00:00Z', 'offline');
    const backend = makeAgent('roster-4b0e809a', 'Backend', '2026-12-01T09:00:00Z', 'online');
    const picked = pickDefaultTeamLead(
      { roster: { agents: [] } },
      [zelenka, backend],
    );
    expect(picked?.id).toBe('roster-4b0e809a');
  });
});

describe('isCurrentTeamLeadRetained', () => {
  it('retains teamLeadId when the Team Lead is hibernating on the roster (absent from participants)', () => {
    const retained = isCurrentTeamLeadRetained({
      teamLeadId: 'roster-b1c0ce60',
      participants: [makeAgent('roster-91e6c5f1', 'Zelenka', '2026-11-27T08:00:00Z', 'offline')],
      roster: {
        agents: [
          { id: 'b1c0ce60-cf56-4488-8bb1-b47aae73cb83', participantId: 'roster-b1c0ce60', name: 'Jack', roleId: TEAM_LEAD_ROLE_ID, status: 'hibernating' } as never,
        ],
      },
    });
    expect(retained).toBe(true);
  });

  it('returns false when teamLeadId is neither a participant nor on the roster', () => {
    const retained = isCurrentTeamLeadRetained({
      teamLeadId: 'roster-deleted',
      participants: [makeAgent('roster-4b0e809a', 'Backend', '2026-12-01T09:00:00Z', 'online')],
      roster: { agents: [] },
    });
    expect(retained).toBe(false);
  });
});
