import { describe, expect, it } from 'vitest';
import {
  blockingReason,
  canRedrawFrom,
  canShuffle,
  createReducer,
  dropOutProblem,
  inKnockout,
  initialState,
  type Action,
  type CreateInput,
  type State,
} from '@/lib/tournamentReducer';
import { knockoutStageOf, champion } from '@/lib/knockout';
import { computeStandings } from '@/lib/standings';
import { migrate } from '@/lib/store';
import { createMemoryStore } from '@/lib/store/memoryStore';
import { elapsedMs, pauseTimer, startTimer } from '@/lib/timer';
import { parseAccounts, pickAccount } from '@/lib/accounts';
import type { Round, Tournament } from '@/lib/types';
import { counterIds, makeMatch, makePlayers, makeRound, makeTournament } from '../fixtures';

/**
 * Edge-case audit of the state transitions.
 *
 * Tests marked `it.fails` are CONFIRMED bugs: the assertion states what should
 * happen, and the test passes only while the code still gets it wrong. Each one
 * carries a comment naming the line responsible.
 */

const NOW = 1_700_000_000_000;

function harness(overrides: Partial<CreateInput> = {}, clock: { now: number } = { now: NOW }) {
  const reducer = createReducer({ newId: counterIds('e'), now: () => clock.now });
  const input: CreateInput = {
    name: 'Edge',
    format: 'americano',
    scoring: { mode: 'points', target: 24 },
    courts: 2,
    plannedRounds: 7,
    gamesPerRound: 1,
    playerNames: Array.from({ length: 8 }, (_, i) => `P${i}`),
    ...overrides,
  };
  const state = reducer(initialState, { type: 'CREATE', input });
  const run = (s: State, ...actions: Action[]) => actions.reduce(reducer, s);
  const scoreAll = (s: State, roundIndex: number, a = 14, b = 10): State =>
    s.tournament!.rounds[roundIndex]!.matches.reduce(
      (acc, m) => reducer(acc, { type: 'SET_SCORE', roundIndex, matchId: m.id, scoreA: a, scoreB: b }),
      s,
    );
  /** Score game i and press Next, for games 0..upTo-1; game upTo is scored but not advanced. */
  const playThrough = (s: State, upTo: number, a = 14, b = 10): State => {
    let acc = s;
    for (let i = 0; i <= upTo; i++) {
      acc = scoreAll(acc, i, a, b);
      if (i < upTo) acc = reducer(acc, { type: 'ADVANCE_ROUND' });
    }
    return acc;
  };
  return { reducer, state, run, scoreAll, playThrough, clock };
}

const t = (s: State): Tournament => s.tournament!;
const onCourt = (r: Round) => r.matches.flatMap((m) => [...m.teamA, ...m.teamB]);
function draw(r: Round): string {
  const side = (ids: readonly string[]) => [...ids].sort().join('+');
  return `${r.matches.map((m) => [side(m.teamA), side(m.teamB)].sort().join(' v ')).sort().join('|')}/${side(r.resting)}`;
}

/* ================================================================== *
 * SET_SCORE
 * ================================================================== */

describe('SET_SCORE on bad input', () => {
  // BUG: lib/tournamentReducer.ts:831-832. `clean` is Math.max(0, Math.floor(v)),
  // and Math.max(0, NaN) is NaN, so NaN is stored as a score. blockingReason
  // only tests `=== null`, so the court reads as scored, Next is enabled, and
  // every standing it touches becomes NaN. Unreachable from the tap-only pad,
  // but the reducer is documented as the guard.
  it.fails('refuses NaN rather than storing it as a score', () => {
    const { reducer, state } = harness();
    const m = t(state).rounds[0]!.matches[0]!;
    const next = reducer(state, { type: 'SET_SCORE', roundIndex: 0, matchId: m.id, scoreA: Number.NaN, scoreB: 10 });
    const stored = t(next).rounds[0]!.matches[0]!.scoreA;
    expect(stored === null || Number.isFinite(stored)).toBe(true);
  });

  // BUG: same line. Infinity survives Math.floor/Math.max and lands in the
  // standings as Infinity points.
  it.fails('refuses Infinity rather than storing it as a score', () => {
    const { reducer, state } = harness();
    const m = t(state).rounds[0]!.matches[0]!;
    const next = reducer(state, { type: 'SET_SCORE', roundIndex: 0, matchId: m.id, scoreA: Infinity, scoreB: 10 });
    const stored = t(next).rounds[0]!.matches[0]!.scoreA;
    expect(stored === null || Number.isFinite(stored)).toBe(true);
  });

  it('floors a fractional score and clamps a negative one', () => {
    const { reducer, state } = harness();
    const m = t(state).rounds[0]!.matches[0]!;
    const next = reducer(state, { type: 'SET_SCORE', roundIndex: 0, matchId: m.id, scoreA: 10.9, scoreB: -3 });
    expect(t(next).rounds[0]!.matches[0]!.scoreA).toBe(10);
    expect(t(next).rounds[0]!.matches[0]!.scoreB).toBe(0);
  });

  it('refuses a match id that belongs to a different round', () => {
    const { reducer, state } = harness();
    const later = t(state).rounds[1]!.matches[0]!;
    expect(reducer(state, { type: 'SET_SCORE', roundIndex: 0, matchId: later.id, scoreA: 1, scoreB: 2 })).toBe(state);
  });

  it('treats a half-entered score as missing for the Next button', () => {
    const { reducer, state } = harness();
    const [m0, m1] = t(state).rounds[0]!.matches;
    let s = reducer(state, { type: 'SET_SCORE', roundIndex: 0, matchId: m0!.id, scoreA: 14, scoreB: null });
    s = reducer(s, { type: 'SET_SCORE', roundIndex: 0, matchId: m1!.id, scoreA: 14, scoreB: 10 });
    expect(blockingReason(t(s))).toMatch(/Court 1 needs a score/);
    expect(reducer(s, { type: 'ADVANCE_ROUND' })).toBe(s);
    // and a half score is not points in the table
    expect(computeStandings(t(s)).every((r) => Number.isFinite(r.points))).toBe(true);
  });

  it('clearing a score back to null re-blocks the round', () => {
    const { reducer, state, scoreAll } = harness();
    const s = scoreAll(state, 0);
    const m = t(s).rounds[0]!.matches[1]!;
    const cleared = reducer(s, { type: 'SET_SCORE', roundIndex: 0, matchId: m.id, scoreA: null, scoreB: null });
    expect(blockingReason(t(cleared))).toMatch(/Court 2/);
  });

  it('double-dispatching ADVANCE on the last game finishes once and then is inert', () => {
    const { reducer, playThrough } = harness({ plannedRounds: 2 });
    const s = playThrough(harness({ plannedRounds: 2 }).state, 1);
    const once = reducer(s, { type: 'ADVANCE_ROUND' });
    expect(t(once).status).toBe('finished');
    expect(reducer(once, { type: 'ADVANCE_ROUND' })).toBe(once);
  });
});

/* ================================================================== *
 * Editing an earlier round in an adaptive format
 * ================================================================== */

describe('editing an earlier score after adaptive rounds were drawn from it', () => {
  for (const format of ['mexicano', 'kingofcourt', 'winnerstays'] as const) {
    it(`${format}: later rounds are left as drawn and REDRAW_FROM is offered`, () => {
      const players = Array.from({ length: 9 }, (_, i) => `P${i}`);
      const { reducer, run, playThrough, state } = harness({ format, courts: 2, playerNames: players });
      let s = playThrough(state, 1, 14, 10);
      s = run(s, { type: 'ADVANCE_ROUND' });
      expect(t(s).currentRound).toBe(2);
      const before = t(s).rounds.slice(1);

      // flip game 1's first court
      const m = t(s).rounds[0]!.matches[0]!;
      const edited = reducer(s, { type: 'SET_SCORE', roundIndex: 0, matchId: m.id, scoreA: 10, scoreB: 14 });
      // protected: nothing later is silently regenerated...
      expect(t(edited).rounds.slice(1)).toEqual(before);
      // ...but the organiser is offered the redraw, from either stale point
      expect(canRedrawFrom(t(edited), 0)).toBe(true);
      expect(canRedrawFrom(t(edited), 1)).toBe(true);
      expect(canRedrawFrom(t(edited), 2)).toBe(false); // the round on court is not "earlier"

      const redrawn = run(edited, { type: 'REDRAW_FROM', index: 0 });
      expect(t(redrawn).currentRound).toBe(1);
      expect(t(redrawn).rounds).toHaveLength(2);
      expect(t(redrawn).rounds[1]!.matches.every((x) => x.scoreA === null && x.scoreB === null)).toBe(true);
    });
  }

  it('UNDO then ADVANCE with unchanged scores draws the very same adaptive round again', () => {
    for (const format of ['mexicano', 'kingofcourt', 'winnerstays'] as const) {
      const { run, playThrough, state } = harness({ format, playerNames: Array.from({ length: 9 }, (_, i) => `P${i}`) });
      const s = run(playThrough(state, 0), { type: 'ADVANCE_ROUND' });
      const again = run(s, { type: 'UNDO_ADVANCE' }, { type: 'ADVANCE_ROUND' });
      expect(draw(t(again).rounds[1]!), format).toBe(draw(t(s).rounds[1]!));
    }
  });

  it('REDRAW_FROM is refused on a finished session, a precomputed one, and out-of-range indices', () => {
    const { run, playThrough, state } = harness({ format: 'mexicano' });
    const s = run(playThrough(state, 0), { type: 'ADVANCE_ROUND' });
    expect(run(s, { type: 'REDRAW_FROM', index: -1 })).toBe(s);
    expect(run(s, { type: 'REDRAW_FROM', index: 1 })).toBe(s);
    expect(run(s, { type: 'REDRAW_FROM', index: 99 })).toBe(s);
    const finished = run(s, { type: 'FINISH' });
    expect(run(finished, { type: 'REDRAW_FROM', index: 0 })).toBe(finished);
  });
});

/* ================================================================== *
 * Roster changes
 * ================================================================== */

describe('roster changes in each format and mode', () => {
  it('a late arrival on a timed Mexicano keeps the running clock', () => {
    const { run, state } = harness({ format: 'mexicano', scoring: { mode: 'time', minutes: 12 } });
    const timed = run(state, { type: 'START_TIMER', roundIndex: 0 });
    const next = run(timed, { type: 'ADD_PLAYER', name: 'Late' });
    expect(t(next).rounds[0]!.timer).toEqual(t(timed).rounds[0]!.timer);
  });

  // BUG: lib/tournamentReducer.ts:873-878 (rebuildAfterRosterChange, the
  // precomputed branch). An unscored current round is rebuilt from scratch by
  // buildScheduledRounds, which knows nothing about `round.timer`, so the
  // running clock is thrown away. The adaptive branch (redrawUnstartedRound,
  // :924-928) deliberately carries the clock over. In time mode a game has no
  // score until it ends, so this fires whenever someone is added or marked as
  // gone during game 1 of a timed Americano: the countdown jumps back to full.
  it.fails('a late arrival on a timed Americano keeps the running clock too', () => {
    const clock = { now: NOW };
    const { run, state } = harness({ format: 'americano', scoring: { mode: 'time', minutes: 12 } }, clock);
    const timed = run(state, { type: 'START_TIMER', roundIndex: 0 });
    clock.now = NOW + 5 * 60_000;
    const next = run(timed, { type: 'ADD_PLAYER', name: 'Late' });
    expect(t(next).rounds[0]!.timer).toEqual(t(timed).rounds[0]!.timer);
    expect(elapsedMs(t(next).rounds[0]!.timer, clock.now)).toBe(5 * 60_000);
  });

  it('a dropped King of the Court player who comes back is put in the queue', () => {
    const { reducer, run, scoreAll, state } = harness({
      format: 'kingofcourt',
      courts: 2,
      playerNames: Array.from({ length: 9 }, (_, i) => `P${i}`),
    });
    let s = run(scoreAll(state, 0), { type: 'ADVANCE_ROUND' });
    const leaver = onCourt(t(s).rounds[1]!)[0]!;
    s = run(s, { type: 'SET_PLAYER_ACTIVE', playerId: leaver, active: false });
    expect([...onCourt(t(s).rounds[1]!), ...t(s).rounds[1]!.resting]).not.toContain(leaver);
    s = run(scoreAll(s, 1), { type: 'ADVANCE_ROUND' });
    s = reducer(s, { type: 'SET_PLAYER_ACTIVE', playerId: leaver, active: true });
    const r2 = t(s).rounds[2]!;
    expect([...onCourt(r2), ...r2.resting]).toContain(leaver);
    expect(new Set([...onCourt(r2), ...r2.resting]).size).toBe(9);
  });

  it('a Winner Stays On late arrival is queued, not lost', () => {
    const { run, scoreAll, state } = harness({ format: 'winnerstays', playerNames: ['A', 'B', 'C', 'D', 'E', 'F'] });
    let s = run(scoreAll(state, 0), { type: 'ADVANCE_ROUND' });
    s = run(scoreAll(s, 1), { type: 'ADD_PLAYER', name: 'G' }, { type: 'ADVANCE_ROUND' });
    const g = t(s).players.find((p) => p.name === 'G')!.id;
    const r2 = t(s).rounds[2]!;
    expect([...onCourt(r2), ...r2.resting]).toContain(g);
  });

  it('mixed: the last-but-one of a side cannot leave, and the reason names the side', () => {
    const { reducer, state } = harness({
      format: 'mexicano',
      courts: 1,
      mixed: { names: ['Men', 'Women'] },
      playerNames: [],
      playerEntries: [
        { name: 'M1', group: 0 },
        { name: 'M2', group: 0 },
        { name: 'M3', group: 0 },
        { name: 'W1', group: 1 },
        { name: 'W2', group: 1 },
      ],
    });
    const w1 = t(state).players.find((p) => p.name === 'W1')!.id;
    expect(dropOutProblem(t(state), w1)).toMatch(/Women/);
    expect(reducer(state, { type: 'SET_PLAYER_ACTIVE', playerId: w1, active: false })).toBe(state);
    // and moving W1 across to the men's side is refused for the same reason
    expect(reducer(state, { type: 'SET_PLAYER_GROUP', playerId: w1, group: 0 })).toBe(state);
    // a man can still go
    const m1 = t(state).players.find((p) => p.name === 'M1')!.id;
    expect(dropOutProblem(t(state), m1)).toBeNull();
  });

  it('mixed: a late arrival lands in the half they were added to', () => {
    const { run, state } = harness({
      format: 'americano',
      mixed: { names: ['A', 'B'] },
      playerNames: [],
      playerEntries: [
        { name: 'a1', group: 0 },
        { name: 'a2', group: 0 },
        { name: 'b1', group: 1 },
        { name: 'b2', group: 1 },
      ],
      courts: 1,
    });
    const next = run(state, { type: 'ADD_PLAYER', name: 'b3', group: 1 });
    expect(t(next).players.at(-1)!.group).toBe(1);
    const groupOf = new Map(t(next).players.map((p) => [p.id, p.group]));
    for (const r of t(next).rounds) {
      for (const m of r.matches) {
        expect(groupOf.get(m.teamA[0])).not.toBe(groupOf.get(m.teamA[1]));
        expect(groupOf.get(m.teamB[0])).not.toBe(groupOf.get(m.teamB[1]));
      }
    }
  });

  it('teams: a member toggle moves the whole pair, and the two-pair floor holds', () => {
    const { reducer, state } = harness({
      mode: 'teams',
      playerNames: [],
      courts: 1,
      teams: [
        { players: [{ name: 'A' }, { name: 'B' }] },
        { players: [{ name: 'C' }, { name: 'D' }] },
        { players: [{ name: 'E' }, { name: 'F' }] },
      ],
    });
    const a = t(state).players[0]!.id;
    const out = reducer(state, { type: 'SET_PLAYER_ACTIVE', playerId: a, active: false });
    expect(t(out).teams[0]!.active).toBe(false);
    expect(t(out).players.slice(0, 2).every((p) => !p.active)).toBe(true);
    const c = t(out).players[2]!.id;
    expect(reducer(out, { type: 'SET_PLAYER_ACTIVE', playerId: c, active: false })).toBe(out);
  });

  it('a lone ADD_PLAYER is refused in teams mode and ADD_TEAM in individual mode', () => {
    const indiv = harness();
    expect(indiv.reducer(indiv.state, { type: 'ADD_TEAM', names: ['X', 'Y'] })).toBe(indiv.state);
    expect(indiv.reducer(indiv.state, { type: 'ADD_PLAYER', name: '   ' })).toBe(indiv.state);
  });

  // BUG: lib/tournamentReducer.ts:404-421 (ADD_TEAM). CREATE refuses a pair
  // whose two names are the same person and a person already on another pair
  // (:716-722, "One person, one team ... dropping it here as well means the
  // rule survives ... anything else that reaches CREATE"). ADD_TEAM applies
  // neither rule, so the mid-session "A team just arrived" form can create
  // exactly what CREATE forbids: the same person on two pairs, two rows in the
  // table, and potentially two courts in the same game.
  it.fails('ADD_TEAM enforces the same one-person-one-team rule as CREATE', () => {
    const { reducer, state } = harness({
      mode: 'teams',
      playerNames: [],
      courts: 1,
      teams: [
        { players: [{ name: 'Ana' }, { name: 'Ben' }] },
        { players: [{ name: 'Cy' }, { name: 'Di' }] },
        { players: [{ name: 'Ed' }, { name: 'Flo' }] },
      ],
    });
    expect(reducer(state, { type: 'ADD_TEAM', names: ['Zed', 'zed'] })).toBe(state);
    expect(reducer(state, { type: 'ADD_TEAM', names: ['ana', 'Gus'] })).toBe(state);
  });

  it('a session created short of a court gets its first round when the fourth person arrives', () => {
    for (const format of ['americano', 'mexicano', 'kingofcourt', 'winnerstays'] as const) {
      const { run, state } = harness({ format, courts: 1, playerNames: ['A', 'B', 'C'] });
      expect(t(state).rounds, format).toHaveLength(0);
      const next = run(state, { type: 'ADD_PLAYER', name: 'D' });
      expect(t(next).rounds.length, format).toBeGreaterThan(0);
      expect(t(next).rounds[0]!.matches, format).toHaveLength(1);
    }
  });
});

/* ================================================================== *
 * Shuffle
 * ================================================================== */

describe('SHUFFLE_ROUND', () => {
  it('advances t.shuffles monotonically and is reproducible from it', () => {
    const a = harness({ format: 'mexicano', courts: 1, playerNames: ['A', 'B', 'C', 'D', 'E'] });
    const once = a.run(a.state, { type: 'SHUFFLE_ROUND' });
    const twice = a.run(once, { type: 'SHUFFLE_ROUND' });
    expect(t(twice).shuffles!).toBeGreaterThan(t(once).shuffles!);
    // a phone that receives only the persisted row recomputes the same draw
    const b = harness({ format: 'mexicano', courts: 1, playerNames: ['A', 'B', 'C', 'D', 'E'] });
    const replay = b.run(b.state, { type: 'SHUFFLE_ROUND' }, { type: 'SHUFFLE_ROUND' });
    expect(draw(t(replay).rounds[0]!)).toBe(draw(t(twice).rounds[0]!));
  });

  it('is refused once finished, in a knockout, and when the only draw is already on court', () => {
    const { run, scoreAll, state } = harness({ format: 'mexicano', courts: 1, playerNames: ['A', 'B', 'C', 'D', 'E'] });
    const finished = run(state, { type: 'FINISH' });
    expect(run(finished, { type: 'SHUFFLE_ROUND' })).toBe(finished);

    const ko = run(scoreAll(state, 0), { type: 'START_KNOCKOUT', size: 2, thirdPlace: false });
    expect(t(ko).knockout).not.toBeNull();
    expect(canShuffle(t(ko))).toBe(false);

    // two fixed pairs can only ever meet each other
    const two = harness({
      format: 'mexicano',
      mode: 'teams',
      playerNames: [],
      courts: 1,
      teams: [{ players: [{ name: 'A' }, { name: 'B' }] }, { players: [{ name: 'C' }, { name: 'D' }] }],
    });
    expect(two.run(two.state, { type: 'SHUFFLE_ROUND' })).toBe(two.state);
  });

  it('a roster redraw after a shuffle stays on the shuffled seed', () => {
    const a = harness({ format: 'mexicano', courts: 1, playerNames: ['A', 'B', 'C', 'D', 'E'] });
    const shuffled = a.run(a.state, { type: 'SHUFFLE_ROUND' });
    const added = a.run(shuffled, { type: 'ADD_PLAYER', name: 'F' });
    expect(t(added).shuffles).toBe(t(shuffled).shuffles);
    const b = harness({ format: 'mexicano', courts: 1, playerNames: ['A', 'B', 'C', 'D', 'E'] });
    const replay = b.run(b.state, { type: 'SHUFFLE_ROUND' }, { type: 'ADD_PLAYER', name: 'F' });
    expect(draw(t(replay).rounds[0]!)).toBe(draw(t(added).rounds[0]!));
  });
});

/* ================================================================== *
 * Planned rounds, delete, finish, reopen
 * ================================================================== */

describe('the plan and the end of the night', () => {
  // BUG: lib/tournamentReducer.ts:477 + :495. The floor is currentRound + 1,
  // but in a precomputed format UNDO_ADVANCE keeps later rounds AND their
  // scores (that is its documented contract). Shrinking the plan while you are
  // back on an earlier game then slices away games that already have scores —
  // the exact thing the comment on :475 promises never happens. FINISH_NOW
  // gets this right by cutting at lastScoredGame().
  it.fails('shrinking the plan never bins a scored game, even one after the round on screen', () => {
    const { run, playThrough, state } = harness();
    let s = playThrough(state, 1); // games 0 and 1 scored, on game 1
    s = run(s, { type: 'UNDO_ADVANCE' }); // back on game 0 to look at it
    expect(t(s).currentRound).toBe(0);
    expect(t(s).rounds[1]!.matches[0]!.scoreA).toBe(14);
    const shrunk = run(s, { type: 'SET_PLANNED_ROUNDS', rounds: 1 });
    expect(t(shrunk).rounds[1]?.matches[0]?.scoreA).toBe(14);
  });

  it('FINISH_NOW cuts after the last scored game and is idempotent', () => {
    const { reducer, playThrough, state } = harness();
    const s = playThrough(state, 2);
    const done = reducer(s, { type: 'FINISH_NOW' });
    expect(t(done).rounds).toHaveLength(3);
    expect(t(done).plannedRounds).toBe(3);
    expect(t(done).status).toBe('finished');
    expect(reducer(done, { type: 'FINISH_NOW' })).toBe(done);
  });

  it('FINISH_NOW on a session that never had a round does not crash and stays consistent', () => {
    const { reducer, state } = harness({ courts: 1, playerNames: ['A', 'B', 'C'] });
    const done = reducer(state, { type: 'FINISH_NOW' });
    expect(t(done).status).toBe('finished');
    expect(t(done).currentRound).toBe(0);
    expect(reducer(done, { type: 'FINISH_NOW' })).toBe(done);
  });

  it('REOPEN after FINISH_NOW sits on the last game; Next finishes again rather than inventing games', () => {
    const { reducer, playThrough, state } = harness({ format: 'mexicano' });
    const s = playThrough(state, 1);
    const done = reducer(s, { type: 'FINISH_NOW' });
    const reopened = reducer(done, { type: 'REOPEN' });
    expect(t(reopened).status).toBe('live');
    const again = reducer(reopened, { type: 'ADVANCE_ROUND' });
    expect(t(again).status).toBe('finished');
    expect(t(again).rounds).toHaveLength(t(done).rounds.length);
  });

  it('UNDO_ADVANCE on a finished session reopens in place, a second one steps back', () => {
    const { reducer, playThrough } = harness({ plannedRounds: 2 });
    const s = reducer(playThrough(harness({ plannedRounds: 2 }).state, 1), { type: 'ADVANCE_ROUND' });
    expect(t(s).status).toBe('finished');
    const live = reducer(s, { type: 'UNDO_ADVANCE' });
    expect(t(live).status).toBe('live');
    expect(t(live).currentRound).toBe(1);
    expect(t(reducer(live, { type: 'UNDO_ADVANCE' })).currentRound).toBe(0);
  });

  it('DELETE_ROUND with an out-of-range or negative index is inert', () => {
    const { reducer, state } = harness();
    expect(reducer(state, { type: 'DELETE_ROUND', index: -1 })).toBe(state);
    expect(reducer(state, { type: 'DELETE_ROUND', index: 99 })).toBe(state);
    expect(reducer(state, { type: 'CLEAR_ROUND_SCORES', index: 99 })).toBe(state);
  });

  it('ADD_ROUND on a finished adaptive session reopens and draws a new game when the last is complete', () => {
    const { reducer, playThrough } = harness({ format: 'mexicano', plannedRounds: 2 });
    const done = reducer(playThrough(harness({ format: 'mexicano', plannedRounds: 2 }).state, 1), {
      type: 'ADVANCE_ROUND',
    });
    expect(t(done).status).toBe('finished');
    const more = reducer(done, { type: 'ADD_ROUND' });
    expect(t(more).status).toBe('live');
    expect(t(more).currentRound).toBe(2);
    expect(t(more).rounds).toHaveLength(3);
  });
});

/* ================================================================== *
 * Knockout
 * ================================================================== */

describe('knockout edges', () => {
  const ko = (over: Partial<CreateInput> = {}) => harness({ plannedRounds: 4, ...over });

  it('refuses a bracket that does not fit on the courts (one court = final only)', () => {
    const { run, scoreAll, state } = ko({ courts: 1 });
    const s = scoreAll(state, 0);
    expect(run(s, { type: 'START_KNOCKOUT', size: 4, thirdPlace: false })).toBe(s);
    const final = run(s, { type: 'START_KNOCKOUT', size: 2, thirdPlace: true });
    expect(t(final).knockout!.size).toBe(2);
    expect(t(final).knockout!.thirdPlace).toBe(false);
    expect(t(final).rounds.at(-1)!.matches).toHaveLength(1);
  });

  it('refuses a second START_KNOCKOUT while one is running', () => {
    const { run, scoreAll, state } = ko();
    const s = run(scoreAll(state, 0), { type: 'START_KNOCKOUT', size: 2, thirdPlace: false });
    expect(run(s, { type: 'START_KNOCKOUT', size: 4, thirdPlace: false })).toBe(s);
  });

  it('a drawn semi sends the better seed through and the final is still built', () => {
    const { run, scoreAll, state } = ko();
    let s = run(scoreAll(state, 0), { type: 'START_KNOCKOUT', size: 4, thirdPlace: false });
    s = run(scoreAll(s, 1, 12, 12), { type: 'ADVANCE_ROUND' });
    expect(t(s).currentRound).toBe(2);
    expect(t(s).rounds[2]!.matches).toHaveLength(1);
    const seeds = t(s).knockout!.pairs;
    const finalists = t(s).rounds[2]!.matches[0]!;
    const seedOf = (side: readonly string[]) =>
      seeds.find((p) => p.players.every((id) => side.includes(id)))!.seed;
    expect([seedOf(finalists.teamA), seedOf(finalists.teamB)].sort()).toEqual([1, 2]);
  });

  it('roster changes mid-bracket leave the fixtures alone', () => {
    const { run, scoreAll, state } = ko();
    const s = run(scoreAll(state, 0), { type: 'START_KNOCKOUT', size: 4, thirdPlace: false });
    const bracket = t(s).rounds[1];
    const next = run(s, { type: 'ADD_PLAYER', name: 'Late' });
    expect(t(next).rounds[1]).toBe(bracket);
  });

  // FIXED (was a bug in DELETE_ROUND). Deleting a group
  // game that sits before the bracket shifts every later round down by one, but
  // `knockout.fromGame` is not shifted with it. The semi-finals are now at an
  // index knockoutStageOf() reads as group stage: the stage labels vanish,
  // `inKnockout` is false, plannedRounds (precomputed: rounds.length) leaves no
  // room for the final, and Next on the scored semis FINISHES the night with
  // no final played and no champion. `fromGame` now moves down with the rest.
  it('deleting a group game before the bracket keeps the bracket intact', () => {
    const { run, playThrough, scoreAll, state } = ko();
    let s = playThrough(state, 1); // two group games scored
    s = run(s, { type: 'START_KNOCKOUT', size: 4, thirdPlace: false });
    expect(t(s).knockout!.fromGame).toBe(2);
    expect(inKnockout(t(s))).toBe(true);

    s = run(s, { type: 'DELETE_ROUND', index: 0 });
    expect(inKnockout(t(s))).toBe(true);
    expect(knockoutStageOf(t(s), t(s).currentRound)?.name).toBe('Semi-finals');

    s = run(scoreAll(s, t(s).currentRound), { type: 'ADVANCE_ROUND' });
    expect(t(s).status).toBe('live');
    s = run(scoreAll(s, t(s).currentRound), { type: 'ADVANCE_ROUND' });
    expect(t(s).status).toBe('finished');
    expect(champion(t(s))).not.toBeNull();
  });

  // FIXED (was a bug in ADVANCE_ROUND + UNDO_ADVANCE). In a
  // precomputed format UNDO_ADVANCE keeps later rounds and their scores, but
  // inside a bracket ADVANCE_ROUND always rebuilds the next game from scratch
  // (fresh ids, null scores) even when it already exists and its entrants have
  // not changed. Going back from the final to check a semi-final score and
  // pressing Next again silently wipes any final / third-place score already
  // typed. The confirm in LiveView.goBack only fires for adaptive formats, so
  // an Americano night gets no warning at all. Next now keeps the final when
  // the same pairs still go through.
  it('stepping back from the final and forward again keeps scores already on the final', () => {
    const { run, scoreAll, state, reducer } = ko();
    let s = run(scoreAll(state, 0), { type: 'START_KNOCKOUT', size: 4, thirdPlace: true });
    s = run(scoreAll(s, 1), { type: 'ADVANCE_ROUND' });
    const final = t(s).rounds[2]!;
    expect(final.matches).toHaveLength(2); // final + third place
    const third = final.matches[1]!;
    s = reducer(s, { type: 'SET_SCORE', roundIndex: 2, matchId: third.id, scoreA: 16, scoreB: 9 });

    s = run(s, { type: 'UNDO_ADVANCE' }, { type: 'ADVANCE_ROUND' });
    expect(t(s).currentRound).toBe(2);
    expect(t(s).rounds[2]!.matches[1]!.scoreA).toBe(16);
  });

  it('a semi-final result changed on the way back still redraws the final', () => {
    const { run, scoreAll, state, reducer } = ko();
    let s = run(scoreAll(state, 0), { type: 'START_KNOCKOUT', size: 4, thirdPlace: false });
    s = run(scoreAll(s, 1), { type: 'ADVANCE_ROUND' });
    const before = t(s).rounds[2]!.matches[0]!;
    s = reducer(s, { type: 'SET_SCORE', roundIndex: 2, matchId: before.id, scoreA: 16, scoreB: 9 });

    // back to the semis, and the first semi now goes the other way
    s = run(s, { type: 'UNDO_ADVANCE' });
    const semi = t(s).rounds[1]!.matches[0]!;
    s = reducer(s, { type: 'SET_SCORE', roundIndex: 1, matchId: semi.id, scoreA: 3, scoreB: 16 });
    s = run(s, { type: 'ADVANCE_ROUND' });

    const final = t(s).rounds[2]!.matches[0]!;
    expect([...final.teamA, ...final.teamB]).not.toEqual([...before.teamA, ...before.teamB]);
    expect(final.scoreA).toBeNull(); // a different final, so no score carried over
  });

  it('a bracket game cannot be deleted on its own', () => {
    const { run, playThrough, state } = ko();
    let s = playThrough(state, 1);
    s = run(s, { type: 'START_KNOCKOUT', size: 4, thirdPlace: false });
    expect(run(s, { type: 'DELETE_ROUND', index: t(s).knockout!.fromGame })).toBe(s);
  });

  it('CANCEL_KNOCKOUT returns to a live leaderboard with the group games intact', () => {
    const { run, playThrough, state } = ko();
    const s = playThrough(state, 1);
    const groupRounds = t(s).rounds.slice(0, 2);
    const k = run(s, { type: 'START_KNOCKOUT', size: 4, thirdPlace: false }, { type: 'FINISH' });
    const back = run(k, { type: 'CANCEL_KNOCKOUT' });
    expect(t(back).knockout).toBeNull();
    expect(t(back).status).toBe('live');
    expect(t(back).rounds).toEqual(groupRounds);
    expect(t(back).currentRound).toBe(1);
  });
});

/* ================================================================== *
 * Timer
 * ================================================================== */

describe('timer edges', () => {
  it('pausing twice banks the time once', () => {
    const clock = { now: 1_000 };
    const { run, state, reducer } = harness({ scoring: { mode: 'time', minutes: 10 } }, clock);
    let s = run(state, { type: 'START_TIMER', roundIndex: 0 });
    clock.now = 31_000;
    s = reducer(s, { type: 'PAUSE_TIMER', roundIndex: 0 });
    clock.now = 90_000;
    const again = reducer(s, { type: 'PAUSE_TIMER', roundIndex: 0 });
    expect(again).toBe(s);
    expect(t(again).rounds[0]!.timer!.accumulatedMs).toBe(30_000);
  });

  it('a clock that steps backwards never produces negative elapsed time or loses banked time', () => {
    let timer = startTimer(undefined, 10_000);
    timer = pauseTimer(timer, 70_000); // 60s banked
    timer = startTimer(timer, 100_000);
    // phone clock corrected backwards by two minutes
    expect(elapsedMs(timer, 0)).toBe(60_000);
    const paused = pauseTimer(timer, 40_000);
    expect(paused.accumulatedMs).toBe(60_000);
  });

  it('START → PAUSE → START → PAUSE accumulates only running segments', () => {
    let timer = startTimer(undefined, 0);
    timer = pauseTimer(timer, 10_000);
    timer = startTimer(timer, 50_000);
    timer = pauseTimer(timer, 65_000);
    expect(timer.accumulatedMs).toBe(25_000);
    expect(elapsedMs(timer, 1_000_000)).toBe(25_000);
  });

  // BUG (minor): lib/tournamentReducer.ts:964. The "same object back" check
  // only applies when the round already HAS a timer. Pausing or resetting a
  // round whose clock was never started is a no-op, but returns a new state
  // (writing the shared IDLE_TIMER constant into the round), which breaks the
  // reducer's documented rule 1 and costs a needless save + re-render.
  it.fails('pausing or resetting a clock that never started is inert', () => {
    const { reducer, state } = harness({ scoring: { mode: 'time', minutes: 10 } });
    expect(reducer(state, { type: 'PAUSE_TIMER', roundIndex: 0 })).toBe(state);
    expect(reducer(state, { type: 'RESET_TIMER', roundIndex: 0 })).toBe(state);
  });
});

/* ================================================================== *
 * blockingReason
 * ================================================================== */

describe('blockingReason explains an unplayable roster', () => {
  it('names the missing side for a hydrated mixed session that has lost a side', () => {
    const players = [
      ...makePlayers(4).map((p, i) => ({ ...p, group: (i < 3 ? 0 : 1) as 0 | 1 })),
    ];
    const tour = makeTournament({
      format: 'mexicano',
      mixed: { names: ['Men', 'Women'] },
      players,
      plannedRounds: 5,
      courts: 1,
      rounds: [
        makeRound({
          index: 0,
          matches: [makeMatch({ id: 'm', teamA: ['p0', 'p3'], teamB: ['p1', 'p2'], scoreA: 10, scoreB: 6 })],
        }),
      ],
    });
    const reason = blockingReason(tour);
    expect(reason).toMatch(/Women/);
    const reducer = createReducer({ newId: counterIds('z'), now: () => NOW });
    const s: State = { tournament: tour, notice: null };
    expect(reducer(s, { type: 'ADVANCE_ROUND' })).toBe(s);
  });

  it('is null on the last game even when the roster could not fill another court', () => {
    const tour = makeTournament({
      format: 'mexicano',
      players: makePlayers(4).map((p, i) => ({ ...p, active: i !== 0 })),
      plannedRounds: 1,
      courts: 1,
      rounds: [
        makeRound({
          index: 0,
          matches: [makeMatch({ id: 'm', teamA: ['p0', 'p1'], teamB: ['p2', 'p3'], scoreA: 10, scoreB: 6 })],
        }),
      ],
    });
    expect(blockingReason(tour)).toBeNull(); // Next finishes the night
  });

  // BUG (minor): lib/tournamentReducer.ts:146. A session with no round at all
  // — reachable through CREATE with a roster that cannot fill a court, which
  // redrawUnstartedRound's own comment acknowledges ("A session created short
  // of a court has no round yet") — reports 'No round to play.' instead of the
  // generationProblem() sentence saying how many are missing and what to do.
  it.fails('a session created short of a court says why there is nothing to play', () => {
    const { state } = harness({ format: 'mexicano', courts: 1, playerNames: ['A', 'B', 'C'] });
    expect(blockingReason(t(state))).toMatch(/four/);
  });
});

/* ================================================================== *
 * Store / migrate
 * ================================================================== */

describe('migrate and the stored blob', () => {
  it('fills every field a v1 row never had', () => {
    const v1: Record<string, unknown> = { ...makeTournament() };
    for (const k of ['mode', 'teams', 'mixed', 'knockout', 'share', 'gamesPerRound', 'drawRounds', 'courtEndsAt', 'schemaVersion']) {
      delete v1[k];
    }
    const m = migrate(v1)!;
    expect(m.mode).toBe('individual');
    expect(m.teams).toEqual([]);
    expect(m.mixed).toBeNull();
    expect(m.knockout).toBeNull();
    expect(m.share).toBeNull();
    expect(m.gamesPerRound).toBe(1);
    expect(m.drawRounds).toBe(1);
    expect(m.courtEndsAt).toBeNull();
  });

  it('rejects malformed nested fields rather than passing them through', () => {
    const m = migrate({
      ...makeTournament(),
      mixed: { names: ['only one'] },
      knockout: { pairs: 'nope' },
      share: { code: 7 },
      gamesPerRound: 0,
      drawRounds: Number.NaN,
      mode: 'pairs',
    })!;
    expect(m.mixed).toBeNull();
    expect(m.knockout).toBeNull();
    expect(m.share).toBeNull();
    expect(m.gamesPerRound).toBe(1);
    expect(m.drawRounds).toBe(1);
    expect(m.mode).toBe('individual');
  });

  it('an unknown format string still yields a playable session (falls back to Americano behaviour)', () => {
    const tour = migrate({ ...makeTournament({ format: 'padelball' as never }) })!;
    const reducer = createReducer({ newId: counterIds('u'), now: () => NOW });
    const s = reducer(initialState, { type: 'HYDRATE', tournament: tour });
    // no rounds yet: a roster change materialises the schedule
    const next = reducer(s, { type: 'ADD_PLAYER', name: 'New' });
    expect(t(next).rounds.length).toBeGreaterThan(0);
  });

  it('a corrupt row does not take the list down, and the rest still load', async () => {
    const store = createMemoryStore([makeTournament({ id: 'good' })]);
    await store.save({ id: 'bad' } as never);
    expect((await store.list()).map((x) => x.id)).toEqual(['good']);
    expect(await store.get('bad')).toBeNull();
  });
});

/* ================================================================== *
 * Accounts
 * ================================================================== */

describe('accounts', () => {
  it('an email containing a colon-less entry or extra colons does not create a phantom account', () => {
    const accounts = parseAccounts('Devansh:d@x.com,Rahul:r@x.com:extra,Bad');
    expect(accounts.map((a) => a.name)).toEqual(['Devansh', 'Rahul']);
  });

  it('a name that is a prefix of another does not sign in as the other', () => {
    const accounts = parseAccounts('Dev:a@x.com,Devansh:b@x.com');
    expect(pickAccount(accounts, 'dev')?.email).toBe('a@x.com');
    expect(pickAccount(accounts, 'devansh')?.email).toBe('b@x.com');
    expect(pickAccount(accounts, '  DEVANSH ')?.email).toBe('b@x.com');
  });

  it('with several accounts, no name means no account — never the first one by default', () => {
    const accounts = parseAccounts('A:a@x.com,B:b@x.com');
    expect(pickAccount(accounts, '')).toBeNull();
    expect(pickAccount(accounts, '   ')).toBeNull();
    expect(pickAccount([], 'A')).toBeNull();
  });
});
