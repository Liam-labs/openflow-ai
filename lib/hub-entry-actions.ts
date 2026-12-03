export const HUB_ENTRY_ACTIONS = ['archive', 'restore', 'delete'] as const;
export type HubEntryAction = (typeof HUB_ENTRY_ACTIONS)[number];

export async function changeHubEntry(channelId: string, entryId: string, action: HubEntryAction): Promise<void> {
  const response = await fetch('/api/artifacts/hub-entry', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ channelId, entryId, action }),
  });
  const result = await response.json().catch(() => null);
  if (!response.ok || !result?.success) throw new Error(result?.error || 'The Hub entry could not be changed. Try again.');
}
