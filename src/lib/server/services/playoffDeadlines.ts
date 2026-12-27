/**
 * Playoff play-by deadlines (rulebook 6.6.1): every bracket match gets five
 * days from creation. This lists the open ones for staff, lets staff move a
 * deadline, and queues the Discord reminders as a deadline approaches.
 */

import { prisma } from '#lib/server/db.js';
import { badRequest, notFound } from '#lib/server/utils/errors.js';
import {
  discordRecipients,
  enqueueOutbox,
  regionChannels,
  siteUrl,
} from '#lib/server/services/outbox.js';
import { getPlayoffMatchLabel } from '#lib/server/services/playoffSlots.js';
import { deadlineStage, matchDeadlineItems } from '#lib/server/utils/playoffEvents.js';
import {
  isAfterPlayBy,
  playoffDeadlineStatus,
  type PlayoffDeadlineState,
} from '#lib/utils/playoffDeadline.js';
import type { PlayoffDeadlineRow } from '#lib/types/playoffDeadlines.js';
import { MatchStatus, ScoreSubmissionStatus } from '#prisma/client.js';

const HOUR_MS = 3600 * 1000;
const SWEEP_EVERY_MS = 60 * 1000;

/** Longest a deadline can be pushed out in one go, as a guard against typos. */
const MAX_EXTENSION_MS = 60 * 24 * HOUR_MS;

const STATE_ORDER: Record<PlayoffDeadlineState | 'none', number> = {
  overdue: 0,
  soon: 1,
  open: 2,
  none: 3,
};

/**
 * Every unplayed bracket match, most urgent first: overdue, then closest to
 * its deadline, then those with no deadline at all.
 */
export async function listPlayoffDeadlines(now: Date = new Date()): Promise<PlayoffDeadlineRow[]> {
  const matches = await prisma.match.findMany({
    where: {
      status: MatchStatus.UNPLAYED,
      playoffSlot: { isNot: null },
    },
    select: {
      id: true,
      createdAt: true,
      playBy: true,
      matchDateTime: true,
      homeTeam: { select: { id: true, name: true } },
      awayTeam: { select: { id: true, name: true } },
      season: {
        select: {
          seasonNum: true,
          region: { select: { name: true } },
          format: { select: { name: true } },
        },
      },
      playoffSlot: { select: { division: { select: { name: true } } } },
      scoreSubmissions: {
        where: { status: ScoreSubmissionStatus.PENDING },
        select: { id: true },
        take: 1,
      },
    },
  });

  const rows = await Promise.all(
    matches.map(async (match): Promise<PlayoffDeadlineRow> => {
      const status = match.playBy ? playoffDeadlineStatus(match.playBy, now) : null;
      return {
        matchId: match.id,
        home: match.homeTeam,
        away: match.awayTeam,
        division: match.playoffSlot?.division.name ?? 'Playoffs',
        season: `${match.season.region.name} ${match.season.format.name} S${match.season.seasonNum}`,
        round: await getPlayoffMatchLabel(match.id),
        createdAt: match.createdAt?.toISOString() ?? null,
        playBy: match.playBy?.toISOString() ?? null,
        matchDateTime: match.matchDateTime?.toISOString() ?? null,
        state: status?.state ?? 'none',
        label: status?.label ?? 'No deadline',
        scheduledAfterDeadline: isAfterPlayBy(match.matchDateTime, match.playBy),
        scorePending: match.scoreSubmissions.length > 0,
      };
    }),
  );

  return rows.sort(
    (a, b) =>
      STATE_ORDER[a.state] - STATE_ORDER[b.state] ||
      (a.playBy ?? '').localeCompare(b.playBy ?? '') ||
      a.matchId - b.matchId,
  );
}

/**
 * Move a match's deadline, or clear it with null. Returns the previous value
 * so the caller can log it.
 */
export async function setPlayoffDeadline(
  matchId: number,
  playBy: Date | null,
  now: Date = new Date(),
): Promise<{ previous: Date | null }> {
  const match = await prisma.match.findUnique({
    where: { id: matchId },
    select: { playBy: true },
  });
  if (!match) notFound('Match not found');
  if (playBy) {
    if (Number.isNaN(playBy.getTime())) badRequest('Invalid deadline');
    if (playBy.getTime() - now.getTime() > MAX_EXTENSION_MS) {
      badRequest('A deadline can be at most 60 days away');
    }
  }
  await prisma.match.update({ where: { id: matchId }, data: { playBy } });
  return { previous: match.playBy };
}

let lastSweep = 0;

/**
 * Queue the deadline messages that are due (see `deadlineStage`). Called from
 * the bot's outbox poll, like match reminders; dedupe keys make repeats
 * harmless. A match with a score waiting for confirmation is left alone.
 * Returns how many messages were queued.
 */
export async function enqueueDueDeadlineReminders(
  now: Date = new Date(),
  options: { force?: boolean } = {},
): Promise<number> {
  if (!options.force && now.getTime() - lastSweep < SWEEP_EVERY_MS) return 0;
  lastSweep = now.getTime();

  const due = await prisma.match.findMany({
    where: {
      status: MatchStatus.UNPLAYED,
      playBy: {
        gt: new Date(now.getTime() - 24 * HOUR_MS),
        lte: new Date(now.getTime() + 48 * HOUR_MS),
      },
      playoffSlot: { isNot: null },
      scoreSubmissions: { none: { status: ScoreSubmissionStatus.PENDING } },
    },
    select: {
      id: true,
      playBy: true,
      matchDateTime: true,
      homeTeam: { select: { id: true, name: true } },
      awayTeam: { select: { id: true, name: true } },
      playoffSlot: { select: { division: { select: { name: true, regionId: true } } } },
    },
  });

  let queued = 0;
  for (const match of due) {
    if (!match.playBy) continue;
    const stage = deadlineStage(match.playBy, now, match.matchDateTime);
    if (!stage) continue;

    const division = match.playoffSlot?.division;
    const items = matchDeadlineItems(
      {
        id: match.id,
        division: division?.name ?? 'Playoffs',
        round: await getPlayoffMatchLabel(match.id),
        home: match.homeTeam,
        away: match.awayTeam,
        url: siteUrl(`/matches/${match.id}`),
        channels: division ? await regionChannels(prisma, division.regionId) : undefined,
      },
      { playBy: match.playBy, stage, startsAt: match.matchDateTime },
      await discordRecipients(prisma, [match.homeTeam.id, match.awayTeam.id]),
    );
    await enqueueOutbox(prisma, items);
    queued += items.length;
  }
  return queued;
}
