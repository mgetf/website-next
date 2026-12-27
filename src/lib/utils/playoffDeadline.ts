/**
 * The playoff play window (rulebook 6.6.1): a playoff match has five days from
 * the moment it is created to be played. Client-safe, so the match page and the
 * server agree on the wording and the maths.
 */

const MINUTE_MS = 60 * 1000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

export const PLAYOFF_PLAY_WINDOW_DAYS = 5;
export const PLAYOFF_PLAY_WINDOW_MS = PLAYOFF_PLAY_WINDOW_DAYS * DAY_MS;

/** Under this much time left the deadline is shown as close. */
export const PLAYOFF_DEADLINE_SOON_MS = 2 * DAY_MS;

/** The deadline for a playoff match created at `createdAt`. */
export function playoffPlayBy(createdAt: Date): Date {
  return new Date(createdAt.getTime() + PLAYOFF_PLAY_WINDOW_MS);
}

/**
 * Short length of time, largest two units: "3d 4h", "4h 35m", "12m".
 * Anything under a minute is "under a minute".
 */
export function formatDuration(ms: number): string {
  const abs = Math.abs(ms);
  if (abs < MINUTE_MS) return 'under a minute';
  const days = Math.floor(abs / DAY_MS);
  const hours = Math.floor((abs % DAY_MS) / HOUR_MS);
  const minutes = Math.floor((abs % HOUR_MS) / MINUTE_MS);
  if (days > 0) return hours > 0 ? `${days}d ${hours}h` : `${days}d`;
  if (hours > 0) return minutes > 0 ? `${hours}h ${minutes}m` : `${hours}h`;
  return `${minutes}m`;
}

export type PlayoffDeadlineState = 'open' | 'soon' | 'overdue';

export type PlayoffDeadlineStatus = {
  state: PlayoffDeadlineState;
  /** Milliseconds until the deadline; negative once it has passed. */
  msLeft: number;
  /** "2d 4h left" or "3d 4h overdue". */
  label: string;
};

export function playoffDeadlineStatus(playBy: Date, now: Date): PlayoffDeadlineStatus {
  const msLeft = playBy.getTime() - now.getTime();
  if (msLeft <= 0) {
    return { state: 'overdue', msLeft, label: `${formatDuration(msLeft)} overdue` };
  }
  return {
    state: msLeft <= PLAYOFF_DEADLINE_SOON_MS ? 'soon' : 'open',
    msLeft,
    label: `${formatDuration(msLeft)} left`,
  };
}

/** True when an agreed or proposed start time falls after the deadline. */
export function isAfterPlayBy(startsAt: Date | null, playBy: Date | null): boolean {
  if (!startsAt || !playBy) return false;
  return startsAt.getTime() > playBy.getTime();
}
