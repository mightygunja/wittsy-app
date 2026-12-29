/**
 * Wittz Hour — a nightly hour (8–9 PM US Eastern) when players are nudged to
 * show up together, so live games fill with real people.
 *
 * Eastern time is computed from the US daylight-saving rules directly
 * (second Sunday of March → first Sunday of November, switching at 2 AM
 * local) rather than Intl time zones, which Hermes doesn't fully support.
 * The server schedules the reminder push with the same hour.
 */

export const WITTZ_HOUR_START = 20; // 8 PM Eastern
export const WITTZ_HOUR_LENGTH_MS = 60 * 60 * 1000;

/** UTC ms of the nth Sunday of a month (n = 1..5) at a given UTC hour. */
const nthSundayUtc = (year: number, month: number, n: number, utcHour: number): number => {
  const first = new Date(Date.UTC(year, month, 1));
  const firstSunday = 1 + ((7 - first.getUTCDay()) % 7);
  return Date.UTC(year, month, firstSunday + (n - 1) * 7, utcHour);
};

/** Eastern UTC offset in hours (-4 in summer, -5 in winter) at an instant. */
export const easternOffsetHours = (atMs: number): number => {
  const year = new Date(atMs).getUTCFullYear();
  const dstStart = nthSundayUtc(year, 2, 2, 7);  // 2 AM EST  = 07:00 UTC, 2nd Sunday of March
  const dstEnd = nthSundayUtc(year, 10, 1, 6);   // 2 AM EDT  = 06:00 UTC, 1st Sunday of November
  return atMs >= dstStart && atMs < dstEnd ? -4 : -5;
};

/** UTC ms when the Wittz Hour on the Eastern calendar day containing `atMs` starts. */
const startOnEasternDay = (atMs: number): number => {
  const offset = easternOffsetHours(atMs);
  const eastern = new Date(atMs + offset * 3600000);
  const startEastern = Date.UTC(eastern.getUTCFullYear(), eastern.getUTCMonth(), eastern.getUTCDate(), WITTZ_HOUR_START);
  return startEastern - easternOffsetHours(startEastern - offset * 3600000) * 3600000;
};

export interface WittzHourStatus {
  live: boolean;
  /** Start of the current (if live) or next Wittz Hour, in UTC ms. */
  startMs: number;
  endMs: number;
  /** ms until it starts (0 when live). */
  startsInMs: number;
  /** ms until it ends (only meaningful when live). */
  endsInMs: number;
}

export const getWittzHourStatus = (now = Date.now()): WittzHourStatus => {
  let start = startOnEasternDay(now);
  // Step from today's start (8 PM) rather than from now: a day later than
  // 8 PM is always the next Eastern day, even across a DST change.
  if (now >= start + WITTZ_HOUR_LENGTH_MS) start = startOnEasternDay(start + 24 * 3600000);
  const end = start + WITTZ_HOUR_LENGTH_MS;
  const live = now >= start && now < end;
  return {
    live,
    startMs: start,
    endMs: end,
    startsInMs: live ? 0 : start - now,
    endsInMs: live ? end - now : 0,
  };
};

/** "in 3h 12m" / "in 45m" */
export const formatCountdown = (msLeft: number): string => {
  const total = Math.max(0, Math.round(msLeft / 60000));
  const h = Math.floor(total / 60);
  const m = total % 60;
  return h > 0 ? `${h}h ${m}m` : `${m}m`;
};

/** The start time in the viewer's own clock, e.g. "7:00 PM". */
export const formatLocalTime = (utcMs: number): string => {
  const d = new Date(utcMs);
  let h = d.getHours();
  const m = d.getMinutes();
  const ampm = h >= 12 ? 'PM' : 'AM';
  h = h % 12 || 12;
  return `${h}:${m.toString().padStart(2, '0')} ${ampm}`;
};
