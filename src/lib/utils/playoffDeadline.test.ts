import { describe, expect, it } from 'vitest';
import {
  PLAYOFF_PLAY_WINDOW_DAYS,
  formatDuration,
  isAfterPlayBy,
  playoffDeadlineStatus,
  playoffPlayBy,
} from './playoffDeadline';

const HOUR = 3600 * 1000;
const DAY = 24 * HOUR;

describe('playoffPlayBy', () => {
  it('is five days after creation, to the millisecond', () => {
    expect(PLAYOFF_PLAY_WINDOW_DAYS).toBe(5);
    const created = new Date('2026-12-14T23:26:46.978Z');
    expect(playoffPlayBy(created).toISOString()).toBe('2026-12-19T23:26:46.978Z');
  });
});

describe('formatDuration', () => {
  it('shows the two largest units', () => {
    expect(formatDuration(3 * DAY + 4 * HOUR + 11 * 60_000)).toBe('3d 4h');
    expect(formatDuration(4 * HOUR + 35 * 60_000)).toBe('4h 35m');
    expect(formatDuration(12 * 60_000)).toBe('12m');
    expect(formatDuration(2 * DAY)).toBe('2d');
    expect(formatDuration(5 * HOUR)).toBe('5h');
  });

  it('ignores the sign and rounds tiny spans to under a minute', () => {
    expect(formatDuration(-(4 * HOUR + 35 * 60_000))).toBe('4h 35m');
    expect(formatDuration(30_000)).toBe('under a minute');
  });
});

describe('playoffDeadlineStatus', () => {
  const playBy = new Date('2026-12-19T23:26:46.978Z');

  it('is open with more than two days left', () => {
    const status = playoffDeadlineStatus(playBy, new Date(playBy.getTime() - 3 * DAY));
    expect(status).toMatchObject({ state: 'open', label: '3d left' });
  });

  it('is soon inside the last two days', () => {
    const status = playoffDeadlineStatus(playBy, new Date(playBy.getTime() - 2 * DAY));
    expect(status.state).toBe('soon');
    expect(playoffDeadlineStatus(playBy, new Date(playBy.getTime() - HOUR)).label).toBe('1h left');
  });

  it('is overdue at and after the deadline', () => {
    expect(playoffDeadlineStatus(playBy, playBy).state).toBe('overdue');
    const late = playoffDeadlineStatus(playBy, new Date('2026-12-23T03:38:00.000Z'));
    expect(late).toMatchObject({ state: 'overdue', label: '3d 4h overdue' });
    expect(late.msLeft).toBeLessThan(0);
  });
});

describe('isAfterPlayBy', () => {
  const playBy = new Date('2026-12-19T23:26:46.978Z');

  it('flags a start time after the deadline only', () => {
    expect(isAfterPlayBy(new Date('2026-12-22T17:00:00Z'), playBy)).toBe(true);
    expect(isAfterPlayBy(new Date('2026-12-19T20:00:00Z'), playBy)).toBe(false);
    expect(isAfterPlayBy(playBy, playBy)).toBe(false);
  });

  it('is false when either side is missing', () => {
    expect(isAfterPlayBy(null, playBy)).toBe(false);
    expect(isAfterPlayBy(new Date(), null)).toBe(false);
  });
});
