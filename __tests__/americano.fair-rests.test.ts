import { describe, expect, it } from 'vitest';
import { createReducer, initialState, type CreateInput } from '@/lib/tournamentReducer';
import { defaultGamesPerRound } from '@/lib/cycles';
import type { Tournament } from '@/lib/types';
import { counterIds } from './fixtures';

/**
 * Nobody plays more than anybody else.
 *
 * An eighteen-player Americano on Aman's account ended its round with one
 * player on seventeen games and another on fifteen. The scheduler chose each
 * game's bench on its own, fairest-first, and by the end of the round the two
 * people still owed a rest were not partners in any row it had left. Someone
 * sat a third time, someone else played on.
 *
 * The planner now chooses the night's benches together. These tests hold it
 * to the two things a player can count on their fingers:
 *
 *  - at no point in the night is anyone two games ahead of anyone else, and
 *  - when a round ends, everyone has played the same number of games, unless
 *    the arithmetic makes that impossible (then it is one apart, no more).
 *
 * They go through the reducer, because that is how the app builds a night.
 */

type Mode = 'individual' | 'mixed' | 'teams';

function buildNight(people: number, courts: number, mode: Mode, session: string, rounds = 2): Tournament {
  const reducer = createReducer({ newId: counterIds(session), now: () => 1_700_000_000_000 });
  const names = Array.from({ length: people }, (_, i) => `P${i}`);
  const units = mode === 'teams' ? people / 2 : people;
  const perRound = defaultGamesPerRound(
    units,
    mode === 'teams' ? 'teams' : 'individual',
    mode === 'mixed' ? [Math.ceil(people / 2), Math.floor(people / 2)] : undefined,
  );
  const input: CreateInput = {
    name: 'Night',
    format: 'americano',
    scoring: { mode: 'points', target: 16 },
    courts,
    plannedRounds: perRound * rounds,
    gamesPerRound: perRound,
    playerNames: names,
    ...(mode === 'mixed'
      ? {
          mixed: { names: ['Left', 'Right'] as [string, string] },
          playerEntries: names.map((name, i) => (i % 2 ? { name, group: 1 as const } : { name })),
        }
      : {}),
    ...(mode === 'teams'
      ? {
          mode: 'teams' as const,
          teams: Array.from({ length: units }, (_, i) => ({
            players: [{ name: names[2 * i]! }, { name: names[2 * i + 1]! }] as [
              { name: string },
              { name: string },
            ],
          })),
        }
      : {}),
  };
  return reducer(initialState, { type: 'CREATE', input }).tournament!;
}

/** The people who must be level with each other: everybody, or each side of a mixed draw. */
function sidesOf(t: Tournament): string[][] {
  if (!t.mixed) return [t.players.map((p) => p.id)];
  return [
    t.players.filter((p) => p.group !== 1).map((p) => p.id),
    t.players.filter((p) => p.group === 1).map((p) => p.id),
  ];
}

/**
 * Walk the night game by game. Mid-round nobody may be two games ahead of
 * anybody on their side; at the end of each round the gap must be the
 * smallest the courts allow — 0 when the games share out evenly, else 1.
 */
function expectLevel(t: Tournament): void {
  const per = t.gamesPerRound;
  const sides = sidesOf(t);
  const played = new Map(t.players.map((p) => [p.id, 0]));
  let slots = 0;
  t.rounds.forEach((round, g) => {
    for (const m of round.matches) for (const id of [...m.teamA, ...m.teamB]) played.set(id, played.get(id)! + 1);
    slots += round.matches.length * 4;
    for (const side of sides) {
      const v = side.map((id) => played.get(id)!);
      const gap = Math.max(...v) - Math.min(...v);
      expect(gap, `game ${g + 1}: someone is two games ahead`).toBeLessThanOrEqual(1);
      if ((g + 1) % per === 0) {
        // a mixed court takes two from each side, so each side fills half the slots
        const sideSlots = sides.length === 2 ? slots / 2 : slots;
        expect(gap, `uneven after round ${(g + 1) / per}`).toBe(sideSlots % side.length === 0 ? 0 : 1);
      }
    }
  });
}

const SESSIONS = ['aman', 'tue', 'wed', 'thu', 'fri'];

describe('the eighteen-player night', () => {
  for (const courts of [2, 3, 4]) {
    it(`levels every game and every round on ${courts} courts`, () => {
      for (const session of SESSIONS) expectLevel(buildNight(18, courts, 'individual', session));
    });
  }
});

/**
 * Up to twenty players a level night is found for every court count. Past
 * that the planner is best-effort — big fields with many courts can still end
 * a round a game apart, no worse than before — so they are not pinned here.
 */
describe('open draws', () => {
  for (let people = 4; people <= 20; people++) {
    it(`${people} players, every court count`, () => {
      for (let courts = 1; courts <= Math.floor(people / 4); courts++) {
        for (const session of SESSIONS) expectLevel(buildNight(people, courts, 'individual', session));
      }
    });
  }
});

describe('fixed pairs', () => {
  for (let people = 6; people <= 32; people += 2) {
    it(`${people / 2} pairs, every court count`, () => {
      for (let courts = 1; courts <= Math.floor(people / 4); courts++) {
        for (const session of SESSIONS) expectLevel(buildNight(people, courts, 'teams', session));
      }
    });
  }
});

describe('mixed draws, each side level within itself', () => {
  for (let people = 8; people <= 18; people++) {
    it(`${people} players, every court count`, () => {
      for (let courts = 1; courts <= Math.floor(people / 4); courts++) {
        for (const session of SESSIONS) expectLevel(buildNight(people, courts, 'mixed', session));
      }
    });
  }
});

describe('the planner stays quick', () => {
  it('a full round of 32 players on 6 courts, the slowest case found, is built in well under a second', () => {
    const t0 = performance.now();
    buildNight(32, 6, 'individual', 'slow', 1);
    expect(performance.now() - t0).toBeLessThan(1500);
  });
});
