/**
 * How a match's game rows map onto arenas.
 *
 * A playoff match plays `boGames` games on each arena, stored as consecutive
 * game numbers: arena 1 is games 1..boGames, arena 2 the next block, and so on.
 * Every game in a block is on the same map. Regular matches use one game per
 * arena (`boGames` null or 1).
 */

export function gamesPerArena(boGames: number | null | undefined): number {
  return boGames && boGames > 1 ? boGames : 1;
}

/** 0-based arena, and 1-based game within that arena, for a game number. */
export function arenaPosition(gameNum: number, boGames: number | null | undefined) {
  const per = gamesPerArena(boGames);
  return {
    arenaIndex: Math.floor((gameNum - 1) / per),
    gameInArena: ((gameNum - 1) % per) + 1,
  };
}

/** First and last game number on the same arena as `gameNum`. */
export function arenaGameRange(gameNum: number, boGames: number | null | undefined) {
  const per = gamesPerArena(boGames);
  const first = arenaPosition(gameNum, boGames).arenaIndex * per + 1;
  return { first, last: first + per - 1 };
}

/** True when some arena's games are not all on the same map. */
export function hasSplitArena(
  games: ReadonlyArray<{ gameNum: number; arenaId: number | null }>,
  boGames: number | null | undefined,
): boolean {
  const seen = new Map<number, number | null>();
  return games.some(({ gameNum, arenaId }) => {
    const { arenaIndex } = arenaPosition(gameNum, boGames);
    if (!seen.has(arenaIndex)) seen.set(arenaIndex, arenaId);
    return seen.get(arenaIndex) !== arenaId;
  });
}
