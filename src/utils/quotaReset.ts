/**
 * Gemini's documented daily request quota resets at midnight Pacific time,
 * not UTC midnight or a fixed number of minutes after a failure.
 * Use the IANA timezone to handle PST/PDT automatically.
 */
const pacificDay = new Intl.DateTimeFormat('en-US', {
  timeZone: 'America/Los_Angeles', year: 'numeric', month: 'numeric', day: 'numeric'
});

export function nextPacificQuotaResetMs(nowMs = Date.now()): number {
  const now = Math.floor(nowMs);
  const today = pacificDay.format(now);
  let low = now;
  let high = now + 36 * 60 * 60 * 1000;
  // Binary search for the first epoch millisecond of the next local calendar day.
  while (high - low > 1) {
    const mid = low + Math.floor((high - low) / 2);
    if (pacificDay.format(mid) === today) low = mid;
    else high = mid;
  }
  return high;
}

export function dailyQuotaCooldownSeconds(nowMs = Date.now()): number {
  return Math.max(5, Math.ceil((nextPacificQuotaResetMs(nowMs) - nowMs) / 1000) + 5);
}

/** A zero allocation is not a temporary RPM error. Quarantine until reconfiguration
 * or a conservative scheduled revalidation; never keep probing each minute. */
export const ZERO_QUOTA_REVALIDATION_SEC = 24 * 60 * 60;
