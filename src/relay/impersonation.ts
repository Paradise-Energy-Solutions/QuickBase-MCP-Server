import type { RelayResult } from './types.js';

/**
 * QuickBase answers `POST /api/impersonation/end` with HTTP 400 "No active
 * impersonation in progress" when there is nothing to end (seen live). That
 * means the impersonation is over, so the shared lock may be released. Any
 * other failure leaves it unknown whether one is still running.
 */
export function isNoActiveImpersonation(result: Pick<RelayResult, 'status' | 'data'>): boolean {
  const message = (result.data as { message?: unknown } | null | undefined)?.message;
  return result.status === 400 && typeof message === 'string' && /no active impersonation/i.test(message);
}
