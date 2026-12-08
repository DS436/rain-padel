import { describe, expect, it } from 'vitest';
import {
  blockingReason,
  createReducer,
  initialState,
  isLastRound,
  type Action,
  type CreateInput,
  type State,
} from '@/lib/tournamentReducer';
import {
  activeRoster,
  activeTeams,
  generationProblem,
  mixedIndexGroups,
} from '@/lib/rounds';
import { computeStandings, computeTeamStandings } from '@/lib/standings';
import { UNIT_LIMITS } from '@/lib/limits';
import { mulberry32 } from '@/lib/rng';
import { generateMexicanoRound } from '@/lib/scheduler';
import { emptyHistory } from '@/lib/history';
import { counterIds } from '../fixtures';
import type { Format, Id, PlayMode, Round, Tournament } from '@/lib/types';

/**
 * Edge-case and property tests for the scheduling engine, driven through the
 * reducer the screens use, so the id <-> index translation in lib/rounds.ts is
 * exercised as well as the integer scheduler.
 *
 * Tests marked `it.fails` encode CONFIRMED bugs: they assert the behaviour the
 * code (or its own comments) promises, and currently fail. When a bug is fixed
 * the `it.fails` flips to a failure, which is the cue to turn it into `it`.
 */

/* ------------------------------------------------------------------ *
 * Harness
 * ------------------------------------------------------------------ */

interface Cfg {
  format: Format;
  mode: PlayMode;
  /** players (individual) or pairs (teams) */
  units: number;
  courts: number;
  /** mixed draw: how many of `units` go in the second half (group 1) */
  groupB?: number;
  plannedRounds?: number;
  drawRounds?: number;
  /** id prefix; changes every seed, including the tournament id */
  idPrefix?: string;
}

const label = (c: Cfg) =>
  `${c.format}/${c.mode}${c.groupB !== undefined ? `/mixed(${c.units - c.groupB}+${c.groupB})` : ''} units=${c.units} courts=${c.courts}${c.drawRounds ? ` draw=${c.drawRounds}` : ''} ids=${c.idPrefix ?? 'e'}`;

function createInput(c: Cfg): CreateInput {
  const mixed = c.groupB !== undefined;
  return {
    name: 'edge',
    format: c.format,
    mode: c.mode,
    mixed: mixed ? { names: ['Left', 'Right'] } : null,
    scoring: { mode: 'points', target: 16 },
    courts: c.courts,
    plannedRounds: c.plannedRounds ?? 8,
    drawRounds: c.drawRounds,
    playerNames: [],
    playerEntries:
      c.mode === 'individual'
        ? Array.from({ length: c.units }, (_, i) => ({
            name: `P${i}`,
            ...(mixed ? { group: (i < c.groupB! ? 1 : 0) as 0 | 1 } : {}),
          }))
        : undefined,
    teams:
      c.mode === 'teams'
        ? Array.from({ length: c.units }, (_, i) => ({
            players: [{ name: `A${i}` }, { name: `B${i}` }] as [{ name: string }, { name: string }],
          }))
        : undefined,
  };
}

function open(c: Cfg) {
  const reducer = createReducer({ newId: counterIds(c.idPrefix ?? 'e'), now: () => 1_700_000_000_000 });
  let state: State = reducer(initialState, { type: 'CREATE', input: createInput(c) });
  return {
    reducer,
    get state() {
      return state;
    },
    set state(s: State) {
      state = s;
    },
    get t(): Tournament {
      return state.tournament!;
    },
    run(...actions: Action[]) {
      state = actions.reduce(reducer, state);
      return state.tournament!;
    },
  };
}

/** Score every match of the current game; `score` gets the court index. */
function scoreCurrent(
  h: ReturnType<typeof open>,
  score: (court: number) => [number, number] = () => [10, 6],
): Tournament {
  const i = h.t.currentRound;
  for (const m of h.t.rounds[i]!.matches) {
    const [a, b] = score(m.courtIndex);
    h.run({ type: 'SET_SCORE', roundIndex: i, matchId: m.id, scoreA: a, scoreB: b });
  }
  return h.t;
}

function playGame(h: ReturnType<typeof open>, score?: (court: number) => [number, number]): Tournament {
  scoreCurrent(h, score);
  return h.run({ type: 'ADVANCE_ROUND' });
}

/** How many courts a correct round must use for this roster. */
function expectedCourts(t: Tournament): number {
  const ids = activeRoster(t);
  if (t.format === 'winnerstays') return ids.length >= 4 ? 1 : 0;
  if (t.mode === 'teams') return Math.min(Math.floor(activeTeams(t).length / 2), t.courts);
  if (t.mixed) {
    const [a, b] = mixedIndexGroups(t, ids);
    return Math.min(Math.floor(a.length / 2), Math.floor(b.length / 2), t.courts);
  }
  return Math.min(Math.floor(ids.length / 4), t.courts);
}

/** Every structural invariant a freshly drawn round must satisfy. */
function roundProblems(t: Tournament, r: Round): string[] {
  const out: string[] = [];
  const active = new Set(activeRoster(t));
  const seen = new Map<Id, number>();
  const all = [...r.matches.flatMap((m) => [...m.teamA, ...m.teamB]), ...r.resting];
  for (const id of all) seen.set(id, (seen.get(id) ?? 0) + 1);
  for (const [id, n] of seen) {
    if (n > 1) out.push(`${id} scheduled ${n} times`);
    if (!active.has(id)) out.push(`${id} is not active but is scheduled`);
  }
  for (const id of active) if (!seen.has(id)) out.push(`active ${id} is neither on court nor resting`);

  const courts = r.matches.map((m) => m.courtIndex);
  if (new Set(courts).size !== courts.length) out.push(`duplicate court index ${courts}`);
  for (const c of courts) if (c < 0 || c >= t.courts) out.push(`court index ${c} outside 0..${t.courts - 1}`);
  if (r.matches.length !== expectedCourts(t)) {
    out.push(`${r.matches.length} courts used, expected ${expectedCourts(t)}`);
  }

  if (t.mode === 'teams') {
    const pairs = new Set(activeTeams(t).map((tm) => [...tm.players].sort().join('+')));
    for (const m of r.matches) {
      for (const side of [m.teamA, m.teamB]) {
        if (!pairs.has([...side].sort().join('+'))) out.push(`side ${side} is not a fixed pair`);
      }
    }
    // a resting team rests whole
    const resting = new Set(r.resting);
    for (const tm of activeTeams(t)) {
      if (resting.has(tm.players[0]) !== resting.has(tm.players[1])) out.push(`team ${tm.id} split by the bench`);
    }
  }
  if (t.mixed) {
    const group = new Map(t.players.map((p) => [p.id, p.group === 1 ? 1 : 0] as const));
    for (const m of r.matches) {
      for (const side of [m.teamA, m.teamB]) {
        if (group.get(side[0]) === group.get(side[1])) out.push(`mixed side ${side} is one half`);
      }
    }
  }
  return out;
}

const sorted = (xs: readonly Id[]) => [...xs].sort();

/* ------------------------------------------------------------------ *
 * Fuzz: random roster churn + random scores, invariants after every step
 * ------------------------------------------------------------------ */

type Churn = 'none' | 'roster';

function fuzz(c: Cfg, seed: number, steps: number, churn: Churn): void {
  const rnd = mulberry32(seed);
  const h = open(c);
  const where = () => `${label(c)} seed=${seed} game=${h.t.currentRound}`;
  // rounds from here on were drawn for the CURRENT roster
  let validFrom = 0;
  let added = 0;
  const maxUnits = UNIT_LIMITS[c.format][c.mode].max;

  const verify = () => {
    const t = h.t;
    for (let i = validFrom; i < t.rounds.length; i++) {
      const p = roundProblems(t, t.rounds[i]!);
      if (p.length) throw new Error(`${where()} round ${i}: ${p.join('; ')}`);
    }
  };

  if (h.t.rounds.length === 0) throw new Error(`${where()}: no opening round`);
  verify();

  for (let step = 0; step < steps; step++) {
    const t = h.t;
    if (t.status === 'finished') break;

    if (churn === 'roster' && rnd() < 0.35) {
      const cur = t.rounds[t.currentRound];
      const started = cur?.matches.some((m) => m.scoreA !== null || m.scoreB !== null) ?? false;
      let action: Action | null = null;
      const roll = rnd();
      if (t.mode === 'teams') {
        const teams = t.teams;
        if (roll < 0.45) {
          const on = teams.filter((tm) => tm.active);
          action = { type: 'SET_TEAM_ACTIVE', teamId: on[Math.floor(rnd() * on.length)]!.id, active: false };
        } else if (roll < 0.7) {
          const off = teams.filter((tm) => !tm.active);
          if (off.length) action = { type: 'SET_TEAM_ACTIVE', teamId: off[Math.floor(rnd() * off.length)]!.id, active: true };
        } else if (activeTeams(t).length < maxUnits) {
          action = { type: 'ADD_TEAM', names: [`NA${added}`, `NB${added}`] };
          added++;
        }
      } else {
        if (roll < 0.4) {
          const on = t.players.filter((p) => p.active);
          action = { type: 'SET_PLAYER_ACTIVE', playerId: on[Math.floor(rnd() * on.length)]!.id, active: false };
        } else if (roll < 0.65) {
          const off = t.players.filter((p) => !p.active);
          if (off.length) action = { type: 'SET_PLAYER_ACTIVE', playerId: off[Math.floor(rnd() * off.length)]!.id, active: true };
        } else if (roll < 0.9 || !t.mixed) {
          if (activeRoster(t).length < maxUnits) {
            action = { type: 'ADD_PLAYER', name: `N${added}`, group: rnd() < 0.5 ? 0 : 1 };
            added++;
          }
        } else {
          const p = t.players[Math.floor(rnd() * t.players.length)]!;
          action = { type: 'SET_PLAYER_GROUP', playerId: p.id, group: p.group === 1 ? 0 : 1 };
        }
      }
      if (action) {
        const before = h.state;
        h.run(action);
        if (h.state !== before && h.t.players !== before.tournament!.players) {
          validFrom = t.currentRound + (started ? 1 : 0);
        }
        verify();
      }
    }

    // score the game on court; ~15% draws, otherwise either side wins
    scoreCurrent(h, () => {
      const r = rnd();
      if (r < 0.15) return [8, 8];
      const a = 2 + Math.floor(rnd() * 13);
      return [a, 16 - a];
    });
    const scored = h.t;
    const reason = blockingReason(scored);
    const was = scored.currentRound;
    h.run({ type: 'ADVANCE_ROUND' });

    if (reason === null) {
      // The button is lit, so it must do something: step on or finish.
      const moved = h.t.currentRound === was + 1 || (isLastRound(scored) && h.t.status === 'finished');
      if (!moved) throw new Error(`${where()}: Next is enabled (no blockingReason) but ADVANCE did nothing`);
    } else {
      // Every court is scored, so the only legitimate reason is an unbuildable roster.
      if (generationProblem(scored) === null) {
        throw new Error(`${where()}: blocked with "${reason}" though all scores are in and a round can be drawn`);
      }
      break;
    }
    verify();
  }
}

/** Field sizes worth fuzzing: every size near the floor, a sample above it, and the ceiling. */
function sizes(min: number, max: number, cap = max): number[] {
  const out = new Set<number>();
  for (let n = min; n <= Math.min(min + 6, cap); n++) out.add(n);
  for (const n of [12, 15, 16, 17, 23, 24, 31, 32]) if (n >= min && n <= cap) out.add(n);
  out.add(Math.min(max, cap));
  return [...out].sort((a, b) => a - b);
}

const COURTS = [1, 2, 3, 4, 8];

describe('fuzz: every format x mode x size x courts keeps rounds well-formed', () => {
  const combos: Cfg[] = [];
  for (const units of sizes(4, 32)) for (const courts of COURTS) combos.push({ format: 'americano', mode: 'individual', units, courts });
  for (const units of sizes(3, 32)) for (const courts of COURTS) combos.push({ format: 'americano', mode: 'teams', units, courts });
  // Mexicano is capped at 48 here: above ~50 units the opening draw takes
  // seconds to minutes (see the performance bug below), which would swamp this suite.
  for (const units of sizes(4, 64, 48)) for (const courts of COURTS) combos.push({ format: 'mexicano', mode: 'individual', units, courts, drawRounds: units % 3 === 0 ? 2 : 1 });
  for (const units of sizes(3, 64, 48)) for (const courts of COURTS) combos.push({ format: 'mexicano', mode: 'teams', units, courts });
  for (const units of sizes(8, 32)) for (const courts of COURTS) combos.push({ format: 'kingofcourt', mode: 'individual', units, courts });
  for (const units of sizes(4, 16)) combos.push({ format: 'winnerstays', mode: 'individual', units, courts: 1 });

  it.each(combos.map((c) => [label(c), c] as const))('%s (static roster)', (_l, c) => {
    fuzz({ ...c, plannedRounds: 6 }, 1, 6, 'none');
  });

  it.each(combos.filter((c) => c.units <= 24).map((c) => [label(c), c] as const))(
    '%s (roster churn, 3 seeds)',
    (_l, c) => {
      for (const seed of [11, 22, 33]) fuzz({ ...c, plannedRounds: 9, idPrefix: `s${seed}` }, seed, 9, 'roster');
    },
  );

  // Mixed draws, including badly unbalanced halves.
  const mixed: Cfg[] = [];
  for (const format of ['americano', 'mexicano'] as const) {
    for (const [a, b] of [[2, 2], [3, 3], [4, 4], [5, 3], [6, 2], [2, 6], [7, 2], [8, 8], [10, 6], [3, 13], [16, 16]] as const) {
      for (const courts of [1, 2, 3, 8]) mixed.push({ format, mode: 'individual', units: a + b, groupB: b, courts });
    }
  }
  it.each(mixed.map((c) => [label(c), c] as const))('%s', (_l, c) => {
    fuzz({ ...c, plannedRounds: 8 }, 5, 8, 'none');
    for (const seed of [7, 8]) fuzz({ ...c, plannedRounds: 8, idPrefix: `m${seed}` }, seed, 8, 'roster');
  });
});

/* ------------------------------------------------------------------ *
 * Determinism
 * ------------------------------------------------------------------ */

describe('determinism', () => {
  const cases: Cfg[] = [
    { format: 'americano', mode: 'individual', units: 11, courts: 2 },
    { format: 'americano', mode: 'teams', units: 9, courts: 3 },
    { format: 'americano', mode: 'individual', units: 10, courts: 2, groupB: 4 },
    { format: 'mexicano', mode: 'individual', units: 13, courts: 3, drawRounds: 2 },
    { format: 'mexicano', mode: 'teams', units: 7, courts: 2 },
    { format: 'mexicano', mode: 'individual', units: 12, courts: 2, groupB: 6 },
    { format: 'kingofcourt', mode: 'individual', units: 14, courts: 3 },
    { format: 'winnerstays', mode: 'individual', units: 7, courts: 1 },
  ];
  it.each(cases.map((c) => [label(c), c] as const))('%s: same seed and scores -> same night', (_l, c) => {
    const night = () => {
      const h = open({ ...c, plannedRounds: 7 });
      for (let g = 0; g < 6; g++) playGame(h, (court) => [court % 2 ? 5 : 11, court % 2 ? 11 : 5]);
      return h.t.rounds.map((r) => ({ m: r.matches.map((m) => [m.courtIndex, m.teamA, m.teamB]), r: r.resting }));
    };
    expect(night()).toEqual(night());
  });

  it('a different session id draws a different Americano night', () => {
    const a = open({ format: 'americano', mode: 'individual', units: 9, courts: 2, idPrefix: 'x' }).t;
    const b = open({ format: 'americano', mode: 'individual', units: 9, courts: 2, idPrefix: 'y' }).t;
    // ids differ by prefix, so compare the shape by entry position
    const shape = (t: Tournament) => {
      const pos = new Map(t.players.map((p, i) => [p.id, i] as const));
      return t.rounds.map((r) => r.matches.map((m) => [...m.teamA, ...m.teamB].map((id) => pos.get(id))));
    };
    expect(shape(a)).not.toEqual(shape(b));
  });
});

/* ------------------------------------------------------------------ *
 * Americano: everyone partners everyone once per cycle
 * ------------------------------------------------------------------ */

describe('americano: one cycle is a complete partner round robin where courts allow', () => {
  // A cycle is M-1 games (M = n rounded up to even). It only promises every
  // partnership when no team is ever benched: courts >= floor(n/4) AND an even
  // number of teams per row (n = 0 or 1 mod 4). With 6 players a row is three
  // teams and one of them always sits, so the promise cannot be kept there.
  const ns = [4, 5, 8, 9, 12, 13, 16, 17, 20, 21, 24, 25, 28, 29, 32];
  it.each(ns)('%i players', (n) => {
    for (const prefix of ['c1', 'c2']) {
      const M = n % 2 === 0 ? n : n + 1;
      const h = open({ format: 'americano', mode: 'individual', units: n, courts: Math.floor(n / 4), plannedRounds: M - 1, idPrefix: prefix });
      const partnered = new Map<string, number>();
      for (const r of h.t.rounds) {
        for (const m of r.matches) {
          for (const side of [m.teamA, m.teamB]) {
            const k = sorted(side).join('+');
            partnered.set(k, (partnered.get(k) ?? 0) + 1);
          }
        }
      }
      expect(partnered.size, `${n} players: distinct partnerships`).toBe((n * (n - 1)) / 2);
      expect(Math.max(...partnered.values())).toBe(1);
    }
  });

  it('teams americano: every pair meets every pair once in a cycle when courts allow', () => {
    for (const n of [3, 4, 5, 6, 7, 9, 12, 15, 16, 31, 32]) {
      const games = n % 2 === 0 ? n - 1 : n;
      const h = open({ format: 'americano', mode: 'teams', units: n, courts: Math.floor(n / 2), plannedRounds: games });
      const teamOf = new Map(h.t.teams.flatMap((tm) => tm.players.map((p) => [p, tm.id] as const)));
      const met = new Map<string, number>();
      for (const r of h.t.rounds) {
        for (const m of r.matches) {
          const k = [teamOf.get(m.teamA[0])!, teamOf.get(m.teamB[0])!].sort().join('v');
          met.set(k, (met.get(k) ?? 0) + 1);
        }
      }
      expect(met.size, `${n} teams`).toBe((n * (n - 1)) / 2);
      expect(Math.max(...met.values())).toBe(1);
    }
  });

  it('mixed americano: every cross-half pairing once in a cycle when courts allow', () => {
    for (const [a, b] of [[4, 4], [6, 2], [2, 5], [6, 4], [8, 8]] as const) {
      const m = Math.max(a, b);
      const courts = Math.floor(Math.min(a, b) / 2);
      const h = open({ format: 'americano', mode: 'individual', units: a + b, groupB: b, courts, plannedRounds: m });
      const seen = new Map<string, number>();
      for (const r of h.t.rounds) for (const mt of r.matches) for (const s of [mt.teamA, mt.teamB]) {
        const k = sorted(s).join('+');
        seen.set(k, (seen.get(k) ?? 0) + 1);
      }
      expect(seen.size, `${a}/${b}`).toBe(a * b);
      expect(Math.max(...seen.values())).toBe(1);
    }
  });
});

/* ------------------------------------------------------------------ *
 * Mexicano: random opener, then 1&4 v 2&3 by the table
 * ------------------------------------------------------------------ */

describe('mexicano: ranked rounds group by the live table', () => {
  it.each([
    [8, 2],
    [9, 2],
    [13, 3],
    [16, 4],
    [17, 2],
    [24, 6],
  ])('%i players / %i courts: each court is four consecutive ranks, split 1+4 v 2+3', (n, courts) => {
    const h = open({ format: 'mexicano', mode: 'individual', units: n, courts, plannedRounds: 8 });
    const rnd = mulberry32(n * 100 + courts);
    for (let g = 0; g < 6; g++) {
      scoreCurrent(h, () => {
        const a = Math.floor(rnd() * 17);
        return [a, 16 - a];
      });
      const before = h.t;
      h.run({ type: 'ADVANCE_ROUND' });
      const r = h.t.rounds[h.t.currentRound]!;
      const resting = new Set(r.resting);
      const ranked = computeStandings(before)
        .filter((row) => row.active && !resting.has(row.playerId))
        .map((row) => row.playerId);
      for (const m of r.matches) {
        const q = ranked.slice(m.courtIndex * 4, m.courtIndex * 4 + 4);
        expect(sorted(m.teamA)).toEqual(sorted([q[0]!, q[3]!]));
        expect(sorted(m.teamB)).toEqual(sorted([q[1]!, q[2]!]));
      }
    }
  });

  it('teams: court c is the pairs ranked 2c+1 and 2c+2', () => {
    const h = open({ format: 'mexicano', mode: 'teams', units: 9, courts: 3, plannedRounds: 8 });
    const rnd = mulberry32(9);
    for (let g = 0; g < 6; g++) {
      scoreCurrent(h, () => {
        const a = Math.floor(rnd() * 17);
        return [a, 16 - a];
      });
      const before = h.t;
      h.run({ type: 'ADVANCE_ROUND' });
      const r = h.t.rounds[h.t.currentRound]!;
      const resting = new Set(r.resting);
      const teamOfPair = new Map(before.teams.map((tm) => [sorted(tm.players).join('+'), tm.id] as const));
      const ranked = computeTeamStandings(before)
        .filter((row) => row.active && !resting.has(row.players[0]))
        .map((row) => row.teamId);
      for (const m of r.matches) {
        const got = [teamOfPair.get(sorted(m.teamA).join('+')), teamOfPair.get(sorted(m.teamB).join('+'))];
        expect(got).toEqual(ranked.slice(m.courtIndex * 2, m.courtIndex * 2 + 2));
      }
    }
  });

  it('round 1 is a draw: different sessions put different people together', () => {
    const shapes = new Set<string>();
    for (let k = 0; k < 8; k++) {
      const t = open({ format: 'mexicano', mode: 'individual', units: 8, courts: 2, idPrefix: `d${k}` }).t;
      const pos = new Map(t.players.map((p, i) => [p.id, i] as const));
      shapes.add(
        t.rounds[0]!.matches
          .flatMap((m) => [m.teamA, m.teamB].map((s) => s.map((id) => pos.get(id)).sort().join('+')))
          .sort()
          .join(' '),
      );
    }
    expect(shapes.size).toBeGreaterThan(1);
  });
});

/* ------------------------------------------------------------------ *
 * Ladders: newcomers merged into the queue, leavers removed
 * ------------------------------------------------------------------ */

describe('ladders absorb roster changes', () => {
  it.each(['kingofcourt', 'winnerstays'] as const)('%s: a late arrival gets on court within a few games', (format) => {
    const h = open({ format, mode: 'individual', units: format === 'winnerstays' ? 6 : 10, courts: 2, plannedRounds: 20 });
    playGame(h);
    // arrives while game 2 is already being played
    scoreCurrent(h);
    const t = h.run({ type: 'ADD_PLAYER', name: 'Late' });
    const late = t.players.find((p) => p.name === 'Late')!.id;
    let played = false;
    for (let g = 0; g < 6 && !played; g++) {
      h.run({ type: 'ADVANCE_ROUND' });
      const r = h.t.rounds[h.t.currentRound]!;
      expect(roundProblems(h.t, r)).toEqual([]);
      played = r.matches.some((m) => [...m.teamA, ...m.teamB].includes(late));
      scoreCurrent(h);
    }
    expect(played).toBe(true);
  });

  it.each(['kingofcourt', 'winnerstays'] as const)('%s: someone leaving mid-game is gone from every later game', (format) => {
    const h = open({ format, mode: 'individual', units: 9, courts: 2, plannedRounds: 12 });
    playGame(h);
    scoreCurrent(h);
    const leaver = h.t.rounds[h.t.currentRound]!.matches[0]!.teamA[0];
    h.run({ type: 'SET_PLAYER_ACTIVE', playerId: leaver, active: false });
    for (let g = 0; g < 5; g++) {
      h.run({ type: 'ADVANCE_ROUND' });
      const r = h.t.rounds[h.t.currentRound]!;
      expect(roundProblems(h.t, r)).toEqual([]);
      scoreCurrent(h);
    }
  });

  it('king of the court: dropping from 12 to below the 8-player floor still draws a valid single court', () => {
    const h = open({ format: 'kingofcourt', mode: 'individual', units: 12, courts: 3, plannedRounds: 12 });
    playGame(h);
    for (const p of h.t.players.slice(0, 7)) h.run({ type: 'SET_PLAYER_ACTIVE', playerId: p.id, active: false });
    expect(activeRoster(h.t)).toHaveLength(5);
    for (let g = 0; g < 4; g++) {
      const r = h.t.rounds[h.t.currentRound]!;
      expect(roundProblems(h.t, r)).toEqual([]);
      playGame(h);
    }
  });
});

/* ------------------------------------------------------------------ *
 * Unplayable rosters explain themselves
 * ------------------------------------------------------------------ */

describe('an unplayable roster explains itself', () => {
  it('the reducer refuses every drop that would take a roster below a court', () => {
    for (const format of ['americano', 'mexicano', 'kingofcourt', 'winnerstays'] as const) {
      const h = open({ format, mode: 'individual', units: 5, courts: 1 });
      h.run({ type: 'SET_PLAYER_ACTIVE', playerId: h.t.players[0]!.id, active: false });
      const t = h.run({ type: 'SET_PLAYER_ACTIVE', playerId: h.t.players[1]!.id, active: false });
      expect(activeRoster(t), format).toHaveLength(4);
    }
    const teams = open({ format: 'mexicano', mode: 'teams', units: 3, courts: 1 });
    teams.run({ type: 'SET_TEAM_ACTIVE', teamId: teams.t.teams[0]!.id, active: false });
    teams.run({ type: 'SET_TEAM_ACTIVE', teamId: teams.t.teams[1]!.id, active: false });
    expect(activeTeams(teams.t)).toHaveLength(2);
  });

  it.each(['mexicano', 'kingofcourt', 'winnerstays'] as const)(
    '%s restored below four players: blockingReason names the problem and Next does nothing',
    (format) => {
      const h = open({ format, mode: 'individual', units: 8, courts: 2 });
      scoreCurrent(h);
      // a row from before the guards existed: five people have gone home
      const t = h.t;
      h.run({
        type: 'HYDRATE',
        tournament: { ...t, players: t.players.map((p, i) => ({ ...p, active: i < 3 })) },
      });
      const reason = blockingReason(h.t);
      expect(reason).toMatch(/court needs four/);
      const before = h.state;
      h.run({ type: 'ADVANCE_ROUND' });
      expect(h.state).toBe(before);
    },
  );
});

/* ------------------------------------------------------------------ *
 * Performance at the field ceilings
 * ------------------------------------------------------------------ */

describe('performance at the limits', () => {
  const time = (f: () => void) => {
    const t0 = performance.now();
    f();
    return performance.now() - t0;
  };

  it.each([1, 2, 4, 8])('americano 32 players / %i courts: a whole round under 2s', (courts) => {
    expect(time(() => open({ format: 'americano', mode: 'individual', units: 32, courts, plannedRounds: 32 }))).toBeLessThan(2000);
  });

  it.each([1, 4, 8])('americano 32 teams / %i courts: a whole round under 2s', (courts) => {
    expect(time(() => open({ format: 'americano', mode: 'teams', units: 32, courts, plannedRounds: 31 }))).toBeLessThan(2000);
  });

  it.each([1, 3, 8])('king of the court 32 players / %i courts: 10 games under 2s', (courts) => {
    expect(
      time(() => {
        const h = open({ format: 'kingofcourt', mode: 'individual', units: 32, courts, plannedRounds: 12 });
        for (let g = 0; g < 10; g++) playGame(h);
      }),
    ).toBeLessThan(2000);
  });

  it('winner stays 16 players: 20 games under 1s', () => {
    expect(
      time(() => {
        const h = open({ format: 'winnerstays', mode: 'individual', units: 16, courts: 1, plannedRounds: 22 });
        for (let g = 0; g < 20; g++) playGame(h);
      }),
    ).toBeLessThan(1000);
  });

  it('mexicano 48 players / 12 courts: 6 rounds under 2s', () => {
    expect(
      time(() => {
        const h = open({ format: 'mexicano', mode: 'individual', units: 48, courts: 12, plannedRounds: 8 });
        for (let g = 0; g < 6; g++) playGame(h);
      }),
    ).toBeLessThan(2000);
  });
});

/* ------------------------------------------------------------------ *
 * CONFIRMED BUGS — each `it.fails` asserts the promised behaviour.
 * ------------------------------------------------------------------ */

describe('BUG 1: Mexicano opening draw is exponential in the field size (lib/scheduler.ts assignCourts / buildTeamSchedule)', () => {
  /**
   * `assignCourts` (scheduler.ts:695) and `buildTeamSchedule` (scheduler.ts:1095)
   * materialise `combinations(pool.length, surplus)` BEFORE checking the
   * 5000-candidate cap, and `combinations` (scheduler.ts:535) recurses without
   * pruning, so it walks every subset of size <= surplus. The opening draw of a
   * Mexicano runs every player through `buildAmericanoSchedule`, so the cost
   * doubles with every two players: 50p ~0.1s, 56p ~1.2s, 60p ~4.5s,
   * 64p / 1-4 courts ~15-20s, and 64p / 8 courts runs out of heap (C(32,16) =
   * 601M arrays). Limits allow Mexicano up to 64 players and 64 pairs.
   */
  it.fails('56 players / 1 court: the opening draw is under half a second', () => {
    const t0 = performance.now();
    generateMexicanoRound(Array.from({ length: 56 }, (_, i) => i), 1, emptyHistory(), 0, () => 0.5);
    expect(performance.now() - t0).toBeLessThan(500);
  });

  // Not run: takes ~18s (1-4 courts) or crashes the process with a heap OOM (8 courts).
  it.skip('64 players (the Mexicano ceiling) / 8 courts: creating the session completes', () => {
    open({ format: 'mexicano', mode: 'individual', units: 64, courts: 8 });
  });
});

describe('BUG 2: Mexicano warm-up rounds use rest history in the wrong index space (lib/scheduler.ts:984, :1172)', () => {
  /**
   * In a drawn round `generateMexicanoRound` builds the circle over POSITIONS in
   * `draw` (a shuffle of the ranking) but seeds it with `history`, which is
   * keyed by PLAYER index. The matches are mapped back through `draw`, the rest
   * counts are not, so from the second warm-up round on the bench is chosen
   * from the wrong people's rest counts. `generateMexicanoTeamRound` does the
   * same with team indices. Only visible with drawRounds >= 2 on a
   * court-limited field — exactly the "warm-up" setting.
   */
  const doubleRests = (mode: PlayMode, units: number, courts: number) => {
    let sessions = 0;
    for (let k = 0; k < 30; k++) {
      const h = open({ format: 'mexicano', mode, units, courts, drawRounds: 3, idPrefix: `w${k}` });
      playGame(h);
      const r0 = new Set(h.t.rounds[0]!.resting);
      if (h.t.rounds[1]!.resting.some((id) => r0.has(id))) sessions++;
    }
    return sessions;
  };

  it('control: with the history translated into draw positions, nobody sits out both warm-up rounds', async () => {
    const { buildAmericanoSchedule } = await import('@/lib/scheduler');
    const { applyRound, pairKey } = await import('@/lib/history');
    const { seededRng, shuffled } = await import('@/lib/rng');
    for (let k = 0; k < 30; k++) {
      const draw = shuffled([0, 1, 2, 3, 4, 5], seededRng(`sess${k}`, 'draw'));
      const pos = new Map(draw.map((p, i) => [p, i] as const));
      // round 0 exactly as generateMexicanoRound draws it
      const r0 = buildAmericanoSchedule(6, 1, 1).schedule[0]!;
      const h = emptyHistory<number>();
      applyRound(
        h,
        r0.matches.map((m) => ({ teamA: m.teamA.map((i) => draw[i]!) as [number, number], teamB: m.teamB.map((i) => draw[i]!) as [number, number] })),
        r0.resting.map((i) => draw[i]!),
      );
      // the same history, re-keyed into draw positions
      const inPos = emptyHistory<number>();
      for (const [p, n] of h.rested) inPos.rested.set(pos.get(p)!, n);
      for (const [p, n] of h.played) inPos.played.set(pos.get(p)!, n);
      for (const [key, n] of h.partnered) {
        const [a, b] = key.split('|').map(Number);
        inPos.partnered.set(pairKey(pos.get(a!)!, pos.get(b!)!), n);
      }
      const r1 = buildAmericanoSchedule(6, 1, 1, { seed: inPos, rotationOffset: 1 }).schedule[0]!;
      const sat0 = new Set(r0.resting);
      expect(r1.resting.filter((i) => sat0.has(i))).toEqual([]);
    }
  });

  it.fails('individual, 6 players / 1 court / 3 warm-up rounds: nobody sits out both of the first two rounds', () => {
    // measured: 18 of 30 sessions bench somebody twice running
    expect(doubleRests('individual', 6, 1)).toBe(0);
  });

  it.fails('teams, 6 pairs / 2 courts / 3 warm-up rounds: no pair sits out both of the first two rounds', () => {
    // measured: 22 of 30 sessions
    expect(doubleRests('teams', 6, 2)).toBe(0);
  });

  it('with the published single drawn round the table takes over and the problem disappears', () => {
    let sessions = 0;
    for (let k = 0; k < 30; k++) {
      const h = open({ format: 'mexicano', mode: 'individual', units: 6, courts: 1, drawRounds: 1, idPrefix: `w${k}` });
      playGame(h);
      const r0 = new Set(h.t.rounds[0]!.resting);
      if (h.t.rounds[1]!.resting.some((id) => r0.has(id))) sessions++;
    }
    expect(sessions).toBe(0);
  });
});

describe('BUG 3: a late arrival (individual mode) sits out their first game (lib/rounds.ts:65 projectHistory)', () => {
  /**
   * `projectHistory` gives a newcomer no `rested` entry, and its comment says
   * that "reads as never rested — correct, since they have played fewer rounds
   * and should be the last one benched". Both benches do the opposite: the
   * Americano drop minimises the sum of squared rest counts and Mexicano sorts
   * least-rested first, so rested = 0 makes the newcomer the FIRST one benched.
   * Teams mode (`projectTeamHistory`) counts every earlier game as a rest for a
   * new pair, so pairs do not have this problem — only individuals.
   */
  it.fails.each(['americano', 'mexicano'] as const)('%s, 5 players / 1 court: the sixth player, added after five games, plays game six', (format) => {
    const h = open({ format, mode: 'individual', units: 5, courts: 1, plannedRounds: 12 });
    for (let g = 0; g < 5; g++) playGame(h);
    // everyone already here has sat out exactly once
    const rests = new Map<Id, number>();
    for (const r of h.t.rounds.slice(0, 5)) for (const id of r.resting) rests.set(id, (rests.get(id) ?? 0) + 1);
    expect([...rests.values()]).toEqual([1, 1, 1, 1, 1]);

    const t = h.run({ type: 'ADD_PLAYER', name: 'Late' });
    const late = t.players.find((p) => p.name === 'Late')!.id;
    // two of the six sit each game; the one person with zero games should not be one of them
    expect(t.rounds[5]!.resting).toHaveLength(2);
    expect(t.rounds[5]!.resting, `${format}: the late arrival is benched in their first game`).not.toContain(late);
  });
});

describe('FIXED (was BUG 4): teams Americano levels sit-outs when fixtures are dropped', () => {
  /**
   * `buildTeamSchedule` takes the plain circle in order for the whole first
   * cycle (pickRow returns the natural row when there is no rng) and drops
   * fixtures greedily with no "sat out last game" tie-break — the individual
   * `assignCourts` has one. With 9 pairs on 3 courts (1 bye + 1 dropped fixture
   * per game) one pair rests 4 of the 9 games and another 1, beyond the
   * "within two" the existing teams test documents. With 13 pairs on 5 courts
   * a pair sits out four games in a row while only 3 of 13 rest each game.
   *
   * Fixed by the sit-out planner (`planLevel` in lib/scheduler.ts): both
   * nights now come out exactly level.
   */
  const pairRests = (t: Tournament) => {
    const counts = new Map<Id, number>(t.teams.map((tm) => [tm.players[0], 0]));
    const streak = new Map<Id, number>(t.teams.map((tm) => [tm.players[0], 0]));
    let longest = 0;
    for (const r of t.rounds) {
      const resting = new Set(r.resting);
      for (const id of counts.keys()) {
        if (resting.has(id)) {
          counts.set(id, counts.get(id)! + 1);
          streak.set(id, streak.get(id)! + 1);
          longest = Math.max(longest, streak.get(id)!);
        } else streak.set(id, 0);
      }
    }
    const v = [...counts.values()];
    return { spread: Math.max(...v) - Math.min(...v), longest };
  };

  it('9 pairs / 3 courts, one round (9 games): every pair sits out the same number of games', () => {
    const t = open({ format: 'americano', mode: 'teams', units: 9, courts: 3, plannedRounds: 9 }).t;
    expect(pairRests(t).spread).toBe(0); // was 3: 4 rests vs 1
  });

  it('13 pairs / 5 courts, one round: nobody sits out three games running when 10 of 13 play', () => {
    const t = open({ format: 'americano', mode: 'teams', units: 13, courts: 5, plannedRounds: 13 }).t;
    const { spread, longest } = pairRests(t);
    expect(longest).toBeLessThanOrEqual(2); // was 4
    expect(spread).toBe(0); // was 4
  });

  it('for comparison: individual Americano at the same bench ratio stays within two', () => {
    // 18 players / 3 courts: 6 of 18 sit each game, like 3 of 9 pairs
    const t = open({ format: 'americano', mode: 'individual', units: 18, courts: 3, plannedRounds: 18 }).t;
    const counts = new Map<Id, number>(t.players.map((p) => [p.id, 0]));
    for (const r of t.rounds) for (const id of r.resting) counts.set(id, counts.get(id)! + 1);
    const v = [...counts.values()];
    expect(Math.max(...v) - Math.min(...v)).toBeLessThanOrEqual(2);
  });
});

describe('BUG 5: Winner Stays loses the queue when someone who was on court leaves (lib/rounds.ts:563-583, scheduler.ts:1362)', () => {
  /**
   * If anyone from the last game has left, `nextWinnerStaysRound` cannot read
   * the result, passes `previous = null`, and `generateWinnerStaysRound` then
   * takes the FIRST FOUR IN ENTRY ORDER — ignoring the queue it was handed.
   * Whoever was at the front of the queue can be passed over by people who
   * have just played.
   */
  it.fails('8 players: the two who have waited longest are on court after a challenger goes home', () => {
    const h = open({ format: 'winnerstays', mode: 'individual', units: 8, courts: 1, plannedRounds: 10 });
    playGame(h, () => [10, 6]); // holders win game 1
    scoreCurrent(h, () => [10, 6]); // and game 2
    const g2 = h.t.rounds[1]!;
    // queue after game 2 is the four who sat it out, front first, then the losers
    const front = g2.resting.slice(0, 2);
    expect(g2.resting).toHaveLength(4);
    // one of the beaten challengers leaves before game 3 is drawn
    h.run({ type: 'SET_PLAYER_ACTIVE', playerId: g2.matches[0]!.teamB[0], active: false });
    h.run({ type: 'ADVANCE_ROUND' });
    const g3 = h.t.rounds[2]!;
    expect(roundProblems(h.t, g3)).toEqual([]);
    const onCourt = new Set([...g3.matches[0]!.teamA, ...g3.matches[0]!.teamB]);
    // the front of the queue has now sat out two games; they must not sit a third
    for (const id of front) expect(onCourt.has(id), `${id} waited two games and is passed over`).toBe(true);
  });
});
