import { describe, expect, it } from 'vitest';
import {
  findBracketProblems,
  planBracketRepair,
  planPlayoffUndo,
  type RepairSlot,
} from './playoffRepair';

function slot(partial: Partial<RepairSlot> & Pick<RepairSlot, 'id'>): RepairSlot {
  return {
    section: 'MAIN',
    round: 1,
    position: 1,
    team1Id: null,
    team2Id: null,
    winnerNextSlotId: null,
    winnerNextSide: null,
    loserNextSlotId: null,
    loserNextSide: null,
    hasMatch: false,
    isBye: false,
    matchId: null,
    matchStatus: null,
    matchWinnerId: null,
    ...partial,
  };
}

function withMatch(
  matchId: number,
  status: RepairSlot['matchStatus'],
  winnerId: number | null = null,
): Pick<RepairSlot, 'matchId' | 'matchStatus' | 'matchWinnerId' | 'hasMatch'> {
  return { matchId, matchStatus: status, matchWinnerId: winnerId, hasMatch: true };
}

// Teams from the EU 1v1 Intermediate playoff where this went wrong.
const ADENA = 1935;
const BLECHA = 3039;
const VOLTEN = 2350;
const GEDAYO = 3030;
const MASTER = 2009;

/** Double-elimination bracket of four with three byes, before the winners semifinal. */
function intermediate(): RepairSlot[] {
  return [
    slot({
      id: 579,
      section: 'WINNERS',
      team1Id: ADENA,
      isBye: true,
      winnerNextSlotId: 583,
      winnerNextSide: 1,
    }),
    slot({
      id: 580,
      section: 'WINNERS',
      position: 2,
      team1Id: BLECHA,
      team2Id: VOLTEN,
      ...withMatch(5748, 'PLAYED', BLECHA),
      winnerNextSlotId: 583,
      winnerNextSide: 2,
      loserNextSlotId: 586,
      loserNextSide: 2,
    }),
    slot({
      id: 581,
      section: 'WINNERS',
      position: 3,
      team1Id: GEDAYO,
      isBye: true,
      winnerNextSlotId: 584,
      winnerNextSide: 1,
    }),
    slot({
      id: 582,
      section: 'WINNERS',
      position: 4,
      team1Id: MASTER,
      isBye: true,
      winnerNextSlotId: 584,
      winnerNextSide: 2,
    }),
    slot({
      id: 583,
      section: 'WINNERS',
      round: 2,
      team1Id: ADENA,
      team2Id: BLECHA,
      ...withMatch(5890, 'UNPLAYED'),
      winnerNextSlotId: 585,
      winnerNextSide: 1,
      loserNextSlotId: 587,
      loserNextSide: 2,
    }),
    slot({
      id: 584,
      section: 'WINNERS',
      round: 2,
      position: 2,
      team1Id: GEDAYO,
      team2Id: MASTER,
      ...withMatch(5749, 'PLAYED', MASTER),
      winnerNextSlotId: 585,
      winnerNextSide: 2,
      loserNextSlotId: 588,
      loserNextSide: 2,
    }),
    slot({
      id: 585,
      section: 'WINNERS',
      round: 3,
      team2Id: MASTER,
      winnerNextSlotId: 591,
      winnerNextSide: 1,
      loserNextSlotId: 590,
      loserNextSide: 2,
    }),
    slot({
      id: 586,
      section: 'LOSERS',
      team2Id: VOLTEN,
      isBye: true,
      winnerNextSlotId: 587,
      winnerNextSide: 1,
    }),
    slot({
      id: 587,
      section: 'LOSERS',
      round: 2,
      team1Id: VOLTEN,
      winnerNextSlotId: 589,
      winnerNextSide: 1,
    }),
    slot({
      id: 588,
      section: 'LOSERS',
      round: 2,
      position: 2,
      team2Id: GEDAYO,
      isBye: true,
      winnerNextSlotId: 589,
      winnerNextSide: 2,
    }),
    slot({
      id: 589,
      section: 'LOSERS',
      round: 3,
      team2Id: GEDAYO,
      winnerNextSlotId: 590,
      winnerNextSide: 1,
    }),
    slot({ id: 590, section: 'LOSERS', round: 4, winnerNextSlotId: 591, winnerNextSide: 2 }),
    slot({ id: 591, section: 'GRAND_FINAL' }),
  ];
}

function edit(slots: RepairSlot[], id: number, change: Partial<RepairSlot>): RepairSlot[] {
  return slots.map((candidate) => (candidate.id === id ? { ...candidate, ...change } : candidate));
}

/** The bracket after a wrong 5890 result (adena winning) was confirmed and advanced. */
function adenaAdvanced(): RepairSlot[] {
  let slots = edit(intermediate(), 583, withMatch(5890, 'PLAYED', ADENA));
  slots = edit(slots, 585, { team1Id: ADENA, ...withMatch(5945, 'UNPLAYED') });
  slots = edit(slots, 587, { team2Id: BLECHA, ...withMatch(5946, 'UNPLAYED') });
  return slots;
}

describe('planPlayoffUndo', () => {
  it('takes both teams back and cancels the unplayed matches they were sent to', () => {
    const plan = planPlayoffUndo(adenaAdvanced(), 583);
    expect(plan.blocked).toEqual([]);
    expect(plan.cancelMatchIds.sort()).toEqual([5945, 5946]);
    expect(plan.deleteSlotIds).toEqual([]);
    expect(plan.updates).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ slotId: 585, team1Id: null, team2Id: MASTER }),
        expect.objectContaining({ slotId: 587, team1Id: VOLTEN, team2Id: null }),
      ]),
    );
  });

  it('refuses while a later match already has a result', () => {
    const slots = edit(adenaAdvanced(), 585, {
      team1Id: ADENA,
      ...withMatch(5945, 'PLAYED', ADENA),
    });
    const plan = planPlayoffUndo(slots, 583);
    expect(plan.blocked).toEqual([{ slotId: 585, matchId: 5945 }]);
  });

  it('leaves teams that came from other results alone', () => {
    const plan = planPlayoffUndo(adenaAdvanced(), 583);
    const winnersFinal = plan.updates.find((update) => update.slotId === 585);
    expect(winnersFinal?.team2Id).toBe(MASTER);
  });

  it('follows a bye that already passed the team on', () => {
    // Single elimination: slot 2 waits on slot 1 and has no other feeder, so it is a bye.
    const slots = [
      slot({
        id: 1,
        team1Id: 10,
        team2Id: 20,
        ...withMatch(100, 'PLAYED', 10),
        winnerNextSlotId: 2,
        winnerNextSide: 1,
      }),
      slot({ id: 2, round: 2, team1Id: 10, isBye: true, winnerNextSlotId: 3, winnerNextSide: 1 }),
      slot({ id: 3, round: 3, team1Id: 10, team2Id: 30, ...withMatch(101, 'UNPLAYED') }),
    ];
    const plan = planPlayoffUndo(slots, 1);
    expect(plan.blocked).toEqual([]);
    expect(plan.cancelMatchIds).toEqual([101]);
    expect(plan.updates).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ slotId: 2, team1Id: null }),
        expect.objectContaining({ slotId: 3, team1Id: null, team2Id: 30 }),
      ]),
    );
  });

  it('removes an unplayed grand-final reset with the grand final it came from', () => {
    const slots = [
      slot({
        id: 1,
        section: 'GRAND_FINAL',
        team1Id: 10,
        team2Id: 20,
        ...withMatch(100, 'PLAYED', 20),
      }),
      slot({
        id: 2,
        section: 'GRAND_FINAL',
        round: 2,
        team1Id: 10,
        team2Id: 20,
        ...withMatch(101, 'UNPLAYED'),
      }),
    ];
    const plan = planPlayoffUndo(slots, 1);
    expect(plan.cancelMatchIds).toEqual([101]);
    expect(plan.deleteSlotIds).toEqual([2]);
    expect(plan.updates).toEqual([]);
  });
});

describe('findBracketProblems', () => {
  it('finds nothing wrong in a consistent bracket', () => {
    expect(findBracketProblems(intermediate())).toEqual([]);
    expect(findBracketProblems(adenaAdvanced())).toEqual([]);
  });

  it('flags teams left behind after the result that sent them was reset', () => {
    // 5890 reset to unplayed, 5945 and 5946 deleted, slots untouched.
    let slots = edit(intermediate(), 585, { team1Id: ADENA });
    slots = edit(slots, 587, { team2Id: BLECHA });
    expect(findBracketProblems(slots)).toEqual(
      expect.arrayContaining([
        { kind: 'STALE_TEAM', slotId: 585, side: 1, teamId: ADENA, fromSlotId: 583 },
        { kind: 'STALE_TEAM', slotId: 587, side: 2, teamId: BLECHA, fromSlotId: 583 },
        { kind: 'MISSING_MATCH', slotId: 585, team1Id: ADENA, team2Id: MASTER },
      ]),
    );
  });

  it('flags a slot with two teams and no match', () => {
    // The 2v2 Newcomer semifinal: both teams arrived, the match was never created.
    const slots = [
      slot({
        id: 1,
        team1Id: 10,
        team2Id: 20,
        ...withMatch(100, 'PLAYED', 10),
        winnerNextSlotId: 3,
        winnerNextSide: 1,
      }),
      slot({
        id: 2,
        position: 2,
        team1Id: 30,
        team2Id: 40,
        ...withMatch(101, 'PLAYED', 40),
        winnerNextSlotId: 3,
        winnerNextSide: 2,
      }),
      slot({ id: 3, round: 2, team1Id: 10, team2Id: 40 }),
    ];
    expect(findBracketProblems(slots)).toEqual([
      { kind: 'MISSING_MATCH', slotId: 3, team1Id: 10, team2Id: 40 },
    ]);
  });

  it('accepts an empty side behind a disputed result but not a different team', () => {
    const disputed = edit(intermediate(), 583, withMatch(5890, 'DISPUTE', BLECHA));
    expect(findBracketProblems(disputed)).toEqual([]);
    const wrong = edit(disputed, 585, { team1Id: ADENA });
    expect(findBracketProblems(wrong)).toEqual(
      expect.arrayContaining([
        {
          kind: 'WRONG_TEAM',
          slotId: 585,
          side: 1,
          teamId: ADENA,
          expectedTeamId: BLECHA,
          fromSlotId: 583,
        },
      ]),
    );
  });
});

describe('planBracketRepair', () => {
  it('clears teams left behind by a reset and creates nothing', () => {
    let slots = edit(intermediate(), 585, { team1Id: ADENA });
    slots = edit(slots, 587, { team2Id: BLECHA });
    const plan = planBracketRepair(slots);
    expect(plan.unrepaired).toEqual([]);
    expect(plan.matches).toEqual([]);
    expect(plan.cancelMatchIds).toEqual([]);
    expect(plan.updates).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ slotId: 585, team1Id: null, team2Id: MASTER }),
        expect.objectContaining({ slotId: 587, team1Id: VOLTEN, team2Id: null }),
      ]),
    );
  });

  it('moves the right teams forward after the result changed', () => {
    // 5890 corrected to blecha, but the old advancement is still in place.
    const slots = edit(adenaAdvanced(), 583, withMatch(5890, 'PLAYED', BLECHA));
    const plan = planBracketRepair(slots);
    expect(plan.unrepaired).toEqual([]);
    expect(plan.cancelMatchIds.sort()).toEqual([5945, 5946]);
    expect(plan.matches).toEqual(
      expect.arrayContaining([
        { slotId: 585, homeTeamId: BLECHA, awayTeamId: MASTER },
        { slotId: 587, homeTeamId: VOLTEN, awayTeamId: ADENA },
      ]),
    );
  });

  it('creates the missing match for a full slot', () => {
    const slots = [
      slot({
        id: 1,
        team1Id: 10,
        team2Id: 20,
        ...withMatch(100, 'PLAYED', 10),
        winnerNextSlotId: 3,
        winnerNextSide: 1,
      }),
      slot({
        id: 2,
        position: 2,
        team1Id: 30,
        team2Id: 40,
        ...withMatch(101, 'PLAYED', 40),
        winnerNextSlotId: 3,
        winnerNextSide: 2,
      }),
      slot({ id: 3, round: 2, team1Id: 10, team2Id: 40 }),
    ];
    const plan = planBracketRepair(slots);
    expect(plan.matches).toEqual([{ slotId: 3, homeTeamId: 10, awayTeamId: 40 }]);
    expect(plan.unrepaired).toEqual([]);
  });

  it('puts back a team a result should have sent', () => {
    const slots = [
      slot({
        id: 1,
        team1Id: 10,
        team2Id: 20,
        ...withMatch(100, 'PLAYED', 10),
        winnerNextSlotId: 3,
        winnerNextSide: 1,
      }),
      slot({
        id: 2,
        position: 2,
        team1Id: 30,
        team2Id: 40,
        ...withMatch(101, 'PLAYED', 40),
        winnerNextSlotId: 3,
        winnerNextSide: 2,
      }),
      slot({ id: 3, round: 2, team2Id: 40 }),
    ];
    const plan = planBracketRepair(slots);
    expect(plan.problems).toEqual([
      { kind: 'MISSING_TEAM', slotId: 3, side: 1, expectedTeamId: 10, fromSlotId: 1 },
    ]);
    expect(plan.matches).toEqual([{ slotId: 3, homeTeamId: 10, awayTeamId: 40 }]);
  });

  it('leaves a problem for staff when fixing it would discard a played match', () => {
    let slots = edit(adenaAdvanced(), 583, withMatch(5890, 'PLAYED', BLECHA));
    slots = edit(slots, 585, { team1Id: ADENA, ...withMatch(5945, 'PLAYED', ADENA) });
    const plan = planBracketRepair(slots);
    expect(plan.unrepaired).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          problem: expect.objectContaining({ kind: 'WRONG_TEAM', slotId: 585 }),
          blocked: [{ slotId: 585, matchId: 5945 }],
        }),
      ]),
    );
    expect(plan.matches).not.toContainEqual(expect.objectContaining({ slotId: 585 }));
  });
});
