import { describe, expect, it } from 'vitest';
import {
  buildPlayoffBracket,
  rankPlayoffField,
  selectPlayoffField,
  type PlayoffSlotDraft,
} from './playoffBracket';

function seeds(count: number) {
  return Array.from({ length: count }, (_, index) => ({ id: index + 1 }));
}

function slot(slots: PlayoffSlotDraft[], key: string) {
  const found = slots.find((candidate) => candidate.key === key);
  expect(found, key).toBeDefined();
  return found!;
}

function assertWired(slots: PlayoffSlotDraft[]) {
  const keys = new Set(slots.map((candidate) => candidate.key));
  expect(keys.size).toBe(slots.length);
  for (const candidate of slots) {
    if (candidate.winnerNextKey) {
      expect(keys.has(candidate.winnerNextKey)).toBe(true);
      expect(candidate.winnerNextSide === 1 || candidate.winnerNextSide === 2).toBe(true);
      expect(candidate.winnerNextKey).not.toBe(candidate.key);
    } else {
      expect(candidate.winnerNextSide).toBeNull();
    }
    if (candidate.loserNextKey) {
      expect(keys.has(candidate.loserNextKey)).toBe(true);
      expect(candidate.loserNextSide === 1 || candidate.loserNextSide === 2).toBe(true);
      expect(candidate.loserNextKey).not.toBe(candidate.key);
    } else {
      expect(candidate.loserNextSide).toBeNull();
    }
    expect(candidate.team1Id === candidate.team2Id && candidate.team1Id != null).toBe(false);
  }
}

describe('buildPlayoffBracket', () => {
  it('seeds ready teams ahead of a stronger record that is not ready', () => {
    const ranked = rankPlayoffField([
      { id: 9, status: 'UNREADY', wins: 5, losses: 0, points: 20 },
      { id: 2, status: 'READY', wins: 0, losses: 4, points: 1 },
      { id: 4, status: 'READY', wins: 0, losses: 4, points: 1 },
    ]);
    expect(ranked.map((team) => team.id)).toEqual([2, 4, 9]);
  });

  it('refuses a bracket with fewer than two teams', () => {
    expect(() => buildPlayoffBracket('SINGLE_ELIM', seeds(1))).toThrow(/at least two/);
  });

  it('seeds an 8-team single elimination so 1 and 2 meet in the final', () => {
    const slots = buildPlayoffBracket('SINGLE_ELIM', seeds(8));
    assertWired(slots);
    expect(slots).toHaveLength(7);
    expect(slot(slots, 'MAIN-1-1')).toMatchObject({ team1Id: 1, team2Id: 8, isBye: false });
    expect(slot(slots, 'MAIN-1-2')).toMatchObject({ team1Id: 4, team2Id: 5 });
    expect(slot(slots, 'MAIN-1-3')).toMatchObject({ team1Id: 2, team2Id: 7 });
    expect(slot(slots, 'MAIN-1-4')).toMatchObject({ team1Id: 3, team2Id: 6 });
    expect(slot(slots, 'MAIN-1-1').winnerNextKey).toBe('MAIN-2-1');
    expect(slot(slots, 'MAIN-1-2').winnerNextKey).toBe('MAIN-2-1');
    expect(slot(slots, 'MAIN-1-2').winnerNextSide).toBe(2);
    expect(slot(slots, 'MAIN-3-1')).toMatchObject({
      team1Id: null,
      team2Id: null,
      winnerNextKey: null,
    });
    expect(slots.some((candidate) => candidate.section !== 'MAIN')).toBe(false);
  });

  it('advances byes and leaves the next round waiting on the real match', () => {
    const slots = buildPlayoffBracket('SINGLE_ELIM', seeds(6));
    assertWired(slots);
    expect(slot(slots, 'MAIN-1-1')).toMatchObject({ team1Id: 1, team2Id: null, isBye: true });
    expect(slot(slots, 'MAIN-1-3')).toMatchObject({ team1Id: 2, team2Id: null, isBye: true });
    expect(slot(slots, 'MAIN-1-1').loserNextKey).toBeNull();
    expect(slot(slots, 'MAIN-2-1')).toMatchObject({ team1Id: 1, team2Id: null, isBye: false });
    expect(slot(slots, 'MAIN-2-2')).toMatchObject({ team1Id: 2, team2Id: null, isBye: false });
    expect(slot(slots, 'MAIN-1-2')).toMatchObject({ team1Id: 4, team2Id: 5, isBye: false });
    expect(slot(slots, 'MAIN-3-1')).toMatchObject({ team1Id: null, team2Id: null });
  });

  it('makes a two-team bracket a single final', () => {
    const slots = buildPlayoffBracket('DOUBLE_ELIM', seeds(2));
    assertWired(slots);
    expect(slots).toHaveLength(1);
    expect(slots[0]).toMatchObject({
      section: 'WINNERS',
      team1Id: 1,
      team2Id: 2,
      winnerNextKey: null,
      loserNextKey: null,
      isBye: false,
    });
  });

  it('wires a 4-team double elimination into one grand final', () => {
    const slots = buildPlayoffBracket('DOUBLE_ELIM', seeds(4));
    assertWired(slots);
    expect(slots.filter((candidate) => candidate.section === 'GRAND_FINAL')).toHaveLength(1);
    expect(slot(slots, 'WINNERS-1-1')).toMatchObject({
      team1Id: 1,
      team2Id: 4,
      winnerNextKey: 'WINNERS-2-1',
      winnerNextSide: 1,
      loserNextKey: 'LOSERS-1-1',
      loserNextSide: 1,
    });
    expect(slot(slots, 'WINNERS-1-2')).toMatchObject({
      team1Id: 2,
      team2Id: 3,
      loserNextKey: 'LOSERS-1-1',
      loserNextSide: 2,
    });
    expect(slot(slots, 'WINNERS-2-1')).toMatchObject({
      winnerNextKey: 'GRAND_FINAL-1-1',
      winnerNextSide: 1,
      loserNextKey: 'LOSERS-2-1',
      loserNextSide: 2,
    });
    expect(slot(slots, 'LOSERS-1-1').winnerNextKey).toBe('LOSERS-2-1');
    expect(slot(slots, 'LOSERS-2-1')).toMatchObject({
      winnerNextKey: 'GRAND_FINAL-1-1',
      winnerNextSide: 2,
      loserNextKey: null,
    });
    expect(slot(slots, 'GRAND_FINAL-1-1')).toMatchObject({
      team1Id: null,
      team2Id: null,
      winnerNextKey: null,
      loserNextKey: null,
    });
  });

  it('drops a losers slot that only byes would have fed, and plays the bye winners now', () => {
    const slots = buildPlayoffBracket('DOUBLE_ELIM', seeds(5));
    assertWired(slots);
    expect(slots.some((candidate) => candidate.key === 'LOSERS-1-2')).toBe(false);
    expect(slot(slots, 'WINNERS-2-2')).toMatchObject({
      team1Id: 2,
      team2Id: 3,
      isBye: false,
    });
    expect(slot(slots, 'WINNERS-1-1').loserNextKey).toBeNull();
    expect(slot(slots, 'GRAND_FINAL-1-1').winnerNextKey).toBeNull();
  });

  it('drops round 1 losers in order and later losers into the sibling branch', () => {
    const slots = buildPlayoffBracket('DOUBLE_ELIM', seeds(8));
    assertWired(slots);
    const dropOf = (key: string) => slot(slots, key).loserNextKey;
    expect([1, 2, 3, 4].map((position) => dropOf(`WINNERS-1-${position}`))).toEqual([
      'LOSERS-1-1',
      'LOSERS-1-1',
      'LOSERS-1-2',
      'LOSERS-1-2',
    ]);
    expect(dropOf('WINNERS-2-1')).toBe('LOSERS-2-2');
    expect(dropOf('WINNERS-2-2')).toBe('LOSERS-2-1');
    expect(dropOf('WINNERS-3-1')).toBe('LOSERS-4-1');
  });

  it('does not send a six-team round 1 loser straight back to its opponent', () => {
    const slots = buildPlayoffBracket('DOUBLE_ELIM', seeds(6));
    // Seeds 4 and 5 meet in WINNERS-1-2; the winner next plays in WINNERS-2-1.
    expect(slot(slots, 'LOSERS-1-1').winnerNextKey).toBe('LOSERS-2-1');
    expect(slot(slots, 'WINNERS-1-2').loserNextKey).toBe('LOSERS-1-1');
    expect(slot(slots, 'WINNERS-2-1').loserNextKey).toBe('LOSERS-2-2');
  });
});

describe('selectPlayoffField', () => {
  const ranked = [{ id: 7 }, { id: 3 }, { id: 9 }, { id: 4 }];

  it('keeps the whole field in standings order when nothing is chosen', () => {
    expect(selectPlayoffField(ranked, null)).toEqual(ranked);
    expect(selectPlayoffField(ranked, undefined)).toEqual(ranked);
  });

  it('uses the order given as the seeding', () => {
    expect(selectPlayoffField(ranked, [4, 7, 9])).toEqual([{ id: 4 }, { id: 7 }, { id: 9 }]);
  });

  it('ignores a team named twice', () => {
    expect(selectPlayoffField(ranked, [9, 9, 3])).toEqual([{ id: 9 }, { id: 3 }]);
  });

  it('rejects a team that is not in the eligible field', () => {
    expect(() => selectPlayoffField(ranked, [7, 99])).toThrow();
  });

  it('seeds the first team given as number one', () => {
    const slots = buildPlayoffBracket('SINGLE_ELIM', selectPlayoffField(ranked, [9, 4]));
    expect(slots).toHaveLength(1);
    expect(slots[0]).toMatchObject({ team1Id: 9, team2Id: 4 });
  });
});
