import type { PlayoffDeadlineState } from '#lib/utils/playoffDeadline.js';

/** One unplayed bracket match on the staff deadline board. Dates are ISO strings. */
export type PlayoffDeadlineRow = {
  matchId: number;
  home: { id: number; name: string };
  away: { id: number; name: string };
  division: string;
  season: string;
  round: string | null;
  /** Null when the match predates creation tracking and could not be traced. */
  createdAt: string | null;
  playBy: string | null;
  matchDateTime: string | null;
  state: PlayoffDeadlineState | 'none';
  /** "2d 4h left", "3d 4h overdue" or "No deadline". */
  label: string;
  /** The agreed start time is after the deadline. */
  scheduledAfterDeadline: boolean;
  /** A score was reported and is waiting for the other team. */
  scorePending: boolean;
};
