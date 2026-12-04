/**
 * Undoing and checking playoff brackets.
 *
 * A played match moves its winner and loser along the slot arrows. When that
 * result turns out to be wrong, `planPlayoffUndo` takes those teams back out
 * of the later slots, cancels the later matches that have not been played,
 * and follows byes that passed a team further on. It refuses (lists the match
 * in `blocked`) when a later match already has a result, because that result
 * would then rest on teams that should not have been there.
 *
 * `findBracketProblems` compares every slot with what the slots feeding it
 * say should be there, and `planBracketRepair` turns those problems into the
 * same kind of plan, using the advance planner so the repaired bracket follows
 * the normal rules.
 */

import {
  createAdvancePlanner,
  PlayoffAdvanceError,
  type AdvancePlanner,
  type AdvanceSlot,
  type PlayoffMatchToCreate,
  type PlayoffSlotUpdate,
  type WorkingSlot,
} from './playoffAdvance';

export type RepairMatchStatus = 'UNPLAYED' | 'PLAYED' | 'DISPUTE';

/** A slot with the state of the match it holds, if any. */
export type RepairSlot = AdvanceSlot & {
  matchId: number | null;
  matchStatus: RepairMatchStatus | null;
  matchWinnerId: number | null;
};

export type BlockedSlot = { slotId: number; matchId: number };

export type PlayoffUndoPlan = {
  updates: PlayoffSlotUpdate[];
  /** Unplayed matches in later slots that no longer have the right teams. */
  cancelMatchIds: number[];
  /** Grand-final reset slots that only existed because of the undone result. */
  deleteSlotIds: number[];
  /** Later matches with a result; the undo cannot go ahead while these stand. */
  blocked: BlockedSlot[];
};

type Side = 1 | 2;

type UndoContext = {
  planner: AdvancePlanner;
  matchOf: Map<number, RepairSlot>;
  cancelled: Set<number>;
  blocked: BlockedSlot[];
};

function newContext(slots: RepairSlot[]): UndoContext {
  return {
    planner: createAdvancePlanner(slots),
    matchOf: new Map(slots.map((slot) => [slot.id, slot])),
    cancelled: new Set(),
    blocked: [],
  };
}

function occupant(slot: WorkingSlot, side: Side): number | null {
  return side === 1 ? slot.team1Id : slot.team2Id;
}

/**
 * Take the team out of one side of a slot. `allowed` limits which team may be
 * removed (null removes whoever is there). A bye that already passed the team
 * on is followed, so the team leaves every slot it reached that way.
 */
function pullTeam(ctx: UndoContext, slotId: number, side: Side, allowed: Set<number> | null) {
  const slot = ctx.planner.state.get(slotId);
  if (!slot) return;
  const teamId = occupant(slot, side);
  if (teamId == null) return;
  if (allowed && !allowed.has(teamId)) return;

  if (slot.hasMatch) {
    const original = ctx.matchOf.get(slotId);
    const matchId = original?.matchId ?? null;
    if (matchId != null && !ctx.cancelled.has(matchId)) {
      if (original?.matchStatus !== 'UNPLAYED') {
        ctx.blocked.push({ slotId, matchId });
        return;
      }
      ctx.cancelled.add(matchId);
    }
    slot.hasMatch = false;
  }

  if (side === 1) slot.team1Id = null;
  else slot.team2Id = null;
  ctx.planner.remember(slot);

  if (slot.isBye && slot.winnerNextSlotId && slot.winnerNextSide) {
    pullTeam(ctx, slot.winnerNextSlotId, slot.winnerNextSide, new Set([teamId]));
  }
}

/**
 * Take back everything one slot's result sent forward. Only the two teams of
 * that slot are removed from the later slots, so another result's team is
 * never touched.
 */
export function planPlayoffUndo(slots: RepairSlot[], sourceSlotId: number): PlayoffUndoPlan {
  const ctx = newContext(slots);
  const source = ctx.planner.state.get(sourceSlotId);
  const deleteSlotIds: number[] = [];
  if (!source) {
    return { updates: [], cancelMatchIds: [], deleteSlotIds, blocked: [] };
  }

  const ownTeams = new Set(
    [source.team1Id, source.team2Id].filter((id): id is number => id != null),
  );
  if (source.winnerNextSlotId && source.winnerNextSide) {
    pullTeam(ctx, source.winnerNextSlotId, source.winnerNextSide, ownTeams);
  }
  if (!source.isBye && source.loserNextSlotId && source.loserNextSide) {
    pullTeam(ctx, source.loserNextSlotId, source.loserNextSide, ownTeams);
  }

  if (source.section === 'GRAND_FINAL' && source.round === 1 && source.position === 1) {
    for (const slot of slots) {
      if (slot.section !== 'GRAND_FINAL' || (slot.round === 1 && slot.position === 1)) continue;
      if (slot.matchId != null && slot.matchStatus !== 'UNPLAYED') {
        ctx.blocked.push({ slotId: slot.id, matchId: slot.matchId });
        continue;
      }
      if (slot.matchId != null) ctx.cancelled.add(slot.matchId);
      deleteSlotIds.push(slot.id);
    }
  }

  return {
    updates: ctx.planner.updates().filter((update) => !deleteSlotIds.includes(update.slotId)),
    cancelMatchIds: [...ctx.cancelled],
    deleteSlotIds,
    blocked: ctx.blocked,
  };
}

export type BracketProblem =
  | {
      /** A team sits in a slot although the slot feeding it has sent nobody. */
      kind: 'STALE_TEAM';
      slotId: number;
      side: Side;
      teamId: number;
      fromSlotId: number;
    }
  | {
      /** A slot holds a different team from the one its feeder sent. */
      kind: 'WRONG_TEAM';
      slotId: number;
      side: Side;
      teamId: number;
      expectedTeamId: number;
      fromSlotId: number;
    }
  | {
      /** A result or bye should have sent a team here, but the side is empty. */
      kind: 'MISSING_TEAM';
      slotId: number;
      side: Side;
      expectedTeamId: number;
      fromSlotId: number;
    }
  | {
      /** Both teams are in the slot but no match was created for them. */
      kind: 'MISSING_MATCH';
      slotId: number;
      team1Id: number;
      team2Id: number;
    };

type Forward = { winner: number | null; loser: number | null; tolerateEmpty: boolean };

/** Which teams a slot has sent along its arrows, judged by its own state. */
function forwardedTeams(slot: RepairSlot): Forward {
  if (slot.matchId != null) {
    const decided =
      (slot.matchStatus === 'PLAYED' || slot.matchStatus === 'DISPUTE') &&
      slot.matchWinnerId != null;
    if (!decided) return { winner: null, loser: null, tolerateEmpty: false };
    const winner = slot.matchWinnerId as number;
    const loser = winner === slot.team1Id ? slot.team2Id : slot.team1Id;
    // A dispute may hold a result back without sending anyone on yet.
    return { winner, loser, tolerateEmpty: slot.matchStatus === 'DISPUTE' };
  }
  if (slot.isBye) {
    const teams = [slot.team1Id, slot.team2Id].filter((id): id is number => id != null);
    if (teams.length === 1) return { winner: teams[0], loser: null, tolerateEmpty: false };
  }
  return { winner: null, loser: null, tolerateEmpty: false };
}

export function findBracketProblems(slots: RepairSlot[]): BracketProblem[] {
  const byId = new Map(slots.map((slot) => [slot.id, slot]));
  const problems: BracketProblem[] = [];

  const check = (
    from: RepairSlot,
    targetId: number | null,
    side: number | null,
    expected: number | null,
    tolerateEmpty: boolean,
  ) => {
    if (targetId == null || (side !== 1 && side !== 2)) return;
    const target = byId.get(targetId);
    if (!target) return;
    const actual = side === 1 ? target.team1Id : target.team2Id;
    if (expected == null) {
      if (actual != null) {
        problems.push({
          kind: 'STALE_TEAM',
          slotId: targetId,
          side,
          teamId: actual,
          fromSlotId: from.id,
        });
      }
      return;
    }
    if (actual == null) {
      if (!tolerateEmpty) {
        problems.push({
          kind: 'MISSING_TEAM',
          slotId: targetId,
          side,
          expectedTeamId: expected,
          fromSlotId: from.id,
        });
      }
      return;
    }
    if (actual !== expected) {
      problems.push({
        kind: 'WRONG_TEAM',
        slotId: targetId,
        side,
        teamId: actual,
        expectedTeamId: expected,
        fromSlotId: from.id,
      });
    }
  };

  for (const slot of slots) {
    const forward = forwardedTeams(slot);
    check(slot, slot.winnerNextSlotId, slot.winnerNextSide, forward.winner, forward.tolerateEmpty);
    if (!slot.isBye) {
      check(slot, slot.loserNextSlotId, slot.loserNextSide, forward.loser, forward.tolerateEmpty);
    }
  }

  for (const slot of slots) {
    if (slot.matchId == null && slot.team1Id != null && slot.team2Id != null) {
      problems.push({
        kind: 'MISSING_MATCH',
        slotId: slot.id,
        team1Id: slot.team1Id,
        team2Id: slot.team2Id,
      });
    }
  }

  return problems;
}

export type UnrepairedProblem = {
  problem: BracketProblem;
  /** Matches that have to be corrected or reset by hand first. */
  blocked: BlockedSlot[];
  reason: string;
};

export type BracketRepairPlan = {
  problems: BracketProblem[];
  updates: PlayoffSlotUpdate[];
  cancelMatchIds: number[];
  matches: PlayoffMatchToCreate[];
  unrepaired: UnrepairedProblem[];
};

/**
 * Clear every wrong or stale team, put back every team a result or bye should
 * have sent, then create the matches for slots that now hold two teams.
 * A problem whose fix would throw away a played match is left for staff.
 */
export function planBracketRepair(slots: RepairSlot[]): BracketRepairPlan {
  const problems = findBracketProblems(slots);
  const ctx = newContext(slots);
  const unrepaired: UnrepairedProblem[] = [];
  const skipped = new Set<BracketProblem>();

  for (const problem of problems) {
    if (problem.kind !== 'STALE_TEAM' && problem.kind !== 'WRONG_TEAM') continue;
    const before = ctx.blocked.length;
    pullTeam(ctx, problem.slotId, problem.side, null);
    const blocked = ctx.blocked.slice(before);
    if (blocked.length > 0) {
      skipped.add(problem);
      unrepaired.push({
        problem,
        blocked,
        reason: 'A later match already has a result. Correct or reset that match first.',
      });
    }
  }

  for (const problem of problems) {
    if (skipped.has(problem)) continue;
    if (problem.kind !== 'WRONG_TEAM' && problem.kind !== 'MISSING_TEAM') continue;
    try {
      ctx.planner.place(problem.slotId, problem.side, problem.expectedTeamId);
    } catch (err) {
      if (!(err instanceof PlayoffAdvanceError)) throw err;
      unrepaired.push({ problem, blocked: [], reason: err.message });
    }
  }

  for (const problem of problems) {
    if (problem.kind !== 'MISSING_MATCH') continue;
    const slot = ctx.planner.state.get(problem.slotId);
    if (slot) ctx.planner.settle(slot);
  }

  return {
    problems,
    updates: ctx.planner.updates(),
    cancelMatchIds: [...ctx.cancelled],
    matches: ctx.planner.matches(),
    unrepaired,
  };
}
