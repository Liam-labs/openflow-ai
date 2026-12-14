// Plain-English text for why an AI task failed. The session manager gives a short code in `failureReason` (task b33f0ac2).
const REASONS: Record<string, string> = {
  usage_limit: 'Usage limit reached. It can run again when the limit resets.',
  provider_busy: 'The provider was too busy or at capacity. Run it again in a few minutes.',
  login_expired: 'The Claude sign-in has expired. Sign in again, then run it again.',
  key_invalid: 'The API key is missing or was refused. Check the key in 1Password and in the server settings.',
  lost: 'DevFlow restarted before the call finished, so its result was lost.',
  timeout: 'It took longer than its time limit, so it was stopped.',
  session_ended: 'The session ended before the task finished.',
  cancelled: 'Cancelled.',
};

export function failureReasonText(reason: string | undefined | null): string | null {
  if (!reason) return null;
  return REASONS[reason] ?? reason.replace(/_/g, ' ').replace(/^./, c => c.toUpperCase()) + '.';
}
