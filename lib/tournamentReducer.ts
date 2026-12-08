import type {
  Format,
  Id,
  KnockoutSize,
  MixedDraw,
  PlayMode,
  RosterEntry,
  Round,
  Scoring,
  ShareAccess,
  Team,
  Tournament,
} from '@/lib/types';
import { SCHEMA_VERSION } from '@/lib/types';
import { isRoundComplete } from '@/lib/history';
import {
  activeTeams,
  buildScheduledRounds,
  canGenerateAny,
  generationProblem,
  mixedIndexGroups,
  activeRoster,
  nextAdaptiveRound,
} from '@/lib/rounds';
import { defaultGamesPerRound, gamesPerRound } from '@/lib/cycles';
import { formatSpec, isAdaptive, isPrecomputed } from '@/lib/formats';
import { entryKey } from '@/lib/teams';
import {
  bracketRounds,
  buildKnockoutRound,
  knockoutStageOf,
  seedKnockout,
} from '@/lib/knockout';
import { pauseTimer, resetTimer, startTimer } from '@/lib/timer';

/**
 * Every state transition, as one pure function.
 *
 * Two rules hold everywhere:
 *   1. An invalid action returns the SAME object reference. Never throw. The UI
 *      asks `blockingReason()` first and explains why a button is disabled.
 *   2. Standings, history and round completeness are never stored. They are
 *      recomputed from `rounds`, which is what makes editing a past score
 *      correct without any invalidation logic.
 */

export interface Deps {
  newId: () => Id;
  now: () => number;
}

export type Notice =
  | { kind: 'schedule-rebuilt'; roundsFrom: number }
  | { kind: 'round-redrawn'; round: number }
  | { kind: 'score-total-mismatch'; matchId: Id; total: number; target: number };

export interface State {
  tournament: Tournament | null;
  /** ephemeral UI signal; deliberately NOT part of the persisted Tournament */
  notice: Notice | null;
}

export const initialState: State = { tournament: null, notice: null };

export interface TeamInput {
  /** blank falls back to "Ana & Ben" */
  name?: string;
  players: [RosterEntry, RosterEntry];
}

export interface CreateInput {
  name: string;
  format: Format;
  /** defaults to 'individual' — the mode every session had before v2 */
  mode?: PlayMode;
  /** individual mode only: every team is one player from each half */
  mixed?: MixedDraw | null;
  scoring: Scoring;
  courts: number;
  /** total GAMES to play. The UI thinks in rounds; `lib/cycles.ts` converts. */
  plannedRounds: number;
  /** individual mode, names only */
  playerNames: string[];
  /** individual mode, when the names came from the squad. Wins over playerNames. */
  playerEntries?: RosterEntry[];
  /** teams mode */
  teams?: TeamInput[];
  /** games that make up one round. Defaults to unitCount - 1. */
  gamesPerRound?: number;
  /** Mexicano only: opening rounds drawn at random before the table takes over. */
  drawRounds?: number;
  /** epoch ms the court booking ends, or null if not specified */
  courtEndsAt?: number | null;
}

export type Action =
  | { type: 'CREATE'; input: CreateInput }
  | { type: 'HYDRATE'; tournament: Tournament }
  | { type: 'SET_SCORE'; roundIndex: number; matchId: Id; scoreA: number | null; scoreB: number | null }
  | { type: 'ADVANCE_ROUND' }
  | { type: 'UNDO_ADVANCE' }
  | { type: 'SHUFFLE_ROUND' }
  | { type: 'REDRAW_FROM'; index: number }
  | { type: 'ADD_PLAYER'; name: string; group?: 0 | 1 }
  | { type: 'SET_PLAYER_GROUP'; playerId: Id; group: 0 | 1 }
  | { type: 'START_KNOCKOUT'; size: KnockoutSize; thirdPlace: boolean }
  | { type: 'CANCEL_KNOCKOUT' }
  | { type: 'ADD_TEAM'; names: [string, string]; teamName?: string }
  | { type: 'SET_PLAYER_ACTIVE'; playerId: Id; active: boolean }
  | { type: 'SET_TEAM_ACTIVE'; teamId: Id; active: boolean }
  | { type: 'SET_GAMES_PER_ROUND'; games: number }
  | { type: 'SET_DRAW_ROUNDS'; rounds: number }
  | { type: 'SET_PLANNED_ROUNDS'; rounds: number }
  | { type: 'ADD_ROUND' }
  | { type: 'FINISH_NOW' }
  | { type: 'SET_COURT_END'; at: number | null }
  | { type: 'DELETE_ROUND'; index: number }
  | { type: 'CLEAR_ROUND_SCORES'; index: number }
  | { type: 'START_TIMER'; roundIndex: number }
  | { type: 'PAUSE_TIMER'; roundIndex: number }
  | { type: 'RESET_TIMER'; roundIndex: number }
  | { type: 'SET_SHARE'; share: ShareAccess | null }
  | { type: 'FINISH' }
  | { type: 'REOPEN' }
  | { type: 'DISMISS_NOTICE' };

/* ------------------------------ guards ------------------------------ */

export function activeCount(t: Tournament): number {
  return t.players.filter((p) => p.active).length;
}

/** The floor below which no court can be filled, in the session's own unit. */
export function unitFloor(t: Tournament): number {
  return t.mode === 'teams' ? 2 : 4;
}

export function canAdvance(t: Tournament): boolean {
  return blockingReason(t) === null;
}

/** Human-readable reason the Next round button is disabled, or null if it isn't. */
export function blockingReason(t: Tournament): string | null {
  if (t.status === 'finished') return 'This session has finished.';
  const round = t.rounds[t.currentRound];
  if (!round) return 'No round to play.';

  const missing = round.matches
    .filter((m) => m.scoreA === null || m.scoreB === null)
    .map((m) => `Court ${m.courtIndex + 1}`);

  if (missing.length === 1) return `${missing[0]} needs a score`;
  if (missing.length > 1) return `${missing.slice(0, -1).join(', ')} and ${missing.at(-1)} need scores`;

  // Every court is in, but there may be nothing to advance TO. A bracket is
  // fixtures rather than a rotation, and the last game of the plan finishes the
  // session rather than generating anything, so neither needs the roster to
  // still fill a court.
  if (!isLastRound(t) && !knockoutStageOf(t, t.currentRound + 1) && !t.rounds[t.currentRound + 1]) {
    const problem = generationProblem(t);
    if (problem) return problem;
  }
  return null;
}

/** True once anybody has put a number against this game. */
export function roundStarted(round: Round | undefined): boolean {
  return round?.matches.some((m) => m.scoreA !== null || m.scoreB !== null) ?? false;
}

/**
 * The opening draw can be reshuffled, and only the opening draw.
 *
 * Round 1 is the one round a draw-first format pulls out of a hat; every round
 * after it is read off the table, so "shuffle" there would be overruling the
 * format rather than re-rolling it. It also has to still BE the round on court:
 * once round 2 exists it was built from round 1's results.
 */
export function canShuffle(t: Tournament): boolean {
  return (
    formatSpec(t.format).supportsDrawRounds &&
    t.status === 'live' &&
    t.knockout === null &&
    t.currentRound === 0 &&
    t.rounds.length === 1
  );
}

/**
 * Can the games after `index` be thrown away and drawn again from it?
 *
 * Only in a format that reads results to draw the next game — a precomputed
 * schedule never depended on the score in the first place, so there is nothing
 * stale to redraw. A bracket is left alone for the same reason the roster
 * actions leave it alone: it is fixtures, not a draw.
 */
export function canRedrawFrom(t: Tournament, index: number): boolean {
  return (
    isAdaptive(t.format) &&
    t.status === 'live' &&
    t.knockout === null &&
    index >= 0 &&
    index < t.currentRound
  );
}

export function isLastRound(t: Tournament): boolean {
  return t.currentRound >= t.plannedRounds - 1;
}

/** True while the session is playing bracket games rather than the group stage. */
export function inKnockout(t: Tournament): boolean {
  return knockoutStageOf(t, t.currentRound) !== null;
}

/**
 * The knockout can only start on a clean boundary: after the game in progress,
 * and only from a group stage that has actually produced a table. Offering it
 * before anyone has played would seed the bracket on entry order.
 */
export function canStartKnockout(t: Tournament): boolean {
  return t.knockout === null && lastScoredGame(t) >= 0;
}

/**
 * The last game anybody has put a number against, or -1 for a session that has
 * not started. This is the line `FINISH_NOW` cuts at: everything above it never
 * happened, everything at or below it is somebody's actual night.
 */
export function lastScoredGame(t: Tournament): number {
  let last = -1;
  for (let i = 0; i < t.rounds.length; i++) {
    if (t.rounds[i]!.matches.some((m) => m.scoreA !== null || m.scoreB !== null)) last = i;
  }
  return last;
}

/** How many planned games would be thrown away by ending the session now. */
export function gamesDroppedByFinishingNow(t: Tournament): number {
  return Math.max(0, t.plannedRounds - Math.max(1, lastScoredGame(t) + 1));
}

/**
 * Why this player cannot be marked as gone, or null if they can.
 *
 * Somebody going home is the one roster change that can make the rest of the
 * night unschedulable, and the two floors are different: four players fill a
 * court, but a MIXED court needs two from each side, so a six-player mixed
 * night is already at the edge when the third woman leaves. Refusing is kinder
 * than accepting and then having nothing to put on court — but only if the
 * refusal explains itself, which is why this returns the sentence.
 */
export function dropOutProblem(t: Tournament, playerId: Id): string | null {
  const player = t.players.find((p) => p.id === playerId);
  if (!player?.active) return null;
  if (t.mode === 'teams') return null; // a pair leaves as a unit; setTeamActive guards it

  if (activeCount(t) - 1 < 4) {
    return 'Four players is the minimum for one court, so nobody else can drop out.';
  }
  if (t.mixed) {
    const half = player.group === 1 ? 1 : 0;
    const [a, b] = mixedIndexGroups(t, activeRoster(t));
    const left = (half === 1 ? b.length : a.length) - 1;
    if (left < 2) {
      return `That would leave ${left === 1 ? 'only one' : 'nobody'} on the ${t.mixed.names[half]} side, and a mixed court needs two from each. Finish the session here instead.`;
    }
  }
  return null;
}

/* ------------------------------ reducer ------------------------------ */

/** Whether two bracket games put the same pairs against each other, court by court. */
function sameEntrants(a: Round, b: Round): boolean {
  if (a.matches.length !== b.matches.length) return false;
  const side = (ids: readonly Id[]) => [...ids].sort().join('+');
  return a.matches.every((m, i) => {
    const o = b.matches[i]!;
    return side(m.teamA) === side(o.teamA) && side(m.teamB) === side(o.teamB);
  });
}

export function createReducer(deps: Deps) {
  return function reducer(state: State, action: Action): State {
    switch (action.type) {
      case 'CREATE':
        return { tournament: createTournament(action.input, deps), notice: null };

      case 'HYDRATE':
        return { tournament: action.tournament, notice: null };

      case 'DISMISS_NOTICE':
        return state.notice === null ? state : { ...state, notice: null };

      default:
        break;
    }

    const t = state.tournament;
    if (!t) return state;

    switch (action.type) {
      case 'SET_SCORE':
        return setScore(state, t, action);

      case 'ADVANCE_ROUND': {
        if (!canAdvance(t)) return state;

        if (isLastRound(t)) {
          return { ...state, tournament: { ...t, status: 'finished' } };
        }
        const next = t.currentRound + 1;

        // Inside the bracket the next game is the winners of this one, whatever
        // the session's format is — sudden death does not re-rank a table.
        if (knockoutStageOf(t, next)) {
          const round = buildKnockoutRound(t, next, deps.newId);
          if (!round) return state;
          // Back from the final to check a semi, then Next: if the same pairs
          // still go through, the final already on file — scores and all — is
          // the right one. Rebuilding it wiped a score somebody had typed.
          // Only a changed result upstream means a different game.
          const existing = t.rounds[next];
          if (existing && sameEntrants(existing, round)) {
            return { ...state, tournament: { ...t, currentRound: next } };
          }
          return {
            ...state,
            tournament: {
              ...t,
              rounds: [...t.rounds.slice(0, next), round],
              currentRound: next,
            },
          };
        }

        if (isAdaptive(t.format) && !t.rounds[next]) {
          const round = nextAdaptiveRound(t, next, deps.newId);
          if (!round) return state; // not enough of the roster left to fill a court
          return { ...state, tournament: { ...t, rounds: [...t.rounds, round], currentRound: next } };
        }
        if (!t.rounds[next]) {
          // A precomputed schedule is supposed to run the whole plan, but the
          // two are separate numbers and anything that grows the plan without
          // materialising the rounds leaves a gap. Landing in it used to be
          // terminal: the button stayed lit and did nothing, for ever. Build
          // what is missing instead — the schedule is prefix-deterministic, so
          // the games already played come back identical.
          if (isPrecomputed(t.format)) {
            const extra = buildScheduledRounds(t, next - t.rounds.length + 1, t.rounds.length, deps.newId);
            if (extra.length > 0) {
              return { ...state, tournament: { ...t, rounds: [...t.rounds, ...extra], currentRound: next } };
            }
          }
          return state;
        }
        return { ...state, tournament: { ...t, currentRound: next } };
      }

      case 'UNDO_ADVANCE': {
        // Undoing a finish just reopens the last round in place.
        if (t.status === 'finished') {
          return { ...state, tournament: { ...t, status: 'live' } };
        }
        if (t.currentRound === 0) return state;
        const back = t.currentRound - 1;

        // An adaptive round was derived from a scoreline that is about to
        // change, so it cannot survive going back. Americano's is fixed.
        const rounds = isAdaptive(t.format) ? t.rounds.slice(0, back + 1) : t.rounds;

        return { ...state, tournament: { ...t, rounds, currentRound: back } };
      }

      case 'SHUFFLE_ROUND': {
        if (!canShuffle(t)) return state;
        // A seeded draw can land on the courts it just replaced — with four
        // players there are only three ways to pair them. A shuffle that
        // changes nothing looks broken, so keep rolling until it does.
        const before = drawSignature(t.rounds[0]!);
        const from = t.shuffles ?? 0;
        for (let k = 1; k <= 24; k++) {
          const reseeded: Tournament = { ...t, shuffles: from + k };
          const round = nextAdaptiveRound(reseeded, 0, deps.newId);
          if (round && drawSignature(round) !== before) {
            return { tournament: { ...reseeded, rounds: [round] }, notice: null };
          }
        }
        return state; // one way to draw this roster, and it is on court already
      }

      case 'REDRAW_FROM': {
        // A score in an earlier round was wrong, and everything drawn after it
        // was drawn from the wrong table. Drop those games and draw the next
        // one again from the corrected scores — the same Next the organiser
        // pressed the first time, just from a better starting point.
        if (!canRedrawFrom(t, action.index)) return state;
        const back: State = {
          tournament: { ...t, rounds: t.rounds.slice(0, action.index + 1), currentRound: action.index },
          notice: null,
        };
        const advanced = reducer(back, { type: 'ADVANCE_ROUND' });
        // If the round being returned to is no longer complete, there is
        // nothing to draw from yet: land on it so the missing score can go in.
        return advanced === back ? back : advanced;
      }

      case 'ADD_PLAYER': {
        // A lone player cannot join a teams session — they have nobody to pair
        // with. ADD_TEAM is the teams-mode equivalent.
        if (t.mode === 'teams') return state;
        const name = action.name.trim();
        if (!name) return state;
        const arrival = t.mixed
          ? { id: deps.newId(), name, active: true, group: action.group ?? 0 }
          : { id: deps.newId(), name, active: true };
        const withPlayer: Tournament = { ...t, players: [...t.players, arrival] };
        return rebuildAfterRosterChange(state, withPlayer, deps);
      }

      case 'ADD_TEAM': {
        if (t.mode !== 'teams') return state;
        const names = action.names.map((n) => n.trim());
        if (names.some((n) => !n)) return state;
        const players = names.map((name) => ({ id: deps.newId(), name, active: true }));
        const team: Team = {
          id: deps.newId(),
          name: action.teamName?.trim() || defaultTeamName(names as [string, string]),
          players: [players[0]!.id, players[1]!.id],
          active: true,
        };
        const withTeam: Tournament = {
          ...t,
          players: [...t.players, ...players],
          teams: [...t.teams, team],
        };
        return rebuildAfterRosterChange(state, withTeam, deps);
      }

      case 'SET_PLAYER_ACTIVE': {
        const player = t.players.find((p) => p.id === action.playerId);
        if (!player || player.active === action.active) return state;
        // A pair leaves together, so route the toggle through the team.
        if (t.mode === 'teams') {
          const team = t.teams.find((tm) => tm.players.includes(action.playerId));
          if (!team) return state;
          return setTeamActive(state, t, team.id, action.active, deps);
        }
        // never let the roster fall below a playable court
        if (!action.active && activeCount(t) - 1 < 4) return state;
        // A mixed draw has a second floor: two a side. Letting the last but one
        // leave would strand the session — every future round is unbuildable,
        // so the schedule could only keep whoever had gone home on court. The
        // roster sheet reads `dropOutProblem()` and says so rather than
        // offering a button that quietly does nothing.
        if (!action.active && dropOutProblem(t, action.playerId) !== null) return state;

        const withRoster: Tournament = {
          ...t,
          players: t.players.map((p) =>
            p.id === action.playerId ? { ...p, active: action.active } : p,
          ),
        };
        return rebuildAfterRosterChange(state, withRoster, deps);
      }

      case 'SET_TEAM_ACTIVE':
        return setTeamActive(state, t, action.teamId, action.active, deps);

      case 'SET_GAMES_PER_ROUND': {
        // Pure relabelling: the schedule is untouched, only how it is grouped.
        const games = Math.max(1, Math.floor(action.games));
        if (games === t.gamesPerRound) return state;
        return { ...state, tournament: { ...t, gamesPerRound: games } };
      }

      case 'SET_DRAW_ROUNDS': {
        // A plan number like the round count, so it is settable mid-session —
        // "let's do one more random one before it gets serious" is a thing
        // people say while the kettle is on.
        //
        // It only affects rounds not yet GENERATED. Mexicano materialises the
        // next round when this one is scored, so raising it now makes the next
        // round a draw and leaves the one on court alone. Nothing is rebuilt,
        // and no entered score can be disturbed by touching this.
        const rounds = Math.max(1, Math.floor(action.rounds));
        if (rounds === t.drawRounds) return state;
        return { ...state, tournament: { ...t, drawRounds: rounds } };
      }

      case 'SET_PLANNED_ROUNDS': {
        // Never below the round in progress: shortening a session must drop
        // rounds that have not happened, never bin scores already entered.
        const floor = Math.max(1, t.currentRound + 1);
        // A bracket is a fixed number of games: the final is the last one there
        // is. Growing the plan past it promises games that no format can
        // produce — a precomputed one has nothing materialised up there and an
        // adaptive one is not re-ranking a table mid-sudden-death — so the end
        // of the bracket is the ceiling while one is running.
        const ceiling = t.knockout
          ? t.knockout.fromGame + bracketRounds(t.knockout.size)
          : Number.POSITIVE_INFINITY;
        const rounds = Math.min(ceiling, Math.max(floor, Math.floor(action.rounds)));
        if (rounds === t.plannedRounds) return state;

        if (rounds < t.plannedRounds) {
          return {
            ...state,
            tournament: {
              ...t,
              plannedRounds: rounds,
              rounds: t.rounds.slice(0, rounds),
              currentRound: Math.min(t.currentRound, rounds - 1),
            },
          };
        }

        const grown: Tournament = { ...t, plannedRounds: rounds };
        if (!isPrecomputed(t.format)) return { ...state, tournament: grown };
        // prefix determinism means the already-generated rounds come back identical
        const extra = buildScheduledRounds(grown, rounds - t.rounds.length, t.rounds.length, deps.newId);
        return { ...state, tournament: { ...grown, rounds: [...t.rounds, ...extra] } };
      }

      case 'ADD_ROUND': {
        // "One more round" — the request people actually make, which is why it
        // is one action rather than asking them to do the arithmetic in the
        // rounds sheet. A finished session reopens; a session sitting on a
        // fully-scored game steps straight onto the fresh court.
        const per = gamesPerRound(t);
        const live: State = { ...state, tournament: { ...t, status: 'live' } };
        const grown = reducer(live, { type: 'SET_PLANNED_ROUNDS', rounds: t.plannedRounds + per });
        const gt = grown.tournament;
        if (!gt) return state;
        // blockingReason() is null exactly when the current game is complete.
        return blockingReason(gt) === null ? reducer(grown, { type: 'ADVANCE_ROUND' }) : grown;
      }

      case 'FINISH_NOW': {
        // Stop here and call it. Every game that has a score is kept — including
        // a part-scored one, because those points are real — and every planned
        // game above that is dropped, so the standings on screen are the final
        // standings with nothing outstanding to tally.
        const keep = Math.max(1, lastScoredGame(t) + 1);
        const rounds = t.rounds.slice(0, keep);
        if (t.status === 'finished' && rounds.length === t.rounds.length && keep === t.plannedRounds) {
          return state;
        }
        return {
          tournament: {
            ...t,
            rounds,
            plannedRounds: keep,
            currentRound: Math.max(0, Math.min(t.currentRound, rounds.length - 1)),
            status: 'finished',
          },
          notice: null,
        };
      }

      case 'SET_PLAYER_GROUP': {
        // Only meaningful in a mixed draw, and it changes who can partner whom,
        // so the unplayed remainder of the schedule has to be rebuilt.
        if (!t.mixed) return state;
        const player = t.players.find((p) => p.id === action.playerId);
        if (!player || player.group === action.group) return state;
        // Moving the second-to-last person off a side empties it below two,
        // which no mixed court can be drawn from. Accepting it would leave the
        // existing schedule in place with same-side pairs on it — the one rule
        // this draw exists to enforce — so the move is refused instead.
        if (player.active && (player.group === 1 ? 1 : 0) !== action.group) {
          const [a, b] = mixedIndexGroups(t, activeRoster(t));
          const leaving = (player.group === 1 ? b.length : a.length) - 1;
          if (leaving < 2) return state;
        }
        const moved: Tournament = {
          ...t,
          players: t.players.map((p) =>
            p.id === action.playerId ? { ...p, group: action.group } : p,
          ),
        };
        return rebuildAfterRosterChange(state, moved, deps);
      }

      case 'START_KNOCKOUT': {
        if (!canStartKnockout(t)) return state;

        // The bracket begins after everything already played. A game in
        // progress with scores on it is somebody's actual game and is kept.
        const fromGame = lastScoredGame(t) + 1;
        const knockout = seedKnockout(t, action.size, action.thirdPlace, fromGame);
        if (!knockout) return state; // not enough of the roster left to fill it

        const staged: Tournament = {
          ...t,
          knockout,
          status: 'live',
          rounds: t.rounds.slice(0, fromGame),
          plannedRounds: fromGame + bracketRounds(action.size),
          currentRound: fromGame,
        };
        const first = buildKnockoutRound(staged, fromGame, deps.newId);
        if (!first) return state;
        return { tournament: { ...staged, rounds: [...staged.rounds, first] }, notice: null };
      }

      case 'CANCEL_KNOCKOUT': {
        // Back to a plain leaderboard night. Bracket games are dropped whole:
        // half a knockout is not a result anybody would want kept.
        if (!t.knockout) return state;
        const { fromGame } = t.knockout;
        const rounds = t.rounds.slice(0, fromGame);
        return {
          tournament: {
            ...t,
            knockout: null,
            rounds,
            plannedRounds: Math.max(1, rounds.length),
            currentRound: Math.max(0, Math.min(t.currentRound, rounds.length - 1)),
            status: 'live',
          },
          notice: null,
        };
      }

      case 'SET_COURT_END':
        return t.courtEndsAt === action.at
          ? state
          : { ...state, tournament: { ...t, courtEndsAt: action.at } };

      case 'DELETE_ROUND': {
        // A round that never happened — cancelled, abandoned, or entered twice.
        if (t.rounds.length <= 1) return state; // always keep something to play
        if (!t.rounds[action.index]) return state;
        // A bracket game is one rung of a fixed ladder: taking it out leaves
        // the next rung with no winners to draw from. Cancelling the knockout
        // is how a bracket comes off.
        if (t.knockout && action.index >= t.knockout.fromGame) return state;

        const rounds = t.rounds
          .filter((_, i) => i !== action.index)
          .map((r, i) => ({ ...r, index: i }));

        // A group game before the bracket moves the bracket down with
        // everything else. Left where it was, the semi-finals read as a group
        // game, the plan had no room for the final, and Next on the semis
        // finished the night with no champion.
        const knockout = t.knockout ? { ...t.knockout, fromGame: t.knockout.fromGame - 1 } : null;

        // A precomputed format keeps rounds and plannedRounds in lockstep
        // because the whole schedule is materialised upfront. An adaptive one
        // generates on demand, so its target just steps down by one and the
        // session carries on. A bracket is neither: it runs to its final,
        // which is not built until the round before it is played.
        const plannedRounds = knockout
          ? knockout.fromGame + bracketRounds(knockout.size)
          : isPrecomputed(t.format)
            ? Math.max(rounds.length, 1)
            : Math.max(t.plannedRounds - 1, rounds.length, 1);

        const currentRound = Math.min(
          action.index < t.currentRound ? t.currentRound - 1 : t.currentRound,
          rounds.length - 1,
        );

        return {
          tournament: { ...t, rounds, knockout, plannedRounds, currentRound: Math.max(0, currentRound) },
          notice: null,
        };
      }

      case 'CLEAR_ROUND_SCORES': {
        const round = t.rounds[action.index];
        if (!round) return state;
        if (round.matches.every((m) => m.scoreA === null && m.scoreB === null)) return state;

        const rounds = t.rounds.map((r, i) =>
          i !== action.index
            ? r
            : { ...r, matches: r.matches.map((m) => ({ ...m, scoreA: null, scoreB: null })) },
        );
        return { tournament: { ...t, rounds }, notice: null };
      }

      case 'START_TIMER':
      case 'PAUSE_TIMER':
      case 'RESET_TIMER':
        return applyTimer(state, t, action, deps);

      case 'SET_SHARE':
        // Replacing the code is how a link is revoked: the old one resolves to
        // nothing, immediately, for everybody holding it.
        return t.share?.code === action.share?.code
          ? state
          : { ...state, tournament: { ...t, share: action.share } };

      case 'FINISH':
        return t.status === 'finished' ? state : { ...state, tournament: { ...t, status: 'finished' } };

      case 'REOPEN':
        return t.status === 'live' ? state : { ...state, tournament: { ...t, status: 'live' } };

      default:
        return state;
    }
  };
}

/* ------------------------------ helpers ------------------------------ */

export function defaultTeamName(names: [string, string]): string {
  return `${names[0]} & ${names[1]}`;
}

/** `profileId` is only written when there is one — an absent key stays absent. */
function makePlayer(e: RosterEntry, deps: Deps, mixed = false): Tournament['players'][number] {
  const base = { id: deps.newId(), name: e.name, active: true };
  const withProfile = e.profileId ? { ...base, profileId: e.profileId } : base;
  return mixed ? { ...withProfile, group: e.group === 1 ? 1 : 0 } : withProfile;
}

function createTournament(input: CreateInput, deps: Deps): Tournament {
  const spec = formatSpec(input.format);
  // A ladder is a rotation of individuals around courts, so fixed pairs and a
  // mixed draw are both meaningless in one — quietly ignored rather than
  // rejected, because the form already hides both.
  const mode: PlayMode = spec.supportsTeams ? (input.mode ?? 'individual') : 'individual';
  // A mixed draw constrains who may partner whom. Fixed pairs have already
  // answered that question, so the two cannot both apply.
  const mixed: MixedDraw | null =
    mode === 'teams' || !spec.supportsMixed ? null : (input.mixed ?? null);

  // In teams mode the pairs ARE the roster: every player still gets a row in
  // `players`, because scores, avatars and the export are all keyed on players.
  const players: Tournament['players'] = [];
  const teams: Team[] = [];

  if (mode === 'teams') {
    // One person, one team. `makePlayer` mints a fresh id per entry, so the
    // same person arriving on two pairs becomes two players: two rows in the
    // table, two courts in the same game, and their points split across both.
    // The form disables this, and dropping it here as well means the rule
    // survives a share link, a stale draft or anything else that reaches
    // CREATE without going through the form.
    const claimed = new Set<string>();
    for (const raw of input.teams ?? []) {
      const entries = raw.players.map((e) => ({ ...e, name: e.name.trim() }));
      if (entries.some((e) => !e.name)) continue;
      if (entryKey(entries[0]!) === entryKey(entries[1]!)) continue;
      if (entries.some((e) => claimed.has(entryKey(e)))) continue;
      for (const e of entries) claimed.add(entryKey(e));
      const pair = entries.map((e) => makePlayer(e, deps));
      players.push(...pair);
      teams.push({
        id: deps.newId(),
        name: raw.name?.trim() || defaultTeamName([entries[0]!.name, entries[1]!.name]),
        players: [pair[0]!.id, pair[1]!.id],
        active: true,
      });
    }
  } else {
    const entries: RosterEntry[] =
      input.playerEntries ?? input.playerNames.map((name) => ({ name }));
    for (const e of entries) {
      const name = e.name.trim();
      if (name) players.push(makePlayer({ ...e, name }, deps, mixed !== null));
    }
  }

  const units = mode === 'teams' ? teams.length : players.length;
  // A mixed cycle is as long as the LARGER half, not the whole field: eight
  // players split four and four is four games, where an open draw is seven.
  const split: [number, number] | undefined = mixed
    ? [players.filter((p) => p.group !== 1).length, players.filter((p) => p.group === 1).length]
    : undefined;

  const base: Tournament = {
    id: deps.newId(),
    name: input.name.trim() || 'Padel session',
    createdAt: deps.now(),
    format: input.format,
    mode,
    mixed,
    scoring: input.scoring,
    // Winner Stays On is one court by definition: the whole format is the
    // queue for it, and a second court would just be a second session.
    courts: spec.singleCourt ? 1 : Math.max(1, Math.floor(input.courts)),
    plannedRounds: Math.max(1, Math.floor(input.plannedRounds)),
    // A ladder has no cycle to complete — you climb until the court booking
    // runs out — so a round is one game and the counter says so.
    gamesPerRound: !spec.cyclic
      ? 1
      : Math.max(1, Math.floor(input.gamesPerRound ?? defaultGamesPerRound(units, mode, split))),
    // Only a leaderboard-driven format has a "before the table takes over", so
    // everything else pins this at 1 rather than storing a number that would
    // silently do nothing.
    drawRounds: spec.supportsDrawRounds
      ? Math.max(1, Math.floor(input.drawRounds ?? 1) || 1)
      : 1,
    courtEndsAt: input.courtEndsAt ?? null,
    players,
    teams,
    rounds: [],
    currentRound: 0,
    knockout: null,
    // Sharing is opt-in: no code exists until somebody presses Share, so a
    // session that is never shared has nothing to leak.
    share: null,
    status: 'live',
    schemaVersion: SCHEMA_VERSION,
  };

  if (!canGenerateAny(base)) return base;

  if (isPrecomputed(base.format)) {
    // the whole schedule is known upfront
    return { ...base, rounds: buildScheduledRounds(base, base.plannedRounds, 0, deps.newId) };
  }
  // An adaptive format cannot be precomputed: game 1 depends on nothing, game 2
  // on the scoreline of game 1
  const first = nextAdaptiveRound(base, 0, deps.newId);
  return { ...base, rounds: first ? [first] : [] };
}

/**
 * A pair leaves or comes back as one. Both members follow the team flag so the
 * scoreboard dims them together and nothing can schedule half a team.
 */
function setTeamActive(
  state: State,
  t: Tournament,
  teamId: Id,
  active: boolean,
  deps: Deps,
): State {
  const team = t.teams.find((tm) => tm.id === teamId);
  if (!team || team.active === active) return state;
  // two pairs is the minimum for one court
  if (!active && activeTeams(t).length - 1 < 2) return state;

  const members = new Set<Id>(team.players);
  const withRoster: Tournament = {
    ...t,
    teams: t.teams.map((tm) => (tm.id === teamId ? { ...tm, active } : tm)),
    players: t.players.map((p) => (members.has(p.id) ? { ...p, active } : p)),
  };
  return rebuildAfterRosterChange(state, withRoster, deps);
}

function setScore(
  state: State,
  t: Tournament,
  action: Extract<Action, { type: 'SET_SCORE' }>,
): State {
  const round = t.rounds[action.roundIndex];
  if (!round) return state;
  const match = round.matches.find((m) => m.id === action.matchId);
  if (!match) return state;

  const clean = (v: number | null) =>
    v === null ? null : Math.max(0, Math.floor(v));
  const scoreA = clean(action.scoreA);
  const scoreB = clean(action.scoreB);
  if (match.scoreA === scoreA && match.scoreB === scoreB) return state;

  const rounds = t.rounds.map((r, i) =>
    i !== action.roundIndex
      ? r
      : { ...r, matches: r.matches.map((m) => (m.id === action.matchId ? { ...m, scoreA, scoreB } : m)) },
  );

  // Spec 9.6: a match that stopped early is accepted, never blocked — we only
  // note it so the UI can show a soft inline warning.
  let notice: Notice | null = null;
  if (t.scoring.mode === 'points' && scoreA !== null && scoreB !== null) {
    const total = scoreA + scoreB;
    if (total !== t.scoring.target) {
      notice = { kind: 'score-total-mismatch', matchId: action.matchId, total, target: t.scoring.target };
    }
  }

  return { tournament: { ...t, rounds }, notice };
}

/**
 * A roster change invalidates whatever has been drawn but not played.
 *
 * The immutable boundary is the current round IF any score has been entered —
 * that match is in flight, so it is frozen. An untouched current round has not
 * started yet, so the leaver's court can still be rebuilt. A precomputed format
 * rebuilds its whole remaining schedule; an adaptive one only ever has the one
 * round on court to fix.
 */
function rebuildAfterRosterChange(state: State, t: Tournament, deps: Deps): State {
  // A bracket is fixtures, not a rotation. Somebody leaving does not re-draw
  // the semi-finals; it is handled at the net, the way it would be in real life.
  if (t.status === 'finished' || t.knockout) {
    return { ...state, tournament: t };
  }
  if (isAdaptive(t.format)) return redrawUnstartedRound(state, t, deps);

  const current = t.rounds[t.currentRound];
  const started = roundStarted(current);
  const from = t.currentRound + (started ? 1 : 0);
  if (from >= t.plannedRounds) return { ...state, tournament: t };

  const rebuilt = buildScheduledRounds(t, t.plannedRounds - from, from, deps.newId);
  if (rebuilt.length === 0) {
    // The roster can no longer be drawn into courts at all. Keeping the old
    // schedule would be worse than having none: every remaining game would
    // still list whoever has gone home, and leave out whoever is standing
    // there. Drop the unplayable future instead — `blockingReason()` then has
    // a round to talk about and `generationProblem()` supplies the sentence.
    // The guards on the roster actions mean this should be unreachable from
    // the app; it is here for a session restored from an older row.
    const rounds = t.rounds.slice(0, Math.max(from, 1));
    return {
      tournament: {
        ...t,
        rounds,
        currentRound: Math.max(0, Math.min(t.currentRound, rounds.length - 1)),
      },
      notice: null,
    };
  }

  return {
    tournament: { ...t, rounds: [...t.rounds.slice(0, from), ...rebuilt] },
    notice: { kind: 'schedule-rebuilt', roundsFrom: from },
  };
}

/**
 * The adaptive half of a roster change: redraw the round on court if it has
 * not started.
 *
 * Without this the draw was frozen the moment it was made. Somebody who had
 * not turned up yet stayed on court one while somebody standing right there
 * sat out, and the only fix was to delete the session and set it up again.
 * Once a score is in, the game is real and is left alone; the change is picked
 * up by the next round, as it always was.
 */
function redrawUnstartedRound(state: State, t: Tournament, deps: Deps): State {
  const current = t.rounds[t.currentRound];
  if (roundStarted(current)) return { ...state, tournament: t };
  // A session created short of a court has no round yet; the first arrival
  // who makes it playable should produce one rather than a dead Next button.
  if (!current && t.currentRound !== t.rounds.length) return { ...state, tournament: t };

  const drawn = nextAdaptiveRound(t, t.currentRound, deps.newId);
  if (!drawn) return { ...state, tournament: t };

  // A clock already running belongs to the people on court, not to the draw.
  const startedAt = current?.matches[0]?.startedAt ?? null;
  const round: Round = current?.timer
    ? { ...drawn, timer: current.timer, matches: drawn.matches.map((m) => ({ ...m, startedAt })) }
    : drawn;

  return {
    tournament: { ...t, rounds: [...t.rounds.slice(0, t.currentRound), round] },
    notice: current ? { kind: 'round-redrawn', round: t.currentRound } : null,
  };
}

/**
 * Who played with and against whom, ignoring court order and ids — the part of
 * a draw a player would recognise. Two draws with the same signature are the
 * same night as far as anyone on court can tell.
 */
function drawSignature(round: Round): string {
  const side = (ids: readonly Id[]) => [...ids].sort().join('+');
  const matches = round.matches.map((m) => [side(m.teamA), side(m.teamB)].sort().join(' v ')).sort();
  return `${matches.join(' | ')} / ${side(round.resting)}`;
}

function applyTimer(
  state: State,
  t: Tournament,
  action: Extract<Action, { type: 'START_TIMER' | 'PAUSE_TIMER' | 'RESET_TIMER' }>,
  deps: Deps,
): State {
  const round = t.rounds[action.roundIndex];
  if (!round) return state;

  const now = deps.now();
  const timer =
    action.type === 'START_TIMER'
      ? startTimer(round.timer, now)
      : action.type === 'PAUSE_TIMER'
        ? pauseTimer(round.timer, now)
        : resetTimer();

  if (round.timer && timer === round.timer) return state;

  const rounds = t.rounds.map((r, i) => {
    if (i !== action.roundIndex) return r;
    return {
      ...r,
      timer,
      // stamp each court's start once, for the CSV export
      matches:
        action.type === 'START_TIMER'
          ? r.matches.map((m) => (m.startedAt === null ? { ...m, startedAt: now } : m))
          : r.matches,
    };
  });

  return { ...state, tournament: { ...t, rounds } };
}

export { isRoundComplete };
