/**
 * Admin Match Management Service
 * Match creation, bulk operations, and admin-only functions
 */

import { prisma } from '#lib/server/db.js';
import type { Team } from '#prisma/client.js';
import { MatchStatus, ForfeitType, TeamStatus } from '#prisma/client.js';
import { notFound, badRequest } from '#lib/server/utils/errors.js';
import {
  calculateWinLossRatio,
  calculatePointsPerGame,
  localDatetimeToUtc,
} from '#lib/server/utils/matchHelpers.js';
import { calculateMatchWinner } from '#lib/server/utils/matchScoring.js';
import { createNotificationForRoster } from './notifications';
import { advancePlayoffFromMatch, notifyNewPlayoffMatches } from './playoffSlots';
import {
  notifyCancelledPlayoffMatches,
  undoPlayoffAdvance,
  type CancelledPlayoffMatch,
} from './playoffRepair';
import { formatPlayoffRound } from '#lib/utils/playoffs.js';
import { hasSplitArena } from '#lib/utils/arenaSlots.js';
import { countPairMeetings } from '#lib/utils/singleMatch.js';
import {
  matchSetOmissionReason,
  placeEligibleTeams,
  type MatchSetRules,
} from '#lib/utils/matchEligibility.js';
import type { MatchSetOmission, SingleMatchBoard } from '#lib/types/matchSetDraft.js';

/**
 * Sort teams by standings
 * Priority: wins → win/loss ratio → points per game
 */
export function sortTeamsByStandings(teams: Team[]): Team[] {
  return teams.sort((a, b) => {
    // Primary: wins
    if (a.wins !== b.wins) {
      return b.wins - a.wins;
    }

    // Secondary: win/loss ratio
    const ratioA = calculateWinLossRatio(a.wins, a.losses);
    const ratioB = calculateWinLossRatio(b.wins, b.losses);
    if (ratioA !== ratioB) {
      return ratioB - ratioA;
    }

    // Tertiary: points per game
    const ppgA = calculatePointsPerGame(a.pointsScored, a.gamesWon, a.gamesLost);
    const ppgB = calculatePointsPerGame(b.pointsScored, b.gamesWon, b.gamesLost);
    return ppgB - ppgA;
  });
}

/**
 * Pair teams for matches, avoiding repeat matchups
 * Returns array of teams paired in order [team1, team2, team3, team4, ...]
 */
export async function pairTeamsForMatches(teams: Team[], seasonId: number): Promise<Team[]> {
  if (teams.length < 2) return [];

  const sortedTeams = sortTeamsByStandings(teams);
  const finalTeams: Team[] = [];

  for (let i = 0; i < sortedTeams.length; i++) {
    const currentTeam = sortedTeams[i];

    if (finalTeams.some((team) => team.id === currentTeam.id)) {
      continue;
    }

    let x = 1;
    let playedAll = 0;
    let foundMatch = false;

    while (!foundMatch) {
      if (i + x >= sortedTeams.length) {
        x = 1;
        playedAll++;

        if (playedAll > 100) {
          break;
        }
        continue;
      }

      const potentialOpponent = sortedTeams[i + x];

      if (finalTeams.some((team) => team.id === potentialOpponent.id)) {
        x++;
        continue;
      }

      // Check existing matches between these teams
      const existingMatches = await prisma.match.findMany({
        where: {
          seasonId,
          OR: [
            {
              homeTeamId: currentTeam.id,
              awayTeamId: potentialOpponent.id,
            },
            {
              homeTeamId: potentialOpponent.id,
              awayTeamId: currentTeam.id,
            },
          ],
        },
      });

      if (existingMatches.length <= playedAll) {
        finalTeams.push(currentTeam);
        finalTeams.push(potentialOpponent);
        foundMatch = true;
      }

      x++;
    }
  }

  return finalTeams;
}

interface CreateMatchSetParams {
  seasonId: number;
  seasonNo: number;
  weekNo?: number;
  boSeries: number;
  arenaId?: number;
  matchDateTime?: string;
  matchTimezone?: string;
  mapBanPoolId?: number;
  // Playoff-specific parameters
  isPlayoff?: boolean;
  playoffId?: number;
  playoffRound?: number;
  boGames?: number;
  // Optional admin-specified pairings (skips auto-pairing algorithm when provided)
  manualPairings?: { homeTeamId: number; awayTeamId: number }[];
}

interface ScheduleRegularMatchParams {
  homeTeamId: number;
  awayTeamId: number;
  seasonId: number;
  seasonNo: number;
  divisionId?: number;
  weekNo?: number;
  boSeries: number;
  arenaId?: number;
  matchDateTime?: string;
  matchTimezone?: string;
  mapBanPoolId?: number;
}

async function scheduleRegularMatch(params: ScheduleRegularMatchParams) {
  const match = await prisma.match.create({
    data: {
      homeTeamId: params.homeTeamId,
      awayTeamId: params.awayTeamId,
      seasonId: params.seasonId,
      seasonNo: params.seasonNo,
      divisionId: params.divisionId,
      weekNo: params.weekNo,
      boSeries: params.boSeries,
      matchDateTime: params.matchDateTime
        ? localDatetimeToUtc(params.matchDateTime, params.matchTimezone || 'UTC')
        : null,
      matchTimezone: params.matchTimezone || null,
      status: MatchStatus.UNPLAYED,
    },
  });

  for (let gameNum = 1; gameNum <= params.boSeries; gameNum++) {
    await prisma.game.create({
      data: {
        matchId: match.id,
        gameNum,
        arenaId: params.arenaId || null,
      },
    });
  }

  if (params.mapBanPoolId) {
    await prisma.matchMapBan.create({
      data: {
        matchId: match.id,
        poolId: params.mapBanPoolId,
        currentTurn: 1, // Starts with away team (will ban first)
        banPhaseComplete: false,
      },
    });
  }

  await createNotificationForRoster(
    [params.homeTeamId, params.awayTeamId],
    'MATCH_CREATED',
    `/matches/${match.id}`,
    `New match scheduled for Week ${params.weekNo}`,
  );

  return match;
}

/**
 * Create a set of regular season matches
 */
export async function createMatchSet(
  regionId: number,
  divisionId: number,
  params: CreateMatchSetParams,
) {
  const {
    seasonId,
    seasonNo,
    weekNo,
    boSeries,
    arenaId,
    matchDateTime,
    matchTimezone,
    mapBanPoolId,
    isPlayoff,
    playoffId,
    playoffRound,
    boGames,
    manualPairings,
  } = params;

  // For playoff matches, use the dedicated playoff match creation function
  if (isPlayoff) {
    if (!playoffId || !playoffRound) {
      badRequest('Playoff ID and round are required for playoff matches');
    }

    // Note: This is a simplified implementation
    // In a real playoff system, you'd need to provide team pairings
    // For now, we'll throw an error directing to use the dedicated playoff function
    badRequest('Playoff matches require manual team selection. Use createPlayoffMatch instead.');
  }

  const rules = await loadMatchSetRules(divisionId, seasonId);
  const teams = await getEligibleTeams(regionId, divisionId, seasonId);

  if (teams.length === 0) {
    badRequest('Not enough eligible teams for match creation');
  }

  const seasonFormatId = rules.seasonFormatId;
  const eligibleTeamIds = new Set(teams.map((t) => t.id));

  let orderedTeams: Team[];

  if (manualPairings && manualPairings.length > 0) {
    for (const { homeTeamId, awayTeamId } of manualPairings) {
      if (!eligibleTeamIds.has(homeTeamId)) {
        badRequest(`Team ${homeTeamId} is not eligible for this match set`);
      }
      if (!eligibleTeamIds.has(awayTeamId)) {
        badRequest(`Team ${awayTeamId} is not eligible for this match set`);
      }
      if (homeTeamId === awayTeamId) {
        badRequest(`A team cannot play against itself (team ${homeTeamId})`);
      }
    }

    const teamsById = new Map(teams.map((t) => [t.id, t]));
    orderedTeams = manualPairings.flatMap(({ homeTeamId, awayTeamId }) => [
      teamsById.get(homeTeamId)!,
      teamsById.get(awayTeamId)!,
    ]);
  } else {
    orderedTeams = await pairTeamsForMatches(teams, seasonId);
  }

  // Eligible teams the algorithm or the draft left out are paired together.
  // One entrant remains a bye only when the eligible field is odd.
  const placed = placeEligibleTeams(teams, orderedTeams);
  const matchPairs: { homeTeam: Team; awayTeam: Team }[] = [];
  for (let i = 0; i < placed.paired.length - 1; i += 2) {
    matchPairs.push({ homeTeam: placed.paired[i], awayTeam: placed.paired[i + 1] });
  }
  const byeTeams = placed.bye ? [placed.bye] : [];

  if (matchPairs.length === 0 && byeTeams.length === 0) {
    badRequest('No valid team pairings found');
  }

  // Create matches
  const matches = [];
  for (const { homeTeam, awayTeam } of matchPairs) {
    if (
      seasonFormatId != null &&
      (homeTeam.formatId !== seasonFormatId || awayTeam.formatId !== seasonFormatId)
    ) {
      badRequest(
        `Format mismatch: teams must match the season's format. ` +
          `Season formatId=${seasonFormatId}, home formatId=${homeTeam.formatId}, away formatId=${awayTeam.formatId}`,
      );
    }

    const match = await scheduleRegularMatch({
      homeTeamId: homeTeam.id,
      awayTeamId: awayTeam.id,
      seasonId,
      seasonNo,
      divisionId,
      weekNo,
      boSeries,
      arenaId,
      matchDateTime,
      matchTimezone,
      mapBanPoolId,
    });

    matches.push(match);
  }

  // Create bye week records and notify owners for unpaired teams
  for (const byeTeam of byeTeams) {
    if (weekNo !== undefined) {
      await prisma.byeWeek.create({
        data: { teamId: byeTeam.id, seasonId, seasonNo, weekNo },
      });

      await createNotificationForRoster(
        [byeTeam.id],
        'BYE_WEEK',
        `/teams/${byeTeam.id}`,
        `Your team has a bye week for Week ${weekNo}. No match was scheduled this week.`,
      );
    }
  }

  return { matches, byeTeams };
}

interface CreatePlayoffMatchParams {
  seasonId: number;
  seasonNo: number;
  playoffId: number;
  playoffRound: number;
  homeTeamId: number;
  awayTeamId: number;
  boSeries: number;
  boGames?: number;
  arenaId?: number;
  matchDateTime?: string;
  matchTimezone?: string;
  mapBanPoolId?: number;
}

/**
 * Create a single playoff match
 */
export async function createPlayoffMatch(params: CreatePlayoffMatchParams) {
  const {
    seasonId,
    seasonNo,
    playoffId,
    playoffRound,
    homeTeamId,
    awayTeamId,
    boSeries,
    boGames,
    arenaId,
    matchDateTime,
    matchTimezone,
    mapBanPoolId,
  } = params;

  // Verify playoff exists
  const playoff = await prisma.playoff.findUnique({
    where: { id: playoffId },
  });

  if (!playoff) {
    notFound('Playoff not found');
  }

  // Validate that both teams match the season's format
  const [seasonData, homeTeam, awayTeam] = await Promise.all([
    prisma.season.findUnique({ where: { id: seasonId }, select: { formatId: true } }),
    prisma.team.findUnique({ where: { id: homeTeamId }, select: { formatId: true, name: true } }),
    prisma.team.findUnique({ where: { id: awayTeamId }, select: { formatId: true, name: true } }),
  ]);

  if (!homeTeam) notFound(`Home team ${homeTeamId} not found`);
  if (!awayTeam) notFound(`Away team ${awayTeamId} not found`);

  const seasonFormatId = seasonData?.formatId;
  if (homeTeam.formatId !== seasonFormatId) {
    badRequest(
      `Format mismatch: home team "${homeTeam.name}" (formatId=${homeTeam.formatId}) does not match season format (formatId=${seasonFormatId})`,
    );
  }
  if (awayTeam.formatId !== seasonFormatId) {
    badRequest(
      `Format mismatch: away team "${awayTeam.name}" (formatId=${awayTeam.formatId}) does not match season format (formatId=${seasonFormatId})`,
    );
  }

  // Create match
  const match = await prisma.match.create({
    data: {
      homeTeamId,
      awayTeamId,
      seasonId,
      seasonNo,
      playoffId,
      playoffRound,
      weekNo: null,
      boSeries,
      boGames: boGames || null,
      matchDateTime: matchDateTime
        ? localDatetimeToUtc(matchDateTime, matchTimezone || 'UTC')
        : null,
      matchTimezone: matchTimezone || null,
      status: MatchStatus.UNPLAYED,
    },
  });

  // Create games (accounting for boGames if specified)
  const gamesPerArena = boGames || 1;
  const totalGames = boSeries * gamesPerArena;

  for (let gameNum = 1; gameNum <= totalGames; gameNum++) {
    await prisma.game.create({
      data: {
        matchId: match.id,
        gameNum,
        arenaId: arenaId || null,
      },
    });
  }

  // Initialize map ban phase if pool specified
  if (mapBanPoolId) {
    await prisma.matchMapBan.create({
      data: {
        matchId: match.id,
        poolId: mapBanPoolId,
        currentTurn: 1, // 0 = home team, 1 = away team (starts with away team ban)
        banPhaseComplete: false,
      },
    });
  }

  const roundLabel = formatPlayoffRound(playoffRound);
  await createNotificationForRoster(
    [homeTeamId, awayTeamId],
    'MATCH_CREATED',
    `/matches/${match.id}`,
    `New playoff match scheduled: ${roundLabel}`,
  );

  return match;
}

/**
 * Both teams must be eligible in the same division before a single match is saved or published.
 */
export async function assertEligibleMatchTeams(
  regionId: number,
  divisionId: number,
  seasonId: number,
  homeTeamId: number,
  awayTeamId: number,
) {
  if (homeTeamId === awayTeamId) {
    badRequest('A team cannot play against itself');
  }

  const teams = await getEligibleTeams(regionId, divisionId, seasonId);
  const eligibleIds = new Set(teams.map((team) => team.id));
  if (!eligibleIds.has(homeTeamId) || !eligibleIds.has(awayTeamId)) {
    const omissions = await listMatchSetOmissions(regionId, divisionId, seasonId);
    const blocked = omissions.filter(
      (omission) => omission.id === homeTeamId || omission.id === awayTeamId,
    );
    if (blocked.length > 0) {
      badRequest(blocked.map((omission) => `${omission.name}: ${omission.reason}`).join('. '));
    }
    badRequest('Both teams must be ready in this division for the current season');
  }
}

/**
 * Create one regular-season match without giving the rest of the division a bye.
 * A bye already stored for either team in this week is removed.
 */
export async function createSingleRegularMatch(params: {
  regionId: number;
  divisionId: number;
  seasonId: number;
  seasonNo: number;
  weekNo: number;
  homeTeamId: number;
  awayTeamId: number;
  boSeries: number;
  arenaId?: number;
  matchDateTime?: string;
  matchTimezone?: string;
  mapBanPoolId?: number;
}) {
  await assertEligibleMatchTeams(
    params.regionId,
    params.divisionId,
    params.seasonId,
    params.homeTeamId,
    params.awayTeamId,
  );

  const match = await scheduleRegularMatch(params);
  const cleared = await prisma.byeWeek.deleteMany({
    where: {
      seasonId: params.seasonId,
      weekNo: params.weekNo,
      teamId: { in: [params.homeTeamId, params.awayTeamId] },
    },
  });

  return { match, byesCleared: cleared.count };
}

/**
 * Eligible teams for one match, plus whether they already play this round,
 * whether they are on a bye, and how often each pair has met this season.
 */
export async function getSingleMatchBoard(params: {
  regionId: number;
  divisionId: number;
  seasonId: number;
  weekNo?: number;
  playoffRound?: number;
}): Promise<SingleMatchBoard> {
  const { regionId, divisionId, seasonId, weekNo, playoffRound } = params;
  const teams = await getEligibleTeams(regionId, divisionId, seasonId);
  const teamIds = teams.map((team) => team.id);

  if (teamIds.length === 0) {
    return {
      divisionId,
      seasonId,
      weekNo: weekNo ?? null,
      playoffRound: playoffRound ?? null,
      teams: [],
      meetings: [],
    };
  }

  const [seasonMatches, byes] = await Promise.all([
    prisma.match.findMany({
      where: {
        seasonId,
        homeTeamId: { in: teamIds },
        awayTeamId: { in: teamIds },
      },
      select: { homeTeamId: true, awayTeamId: true, weekNo: true, playoffRound: true },
    }),
    weekNo != null
      ? prisma.byeWeek.findMany({
          where: { seasonId, weekNo, teamId: { in: teamIds } },
          select: { teamId: true },
        })
      : Promise.resolve([]),
  ]);

  const scheduled = new Set<number>();
  for (const match of seasonMatches) {
    const inRound =
      playoffRound != null
        ? match.playoffRound === playoffRound
        : weekNo != null && match.weekNo === weekNo && match.playoffRound == null;
    if (!inRound) continue;
    scheduled.add(match.homeTeamId);
    scheduled.add(match.awayTeamId);
  }

  const byeIds = new Set(byes.map((bye) => bye.teamId));

  return {
    divisionId,
    seasonId,
    weekNo: weekNo ?? null,
    playoffRound: playoffRound ?? null,
    teams: teams.map((team) => ({
      id: team.id,
      name: team.name,
      acronym: team.acronym,
      wins: team.wins,
      losses: team.losses,
      scheduledThisRound: scheduled.has(team.id),
      onBye: byeIds.has(team.id),
    })),
    meetings: countPairMeetings(seasonMatches),
  };
}

async function loadMatchSetRules(divisionId: number, seasonId: number): Promise<MatchSetRules> {
  const [season, division] = await Promise.all([
    prisma.season.findUnique({
      where: { id: seasonId },
      select: { paymentRequired: true, formatId: true },
    }),
    prisma.division.findUnique({
      where: { id: divisionId },
      select: { signupCost: true },
    }),
  ]);

  if (!division) notFound('Division not found');

  return {
    paymentRequired: season?.paymentRequired ?? false,
    signupCost: division.signupCost,
    seasonFormatId: season?.formatId ?? null,
  };
}

/**
 * Active entrants in this division who will not receive a match, and why.
 * Dead entrants are ignored. A free division never produces an unpaid reason.
 */
export async function listMatchSetOmissions(
  regionId: number,
  divisionId: number,
  seasonId: number,
): Promise<MatchSetOmission[]> {
  const rules = await loadMatchSetRules(divisionId, seasonId);
  const teams = await prisma.team.findMany({
    where: {
      regionId,
      divisionId,
      seasonId,
      status: { not: TeamStatus.DEAD },
    },
    select: { id: true, name: true, status: true, paymentStatus: true, formatId: true },
    orderBy: { name: 'asc' },
  });

  return teams.flatMap((team) => {
    const reason = matchSetOmissionReason(team, rules);
    return reason ? [{ id: team.id, name: team.name, reason }] : [];
  });
}

/**
 * Get teams eligible for match creation.
 * Ready entrants in a free division are included even when their payment status is unpaid.
 * Payment is required only when the season requires it and the division signup cost is above zero.
 */
export async function getEligibleTeams(regionId: number, divisionId: number, seasonId: number) {
  const rules = await loadMatchSetRules(divisionId, seasonId);

  const candidates = await prisma.team.findMany({
    where: {
      regionId,
      divisionId,
      seasonId,
      formatId: rules.seasonFormatId ?? undefined,
      status: TeamStatus.READY,
    },
    include: {
      division: true,
      region: true,
    },
    orderBy: [{ wins: 'desc' }, { losses: 'asc' }],
  });

  return candidates.filter((team) => matchSetOmissionReason(team, rules) === null);
}

/**
 * Calculate the week label for a new match set
 * Returns the week number with suffix (e.g., "3b" if Week 3a already exists)
 */
export async function calculateWeekLabel(
  regionId: number,
  divisionId: number,
  seasonId: number,
  weekNo: number,
): Promise<{ weekLabel: string; existingCount: number }> {
  // Find all matches for this week/season where both teams are in the same region/division
  const existingMatches = await prisma.match.findMany({
    where: {
      weekNo,
      seasonId,
      homeTeam: {
        regionId,
        divisionId,
      },
      awayTeam: {
        regionId,
        divisionId,
      },
    },
    select: { id: true },
    orderBy: { id: 'asc' },
  });

  // Group matches into sets by checking for gaps in IDs
  // Matches created together have sequential IDs
  let matchSetCount = 0;
  if (existingMatches.length > 0) {
    let lastId = existingMatches[0].id;
    matchSetCount = 1;

    for (let i = 1; i < existingMatches.length; i++) {
      if (existingMatches[i].id - lastId > 10) {
        // Gap detected, new match set
        matchSetCount++;
      }
      lastId = existingMatches[i].id;
    }
  }

  // Calculate suffix
  let weekLabel = weekNo.toString();
  if (matchSetCount > 0) {
    const suffixChar = String.fromCharCode('a'.charCodeAt(0) + matchSetCount);
    weekLabel = `${weekNo}${suffixChar}`;
  }

  return { weekLabel, existingCount: matchSetCount };
}

/**
 * Update match status (resolve disputes, force status changes)
 */
export async function updateMatchStatus(matchId: number, status: MatchStatus) {
  return await prisma.match.update({
    where: { id: matchId },
    data: { status },
  });
}

/**
 * Reset a played or disputed match back to UNPLAYED so it can be rerun.
 * Reverses the team stats the played result added, clears the result, and
 * blanks game scores. Playoff matches whose result already advanced a bracket
 * slot are refused, since the downstream match would be left with stale teams.
 */
export async function resetMatchToUnplayed(matchId: number) {
  const { updated, cancelled } = await prisma.$transaction(async (tx) => {
    const match = await tx.match.findUnique({
      where: { id: matchId },
      include: { games: true, playoffSlot: true },
    });

    if (!match) {
      notFound('Match not found');
    }
    if (match.status === MatchStatus.UNPLAYED) {
      badRequest('Match is already unplayed');
    }

    // Take back what this result sent forward in its bracket (no-op elsewhere).
    const cancelled = await undoPlayoffAdvance(tx, matchId);

    if (match.winnerId) {
      const homeWins = match.games.filter(
        (g) =>
          g.homeTeamScore != null && g.awayTeamScore != null && g.homeTeamScore > g.awayTeamScore,
      ).length;
      const awayWins = match.games.filter(
        (g) =>
          g.homeTeamScore != null && g.awayTeamScore != null && g.awayTeamScore > g.homeTeamScore,
      ).length;
      const homePoints = match.games.reduce((sum, g) => sum + (g.homeTeamScore || 0), 0);
      const awayPoints = match.games.reduce((sum, g) => sum + (g.awayTeamScore || 0), 0);

      await tx.team.update({
        where: { id: match.homeTeamId },
        data: {
          wins: { decrement: match.winnerId === match.homeTeamId ? 1 : 0 },
          losses: { decrement: match.winnerId === match.awayTeamId ? 1 : 0 },
          gamesWon: { decrement: homeWins },
          gamesLost: { decrement: awayWins },
          pointsScored: { decrement: homePoints },
          pointsScoredAgainst: { decrement: awayPoints },
        },
      });

      await tx.team.update({
        where: { id: match.awayTeamId },
        data: {
          wins: { decrement: match.winnerId === match.awayTeamId ? 1 : 0 },
          losses: { decrement: match.winnerId === match.homeTeamId ? 1 : 0 },
          gamesWon: { decrement: awayWins },
          gamesLost: { decrement: homeWins },
          pointsScored: { decrement: awayPoints },
          pointsScoredAgainst: { decrement: homePoints },
        },
      });
    }

    await tx.game.updateMany({
      where: { matchId },
      data: { homeTeamScore: null, awayTeamScore: null },
    });

    const updated = await tx.match.update({
      where: { id: matchId },
      data: {
        status: MatchStatus.UNPLAYED,
        winnerId: null,
        winnerScore: null,
        loserScore: null,
        submittedBy: null,
        submittedAt: null,
        forfeitType: ForfeitType.NONE,
        forfeitWinnerId: null,
        forfeitTicketRef: null,
        forfeitApprovedBy: null,
        forfeitApprovedAt: null,
        forfeitReason: null,
      },
    });
    return { updated, cancelled };
  });

  await notifyCancelledPlayoffMatches(cancelled, matchId);
  return updated;
}

/**
 * Get recent unplayed matches for dashboard quick view
 */
export async function getRecentUnplayedMatches(limit: number = 10) {
  return await prisma.match.findMany({
    where: {
      status: MatchStatus.UNPLAYED,
    },
    include: {
      homeTeam: {
        select: {
          id: true,
          name: true,
          acronym: true,
          division: { select: { id: true, name: true } },
          region: { select: { id: true, name: true } },
        },
      },
      awayTeam: {
        select: {
          id: true,
          name: true,
          acronym: true,
          division: { select: { id: true, name: true } },
          region: { select: { id: true, name: true } },
        },
      },
      season: {
        select: {
          id: true,
          seasonNum: true,
          region: { select: { name: true } },
        },
      },
    },
    orderBy: [{ id: 'desc' }],
    take: limit,
  });
}

interface GameResult {
  gameNum: number;
  homeScore: number;
  awayScore: number;
}

const ALLOWED_BO_SERIES = new Set([1, 3, 5, 7]);

/**
 * Admin override scores (reverses old stats and applies new ones).
 * Optionally changes Best of series (`boSeries`), creating or removing `Game` rows as needed.
 */
export async function adminUpdateScores(
  matchId: number,
  gameResults: GameResult[],
  options: { resolveDispute?: boolean; boSeries?: number } = {},
) {
  const { updated, createdMatches, cancelled } = await prisma.$transaction(async (tx) => {
    const match = await tx.match.findUnique({
      where: { id: matchId },
      include: {
        homeTeam: true,
        awayTeam: true,
        games: { orderBy: { gameNum: 'asc' } },
      },
    });

    if (!match) {
      notFound('Match not found');
    }

    const targetBo =
      options.boSeries !== undefined && options.boSeries !== null
        ? options.boSeries
        : (match.boSeries ?? 3);

    if (!ALLOWED_BO_SERIES.has(targetBo)) {
      badRequest('Best of series must be 1, 3, 5, or 7');
    }

    // Playoff matches play `boGames` games per arena, so the match has
    // `targetBo * gamesPerArena` game rows in total (regular matches use 1).
    const gamesPerArena = match.boGames && match.boGames > 1 ? match.boGames : 1;
    const maxGameNum = targetBo * gamesPerArena;

    for (const r of gameResults) {
      if (r.gameNum < 1 || r.gameNum > maxGameNum) {
        badRequest(`Invalid game number ${r.gameNum} for Best of ${targetBo}`);
      }
    }

    // If match was already played, reverse old stats
    if (match.winnerId) {
      const previousHomeWins = match.games.filter(
        (g) =>
          g.homeTeamScore != null && g.awayTeamScore != null && g.homeTeamScore > g.awayTeamScore,
      ).length;
      const previousAwayWins = match.games.filter(
        (g) =>
          g.homeTeamScore != null && g.awayTeamScore != null && g.awayTeamScore > g.homeTeamScore,
      ).length;
      const previousHomePoints = match.games.reduce((sum, g) => sum + (g.homeTeamScore || 0), 0);
      const previousAwayPoints = match.games.reduce((sum, g) => sum + (g.awayTeamScore || 0), 0);

      await tx.team.update({
        where: { id: match.homeTeamId },
        data: {
          wins: { decrement: match.winnerId === match.homeTeamId ? 1 : 0 },
          losses: { decrement: match.winnerId === match.awayTeamId ? 1 : 0 },
          gamesWon: { decrement: previousHomeWins },
          gamesLost: { decrement: previousAwayWins },
          pointsScored: { decrement: previousHomePoints },
          pointsScoredAgainst: { decrement: previousAwayPoints },
        },
      });

      await tx.team.update({
        where: { id: match.awayTeamId },
        data: {
          wins: { decrement: match.winnerId === match.awayTeamId ? 1 : 0 },
          losses: { decrement: match.winnerId === match.homeTeamId ? 1 : 0 },
          gamesWon: { decrement: previousAwayWins },
          gamesLost: { decrement: previousHomeWins },
          pointsScored: { decrement: previousAwayPoints },
          pointsScoredAgainst: { decrement: previousHomePoints },
        },
      });
    }

    const toRemove = match.games.filter((g) => g.gameNum > maxGameNum);
    for (const g of toRemove) {
      if (g.homeTeamScore != null || g.awayTeamScore != null) {
        badRequest(
          `Cannot reduce Best of to ${targetBo}: game ${g.gameNum} has scores. Remove those scores or choose a higher Best of.`,
        );
      }
    }
    if (toRemove.length > 0) {
      await tx.game.deleteMany({
        where: { matchId, gameNum: { gt: maxGameNum } },
      });
    }

    const defaultArenaId = match.games.find((g) => g.gameNum === 1)?.arenaId ?? null;
    const existingNums = new Set(
      (
        await tx.game.findMany({
          where: { matchId },
          select: { gameNum: true },
        })
      ).map((g) => g.gameNum),
    );
    for (let n = 1; n <= maxGameNum; n++) {
      if (!existingNums.has(n)) {
        await tx.game.create({
          data: { matchId, gameNum: n, arenaId: defaultArenaId },
        });
      }
    }

    for (const result of gameResults) {
      await tx.game.updateMany({
        where: { matchId, gameNum: result.gameNum },
        data: {
          homeTeamScore: result.homeScore,
          awayTeamScore: result.awayScore,
        },
      });
    }

    const homeWins = gameResults.filter((g) => g.homeScore > g.awayScore).length;
    const awayWins = gameResults.filter((g) => g.awayScore > g.homeScore).length;
    const homePoints = gameResults.reduce((sum, g) => sum + g.homeScore, 0);
    const awayPoints = gameResults.reduce((sum, g) => sum + g.awayScore, 0);

    // For playoff series the match is decided by arenas won, not raw game wins.
    let homeUnits = homeWins;
    let awayUnits = awayWins;
    if (gamesPerArena > 1) {
      const arenaTally = new Map<number, { home: number; away: number }>();
      for (const g of gameResults) {
        const arenaIndex = Math.floor((g.gameNum - 1) / gamesPerArena);
        const tally = arenaTally.get(arenaIndex) ?? { home: 0, away: 0 };
        if (g.homeScore > g.awayScore) tally.home++;
        else if (g.awayScore > g.homeScore) tally.away++;
        arenaTally.set(arenaIndex, tally);
      }
      homeUnits = 0;
      awayUnits = 0;
      for (const tally of arenaTally.values()) {
        if (tally.home > tally.away) homeUnits++;
        else if (tally.away > tally.home) awayUnits++;
      }
    }

    let winnerId: number | null = null;
    let winnerScore = 0;
    let loserScore = 0;

    if (homeUnits > awayUnits) {
      winnerId = match.homeTeamId;
      winnerScore = homeUnits;
      loserScore = awayUnits;
    } else if (awayUnits > homeUnits) {
      winnerId = match.awayTeamId;
      winnerScore = awayUnits;
      loserScore = homeUnits;
    }

    await tx.team.update({
      where: { id: match.homeTeamId },
      data: {
        wins: { increment: winnerId === match.homeTeamId ? 1 : 0 },
        losses: { increment: winnerId === match.awayTeamId ? 1 : 0 },
        gamesWon: { increment: homeWins },
        gamesLost: { increment: awayWins },
        pointsScored: { increment: homePoints },
        pointsScoredAgainst: { increment: awayPoints },
      },
    });

    await tx.team.update({
      where: { id: match.awayTeamId },
      data: {
        wins: { increment: winnerId === match.awayTeamId ? 1 : 0 },
        losses: { increment: winnerId === match.homeTeamId ? 1 : 0 },
        gamesWon: { increment: awayWins },
        gamesLost: { increment: homeWins },
        pointsScored: { increment: awayPoints },
        pointsScoredAgainst: { increment: homePoints },
      },
    });

    const previousStatus = match.status;
    const nextStatus =
      previousStatus === MatchStatus.DISPUTE && !options.resolveDispute
        ? MatchStatus.DISPUTE
        : MatchStatus.PLAYED;

    // A changed winner (or a result held back by a dispute) takes back what the
    // old result sent forward before the new one advances.
    const keepsAdvance =
      winnerId != null && winnerId === match.winnerId && nextStatus === MatchStatus.PLAYED;
    const cancelled: CancelledPlayoffMatch[] = keepsAdvance
      ? []
      : await undoPlayoffAdvance(tx, matchId);

    const updated = await tx.match.update({
      where: { id: matchId },
      data: {
        winnerId,
        winnerScore,
        loserScore,
        status: nextStatus,
        boSeries: targetBo,
      },
    });
    const createdMatches =
      nextStatus === MatchStatus.PLAYED ? await advancePlayoffFromMatch(tx, matchId) : [];
    return { updated, createdMatches, cancelled };
  });

  await notifyCancelledPlayoffMatches(cancelled, matchId);
  await notifyNewPlayoffMatches(createdMatches);
  return updated;
}

/**
 * Revoke submitted scores for specific games that never took place
 * (wrong game reported, phantom rounds). Reverses the match's full standings
 * effects, clears those games, then recomputes the result from the remaining
 * scored games. If nothing scored remains, the match returns to UNPLAYED.
 * Refuses forfeit results (reset those instead) and playoff-advanced brackets.
 */
export async function revokeGameScores(matchId: number, gameNums: number[]) {
  if (gameNums.length === 0) badRequest('No games selected');

  const { updated, createdMatches, cancelled } = await prisma.$transaction(async (tx) => {
    const match = await tx.match.findUnique({
      where: { id: matchId },
      include: { games: { orderBy: { gameNum: 'asc' } }, playoffSlot: true },
    });

    if (!match) notFound('Match not found');
    if (match.forfeitType !== ForfeitType.NONE) {
      badRequest('Forfeit result — reset the match instead of revoking games');
    }
    if (match.status !== MatchStatus.PLAYED && match.status !== MatchStatus.DISPUTE) {
      badRequest('Only played or disputed matches have scores to revoke');
    }

    const targets = match.games.filter((g) => gameNums.includes(g.gameNum));
    if (targets.length !== gameNums.length) badRequest('Unknown game number');
    if (targets.every((g) => g.homeTeamScore == null && g.awayTeamScore == null)) {
      badRequest('Selected games have no scores');
    }

    if (match.winnerId) {
      const previousHomeWins = match.games.filter(
        (g) =>
          g.homeTeamScore != null && g.awayTeamScore != null && g.homeTeamScore > g.awayTeamScore,
      ).length;
      const previousAwayWins = match.games.filter(
        (g) =>
          g.homeTeamScore != null && g.awayTeamScore != null && g.awayTeamScore > g.homeTeamScore,
      ).length;
      const previousHomePoints = match.games.reduce((sum, g) => sum + (g.homeTeamScore || 0), 0);
      const previousAwayPoints = match.games.reduce((sum, g) => sum + (g.awayTeamScore || 0), 0);

      await tx.team.update({
        where: { id: match.homeTeamId },
        data: {
          wins: { decrement: match.winnerId === match.homeTeamId ? 1 : 0 },
          losses: { decrement: match.winnerId === match.awayTeamId ? 1 : 0 },
          gamesWon: { decrement: previousHomeWins },
          gamesLost: { decrement: previousAwayWins },
          pointsScored: { decrement: previousHomePoints },
          pointsScoredAgainst: { decrement: previousAwayPoints },
        },
      });

      await tx.team.update({
        where: { id: match.awayTeamId },
        data: {
          wins: { decrement: match.winnerId === match.awayTeamId ? 1 : 0 },
          losses: { decrement: match.winnerId === match.homeTeamId ? 1 : 0 },
          gamesWon: { decrement: previousAwayWins },
          gamesLost: { decrement: previousHomeWins },
          pointsScored: { decrement: previousAwayPoints },
          pointsScoredAgainst: { decrement: previousHomePoints },
        },
      });
    }

    await tx.game.updateMany({
      where: { matchId, gameNum: { in: gameNums } },
      data: { homeTeamScore: null, awayTeamScore: null },
    });

    const remaining = match.games
      .filter(
        (g) => !gameNums.includes(g.gameNum) && g.homeTeamScore != null && g.awayTeamScore != null,
      )
      .map((g) => ({
        gameNum: g.gameNum,
        homeScore: g.homeTeamScore!,
        awayScore: g.awayTeamScore!,
      }));

    const calc = calculateMatchWinner(match.homeTeamId, match.awayTeamId, remaining, match.boGames);

    const homeWins = remaining.filter((g) => g.homeScore > g.awayScore).length;
    const awayWins = remaining.filter((g) => g.awayScore > g.homeScore).length;

    await tx.team.update({
      where: { id: match.homeTeamId },
      data: {
        wins: { increment: calc.winnerId === match.homeTeamId ? 1 : 0 },
        losses: { increment: calc.winnerId === match.awayTeamId ? 1 : 0 },
        gamesWon: { increment: homeWins },
        gamesLost: { increment: awayWins },
        pointsScored: { increment: calc.homePointsScored },
        pointsScoredAgainst: { increment: calc.awayPointsScored },
      },
    });

    await tx.team.update({
      where: { id: match.awayTeamId },
      data: {
        wins: { increment: calc.winnerId === match.awayTeamId ? 1 : 0 },
        losses: { increment: calc.winnerId === match.homeTeamId ? 1 : 0 },
        gamesWon: { increment: awayWins },
        gamesLost: { increment: homeWins },
        pointsScored: { increment: calc.awayPointsScored },
        pointsScoredAgainst: { increment: calc.homePointsScored },
      },
    });

    // Same winner: the bracket already holds the right teams. Otherwise take
    // back what the old result sent forward before the new one advances.
    const cancelled: CancelledPlayoffMatch[] =
      calc.winnerId != null && calc.winnerId === match.winnerId
        ? []
        : await undoPlayoffAdvance(tx, matchId);

    const hasResult = calc.winnerId != null;
    const updated = await tx.match.update({
      where: { id: matchId },
      data: {
        winnerId: calc.winnerId,
        winnerScore: hasResult ? calc.winnerScore : null,
        loserScore: hasResult ? calc.loserScore : null,
        status: hasResult ? MatchStatus.PLAYED : MatchStatus.UNPLAYED,
      },
    });
    const createdMatches =
      hasResult && calc.winnerId ? await advancePlayoffFromMatch(tx, matchId) : [];
    return { updated, createdMatches, cancelled };
  });

  await notifyCancelledPlayoffMatches(cancelled, matchId);
  await notifyNewPlayoffMatches(createdMatches);
  return updated;
}

/**
 * Week and playoff rounds that already have matches in this season.
 * An empty list means nothing has been created yet.
 */
export async function getWeekOptionsForSeason(
  seasonId: number | null,
): Promise<{ value: string; label: string }[]> {
  if (!seasonId) return [];

  const [weekMatches, playoffMatches] = await Promise.all([
    prisma.match.findMany({
      where: { seasonId, weekNo: { not: null } },
      select: { weekNo: true },
      distinct: ['weekNo'],
      orderBy: { weekNo: 'asc' },
    }),
    prisma.match.findMany({
      where: { seasonId, playoffRound: { not: null } },
      select: { playoffRound: true },
      distinct: ['playoffRound'],
      orderBy: { playoffRound: 'asc' },
    }),
  ]);

  const options: { value: string; label: string }[] = [];

  for (const m of weekMatches) {
    if (m.weekNo !== null) {
      options.push({ value: m.weekNo.toString(), label: `Week ${m.weekNo}` });
    }
  }

  for (const m of playoffMatches) {
    if (m.playoffRound !== null) {
      options.push({
        value: `p${m.playoffRound}`,
        label: `Playoffs - ${formatPlayoffRound(m.playoffRound)}`,
      });
    }
  }

  return options;
}

/**
 * Get matches for the admin week/playoff view with full relations
 */
export async function getMatchesForAdminWeekView(options: {
  seasonId: number;
  weekNo?: number | null;
  playoffRound?: number | null;
}) {
  const { seasonId, weekNo, playoffRound } = options;

  const where: any = { seasonId };

  if (playoffRound !== undefined && playoffRound !== null) {
    where.playoffRound = playoffRound;
    where.weekNo = null;
  } else if (weekNo !== undefined && weekNo !== null) {
    where.weekNo = weekNo;
    where.playoffId = null;
  }

  return await prisma.match.findMany({
    where,
    include: {
      homeTeam: { include: { division: true, region: true } },
      awayTeam: { include: { division: true, region: true } },
      season: { include: { region: true } },
      playoff: true,
      games: {
        include: { arena: true },
        orderBy: { gameNum: 'asc' },
      },
    },
    orderBy: [{ id: 'asc' }],
  });
}

/**
 * Admin: update a match's scheduled date/time and source timezone.
 * matchDateTimeUtc must be a valid UTC ISO 8601 string (or null to clear).
 * Both fields are updated atomically.
 */
export async function adminUpdateMatchSchedule(
  matchId: number,
  matchDateTimeUtc: string | null,
  matchTimezone: string | null,
) {
  const match = await prisma.match.findUnique({ where: { id: matchId }, select: { id: true } });
  if (!match) notFound('Match not found');

  return await prisma.match.update({
    where: { id: matchId },
    data: {
      matchDateTime: matchDateTimeUtc ? new Date(matchDateTimeUtc) : null,
      matchTimezone: matchTimezone || null,
    },
  });
}

/**
 * Admin: update per-game arena assignments for a match.
 * Each entry maps a gameId to an arenaId (null clears the assignment).
 */
export async function adminUpdateMatchArenas(
  matchId: number,
  arenaAssignments: { gameId: number; arenaId: number | null }[],
) {
  const match = await prisma.match.findUnique({
    where: { id: matchId },
    select: {
      id: true,
      boGames: true,
      games: { select: { id: true, gameNum: true, arenaId: true } },
    },
  });
  if (!match) notFound('Match not found');

  const validGameIds = new Set(match.games.map((g) => g.id));

  for (const { gameId } of arenaAssignments) {
    if (!validGameIds.has(gameId)) {
      badRequest(`Game ${gameId} does not belong to match ${matchId}`);
    }
  }

  const requested = new Map(arenaAssignments.map((a) => [a.gameId, a.arenaId]));
  const result = match.games
    .map((g) => ({
      gameNum: g.gameNum,
      arenaId: requested.has(g.id) ? (requested.get(g.id) ?? null) : g.arenaId,
    }))
    .sort((a, b) => a.gameNum - b.gameNum);
  if (hasSplitArena(result, match.boGames)) {
    badRequest('Every game on an arena must use the same map');
  }

  for (const { gameId, arenaId } of arenaAssignments) {
    await prisma.game.update({
      where: { id: gameId },
      data: { arenaId: arenaId ?? null },
    });
  }
}

/**
 * Admin: delete an unplayed match with no submitted game results.
 * Cascades related records in dependency order.
 * Throws if the match is already played/disputed or has recorded scores.
 */
export async function adminDeleteMatch(matchId: number) {
  const match = await prisma.match.findUnique({
    where: { id: matchId },
    select: {
      id: true,
      status: true,
      games: { select: { id: true, homeTeamScore: true, awayTeamScore: true } },
      playoffSlot: { select: { id: true } },
    },
  });

  if (!match) notFound('Match not found');

  // Deleting a bracket match leaves its teams in the slot with no match, and
  // the result that sent them there still stands. Correcting or resetting that
  // earlier match cancels this one properly.
  if (match.playoffSlot) {
    badRequest(
      'This match is part of a playoff bracket and cannot be deleted. Correct or reset the earlier match that sent these teams here, or use Bracket health to repair the bracket.',
    );
  }

  if (match.status !== MatchStatus.UNPLAYED) {
    badRequest('Only unplayed matches can be deleted');
  }

  const hasScores = match.games.some((g) => g.homeTeamScore !== null || g.awayTeamScore !== null);
  if (hasScores) {
    badRequest('Cannot delete a match that already has recorded scores');
  }

  await prisma.$transaction([
    prisma.matchMapBan.deleteMany({ where: { matchId } }),
    prisma.matchComm.deleteMany({ where: { matchId } }),
    prisma.game.deleteMany({ where: { matchId } }),
    prisma.match.delete({ where: { id: matchId } }),
  ]);
}

/**
 * Get matches for a set of team IDs, for the admin teams page match history column
 */
export async function getMatchesByTeamIds(teamIds: number[]) {
  if (teamIds.length === 0) return [];

  return await prisma.match.findMany({
    where: {
      OR: [{ homeTeamId: { in: teamIds } }, { awayTeamId: { in: teamIds } }],
    },
    select: {
      id: true,
      homeTeamId: true,
      awayTeamId: true,
      weekNo: true,
      status: true,
      winnerScore: true,
      loserScore: true,
      matchDateTime: true,
      homeTeam: { select: { name: true } },
      awayTeam: { select: { name: true } },
    },
    orderBy: { weekNo: 'asc' },
  });
}
