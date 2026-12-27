/**
 * Plays a generated bracket to the end in memory, through the same advance
 * planner the server uses. For tests of the bracket generator.
 */

import {
  buildPlayoffBracket,
  type PlayoffBracketFormat,
  type PlayoffSlotDraft,
} from '#lib/utils/playoffBracket.js';
import { planPlayoffAdvance } from './playoffAdvance.js';
import { findBracketProblems, type BracketProblem, type RepairSlot } from './playoffRepair.js';

export type SimulatedMatch = {
  section: RepairSlot['section'];
  round: number;
  teams: [number, number];
  winnerId: number;
};

export type Simulation = {
  slots: RepairSlot[];
  matches: SimulatedMatch[];
  problems: BracketProblem[];
};

function toSlots(drafts: PlayoffSlotDraft[]): RepairSlot[] {
  const ids = new Map(drafts.map((draft, index) => [draft.key, index + 1]));
  return drafts.map((draft, index) => {
    const hasMatch = !draft.isBye && draft.team1Id != null && draft.team2Id != null;
    return {
      id: index + 1,
      section: draft.section,
      round: draft.round,
      position: draft.position,
      team1Id: draft.team1Id,
      team2Id: draft.team2Id,
      winnerNextSlotId: draft.winnerNextKey ? ids.get(draft.winnerNextKey)! : null,
      winnerNextSide: draft.winnerNextSide,
      loserNextSlotId: draft.loserNextKey ? ids.get(draft.loserNextKey)! : null,
      loserNextSide: draft.loserNextSide,
      isBye: draft.isBye,
      hasMatch,
      matchId: hasMatch ? index + 1 : null,
      matchStatus: hasMatch ? 'UNPLAYED' : null,
      matchWinnerId: null,
    };
  });
}

function openMatch(slot: RepairSlot) {
  slot.hasMatch = true;
  slot.matchId = slot.id;
  slot.matchStatus = 'UNPLAYED';
}

/** How a caller controls the tournament. */
export type Chooser = {
  /** Which of the `open` playable matches goes next, from 0 to open-1. */
  nextMatch: (open: number) => number;
  winner: (teams: [number, number]) => number;
};

export function simulateBracket(
  format: PlayoffBracketFormat,
  teamIds: number[],
  choose: Chooser,
): Simulation {
  const slots = toSlots(
    buildPlayoffBracket(
      format,
      teamIds.map((id) => ({ id })),
    ),
  );
  const byId = new Map(slots.map((slot) => [slot.id, slot]));
  const matches: SimulatedMatch[] = [];
  const problems = findBracketProblems(slots);

  for (;;) {
    const open = slots.filter((slot) => slot.matchStatus === 'UNPLAYED');
    if (open.length === 0) break;
    const slot = open[choose.nextMatch(open.length)];
    const teams: [number, number] = [slot.team1Id!, slot.team2Id!];
    const winnerId = choose.winner(teams);
    slot.matchStatus = 'PLAYED';
    slot.matchWinnerId = winnerId;
    matches.push({ section: slot.section, round: slot.round, teams, winnerId });

    const plan = planPlayoffAdvance(slots, slot.id, winnerId);
    for (const update of plan.updates) {
      const target = byId.get(update.slotId)!;
      target.team1Id = update.team1Id;
      target.team2Id = update.team2Id;
      target.isBye = update.isBye;
      if (update.clearLoserArrow) {
        target.loserNextSlotId = null;
        target.loserNextSide = null;
      }
    }
    for (const next of plan.matches) openMatch(byId.get(next.slotId)!);
    if (plan.reset) {
      const reset: RepairSlot = {
        id: slots.length + 1,
        section: 'GRAND_FINAL',
        round: 2,
        position: 1,
        team1Id: plan.reset.team1Id,
        team2Id: plan.reset.team2Id,
        winnerNextSlotId: null,
        winnerNextSide: null,
        loserNextSlotId: null,
        loserNextSide: null,
        isBye: false,
        hasMatch: false,
        matchId: null,
        matchStatus: null,
        matchWinnerId: null,
      };
      openMatch(reset);
      slots.push(reset);
      byId.set(reset.id, reset);
    }
    problems.push(...findBracketProblems(slots));
  }

  return { slots, matches, problems };
}

/**
 * With more than half but under three quarters of the bracket filled, some
 * losers slots get nobody from the round before, so a dropping team skips ahead
 * into the branch it came from. No drop order avoids that.
 */
export function hasByeShortcut(teamCount: number): boolean {
  let size = 1;
  while (size < teamCount) size *= 2;
  return size >= 8 && teamCount < (size * 3) / 4;
}

/**
 * Losers-bracket matches where a team that has just dropped from the winners
 * bracket is paired with someone it already played. Drops from the winners
 * final are left out: there is only one place for that team to go.
 */
export function immediateRematches({ slots, matches }: Simulation): SimulatedMatch[] {
  const winnersRounds = Math.max(
    ...slots.filter((s) => s.section === 'WINNERS').map((s) => s.round),
    0,
  );
  const met = new Set<string>();
  const droppedFrom = new Map<number, number>();
  const found: SimulatedMatch[] = [];
  for (const match of matches) {
    const key = [...match.teams].sort((a, b) => a - b).join(':');
    if (match.section === 'LOSERS') {
      const from = match.teams.map((team) => droppedFrom.get(team));
      const justDropped = from.some((round) => round != null);
      const fromFinal = from.includes(winnersRounds);
      if (justDropped && !fromFinal && met.has(key)) found.push(match);
      for (const team of match.teams) droppedFrom.delete(team);
    }
    met.add(key);
    if (match.section === 'WINNERS') {
      const loser = match.teams.find((team) => team !== match.winnerId)!;
      droppedFrom.set(loser, match.round);
    }
  }
  return found;
}
