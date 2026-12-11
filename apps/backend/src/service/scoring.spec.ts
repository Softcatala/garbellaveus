import { ADJECTIVES, ANIMALS, aliasFor, pickAlias } from './player-names';
import {
  ScoredVote,
  buildConsensus,
  goalProgress,
  isPlayerUsername,
  isSuspect,
  judge,
  levelFor,
  pointsForLevel,
  scorePlayer,
} from './scoring';

const U1 = '11111111-1111-4111-8111-111111111111';
const U2 = '22222222-2222-4222-8222-222222222222';
const U3 = '33333333-3333-4333-8333-333333333333';

const vote = (over: Partial<ScoredVote>): ScoredVote => ({
  clipId: 'c1',
  dimension: 'transcription',
  targetId: '10',
  username: U1,
  value: 1,
  createdAt: '2026-12-08T10:00:00.000Z',
  ...over,
});

describe('levels', () => {
  it('makes each level cost more than the last', () => {
    expect([1, 2, 3, 4, 5, 10].map(pointsForLevel)).toEqual([0, 10, 30, 60, 100, 450]);
    const steps = [2, 3, 4, 5, 6].map((l) => pointsForLevel(l + 1) - pointsForLevel(l));
    steps.slice(1).forEach((step, i) => expect(step).toBeGreaterThan(steps[i]));
  });

  it('maps points to the highest level reached', () => {
    expect(levelFor(0)).toBe(1);
    expect(levelFor(9)).toBe(1);
    expect(levelFor(10)).toBe(2);
    expect(levelFor(29)).toBe(2);
    expect(levelFor(30)).toBe(3);
    expect(levelFor(450)).toBe(10);
    for (let p = 0; p < 5000; p += 7) {
      const l = levelFor(p);
      expect(pointsForLevel(l)).toBeLessThanOrEqual(p);
      expect(pointsForLevel(l + 1)).toBeGreaterThan(p);
    }
  });
});

describe('player usernames', () => {
  it('accepts browser UUIDs and rejects script voters', () => {
    expect(isPlayerUsername(U1)).toBe(true);
    for (const name of ['lid-signal', 'derivat-de-poblacio', 'ciaran', 'whisper-large-v3-turbo']) {
      expect(isPlayerUsername(name)).toBe(false);
    }
  });
});

describe('judging a vote against other players', () => {
  it('agrees or disagrees with the others, leaving the voter out', () => {
    const votes = [vote({ username: U1, value: 1 }), vote({ username: U2, value: 1 }), vote({ username: U3, value: -1 })];
    const c = buildConsensus(votes);
    // Others for U3: U1 and U2 said +1 → U3's −1 disagrees.
    expect(judge(votes[2], c, true)).toBe('disagree');
    // Others for U1: +1 and −1 cancel out → no verdict.
    expect(judge(votes[0], c, true)).toBeNull();
  });

  it('gives no verdict when nobody else voted', () => {
    const v = vote({});
    expect(judge(v, buildConsensus([v]), true)).toBeNull();
  });

  it("doesn't subtract a vote that was never counted (shadowbanned voter)", () => {
    const other = vote({ username: U2, value: 1 });
    const banned = vote({ username: U3, value: -1 });
    expect(judge(banned, buildConsensus([other]), false)).toBe('disagree');
  });

  it('judges irrelevance flags against other flags and against accepted transcriptions', () => {
    const flag = vote({ dimension: 'relevance', targetId: 'not_catalan', value: -1 });
    expect(judge(flag, buildConsensus([flag, vote({ username: U2, dimension: 'relevance', targetId: 'no_speech', value: -1 })]), true)).toBe('agree');
    expect(judge(flag, buildConsensus([flag, vote({ username: U2, value: 1 })]), true)).toBe('disagree');
    expect(judge(flag, buildConsensus([flag]), true)).toBeNull();
  });
});

describe('scorePlayer', () => {
  const week = '2026-12-07T00:00:00.000Z';

  it('gives a point per answer and more for a correction', () => {
    const votes = [
      vote({ clipId: 'a' }),
      vote({ clipId: 'b', dimension: 'dialect', targetId: 'central' }),
      // Correction: −1 on the shown text, +1 on the evaluator's own (human) one.
      vote({ clipId: 'c', targetId: '20', value: -1 }),
      vote({ clipId: 'c', targetId: '21', value: 1 }),
    ];
    const s = scorePlayer(votes, buildConsensus(votes), true, new Set(['21']), week);
    expect(s.answers).toBe(3);
    expect(s.points).toBe(1 + 1 + 3);
  });

  it('rewards agreement and penalises disagreement', () => {
    const mine = [vote({ clipId: 'a', value: 1 }), vote({ clipId: 'b', value: 1 })];
    const others = [vote({ clipId: 'a', username: U2, value: 1 }), vote({ clipId: 'b', username: U2, value: -1 })];
    const s = scorePlayer(mine, buildConsensus([...mine, ...others]), true, new Set(), week);
    expect(s.judged).toBe(2);
    expect(s.agreed).toBe(1);
    expect(s.points).toBe(2 + 1 - 2);
  });

  it('never goes below zero', () => {
    const mine = [vote({ value: -1 })];
    const others = [vote({ username: U2 }), vote({ username: U3 })];
    expect(scorePlayer(mine, buildConsensus([...mine, ...others]), true, new Set(), week).points).toBe(0);
  });

  it('counts only this week towards weekly points', () => {
    const votes = [vote({ clipId: 'old', createdAt: '2026-11-01T10:00:00.000Z' }), vote({ clipId: 'new' })];
    const s = scorePlayer(votes, buildConsensus(votes), true, new Set(), week);
    expect(s.points).toBe(2);
    expect(s.weeklyPoints).toBe(1);
  });

  it('flags a player who mostly disagrees once there is enough evidence', () => {
    expect(isSuspect({ judged: 19, agreed: 0 })).toBe(false);
    expect(isSuspect({ judged: 20, agreed: 10 })).toBe(true);
    expect(isSuspect({ judged: 20, agreed: 17 })).toBe(false);
  });
});

describe('aliases', () => {
  it('makes the adjective agree with the animal', () => {
    const guineu = ANIMALS.find((a) => a.name === 'guineu')!;
    const teixo = ANIMALS.find((a) => a.name === 'teixó')!;
    const tossut = ADJECTIVES.find(([m]) => m === 'tossut')!;
    expect(aliasFor(teixo, tossut)).toBe('Teixó Tossut');
    expect(aliasFor(guineu, tossut)).toBe('Guineu Tossuda');
  });

  it('never hands out an alias that is taken', () => {
    const taken = new Set<string>();
    for (let i = 0; i < 3000; i++) {
      const alias = pickAlias(taken);
      expect(taken.has(alias)).toBe(false);
      taken.add(alias);
    }
  });

  it('has no duplicate words', () => {
    expect(new Set(ANIMALS.map((a) => a.name)).size).toBe(ANIMALS.length);
    expect(new Set(ADJECTIVES.map(([m]) => m)).size).toBe(ADJECTIVES.length);
  });
});

describe('goalProgress', () => {
  const days = (counts: Record<string, number>) => Object.entries(counts).flatMap(([d, n]) => Array(n).fill(d));
  const MON = '2026-12-07';

  it("counts today's and this week's answers", () => {
    const g = goalProgress(days({ '2026-12-06': 5, '2026-12-07': 4, '2026-12-10': 3 }), '2026-12-10', MON);
    expect(g).toMatchObject({ today: 3, week: 7 });
  });

  it('keeps a streak alive while today is still open, and counts today once met', () => {
    const base = { '2026-12-07': 10, '2026-12-08': 12, '2026-12-09': 10 };
    expect(goalProgress(days({ ...base, '2026-12-10': 4 }), '2026-12-10', MON).currentStreak).toBe(3);
    expect(goalProgress(days({ ...base, '2026-12-10': 10 }), '2026-12-10', MON).currentStreak).toBe(4);
  });

  it('breaks the streak after a missed day and remembers the best one', () => {
    const g = goalProgress(days({ '2026-12-01': 10, '2026-12-02': 10, '2026-12-03': 10, '2026-12-05': 10, '2026-12-09': 3 }), '2026-12-10', MON);
    expect(g.currentStreak).toBe(0);
    expect(g.bestStreak).toBe(3);
  });

  it('crosses month boundaries', () => {
    expect(goalProgress(days({ '2026-11-30': 10, '2026-12-01': 10 }), '2026-12-01', '2026-11-30').currentStreak).toBe(2);
  });
});
