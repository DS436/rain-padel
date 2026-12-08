import { describe, expect, it } from 'vitest';
import { computeStandings, computeTeamStandings } from '@/lib/standings';
import { finishLines, ordinal, superlatives } from '@/lib/awards';
import { buildProgression } from '@/lib/progression';
import { displayNames, playedRounds, resultsCsv, resultsText } from '@/lib/format';
import { buildHistory, isRoundComplete } from '@/lib/history';
import { dashboardStats, leaderboard, recentNights } from '@/lib/dashboard';
import { careerStats, type PlayerProfile } from '@/lib/players';
import { champion } from '@/lib/knockout';
import { decodeXmlText, interleave, parseFeed, relativeAge, safeLink } from '@/lib/news';
import { formatShareCode, normaliseShareCode } from '@/lib/share';
import type { Id, Match, Round, Tournament } from '@/lib/types';
import { makeMatch, makePlayers, makeRound, makeTeams, makeTournament } from '../fixtures';

/* ------------------------------- helpers ------------------------------- */

let mid = 0;
function mm(a: [Id, Id], b: [Id, Id], sa: number | null, sb: number | null, court = 0): Match {
  return makeMatch({ id: `e${mid++}`, teamA: a, teamB: b, scoreA: sa, scoreB: sb, courtIndex: court });
}
function rounds(...games: Match[][]): Round[] {
  return games.map((matches, index) => makeRound({ index, matches }));
}

/** Tiny deterministic LCG so the fuzz cases are reproducible. */
function lcg(seed: number): () => number {
  let s = seed >>> 0;
  return () => ((s = (Math.imul(s, 1664525) + 1013904223) >>> 0) / 2 ** 32);
}

function shuffle<T>(xs: T[], r: () => number): T[] {
  const a = [...xs];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(r() * (i + 1));
    [a[i], a[j]] = [a[j]!, a[i]!];
  }
  return a;
}

/** A random individual night: n players, c courts, g games, some unscored, some draws, some 0-0. */
function randomNight(seed: number, n = 9, c = 2, g = 12): Tournament {
  const r = lcg(seed);
  const players = makePlayers(n);
  const out: Round[] = [];
  for (let gi = 0; gi < g; gi++) {
    const order = shuffle(players.map((p) => p.id), r);
    const courts = Math.min(c, Math.floor(n / 4));
    const matches: Match[] = [];
    for (let k = 0; k < courts; k++) {
      const [a, b, cc, d] = order.slice(k * 4, k * 4 + 4) as [Id, Id, Id, Id];
      const roll = r();
      let sa: number | null;
      let sb: number | null;
      if (roll < 0.1) [sa, sb] = [null, null];
      else if (roll < 0.15) [sa, sb] = [0, 0];
      else if (roll < 0.25) [sa, sb] = [12, 12];
      else {
        sa = Math.floor(r() * 25);
        sb = 24 - sa;
      }
      matches.push(mm([a, b], [cc, d], sa, sb, k));
    }
    out.push(makeRound({ index: gi, matches, resting: order.slice(courts * 4) }));
  }
  return makeTournament({ id: `fuzz-${seed}`, players, rounds: out });
}

/* ============================== standings ============================== */

describe('standings: bookkeeping invariants (fuzzed)', () => {
  for (const seed of [1, 2, 3, 42, 99, 1234, 777, 2026]) {
    it(`W+D+L = P, diffs sum to zero, totals match the scores (seed ${seed})`, () => {
      const t = randomNight(seed);
      const rows = computeStandings(t);

      let scoredMatches = 0;
      let pointsFromScores = 0;
      for (const round of t.rounds) {
        for (const m of round.matches) {
          if (m.scoreA === null || m.scoreB === null) continue;
          scoredMatches += 1;
          pointsFromScores += 2 * (m.scoreA + m.scoreB);
        }
      }

      for (const r of rows) {
        expect(r.wins + r.draws + r.losses, r.name).toBe(r.played);
        expect(Number.isFinite(r.points)).toBe(true);
      }
      expect(rows.reduce((s, r) => s + (r.points - r.conceded), 0)).toBe(0);
      expect(rows.reduce((s, r) => s + r.points, 0)).toBe(pointsFromScores);
      expect(rows.reduce((s, r) => s + r.played, 0)).toBe(scoredMatches * 4);
      // wins and losses pair up across a match: 2 winners per 2 losers
      expect(rows.reduce((s, r) => s + r.wins, 0)).toBe(rows.reduce((s, r) => s + r.losses, 0));
      // positions are 1..n with no gaps or repeats
      expect(rows.map((r) => r.position)).toEqual(rows.map((_, i) => i + 1));
      // sorted on points descending
      for (let i = 1; i < rows.length; i++) expect(rows[i - 1]!.points).toBeGreaterThanOrEqual(rows[i]!.points);
    });
  }

  it('is unaffected by the order in which rounds or matches are stored', () => {
    const t = randomNight(5);
    const reversed = {
      ...t,
      rounds: [...t.rounds].reverse().map((r) => ({ ...r, matches: [...r.matches].reverse() })),
    };
    expect(computeStandings(reversed)).toEqual(computeStandings(t));
  });
});

describe('standings: edge results', () => {
  it('counts a 0-0 as a played draw for all four, and nothing else', () => {
    const t = makeTournament({ players: makePlayers(4), rounds: rounds([mm(['p0', 'p1'], ['p2', 'p3'], 0, 0)]) });
    for (const r of computeStandings(t)) {
      expect(r).toMatchObject({ points: 0, conceded: 0, played: 1, wins: 0, draws: 1, losses: 0 });
    }
  });

  it('ignores half-entered scores (one side null) entirely', () => {
    const t = makeTournament({
      players: makePlayers(4),
      rounds: rounds([mm(['p0', 'p1'], ['p2', 'p3'], 14, null)], [mm(['p0', 'p2'], ['p1', 'p3'], null, 7)]),
    });
    for (const r of computeStandings(t)) {
      expect(r).toMatchObject({ points: 0, conceded: 0, played: 0, wins: 0, draws: 0, losses: 0 });
    }
    expect(playedRounds(t)).toBe(0);
  });

  it('a session with zero scored games ranks everyone in entry order on zeroes', () => {
    const t = makeTournament({
      players: makePlayers(6),
      rounds: rounds([mm(['p5', 'p4'], ['p3', 'p2'], null, null)]),
    });
    const rows = computeStandings(t);
    expect(rows.map((r) => r.playerId)).toEqual(['p0', 'p1', 'p2', 'p3', 'p4', 'p5']);
    expect(rows.every((r) => r.points === 0 && r.played === 0)).toBe(true);
  });

  it('a player who only rested sits on a clean zero line and below anyone who scored', () => {
    const players = makePlayers(5);
    const t = makeTournament({
      players,
      rounds: [makeRound({ index: 0, matches: [mm(['p0', 'p1'], ['p2', 'p3'], 1, 23)], resting: ['p4'] })],
    });
    const rows = computeStandings(t);
    const rest = rows.find((r) => r.playerId === 'p4')!;
    expect(rest).toMatchObject({ points: 0, played: 0, wins: 0, draws: 0, losses: 0 });
    expect(rest.position).toBe(5);
  });

  it('a rester on 0 ranks above someone who lost 0-24 (same points, better diff)', () => {
    const t = makeTournament({
      players: makePlayers(5),
      rounds: [makeRound({ index: 0, matches: [mm(['p0', 'p1'], ['p2', 'p3'], 24, 0)], resting: ['p4'] })],
    });
    const rows = computeStandings(t);
    expect(rows.map((r) => r.playerId)).toEqual(['p0', 'p1', 'p4', 'p2', 'p3']);
  });

  it('dropped-out players stay ranked by their points, not shoved to the bottom', () => {
    const players = makePlayers(4).map((p) => (p.id === 'p0' ? { ...p, active: false } : p));
    const t = makeTournament({ players, rounds: rounds([mm(['p0', 'p1'], ['p2', 'p3'], 20, 4)]) });
    const rows = computeStandings(t);
    expect(rows[0]!.playerId).toBe('p0');
    expect(rows[0]!.active).toBe(false);
  });

  it('huge scores add exactly', () => {
    const big = 1_000_000_000;
    const t = makeTournament({
      players: makePlayers(4),
      rounds: rounds([mm(['p0', 'p1'], ['p2', 'p3'], big, big - 1)], [mm(['p0', 'p1'], ['p2', 'p3'], big, 0)]),
    });
    const p0 = computeStandings(t).find((r) => r.playerId === 'p0')!;
    expect(p0.points).toBe(2 * big);
    expect(p0.conceded).toBe(big - 1);
  });

  it('time-mode scoring ranks exactly like points-mode on the same numbers', () => {
    const base = randomNight(11);
    const timed = { ...base, scoring: { mode: 'time' as const, minutes: 12 } };
    expect(computeStandings(timed)).toEqual(computeStandings(base));
  });

  it('a score that references an unregistered id does not crash and credits only real players', () => {
    const t = makeTournament({ players: makePlayers(3), rounds: rounds([mm(['p0', 'p1'], ['p2', 'ghost'], 14, 10)]) });
    const rows = computeStandings(t);
    expect(rows).toHaveLength(3);
    expect(rows.find((r) => r.playerId === 'p2')!.points).toBe(10);
  });

  it('tiebreak chain: every level reached in one table', () => {
    const t = makeTournament({
      players: makePlayers(8),
      rounds: rounds(
        [mm(['p0', 'p1'], ['p2', 'p3'], 24, 12), mm(['p4', 'p5'], ['p6', 'p7'], 12, 12, 1)],
        [mm(['p2', 'p4'], ['p6', 'p3'], 12, 0)],
      ),
    });
    const rows = computeStandings(t);
    // p0,p1: 24/1; p2: 24/2; p4: 24/2 diff 24-12=12, p2 diff 24-24=0 -> p4 above p2
    // p3: 12/2, p5: 12/1, p6: 12/2, p7: 12/1
    // p5 & p7: 12/1 diff 0 -> entry order p5, p7
    // p3: 12 pts conceded 24+12=36 diff -24 ; p6: 12 pts conceded 12+12=24 diff -12 -> p6 above p3
    expect(rows.map((r) => r.playerId)).toEqual(['p0', 'p1', 'p4', 'p2', 'p5', 'p7', 'p6', 'p3']);
  });
});

describe('standings: teams mode', () => {
  it('a pair row always equals each of its members\' individual rows', () => {
    const { players, teams } = makeTeams(4);
    const r = lcg(9);
    const games: Match[][] = [];
    for (let g = 0; g < 8; g++) {
      const order = shuffle(teams, r);
      const s = Math.floor(r() * 25);
      games.push([
        mm(order[0]!.players, order[1]!.players, s, 24 - s),
        // second court lists the pair members reversed to exercise the key
        mm(
          [order[2]!.players[1], order[2]!.players[0]],
          order[3]!.players,
          g % 3 === 0 ? null : s,
          g % 3 === 0 ? null : s,
          1,
        ),
      ]);
    }
    const t = makeTournament({ mode: 'teams', players, teams, rounds: rounds(...games) });
    const ind = new Map(computeStandings(t).map((row) => [row.playerId, row] as const));
    for (const row of computeTeamStandings(t)) {
      for (const pid of row.players) {
        const p = ind.get(pid)!;
        expect({ ...p, position: 0, playerId: '', name: '', active: true }).toEqual({
          position: 0,
          playerId: '',
          name: '',
          active: true,
          points: row.points,
          conceded: row.conceded,
          played: row.played,
          wins: row.wins,
          draws: row.draws,
          losses: row.losses,
        });
      }
      expect(row.wins + row.draws + row.losses).toBe(row.played);
    }
  });

  it('a pair that never played is listed on a zero line', () => {
    const { players, teams } = makeTeams(3);
    const t = makeTournament({
      mode: 'teams',
      players,
      teams,
      rounds: rounds([mm(teams[0]!.players, teams[1]!.players, 10, 14)]),
    });
    const rows = computeTeamStandings(t);
    expect(rows.map((r) => r.teamId)).toEqual(['t1', 't0', 't2']);
    expect(rows[2]).toMatchObject({ points: 0, played: 0, wins: 0, draws: 0, losses: 0 });
  });
});

/* ================================ awards =============================== */

const NUMBERISH = /NaN|Infinity|undefined|null/;

describe('awards: degenerate nights', () => {
  it('no players at all: no lines, no awards, no throw', () => {
    const t = makeTournament({ players: [] });
    const rows = computeStandings(t);
    const prog = buildProgression(t);
    expect(finishLines(t, rows, prog)).toEqual([]);
    expect(superlatives(t, rows, prog)).toEqual([]);
  });

  it('one game only: nothing reads NaN or Infinity', () => {
    const t = makeTournament({ players: makePlayers(4), rounds: rounds([mm(['p0', 'p1'], ['p2', 'p3'], 14, 10)]) });
    const rows = computeStandings(t);
    const prog = buildProgression(t);
    for (const l of finishLines(t, rows, prog)) expect(l.line).not.toMatch(NUMBERISH);
    for (const s of superlatives(t, rows, prog)) expect(`${s.title} ${s.detail} ${s.name}`).not.toMatch(NUMBERISH);
  });

  it('every game 0-0: no "biggest game" of zero, and no NaN anywhere', () => {
    const t = makeTournament({
      players: makePlayers(4),
      rounds: rounds(
        [mm(['p0', 'p1'], ['p2', 'p3'], 0, 0)],
        [mm(['p0', 'p2'], ['p1', 'p3'], 0, 0)],
        [mm(['p0', 'p3'], ['p1', 'p2'], 0, 0)],
      ),
    });
    const rows = computeStandings(t);
    const prog = buildProgression(t);
    const awards = superlatives(t, rows, prog);
    expect(awards.find((a) => a.key === 'hammer')).toBeUndefined();
    expect(awards.find((a) => a.key === 'rollercoaster')).toBeUndefined();
    for (const s of awards) expect(s.detail).not.toMatch(NUMBERISH);
  });

  it('everyone tied: no rollercoaster, no climber/faller, no streak', () => {
    const t = makeTournament({
      players: makePlayers(4),
      rounds: rounds(
        [mm(['p0', 'p1'], ['p2', 'p3'], 12, 12)],
        [mm(['p0', 'p2'], ['p1', 'p3'], 12, 12)],
        [mm(['p0', 'p3'], ['p1', 'p2'], 12, 12)],
      ),
    });
    const keys = superlatives(t, computeStandings(t), buildProgression(t)).map((a) => a.key);
    expect(keys).not.toContain('rollercoaster');
    expect(keys).not.toContain('climber');
    expect(keys).not.toContain('faller');
    expect(keys).not.toContain('streak');
    expect(keys).not.toContain('iron');
  });

  for (const seed of [3, 17, 31, 64, 128]) {
    it(`fuzzed nights produce clean copy (seed ${seed})`, () => {
      const t = randomNight(seed, 11, 2, 9);
      const rows = computeStandings(t);
      const prog = buildProgression(t);
      const lines = finishLines(t, rows, prog);
      expect(lines.map((l) => l.playerId)).toEqual(rows.map((r) => r.playerId));
      for (const l of lines) {
        expect(l.line).not.toMatch(NUMBERISH);
        expect(l.line).not.toMatch(/\{[a-z]+\}/); // every placeholder filled
      }
      for (const s of superlatives(t, rows, prog)) {
        expect(s.detail).not.toMatch(NUMBERISH);
        expect(s.name).not.toBe('');
      }
      // at most one of each award
      const keys = superlatives(t, rows, prog).map((s) => s.key);
      expect(new Set(keys).size).toBe(keys.length);
      // exactly one champion and at most one wooden spoon
      expect(lines.filter((l) => l.badge === 'Champion').length).toBeLessThanOrEqual(1);
      expect(lines.filter((l) => l.badge === 'Wooden spoon').length).toBeLessThanOrEqual(1);
    });
  }

  // BUG (lib/progression.ts:88,102-109, surfaced by lib/awards.ts:223-230).
  // `drift` compares the halfway rank from the chart (running total only, ties
  // broken by entry order) against the final position from computeStandings
  // (points -> per-game -> diff -> entry). On a ONE-game night "halfway" IS the
  // last game, yet two players level on points with different diffs come out
  // with a drift of +/-2, so the Results screen hands out "Climber of the night:
  // Up 2 places since halfway" and "Long way down" for a night of one game.
  it.fails('one game cannot produce a climber or a faller', () => {
    const t = makeTournament({
      players: makePlayers(8),
      rounds: rounds([mm(['p0', 'p1'], ['p2', 'p3'], 14, 10), mm(['p4', 'p5'], ['p6', 'p7'], 14, 0, 1)]),
    });
    const keys = superlatives(t, computeStandings(t), buildProgression(t)).map((a) => a.key);
    expect(keys).not.toContain('climber');
    expect(keys).not.toContain('faller');
  });

  it('ordinal handles the teens and the hundreds', () => {
    expect([1, 2, 3, 4, 11, 12, 13, 21, 22, 23, 101, 111, 112, 113, 0].map(ordinal)).toEqual([
      '1st', '2nd', '3rd', '4th', '11th', '12th', '13th', '21st', '22nd', '23rd', '101st', '111th', '112th', '113th', '0th',
    ]);
  });
});

/* ======================== results text / WhatsApp ======================= */

const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

describe('results text', () => {
  it('an empty session (no players, no rounds) renders without throwing in both shapes', () => {
    const t = makeTournament({ players: [] });
    expect(resultsText(t)).toContain('0 games');
    expect(resultsText(t, 'table')).toContain('```');
  });

  it('draw column and legend appear only when a draw happened', () => {
    const noDraw = makeTournament({ players: makePlayers(4), rounds: rounds([mm(['p0', 'p1'], ['p2', 'p3'], 14, 10)]) });
    expect(resultsText(noDraw)).not.toMatch(/\dD\b/);
    expect(resultsText(noDraw)).not.toContain('D drew');
    expect(resultsText(noDraw, 'table')).not.toMatch(/ D /);

    const draw = { ...noDraw, rounds: rounds([mm(['p0', 'p1'], ['p2', 'p3'], 12, 12)]) };
    expect(resultsText(draw)).toContain('1D');
    expect(resultsText(draw)).toContain('D drew');
    expect(resultsText(draw, 'table')).toMatch(/ D /);
  });

  it('a 0-0 counts as a draw in the copy', () => {
    const t = makeTournament({ players: makePlayers(4), rounds: rounds([mm(['p0', 'p1'], ['p2', 'p3'], 0, 0)]) });
    expect(resultsText(t)).toContain('0W 1D 0L');
  });

  it('32 players: one line per player plus header/footer, every table row the same width', () => {
    const t = randomNight(8, 32, 8, 6);
    const list = resultsText(t).split('\n');
    expect(list).toHaveLength(3 + 32 + 2);
    const table = resultsText(t, 'table').split('\n');
    const start = table.indexOf('```');
    const body = table.slice(start + 1, table.lastIndexOf('```'));
    expect(body).toHaveLength(33);
    expect(new Set(body.map((l) => l.length)).size).toBe(1);
  });

  it('table rows stay aligned when somebody left early', () => {
    const t = randomNight(4, 9, 2, 5);
    t.players[3] = { ...t.players[3]!, active: false };
    const table = resultsText(t, 'table').split('\n');
    const body = table.slice(table.indexOf('```') + 1, table.lastIndexOf('```'));
    expect(new Set(body.map((l) => l.length)).size).toBe(1);
    expect(table.at(-1)).toBe('* left early');
  });

  it('time-mode header reads as minutes', () => {
    const t = makeTournament({ scoring: { mode: 'time', minutes: 15 }, players: makePlayers(4) });
    expect(resultsText(t).split('\n')[1]).toContain('15 min rounds');
  });

  it('names with markdown-ish or special characters come through verbatim in the list', () => {
    const players = [
      { id: 'p0', name: '*Bold* _it_', active: true },
      { id: 'p1', name: 'O\'Neil "Big"', active: true },
      { id: 'p2', name: '🎾 Ace', active: true },
      { id: 'p3', name: 'Zoë', active: true },
    ];
    const t = makeTournament({ players, rounds: rounds([mm(['p0', 'p1'], ['p2', 'p3'], 14, 10)]) });
    const text = resultsText(t);
    for (const p of players) expect(text).toContain(p.name);
    expect(text).not.toMatch(LONE_SURROGATE);
  });

  // BUG (lib/format.ts:204, `shorten`). Truncation slices UTF-16 code units, so
  // an emoji that straddles the 11th character is cut in half and the paste
  // carries a lone surrogate — WhatsApp shows it as a replacement box/"?".
  it.fails('table truncation never splits an emoji in half', () => {
    const players = [
      { id: 'p0', name: 'Abcdefghij😀xyz', active: true },
      ...makePlayers(4).slice(1),
    ];
    const t = makeTournament({ players, rounds: rounds([mm(['p0', 'p1'], ['p2', 'p3'], 14, 10)]) });
    expect(resultsText(t, 'table')).not.toMatch(LONE_SURROGATE);
  });

  // BUG (lib/format.ts:204 + displayNames). Clashing names are disambiguated
  // with a " 1"/" 2" suffix, but the table then cuts at 12 characters, which
  // chops the suffix off any clashing name of 11+ characters — both rows read
  // "Christopher…" and the paste no longer says which one is which.
  it.fails('two clashing long names stay distinguishable in the table', () => {
    const players = [
      { id: 'p0', name: 'Christopher', active: true },
      { id: 'p1', name: 'Christopher', active: true },
      { id: 'p2', name: 'Sam', active: true },
      { id: 'p3', name: 'Ana', active: true },
    ];
    const t = makeTournament({ players, rounds: rounds([mm(['p0', 'p2'], ['p1', 'p3'], 14, 10)]) });
    const table = resultsText(t, 'table').split('\n');
    const rowOf = (pos: number) => table.find((l) => l.trimStart().startsWith(`${pos} `))!;
    const nameCell = (l: string) => l.trim().split(/\s{2,}/)[1];
    const christophers = [1, 2, 3, 4].map(rowOf).filter((l) => l.includes('Christ'));
    expect(christophers).toHaveLength(2);
    expect(nameCell(christophers[0]!)).not.toBe(nameCell(christophers[1]!));
  });

  // BUG (lib/format.ts:183-198). In a fixed-pairs night the pair is the unit
  // (the standings screen ranks pairs), but the copy ranks the individual rows,
  // so the two partners who won together are pasted as 🥇 and 🥈 and the
  // runner-up pair as 🥉 and "4.". FinishView's podium has the same problem.
  it.fails('teams mode: partners who won together do not get different medals', () => {
    const { players, teams } = makeTeams(2);
    const t = makeTournament({
      mode: 'teams',
      players,
      teams,
      rounds: rounds([mm(teams[0]!.players, teams[1]!.players, 14, 10)]),
    });
    const text = resultsText(t);
    // Player 0 and Player 1 are one pair; one of them must not be "runner-up"
    expect(text).not.toMatch(/🥈 Player 1\b/);
  });

  it('CSV difference column sums to zero and rows match standings', () => {
    const t = randomNight(21);
    const lines = resultsCsv(t).split('\r\n').slice(1);
    const diffs = lines.map((l) => Number(l.split(',')[4]));
    expect(diffs.reduce((a, b) => a + b, 0)).toBe(0);
    expect(lines).toHaveLength(t.players.length);
  });

  it('displayNames numbers clashing names case/space-insensitively and leaves the rest', () => {
    const names = displayNames([
      { id: 'a', name: 'Ahmed' },
      { id: 'b', name: ' ahmed ' },
      { id: 'c', name: 'Sara' },
    ]);
    expect(names.get('a')).toBe('Ahmed 1');
    expect(names.get('b')).toBe(' ahmed  2');
    expect(names.get('c')).toBe('Sara');
  });
});

/* ======================== knockout vs the copy ======================== */

describe('a night decided by a final', () => {
  /**
   * Teams: t0 wins both group games, then loses the final to t1. The Results
   * screen (FinishView) says "Team 1 take the title" because champion() reads
   * the final; the copy and the home-screen "Recent" row read the points table.
   */
  function koNight(): Tournament {
    const { players, teams } = makeTeams(2);
    return makeTournament({
      id: 'ko',
      mode: 'teams',
      players,
      teams,
      status: 'finished',
      rounds: rounds(
        [mm(teams[0]!.players, teams[1]!.players, 20, 4)],
        [mm(teams[0]!.players, teams[1]!.players, 20, 4)],
        [mm(teams[0]!.players, teams[1]!.players, 5, 7)],
      ),
      knockout: {
        size: 2,
        fromGame: 2,
        thirdPlace: false,
        pairs: [
          { seed: 1, name: 'Team 0', players: teams[0]!.players },
          { seed: 2, name: 'Team 1', players: teams[1]!.players },
        ],
      },
    });
  }

  it('the fixture really is won by Team 1 in the final', () => {
    expect(champion(koNight())!.name).toBe('Team 1');
  });

  // BUG (lib/dashboard.ts:263-275). recentNights names the points leader as
  // the night's winner even when a final was played and lost, so the home
  // screen "Recent" row contradicts the Results screen headline.
  it.fails('Recent names the pair that won the final', () => {
    const night = recentNights([koNight()])[0]!;
    expect(['Player 2', 'Player 3', 'Team 1']).toContain(night.winner);
  });

  // BUG (lib/format.ts:183-198). The WhatsApp copy has no notion of the
  // bracket: it medals the points leader and never mentions who won the final.
  it.fails('the copied results say who won the final', () => {
    const text = resultsText(koNight());
    expect(text).toMatch(/Team 1|Player 2 & Player 3/);
  });
});

/* ======================== history ======================== */

describe('history', () => {
  it('upToExclusive = 0 really means nothing (no ?? / || slip)', () => {
    const t = randomNight(2);
    const h = buildHistory(t, 0);
    expect(h.played.size + h.partnered.size + h.opposed.size + h.rested.size).toBe(0);
  });

  it('a round with no matches is never complete', () => {
    expect(isRoundComplete(makeRound({ index: 0, matches: [] }))).toBe(false);
  });

  it('a 0-0 round is complete (zero is a score, not a blank)', () => {
    expect(isRoundComplete(makeRound({ index: 0, matches: [mm(['a', 'b'], ['c', 'd'], 0, 0)] }))).toBe(true);
  });
});

/* ======================== dashboard / career ======================== */

const DAY = 864e5;

function quick(id: string, createdAt: number, scored = true, over: Partial<Tournament> = {}): Tournament {
  return makeTournament({
    id,
    createdAt,
    players: makePlayers(4),
    rounds: rounds([mm(['p0', 'p1'], ['p2', 'p3'], scored ? 14 : null, scored ? 10 : null)]),
    ...over,
  });
}

describe('dashboard totals', () => {
  it('points total equals the sum of every player\'s standings points', () => {
    const ts = [randomNight(1), randomNight(2), randomNight(3)].map((t, i) => ({ ...t, id: `n${i}` }));
    const viaStandings = ts.reduce((s, t) => s + computeStandings(t).reduce((a, r) => a + r.points, 0), 0);
    expect(dashboardStats(ts).points).toBe(viaStandings);
  });

  it('a session whose only "scores" are half-entered is not a night', () => {
    const t = makeTournament({ players: makePlayers(4), rounds: rounds([mm(['p0', 'p1'], ['p2', 'p3'], 10, null)]) });
    expect(dashboardStats([t]).nights).toBe(0);
  });

  // Minor / currently unreachable from the UI (ScoreStepper always sends both
  // sides), but the reducer's SET_SCORE accepts it. recentNights filters on
  // `scoreA !== null` only (lib/dashboard.ts:264) while dashboardStats and
  // careerStats need both scores, so a half-entered night is listed in Recent
  // with no winner although it is not counted as a night.
  it.fails('Recent and the night count agree on a half-entered session', () => {
    const t = makeTournament({ players: makePlayers(4), rounds: rounds([mm(['p0', 'p1'], ['p2', 'p3'], 10, null)]) });
    expect(recentNights([t]).length).toBe(dashboardStats([t]).nights);
  });

  it('unscored and finished/live sessions: live counts both, nights only scored', () => {
    const stats = dashboardStats([
      quick('a', 0, false, { status: 'live' }),
      quick('b', DAY, true, { status: 'finished' }),
      quick('c', 2 * DAY, true, { status: 'live' }),
    ]);
    expect(stats.live).toBe(2);
    expect(stats.nights).toBe(2);
  });
});

describe('week streak across real calendar weeks', () => {
  it('year boundary: last week of December into first of January is a run', () => {
    const stats = dashboardStats([
      quick('a', Date.parse('2026-12-22T19:00:00Z')),
      quick('b', Date.parse('2026-12-29T19:00:00Z')),
      quick('c', Date.parse('2027-01-05T19:00:00Z')),
    ]);
    expect(stats.streakWeeks).toBe(3);
  });

  it('weekly sessions at the same local time across a DST change stay a run', () => {
    // London: 19:00 BST = 18:00Z, 19:00 GMT = 19:00Z. Clocks went back 25 Oct 2026.
    const stats = dashboardStats([
      quick('a', Date.parse('2026-10-13T18:00:00Z')),
      quick('b', Date.parse('2026-10-20T18:00:00Z')),
      quick('c', Date.parse('2026-10-27T19:00:00Z')),
    ]);
    expect(stats.streakWeeks).toBe(3);
  });

  // BUG (lib/dashboard.ts:81, `Math.floor(createdAt / WEEK_MS)`). Epoch weeks
  // start on THURSDAY 00:00 UTC (1 Jan 1970 was a Thursday), not Monday, so
  // "consecutive calendar weeks" is measured Thu–Wed. Tuesday 3 Nov and
  // Friday 13 Nov 2026 are in consecutive Mon–Sun weeks but land two buckets
  // apart, so the streak shows 1 instead of 2.
  it.fails('a Tuesday then the next week\'s Friday is a two-week streak', () => {
    const stats = dashboardStats([
      quick('a', Date.parse('2026-11-03T19:00:00Z')),
      quick('b', Date.parse('2026-11-13T19:00:00Z')),
    ]);
    expect(stats.streakWeeks).toBe(2);
  });

  // Same root cause, other direction: Wednesday and the next day (Thursday)
  // are in one Mon–Sun week but are counted as two consecutive weeks.
  it.fails('a Wednesday and the following Thursday are the same week', () => {
    const stats = dashboardStats([
      quick('a', Date.parse('2026-11-04T19:00:00Z')),
      quick('b', Date.parse('2026-11-05T19:00:00Z')),
    ]);
    expect(stats.streakWeeks).toBe(1);
  });
});

describe('career stats', () => {
  const squad: PlayerProfile[] = [
    { id: 'sqA', name: 'Ahmed', createdAt: 0, archived: false },
    { id: 'sqB', name: 'Sara', createdAt: 0, archived: false },
  ];

  it('the same profile across several sessions folds into one record, newest first', () => {
    const mk = (id: string, at: number, sa: number) =>
      makeTournament({
        id,
        createdAt: at,
        players: [
          { id: 'x0', name: 'Ahmed', active: true, profileId: 'sqA' },
          { id: 'x1', name: 'B', active: true },
          { id: 'x2', name: 'C', active: true },
          { id: 'x3', name: 'D', active: true },
        ],
        rounds: rounds([mm(['x0', 'x1'], ['x2', 'x3'], sa, 24 - sa)]),
      });
    const stats = careerStats(squad, [mk('old', 1, 20), mk('new', 2, 4)]).get('sqA')!;
    expect(stats.sessions).toBe(2);
    expect(stats.games).toBe(2);
    expect(stats.points).toBe(24);
    expect(stats.wins + stats.draws + stats.losses).toBe(stats.games);
    expect(stats.form.map((f) => f.tournamentId)).toEqual(['new', 'old']);
    expect(stats.average).toBe(12);
  });

  it('a player with no profileId and no matching name is simply not counted', () => {
    const t = quick('a', 0);
    const stats = careerStats(squad, [t]);
    expect(stats.get('sqA')!.sessions).toBe(0);
  });

  // BUG (lib/players.ts:99). The name fallback ("only for sessions recorded
  // before the squad existed") is applied to every row, so a second, typed-in
  // "Ahmed" in a night where the squad Ahmed was picked is ALSO credited to the
  // squad Ahmed: one night becomes two sessions and the other man's games and
  // points are added on. Two Ahmeds in one group is the case spec 9.8 exists for.
  it.fails('a typed namesake does not double-count onto the picked profile', () => {
    const t = makeTournament({
      players: [
        { id: 'x0', name: 'Ahmed', active: true, profileId: 'sqA' },
        { id: 'x1', name: 'Ahmed', active: true },
        { id: 'x2', name: 'C', active: true },
        { id: 'x3', name: 'D', active: true },
      ],
      rounds: rounds([mm(['x0', 'x2'], ['x1', 'x3'], 14, 10)]),
    });
    const a = careerStats(squad, [t]).get('sqA')!;
    expect(a.sessions).toBe(1);
    expect(a.games).toBe(1);
    expect(a.points).toBe(14);
  });

  // BUG (lib/players.ts:111-112). Titles/podiums read row.position from the
  // individual table. In teams mode both partners hold identical numbers, so
  // entry order puts one at 1st and the other at 2nd: only one of the two
  // people who won the night gets the title, and the runner-up pair's second
  // member (4th) misses the podium.
  it.fails('teams mode: both members of the winning pair get the title', () => {
    const t = makeTournament({
      mode: 'teams',
      players: [
        { id: 'x0', name: 'Ahmed', active: true, profileId: 'sqA' },
        { id: 'x1', name: 'Sara', active: true, profileId: 'sqB' },
        { id: 'x2', name: 'C', active: true },
        { id: 'x3', name: 'D', active: true },
      ],
      teams: [
        { id: 't0', name: 'AS', players: ['x0', 'x1'], active: true },
        { id: 't1', name: 'CD', players: ['x2', 'x3'], active: true },
      ],
      rounds: rounds([mm(['x0', 'x1'], ['x2', 'x3'], 14, 10)]),
    });
    const stats = careerStats(squad, [t]);
    expect(stats.get('sqA')!.titles).toBe(1);
    expect(stats.get('sqB')!.titles).toBe(1);
  });

  it('leaderboard shares a place on a tie and skips the next (1,1,3)', () => {
    const profiles: PlayerProfile[] = ['a', 'b', 'c'].map((id) => ({ id, name: id, createdAt: 0, archived: false }));
    const s = (points: number) => ({
      profileId: '',
      sessions: 3,
      games: 3,
      points,
      conceded: 0,
      wins: 0,
      draws: 0,
      losses: 0,
      titles: 0,
      podiums: 0,
      average: points / 3,
      lastPlayed: null,
      form: [],
    });
    const stats = new Map([
      ['a', s(30)],
      ['b', s(30)],
      ['c', s(15)],
    ]);
    expect(leaderboard(profiles, stats, 'points').ranked.map((r) => r.position)).toEqual([1, 1, 3]);
  });
});

/* ======================== news ======================== */

describe('news edge cases', () => {
  it('double-encoded entities are decoded once only (&amp;lt; stays as text "&lt;")', () => {
    expect(decodeXmlText('a &amp;lt; b')).toBe('a &lt; b');
  });

  // BUG (lib/news.ts:62-68, low impact). Entities are decoded BEFORE tags are
  // stripped, so an escaped literal "<" ... ">" in a headline is read as a tag
  // and the words between them vanish.
  it.fails('an escaped "<" and ">" in a headline are kept as text', () => {
    expect(decodeXmlText('Ranking: 3 &lt; 5 &gt; 1')).toBe('Ranking: 3 < 5 > 1');
  });

  it('rejects javascript:, data: and protocol-relative junk', () => {
    expect(safeLink('javascript:alert(1)')).toBeNull();
    expect(safeLink(' JaVaScRiPt:alert(1)')).toBeNull();
    expect(safeLink('data:text/html,hi')).toBeNull();
    expect(safeLink('//evil.example')).toBeNull();
  });

  it('an item with a javascript: link and a good guid falls back to the guid', () => {
    const xml =
      '<rss><channel><item><title>T</title><link>javascript:alert(1)</link><guid>https://ok.example/p</guid></item></channel></rss>';
    expect(parseFeed(xml, { source: 'S', url: 'u' })[0]!.link).toBe('https://ok.example/p');
  });

  it('interleave copes with uneven and empty lists', () => {
    const it_ = (t: string) => ({ title: t, link: 'https://x', source: 's', published: null });
    expect(interleave([[it_('a1'), it_('a2'), it_('a3')], [], [it_('c1')]]).map((i) => i.title)).toEqual([
      'a1', 'c1', 'a2', 'a3',
    ]);
  });

  it('ages at the unit boundaries', () => {
    const now = 1_000_000_000_000;
    const M = 60_000;
    expect(relativeAge(now - 59 * M, now)).toBe('59m ago');
    expect(relativeAge(now - 60 * M, now)).toBe('1h ago');
    expect(relativeAge(now - 23 * 60 * M, now)).toBe('23h ago');
    expect(relativeAge(now - 24 * 60 * M, now)).toBe('1d ago');
    expect(relativeAge(now - 6 * 24 * 60 * M, now)).toBe('6d ago');
    expect(relativeAge(now - 7 * 24 * 60 * M, now)).toBe('1w ago');
    expect(relativeAge(now, now)).toBe('1m ago');
    expect(relativeAge(now + 5 * M, now)).toBe('just now');
  });
});

/* ======================== share codes ======================== */

describe('share codes', () => {
  it('rejects look-alike characters rather than guessing', () => {
    expect(normaliseShareCode('K7M-4QO')).toBeNull(); // O is not in the alphabet
    expect(normaliseShareCode('k7m 4qd')).toBe('K7M4QD');
    expect(normaliseShareCode('')).toBeNull();
    expect(normaliseShareCode('K7M-4QD-')).toBe('K7M4QD');
  });
  it('formats a six-character code with one dash', () => {
    expect(formatShareCode('K7M4QD')).toBe('K7M-4QD');
  });
});
