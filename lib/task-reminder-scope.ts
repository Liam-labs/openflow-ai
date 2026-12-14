const SG1_CHANNEL_ID = '0549dda4-c6ea-4d11-a185-e2d796fdbe42';

export function taskReminderScope(): string {
  return process.env.DEVFLOW_TASK_REMINDER_CHANNEL?.trim() ?? SG1_CHANNEL_ID;
}

export function taskReminderOwnsChannel(channelId: string, scope = taskReminderScope()): boolean {
  return scope === '*' || (scope !== '' && scope === channelId);
}
