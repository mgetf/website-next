/**
 * Properties every generated bracket must have, whatever the field size and
 * whoever wins. Three angles: a check of the wiring that covers all outcomes,
 * every possible result for small fields, and random tournaments played through
 * the real advance planner.
 */

import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  buildPlayoffBracket,
  type PlayoffBracketFormat,
  type PlayoffSlotDraft,
} from '#lib/utils/playoffBracket.js';
import {
  hasByeShortcut,
  immediateRematches,
  simulateBracket,
  type Simulation,
} from './playoffSimulator.js';

const range = (from: number, to: number) =>
  Array.from({ length: to - from + 1 }, (_, index) => from + index);

type Step = { key: string; side: number };

/**
 * Reads the wiring alone: can a team dropping from a non-final winners round
 * have, in its first losers match, an opponent it already beat? Returns each
 * such pair of winners slots. Covers every outcome without playing any.
 */
function wiringRematches(slots: PlayoffSlotDraft[]): string[] {
  const byKey = new Map(slots.map((slot) => [slot.key, slot]));
  const winners = slots.filter((slot) => slot.section === 'WINNERS');
  const finalRound = Math.max(...winners.map((slot) => slot.round));
  const played = winners.filter((slot) => !slot.isBye);

  /** The losers slots a team can pass through after losing `slot`. */
  const losersPath = (slot: PlayoffSlotDraft): Step[] => {
    const path: Step[] = [];
    let key = slot.loserNextKey;
    let side = slot.loserNextSide;
    while (key && side && byKey.get(key)!.section === 'LOSERS') {
      path.push({ key, side });
      ({ winnerNextKey: key, winnerNextSide: side } = byKey.get(key)!);
    }
    return path;
  };

  const fed = new Map<string, Set<number>>();
  for (const step of played.flatMap(losersPath)) {
    fed.set(step.key, (fed.get(step.key) ?? new Set()).add(step.side));
  }

  /** Whether losing `from` can lead on to playing in `to`. */
  const leadsTo = (from: PlayoffSlotDraft, to: PlayoffSlotDraft) => {
    let next = from.winnerNextKey;
    while (next && next !== to.key) next = byKey.get(next)!.winnerNextKey;
    return next === to.key;
  };

  const found: string[] = [];
  for (const drop of played.filter((slot) => slot.round < finalRound)) {
    // Byes carry the dropping team along until a slot with two feeders.
    const firstMatch = losersPath(drop).find((step) => fed.get(step.key)!.size === 2);
    if (!firstMatch) continue;
    for (const earlier of played.filter((slot) => leadsTo(slot, drop))) {
      const canBeThere = losersPath(earlier).some(
        (step) => step.key === firstMatch.key && step.side !== firstMatch.side,
      );
      if (canBeThere) found.push(`${earlier.key} then ${drop.key} at ${firstMatch.key}`);
    }
  }
  return found;
}

/** Everything that must be true of a tournament once it has been played out. */
function expectSoundTournament(format: PlayoffBracketFormat, teams: number[], sim: Simulation) {
  expect(sim.problems).toEqual([]);

  const losses = new Map(teams.map((team) => [team, 0]));
  const allowed = format === 'DOUBLE_ELIM' && teams.length > 2 ? 2 : 1;
  for (const match of sim.matches) {
    expect(match.teams[0]).not.toBe(match.teams[1]);
    for (const team of match.teams) {
      expect(losses.get(team), `eliminated team ${team} played again`).toBeLessThan(allowed);
    }
    const loser = match.teams.find((team) => team !== match.winnerId)!;
    losses.set(loser, losses.get(loser)! + 1);
  }

  // Exactly one champion; everyone else is fully eliminated.
  const alive = teams.filter((team) => losses.get(team)! < allowed);
  expect(alive).toEqual([sim.matches.at(-1)!.winnerId]);

  if (!hasByeShortcut(teams.length)) {
    expect(immediateRematches(sim)).toEqual([]);
  }
}

describe('double elimination wiring, all outcomes', () => {
  it.each(range(2, 128))('%i teams: no immediate rematch unless byes force it', (count) => {
    const slots = buildPlayoffBracket(
      'DOUBLE_ELIM',
      range(1, count).map((id) => ({ id })),
    );
    const found = wiringRematches(slots);
    if (hasByeShortcut(count)) expect(found.length).toBeGreaterThan(0);
    else expect(found).toEqual([]);
  });
});

describe('every possible result', () => {
  const cases = (['SINGLE_ELIM', 'DOUBLE_ELIM'] as const).flatMap((format) =>
    range(2, 8).map((count) => [format, count] as const),
  );

  it.each(cases)(
    '%s with %i teams',
    (format, count) => {
      const teams = range(1, count);
      // Walks the whole tree of results: `picks` is the path to the next leaf.
      let picks: number[] = [];
      for (;;) {
        let played = 0;
        const sim = simulateBracket(format, teams, {
          nextMatch: () => 0,
          winner: (pair) => pair[(picks[played++] ??= 0)],
        });
        expectSoundTournament(format, teams, sim);

        while (picks.at(-1) === 1) picks.pop();
        if (picks.length === 0) break;
        picks = [...picks.slice(0, -1), 1];
      }
      // Eight teams is tens of thousands of tournaments.
    },
    60_000,
  );
});

describe('random tournaments', () => {
  const tournament = fc.record({
    format: fc.constantFrom<PlayoffBracketFormat>('SINGLE_ELIM', 'DOUBLE_ELIM'),
    teams: fc.uniqueArray(fc.integer({ min: 1, max: 100_000 }), { minLength: 2, maxLength: 64 }),
    order: fc.infiniteStream(fc.nat()),
    upsets: fc.infiniteStream(fc.boolean()),
  });

  it('stays sound whatever the field, results and play order', () => {
    fc.assert(
      fc.property(tournament, ({ format, teams, order, upsets }) => {
        const sim = simulateBracket(format, teams, {
          nextMatch: (open) => order.next().value! % open,
          winner: (pair) => pair[upsets.next().value ? 1 : 0],
        });
        expectSoundTournament(format, teams, sim);
      }),
      { numRuns: 500 },
    );
  });

  it('pairs the same teams however the open matches are ordered', () => {
    fc.assert(
      fc.property(tournament, fc.integer(), ({ format, teams, order }, salt) => {
        // The result depends only on who is playing, not on when.
        const winner = ([a, b]: [number, number]) =>
          ((Math.imul(a + b, 2654435761) ^ salt) & 1) === 0 ? Math.min(a, b) : Math.max(a, b);
        const pairings = (nextMatch: (open: number) => number) =>
          simulateBracket(format, teams, { nextMatch, winner })
            .matches.map((m) => `${m.section} ${m.round} ${[...m.teams].sort((a, b) => a - b)}`)
            .sort();
        expect(pairings((open) => order.next().value! % open)).toEqual(pairings(() => 0));
      }),
      { numRuns: 200 },
    );
  });
});
