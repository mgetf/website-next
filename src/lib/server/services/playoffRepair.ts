/**
 * Taking back playoff advancement and repairing brackets.
 *
 * Every way of changing a playoff result (score override, reset, forfeit,
 * dispute, revoked games) calls `undoPlayoffAdvance` first, so the teams the
 * old result sent forward come back out and the matches they were placed in
 * are cancelled while still unplayed. `repairDivisionBracket` fixes brackets
 * that went wrong before this existed, or in any way the checks can see.
 */

import { prisma } from '#lib/server/db.js';
import { badRequest, conflict, notFound } from '#lib/server/utils/errors.js';
import { MatchStatus, OutboxStatus, Prisma } from '#prisma/client.js';
import {
  planBracketRepair,
  planPlayoffUndo,
  type BlockedSlot,
  type BracketProblem,
  type RepairSlot,
} from '#lib/server/utils/playoffRepair.js';
import { PlayoffAdvanceError } from '#lib/server/utils/playoffAdvance.js';
import type { PlayoffSlotUpdate } from '#lib/server/utils/playoffAdvance.js';
import { formatPlayoffSlotLabel, type PlayoffSlotSection } from '#lib/utils/playoffs.js';
import { createNotificationForRoster } from '#lib/server/services/notifications.js';
import { enqueueOutbox, regionChannels } from '#lib/server/services/outbox.js';
import {
  insertPlayoffMatch,
  isBracketOutboxKey,
  matchCreatedOutbox,
  notifyNewPlayoffMatches,
  refreshDivisionPodium,
  toAdvanceSlot,
  type AdvancedPlayoffMatch,
  type MatchCreatedInput,
} from '#lib/server/services/playoffSlots.js';

const DEFAULT_SERIES = 3;
const DEFAULT_ARENA_GAMES = 3;

type Client = Prisma.TransactionClient;
type Reader = Client | typeof prisma;

type SlotRow = Awaited<ReturnType<typeof loadSlotRows>>[number];

async function loadSlotRows(client: Reader, seasonId: number, divisionId: number) {
  return client.playoffSlot.findMany({
    where: { seasonId, divisionId },
    orderBy: [{ section: 'asc' }, { round: 'asc' }, { position: 'asc' }],
    include: {
      match: { select: { id: true, status: true, winnerId: true } },
      team1: { select: { name: true } },
      team2: { select: { name: true } },
    },
  });
}

function toRepairSlot(row: SlotRow): RepairSlot {
  return {
    ...toAdvanceSlot(row),
    matchId: row.matchId,
    matchStatus: row.match ? (row.match.status as RepairSlot['matchStatus']) : null,
    matchWinnerId: row.match?.winnerId ?? null,
  };
}

async function lockDivision(tx: Client, seasonId: number, divisionId: number) {
  await tx.$queryRaw`
    SELECT id FROM playoff_slots
    WHERE season_id = ${seasonId} AND division_id = ${divisionId}
    FOR UPDATE
  `;
}

/** Round names for a division's slots, such as "Winners Final". */
function slotLabels(rows: Array<{ id: number; section: string; round: number }>) {
  const highest = new Map<string, number>();
  for (const row of rows)
    highest.set(row.section, Math.max(highest.get(row.section) ?? 0, row.round));
  return (slotId: number): string => {
    const row = rows.find((candidate) => candidate.id === slotId);
    if (!row) return 'Playoff slot';
    return formatPlayoffSlotLabel(
      row.section as PlayoffSlotSection,
      row.round,
      highest.get(row.section) ?? row.round,
    );
  };
}

function blockedMessage(blocked: BlockedSlot[], label: (slotId: number) => string): string {
  const list = blocked.map((item) => `#${item.matchId} (${label(item.slotId)})`).join(', ');
  return blocked.length === 1
    ? `Match ${list} already has a result that depends on this one. Correct or reset that match first.`
    : `Matches ${list} already have results that depend on this one. Correct or reset those matches first.`;
}

export type CancelledPlayoffMatch = {
  id: number;
  homeTeamId: number;
  awayTeamId: number;
  round: string;
};

/**
 * Delete unplayed bracket matches and what hangs off them: map bans, games,
 * comms, pending score reports, their notifications and any Discord messages
 * not yet sent. Demos stay, detached from the match.
 */
async function cancelPlayoffMatches(
  tx: Client,
  matchIds: number[],
  context: {
    seasonId: number;
    divisionId: number;
    label: (slotId: number) => string;
    rows: SlotRow[];
  },
): Promise<CancelledPlayoffMatch[]> {
  if (matchIds.length === 0) return [];
  const matches = await tx.match.findMany({
    where: { id: { in: matchIds } },
    select: { id: true, status: true, homeTeamId: true, awayTeamId: true },
  });
  for (const match of matches) {
    if (match.status !== MatchStatus.UNPLAYED) {
      conflict(`Match #${match.id} already has a result and cannot be cancelled`);
    }
  }

  const bans = await tx.matchMapBan.findMany({
    where: { matchId: { in: matchIds } },
    select: { id: true },
  });
  if (bans.length > 0) {
    await tx.mapBanAction.deleteMany({
      where: { matchMapBanId: { in: bans.map((ban) => ban.id) } },
    });
  }
  await tx.matchMapBan.deleteMany({ where: { matchId: { in: matchIds } } });
  await tx.game.deleteMany({ where: { matchId: { in: matchIds } } });
  await tx.matchComm.deleteMany({ where: { matchId: { in: matchIds } } });
  await tx.matchScoreSubmission.deleteMany({ where: { matchId: { in: matchIds } } });
  await tx.demo.updateMany({ where: { matchId: { in: matchIds } }, data: { matchId: null } });
  await tx.notification.deleteMany({
    where: { url: { in: matchIds.map((matchId) => `/matches/${matchId}`) } },
  });

  const pending = await tx.outboxEvent.findMany({
    where: {
      status: OutboxStatus.PENDING,
      OR: [
        { dedupeKey: { startsWith: 'playoff.' } },
        { dedupeKey: { startsWith: 'match.reminder:' } },
      ],
    },
    select: { id: true, dedupeKey: true },
  });
  const cancelIds = pending
    // A cancelled match also means the bracket is no longer finished.
    .filter((row) =>
      isBracketOutboxKey(row.dedupeKey, context.seasonId, context.divisionId, matchIds),
    )
    .map((row) => row.id);
  if (cancelIds.length > 0) {
    await tx.outboxEvent.deleteMany({ where: { id: { in: cancelIds } } });
  }

  await tx.match.deleteMany({ where: { id: { in: matchIds } } });

  const slotOf = new Map(
    context.rows.filter((row) => row.matchId != null).map((row) => [row.matchId as number, row.id]),
  );
  return matches.map((match) => ({
    id: match.id,
    homeTeamId: match.homeTeamId,
    awayTeamId: match.awayTeamId,
    round: context.label(slotOf.get(match.id) ?? -1),
  }));
}

async function applySlotUpdates(tx: Client, updates: PlayoffSlotUpdate[]) {
  for (const update of updates) {
    await tx.playoffSlot.update({
      where: { id: update.slotId },
      data: {
        team1Id: update.team1Id,
        team2Id: update.team2Id,
        isBye: update.isBye,
        ...(update.clearLoserArrow ? { loserNextSlotId: null, loserNextSide: null } : {}),
      },
    });
  }
}

/**
 * Take back what this match's result sent forward in its bracket. Unplayed
 * later matches are cancelled; a later match with a result stops everything
 * with a conflict naming it. Does nothing for matches outside a bracket.
 * Call inside the transaction that changes the result, before it changes.
 */
export async function undoPlayoffAdvance(
  tx: Client,
  matchId: number,
): Promise<CancelledPlayoffMatch[]> {
  const source = await tx.playoffSlot.findUnique({
    where: { matchId },
    select: { id: true, seasonId: true, divisionId: true },
  });
  if (!source) return [];

  await lockDivision(tx, source.seasonId, source.divisionId);
  const rows = await loadSlotRows(tx, source.seasonId, source.divisionId);
  const label = slotLabels(rows);
  const plan = planPlayoffUndo(rows.map(toRepairSlot), source.id);
  if (plan.blocked.length > 0) conflict(blockedMessage(plan.blocked, label));

  const cancelled = await cancelPlayoffMatches(tx, plan.cancelMatchIds, {
    seasonId: source.seasonId,
    divisionId: source.divisionId,
    label,
    rows,
  });
  await applySlotUpdates(tx, plan.updates);
  if (plan.deleteSlotIds.length > 0) {
    await tx.playoffSlot.deleteMany({ where: { id: { in: plan.deleteSlotIds } } });
  }
  await refreshDivisionPodium(tx, source.seasonId, source.divisionId, matchId);
  return cancelled;
}

/** Tell both rosters of each cancelled match. Run after the transaction commits. */
export async function notifyCancelledPlayoffMatches(
  cancelled: CancelledPlayoffMatch[],
  sourceMatchId: number,
) {
  for (const match of cancelled) {
    await createNotificationForRoster(
      [match.homeTeamId, match.awayTeamId],
      'ADMIN_ACTION',
      `/matches/${sourceMatchId}`,
      `Playoff match #${match.id} (${match.round}) was cancelled because an earlier result was corrected`,
    );
  }
}

export type PlayoffUndoPreview = {
  /** Unplayed later matches that changing this result would cancel. */
  cancels: Array<{ id: number; round: string; home: string; away: string }>;
  /** Later matches with results; the result cannot change while they stand. */
  blocked: Array<{ id: number; round: string }>;
};

/** What changing this match's result would undo, for staff to see first. */
export async function previewPlayoffUndo(matchId: number): Promise<PlayoffUndoPreview | null> {
  const source = await prisma.playoffSlot.findUnique({
    where: { matchId },
    select: { id: true, seasonId: true, divisionId: true },
  });
  if (!source) return null;
  const rows = await loadSlotRows(prisma, source.seasonId, source.divisionId);
  const label = slotLabels(rows);
  const plan = planPlayoffUndo(rows.map(toRepairSlot), source.id);
  const byMatch = new Map(
    rows.filter((row) => row.matchId != null).map((row) => [row.matchId, row]),
  );
  return {
    cancels: plan.cancelMatchIds.map((id) => {
      const row = byMatch.get(id);
      return {
        id,
        round: row ? label(row.id) : 'Playoff match',
        home: row?.team1?.name ?? 'TBD',
        away: row?.team2?.name ?? 'TBD',
      };
    }),
    blocked: plan.blocked.map((item) => ({ id: item.matchId, round: label(item.slotId) })),
  };
}

export type BracketIssue = {
  kind: BracketProblem['kind'];
  text: string;
  /** Set when the repair button cannot fix this one. */
  needsStaff: string | null;
};

export type DivisionBracketHealth = {
  seasonId: number;
  divisionId: number;
  season: string;
  division: string;
  issues: BracketIssue[];
  repairable: boolean;
};

function describe(
  problem: BracketProblem,
  label: (slotId: number) => string,
  team: (teamId: number) => string,
): string {
  const where = `${label(problem.slotId)}`;
  switch (problem.kind) {
    case 'STALE_TEAM':
      return `${where}: ${team(problem.teamId)} is waiting there, but ${label(problem.fromSlotId)} has no result that sends them.`;
    case 'WRONG_TEAM':
      return `${where}: holds ${team(problem.teamId)}, but ${label(problem.fromSlotId)} sends ${team(problem.expectedTeamId)}.`;
    case 'MISSING_TEAM':
      return `${where}: ${team(problem.expectedTeamId)} should have moved here from ${label(problem.fromSlotId)}.`;
    case 'MISSING_MATCH':
      return `${where}: ${team(problem.team1Id)} vs ${team(problem.team2Id)} has no match page.`;
  }
}

/**
 * Every generated bracket that does not add up, with what is wrong in words.
 * Brackets with nothing wrong are left out.
 */
export async function listBracketHealth(): Promise<{
  checked: number;
  divisions: DivisionBracketHealth[];
}> {
  const rows = await prisma.playoffSlot.findMany({
    orderBy: [
      { seasonId: 'desc' },
      { divisionId: 'asc' },
      { section: 'asc' },
      { round: 'asc' },
      { position: 'asc' },
    ],
    include: {
      match: { select: { id: true, status: true, winnerId: true } },
      team1: { select: { name: true } },
      team2: { select: { name: true } },
    },
  });

  const groups = new Map<string, SlotRow[]>();
  for (const row of rows) {
    const key = `${row.seasonId}:${row.divisionId}`;
    const list = groups.get(key) ?? [];
    list.push(row);
    groups.set(key, list);
  }

  const unhealthy: DivisionBracketHealth[] = [];
  const teamIds = new Set<number>();
  const plans = new Map<string, ReturnType<typeof planBracketRepair>>();
  for (const [key, group] of groups) {
    const plan = planBracketRepair(group.map(toRepairSlot));
    if (plan.problems.length === 0) continue;
    plans.set(key, plan);
    for (const problem of plan.problems) {
      if ('teamId' in problem) teamIds.add(problem.teamId);
      if ('expectedTeamId' in problem) teamIds.add(problem.expectedTeamId);
      if (problem.kind === 'MISSING_MATCH') {
        teamIds.add(problem.team1Id);
        teamIds.add(problem.team2Id);
      }
    }
  }
  if (plans.size === 0) return { checked: groups.size, divisions: [] };

  const teams = await prisma.team.findMany({
    where: { id: { in: [...teamIds] } },
    select: { id: true, name: true },
  });
  const teamName = new Map(teams.map((team) => [team.id, team.name]));
  const team = (id: number) => teamName.get(id) ?? `team ${id}`;

  const keys = [...plans.keys()].map((key) => key.split(':').map(Number) as [number, number]);
  const seasons = await prisma.season.findMany({
    where: { id: { in: keys.map(([seasonId]) => seasonId) } },
    select: {
      id: true,
      seasonNum: true,
      region: { select: { name: true } },
      format: { select: { name: true } },
    },
  });
  const divisions = await prisma.division.findMany({
    where: { id: { in: keys.map(([, divisionId]) => divisionId) } },
    select: { id: true, name: true },
  });

  for (const [seasonId, divisionId] of keys) {
    const key = `${seasonId}:${divisionId}`;
    const plan = plans.get(key)!;
    const label = slotLabels(groups.get(key)!);
    const season = seasons.find((candidate) => candidate.id === seasonId);
    const stuck = new Map(plan.unrepaired.map((item) => [item.problem, item]));
    unhealthy.push({
      seasonId,
      divisionId,
      season: season
        ? `${season.region.name} ${season.format.name} Season ${season.seasonNum}`
        : `Season ${seasonId}`,
      division:
        divisions.find((candidate) => candidate.id === divisionId)?.name ??
        `Division ${divisionId}`,
      issues: plan.problems.map((problem) => {
        const blocked = stuck.get(problem);
        return {
          kind: problem.kind,
          text: describe(problem, label, team),
          needsStaff: blocked
            ? blocked.blocked.length > 0
              ? blockedMessage(blocked.blocked, label)
              : blocked.reason
            : null,
        };
      }),
      repairable:
        plan.updates.length > 0 || plan.cancelMatchIds.length > 0 || plan.matches.length > 0,
    });
  }

  return { checked: groups.size, divisions: unhealthy };
}

export type BracketRepairResult = {
  fixed: number;
  left: number;
  created: AdvancedPlayoffMatch[];
  cancelled: CancelledPlayoffMatch[];
};

/**
 * Fix what `listBracketHealth` reports for one division: take out wrong and
 * stale teams (cancelling their unplayed matches), put back teams a result
 * should have sent, and create missing matches. Anything whose fix would
 * discard a played match is left alone and counted in `left`.
 */
export async function repairDivisionBracket(
  seasonId: number,
  divisionId: number,
): Promise<BracketRepairResult> {
  const result = await prisma.$transaction(async (tx) => {
    const exists = await tx.playoffSlot.count({ where: { seasonId, divisionId } });
    if (exists === 0) notFound('This division has no playoff bracket');
    await lockDivision(tx, seasonId, divisionId);

    const rows = await loadSlotRows(tx, seasonId, divisionId);
    const label = slotLabels(rows);
    let plan;
    try {
      plan = planBracketRepair(rows.map(toRepairSlot));
    } catch (err) {
      if (err instanceof PlayoffAdvanceError) conflict(err.message);
      throw err;
    }
    if (plan.problems.length === 0) badRequest('This bracket has nothing to repair');
    if (
      plan.updates.length === 0 &&
      plan.cancelMatchIds.length === 0 &&
      plan.matches.length === 0
    ) {
      badRequest('Nothing here can be repaired automatically; see the notes on each problem');
    }

    const cancelled = await cancelPlayoffMatches(tx, plan.cancelMatchIds, {
      seasonId,
      divisionId,
      label,
      rows,
    });
    await applySlotUpdates(tx, plan.updates);

    const created: AdvancedPlayoffMatch[] = [];
    if (plan.matches.length > 0) {
      const season = await tx.season.findUnique({
        where: { id: seasonId },
        select: { seasonNum: true, regionId: true },
      });
      if (!season) notFound('Season not found');
      const choice = await tx.seasonDivisionPlayoff.findUnique({
        where: { seasonId_divisionId: { seasonId, divisionId } },
        select: { series: true, arenaGames: true },
      });
      const division = await tx.division.findUnique({
        where: { id: divisionId },
        select: { name: true },
      });
      const bracketMatchIds = rows.flatMap((row) => (row.matchId != null ? [row.matchId] : []));
      const pool = await tx.matchMapBan.findFirst({
        where: { matchId: { in: bracketMatchIds } },
        orderBy: { id: 'desc' },
        select: { poolId: true },
      });
      const series = choice?.series ?? DEFAULT_SERIES;
      const arenaGames = choice?.arenaGames ?? DEFAULT_ARENA_GAMES;
      const divisionName = division?.name ?? 'Playoffs';

      const inputs: MatchCreatedInput[] = [];
      for (const next of plan.matches) {
        const match = await insertPlayoffMatch(tx, {
          seasonId,
          seasonNo: season.seasonNum,
          homeTeamId: next.homeTeamId,
          awayTeamId: next.awayTeamId,
          boSeries: series,
          boGames: arenaGames,
          mapBanPoolId: pool?.poolId ?? null,
        });
        await tx.playoffSlot.update({ where: { id: next.slotId }, data: { matchId: match.id } });
        created.push({
          id: match.id,
          homeTeamId: next.homeTeamId,
          awayTeamId: next.awayTeamId,
          divisionName,
        });
        inputs.push({
          id: match.id,
          homeTeamId: next.homeTeamId,
          awayTeamId: next.awayTeamId,
          round: label(next.slotId),
        });
      }
      await enqueueOutbox(
        tx,
        await matchCreatedOutbox(tx, {
          matches: inputs,
          division: divisionName,
          channels: await regionChannels(tx, season.regionId),
          bestOf: series,
          arenaGames,
        }),
      );
    }

    await refreshDivisionPodium(tx, seasonId, divisionId);
    return {
      fixed: plan.problems.length - plan.unrepaired.length,
      left: plan.unrepaired.length,
      created,
      cancelled,
    };
  });

  await notifyNewPlayoffMatches(result.created);
  for (const match of result.cancelled) {
    for (const teamId of [match.homeTeamId, match.awayTeamId]) {
      await createNotificationForRoster(
        [teamId],
        'ADMIN_ACTION',
        `/teams/${teamId}`,
        `Playoff match #${match.id} (${match.round}) was cancelled while staff repaired the bracket`,
      );
    }
  }
  return result;
}
