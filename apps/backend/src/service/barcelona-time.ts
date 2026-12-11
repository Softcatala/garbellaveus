// Barcelona wall-clock helpers (Central European Time, with summer time)
// shared by the reminder scheduler and the rankings (weeks start on Monday at
// midnight Barcelona time).

export const TIMEZONE = 'CET';

// Milliseconds Barcelona's wall clock is ahead of UTC at `instant`.
export function barcelonaOffsetMs(instant: Date): number {
  const p = Object.fromEntries(
    new Intl.DateTimeFormat('en-GB', {
      timeZone: TIMEZONE, hourCycle: 'h23',
      year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric',
    }).formatToParts(instant).map((x) => [x.type, Number(x.value)]),
  );
  return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - Math.floor(instant.getTime() / 1000) * 1000;
}
