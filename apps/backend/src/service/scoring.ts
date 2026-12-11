// Pure scoring rules for the anonymous rankings. Kept free of the database so
// the rules can be read and tested on their own.

// A real evaluator's browser UUID. Script voters (lid-signal, whisper,
// derivat-de-poblacio…) and hand-typed test names never match, so they are
// left out of rankings and of the consensus that judges other players.
export const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const isPlayerUsername = (username: string) => UUID_PATTERN.test(username);

// Goals: answers (clips answered in a dimension), not points, so they reward
// showing up rather than agreement. The weekly goal is deliberately smaller than
// seven daily goals: three good days are enough.
export const DAILY_GOAL = 10;
export const WEEKLY_GOAL = 30;

// Points
export const POINTS_PER_ANSWER = 1; // one per clip and dimension answered (vote or irrelevance flag)
export const POINTS_PER_CORRECTION = 3; // a transcription rejected and replaced with the evaluator's own text
export const AGREEMENT_BONUS = 1; // per vote that matches what other players said
export const DISAGREEMENT_PENALTY = 2; // per vote that contradicts what other players said

// A player whose agreement rate stays under this, over at least
// SUSPECT_MIN_JUDGED judged votes, is flagged for review. Random clicking on a
// yes/no question agrees about half the time; careful evaluators far more.
export const SUSPECT_MIN_JUDGED = 20;
export const SUSPECT_MAX_AGREEMENT = 0.6;

// Level n needs 5·n·(n−1) points: 10 for level 2, 30 for 3, 60 for 4, 100 for 5…
// Each level costs 10 more points than the one before.
export function pointsForLevel(level: number): number {
  return 5 * level * (level - 1);
}

export function levelFor(points: number): number {
  if (points <= 0) return 1;
  let level = Math.floor((1 + Math.sqrt(1 + 0.8 * points)) / 2);
  // Guard against floating-point edges right at a threshold.
  while (pointsForLevel(level + 1) <= points) level++;
  while (level > 1 && pointsForLevel(level) > points) level--;
  return level;
}

export interface ScoredVote {
  clipId: string;
  dimension: string;
  targetId: string | null;
  username: string;
  value: number;
  createdAt: string | null;
}

export type Verdict = 'agree' | 'disagree' | null;

// Totals of what everyone (who counts) said, used to judge one player's vote
// against everyone else's by subtracting that player's own share.
export interface Consensus {
  // `${clipId}|${dimension}|${targetId}` → sum of votes
  net: Map<string, number>;
  // clipId → number of irrelevance flags
  flags: Map<string, number>;
  // clipId → number of +1 votes on the clip's transcriptions
  transcriptionUpvotes: Map<string, number>;
}

const key = (v: Pick<ScoredVote, 'clipId' | 'dimension' | 'targetId'>) => `${v.clipId}|${v.dimension}|${v.targetId ?? ''}`;

export function buildConsensus(votes: Iterable<ScoredVote>): Consensus {
  const c: Consensus = { net: new Map(), flags: new Map(), transcriptionUpvotes: new Map() };
  for (const v of votes) {
    if (v.dimension === 'relevance') {
      if (v.value < 0) c.flags.set(v.clipId, (c.flags.get(v.clipId) ?? 0) + 1);
      continue;
    }
    c.net.set(key(v), (c.net.get(key(v)) ?? 0) + v.value);
    if (v.dimension === 'transcription' && v.value > 0) {
      c.transcriptionUpvotes.set(v.clipId, (c.transcriptionUpvotes.get(v.clipId) ?? 0) + 1);
    }
  }
  return c;
}

// Judges one vote against the other players' votes on the same thing.
// `counted` says whether this vote is itself part of `consensus` (it isn't for a
// shadowbanned player), so its own weight can be taken back out.
export function judge(vote: ScoredVote, consensus: Consensus, counted: boolean): Verdict {
  if (vote.dimension === 'relevance') {
    // Flagging a clip as unusable agrees with anyone else who flagged it, and
    // contradicts someone who accepted one of its transcriptions as correct.
    const ownFlag = counted && vote.value < 0 ? 1 : 0;
    if ((consensus.flags.get(vote.clipId) ?? 0) - ownFlag > 0) return 'agree';
    if ((consensus.transcriptionUpvotes.get(vote.clipId) ?? 0) > 0) return 'disagree';
    return null;
  }
  const others = (consensus.net.get(key(vote)) ?? 0) - (counted ? vote.value : 0);
  if (others === 0 || vote.value === 0) return null;
  return Math.sign(others) === Math.sign(vote.value) ? 'agree' : 'disagree';
}

export interface PlayerScore {
  // When each answer was given (its earliest vote), for goals and streaks.
  answeredAt: string[];
  points: number;
  weeklyPoints: number;
  answers: number;
  judged: number;
  agreed: number;
  lastVoteAt: string | null;
}

// Scores one player's votes. `humanTranscriptionIds` are the ids of
// transcriptions typed by evaluators, which tells a correction (−1 on the shown
// text, +1 on a human one) apart from a plain vote.
export function scorePlayer(
  votes: readonly ScoredVote[],
  consensus: Consensus,
  counted: boolean,
  humanTranscriptionIds: ReadonlySet<string>,
  weekStartIso: string,
): PlayerScore {
  let points = 0;
  let weeklyPoints = 0;
  let judged = 0;
  let agreed = 0;
  let lastVoteAt: string | null = null;

  const add = (amount: number, at: string | null) => {
    points += amount;
    if (at && at >= weekStartIso) weeklyPoints += amount;
  };

  const answeredAt: string[] = [];
  const answers = new Map<string, ScoredVote[]>();
  for (const v of votes) {
    const k = `${v.clipId}|${v.dimension}`;
    if (!answers.has(k)) answers.set(k, []);
    answers.get(k)!.push(v);
    if (v.createdAt && (!lastVoteAt || v.createdAt > lastVoteAt)) lastVoteAt = v.createdAt;
  }

  for (const group of answers.values()) {
    const first = group.reduce<string | null>((min, v) => (v.createdAt && (!min || v.createdAt < min) ? v.createdAt : min), null);
    const isCorrection =
      group[0].dimension === 'transcription' &&
      group.some((v) => v.value < 0) &&
      group.some((v) => v.value > 0 && v.targetId !== null && humanTranscriptionIds.has(v.targetId));
    add(isCorrection ? POINTS_PER_CORRECTION : POINTS_PER_ANSWER, first);
    if (first) answeredAt.push(first);

    for (const v of group) {
      const verdict = judge(v, consensus, counted);
      if (!verdict) continue;
      judged++;
      if (verdict === 'agree') {
        agreed++;
        add(AGREEMENT_BONUS, v.createdAt);
      } else {
        add(-DISAGREEMENT_PENALTY, v.createdAt);
      }
    }
  }

  return { answeredAt, points: Math.max(0, points), weeklyPoints: Math.max(0, weeklyPoints), answers: answers.size, judged, agreed, lastVoteAt };
}

export const isSuspect = (s: Pick<PlayerScore, 'judged' | 'agreed'>) =>
  s.judged >= SUSPECT_MIN_JUDGED && s.agreed / s.judged < SUSPECT_MAX_AGREEMENT;

export interface GoalProgress {
  today: number;
  week: number;
  // Consecutive days with the daily goal met, up to today (or up to yesterday
  // while today's goal is still open: a day only breaks a streak once it's over).
  currentStreak: number;
  bestStreak: number;
}

const addDays = (day: string, n: number) => new Date(Date.parse(`${day}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);

// `days` holds one local calendar day (YYYY-MM-DD) per answer.
export function goalProgress(days: readonly string[], today: string, weekStartDay: string): GoalProgress {
  const perDay = new Map<string, number>();
  for (const d of days) perDay.set(d, (perDay.get(d) ?? 0) + 1);
  const met = (d: string) => (perDay.get(d) ?? 0) >= DAILY_GOAL;

  let week = 0;
  for (const [d, n] of perDay) if (d >= weekStartDay && d <= today) week += n;

  let currentStreak = 0;
  for (let d = met(today) ? today : addDays(today, -1); met(d); d = addDays(d, -1)) currentStreak++;

  let bestStreak = 0;
  for (const d of [...perDay.keys()].filter(met).sort()) {
    if (met(addDays(d, -1))) continue; // not the start of a run
    let run = 0;
    for (let x = d; met(x); x = addDays(x, 1)) run++;
    bestStreak = Math.max(bestStreak, run);
  }

  return { today: perDay.get(today) ?? 0, week, currentStreak, bestStreak };
}
