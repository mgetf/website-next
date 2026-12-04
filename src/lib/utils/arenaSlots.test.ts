import { describe, expect, it } from 'vitest';
import { arenaGameRange, arenaPosition, hasSplitArena } from './arenaSlots.js';

const games = (arenaIds: Array<number | null>) =>
  arenaIds.map((arenaId, i) => ({ gameNum: i + 1, arenaId }));

describe('arenaPosition', () => {
  it('groups playoff games into consecutive blocks', () => {
    expect(arenaPosition(3, 3)).toEqual({ arenaIndex: 0, gameInArena: 3 });
    expect(arenaPosition(4, 3)).toEqual({ arenaIndex: 1, gameInArena: 1 });
    expect(arenaPosition(8, 3)).toEqual({ arenaIndex: 2, gameInArena: 2 });
  });

  it('gives each game its own arena in regular matches', () => {
    expect(arenaPosition(3, null)).toEqual({ arenaIndex: 2, gameInArena: 1 });
  });
});

describe('arenaGameRange', () => {
  it('returns the whole block around a game', () => {
    expect(arenaGameRange(5, 3)).toEqual({ first: 4, last: 6 });
    expect(arenaGameRange(2, 1)).toEqual({ first: 2, last: 2 });
  });
});

describe('hasSplitArena', () => {
  it('rejects three maps spread over the first arena', () => {
    expect(hasSplitArena(games([23, 14, 20, null, null, null]), 3)).toBe(true);
  });

  it('rejects a partly assigned arena', () => {
    expect(hasSplitArena(games([23, 23, null]), 3)).toBe(true);
  });

  it('accepts one map per arena, including unassigned arenas', () => {
    expect(hasSplitArena(games([23, 23, 23, 14, 14, 14, null, null, null]), 3)).toBe(false);
  });

  it('allows a different map on every game of a regular match', () => {
    expect(hasSplitArena(games([23, 14, 20]), null)).toBe(false);
  });
});
