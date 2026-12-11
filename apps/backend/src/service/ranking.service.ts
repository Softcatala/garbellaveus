import { Injectable, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, Repository } from 'typeorm';
import { Vote } from '../domain/vote.entity';
import { Transcription } from '../domain/transcription.entity';
import { Clip } from '../domain/clip.entity';
import { PlayerProfile } from '../domain/player-profile.entity';
import { EmailUuidLink } from '../domain/email-uuid-link.entity';
import { MetricsService } from '../observability/metrics.service';
import { ShadowbanService } from './shadowban.service';
import { barcelonaOffsetMs } from './barcelona-time';
import { pickAlias } from './player-names';
import {
  DAILY_GOAL,
  GoalProgress,
  PlayerScore,
  WEEKLY_GOAL,
  goalProgress,
  ScoredVote,
  buildConsensus,
  isPlayerUsername,
  isSuspect,
  levelFor,
  pointsForLevel,
  scorePlayer,
} from './scoring';

// Everything here is anonymous by construction: public responses carry only
// aliases, levels, points and ranks. Never a UUID, an email address or a
// subscription id, and never the alias of a player who opted out.

const SQLITE_CHUNK = 500; // stay well under SQLite's bound-parameter limit
const USERNAMES_TTL_MS = 60_000;
const TOP_ROWS = 10;
const NEIGHBOURS = 2;

// Monday 00:00 Barcelona time of the week containing `now`.
export function weekStart(now: Date): Date {
  const local = new Date(now.getTime() + barcelonaOffsetMs(now));
  const mondayOffsetDays = (local.getUTCDay() + 6) % 7;
  const wall = Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate() - mondayOffsetDays);
  let start = new Date(wall - barcelonaOffsetMs(new Date(wall)));
  start = new Date(wall - barcelonaOffsetMs(start)); // settle across a DST edge
  return start;
}

// Local calendar day (YYYY-MM-DD) in Barcelona for an instant.
export function barcelonaDay(instant: Date | string): string {
  const d = typeof instant === 'string' ? new Date(instant) : instant;
  return new Date(d.getTime() + barcelonaOffsetMs(d)).toISOString().slice(0, 10);
}

const TOP_STREAKS = 5;

export interface Goals {
  daily: { done: number; target: number };
  weekly: { done: number; target: number };
  currentStreak: number;
  bestStreak: number;
}

export interface StreakRow {
  rank: number;
  alias: string;
  days: number;
  me: boolean;
}

interface Player {
  members: string[];
  alias: string;
  hidden: boolean;
  shadowbanned: boolean;
  score: PlayerScore;
  level: number;
  goals: GoalProgress;
}

export interface RankingRow {
  rank: number;
  // 1-based place in the full list; ties share a rank but not a position.
  position: number;
  alias: string;
  level: number;
  points: number;
  me: boolean;
}

export interface RankingView {
  me: {
    alias: string;
    level: number;
    points: number;
    levelStart: number;
    nextLevelAt: number;
    rank: number;
    total: number;
    weeklyPoints: number;
    weeklyRank: number | null;
    weeklyTotal: number;
    hidden: boolean;
    // The closest player above, and how many points it takes to pass them.
    ahead: { alias: string; gap: number } | null;
    goals: Goals;
  } | null;
  allTime: RankingRow[];
  weekly: RankingRow[];
  // Longest streaks going right now, longest first.
  streaks: StreakRow[];
  weekStartsAt: string;
}

export interface PlayerPreferences {
  // Null until the player's first answer. Assigned at random, never editable,
  // so no real name (or any other personal data) can end up in a ranking.
  alias: string | null;
  gamificationEnabled: boolean;
  hiddenFromRanking: boolean;
  // Answered clips well before rankings existed for them, so they get told
  // what's new. Brand-new evaluators don't.
  returning: boolean;
}

// How much older than the player's profile their first vote must be for them
// to count as returning. Profiles are created the first time the ranking is
// calculated after someone votes, so a brand-new evaluator's gap is seconds.
const RETURNING_GAP_MS = 24 * 3_600_000;

export interface PlayerQuality {
  alias: string;
  points: number;
  answers: number;
  judged: number;
  agreed: number;
  agreementRate: number | null;
  suspect: boolean;
  shadowbanned: boolean;
  hidden: boolean;
  lastVoteAt: string | null;
}

const toGoals = (g: GoalProgress): Goals => ({
  daily: { done: g.today, target: DAILY_GOAL },
  weekly: { done: g.week, target: WEEKLY_GOAL },
  currentStreak: g.currentStreak,
  bestStreak: g.bestStreak,
});

@Injectable()
export class RankingService {
  private usernamesCache: { value: string[]; expiresAt: number } | null = null;
  private inFlight: Promise<Player[]> | null = null;

  constructor(
    @InjectRepository(Vote) private readonly votes: Repository<Vote>,
    @InjectRepository(Transcription) private readonly transcriptions: Repository<Transcription>,
    @InjectRepository(Clip) private readonly clips: Repository<Clip>,
    @InjectRepository(PlayerProfile) private readonly profiles: Repository<PlayerProfile>,
    @InjectRepository(EmailUuidLink) private readonly links: Repository<EmailUuidLink>,
    private readonly shadowbans: ShadowbanService,
    private readonly metrics: MetricsService,
  ) {}

  async view(username: string, now = new Date()): Promise<RankingView> {
    const players = await this.players(now, username);
    const viewer = username ? players.find((p) => p.members.includes(username)) ?? null : null;

    const byPoints = (a: Player, b: Player, field: 'points' | 'weeklyPoints') =>
      b.score[field] - a.score[field] || b.score.answers - a.score.answers || a.alias.localeCompare(b.alias, 'ca');

    // What the viewer sees: everyone public, plus themselves even when hidden or
    // shadowbanned, so their own view never gives a shadowban away.
    const board = (field: 'points' | 'weeklyPoints') => {
      const list = players
        .filter((p) => p.score[field] > 0 && ((!p.hidden && !p.shadowbanned) || p === viewer))
        .sort((a, b) => byPoints(a, b, field));
      const ranks: number[] = [];
      list.forEach((p, i) => ranks.push(i > 0 && list[i - 1].score[field] === p.score[field] ? ranks[i - 1] : i + 1));
      return { list, ranks };
    };

    const rows = (field: 'points' | 'weeklyPoints'): RankingRow[] => {
      const { list, ranks } = board(field);
      const mine = viewer ? list.indexOf(viewer) : -1;
      const shown = list
        .map((p, i) => ({ p, i }))
        .filter(({ i }) => i < TOP_ROWS || (mine >= 0 && Math.abs(i - mine) <= NEIGHBOURS));
      return shown.map(({ p, i }) => ({
        rank: ranks[i],
        position: i + 1,
        alias: p.alias,
        level: p.level,
        points: p.score[field],
        me: p === viewer,
      }));
    };

    let me: RankingView['me'] = null;
    if (viewer) {
      const all = board('points');
      const week = board('weeklyPoints');
      const idx = all.list.indexOf(viewer);
      const weekIdx = week.list.indexOf(viewer);
      const above = all.list.slice(0, Math.max(idx, 0)).reverse().find((p) => p.score.points > viewer.score.points);
      me = {
        alias: viewer.alias,
        level: viewer.level,
        points: viewer.score.points,
        levelStart: pointsForLevel(viewer.level),
        nextLevelAt: pointsForLevel(viewer.level + 1),
        rank: idx >= 0 ? all.ranks[idx] : all.list.length + 1,
        total: idx >= 0 ? all.list.length : all.list.length + 1,
        weeklyPoints: viewer.score.weeklyPoints,
        weeklyRank: weekIdx >= 0 ? week.ranks[weekIdx] : null,
        weeklyTotal: week.list.length,
        hidden: viewer.hidden,
        ahead: above ? { alias: above.alias, gap: above.score.points - viewer.score.points + 1 } : null,
        goals: toGoals(viewer.goals),
      };
    }

    const streakList = players
      .filter((p) => p.goals.currentStreak > 0 && ((!p.hidden && !p.shadowbanned) || p === viewer))
      .sort((a, b) => b.goals.currentStreak - a.goals.currentStreak || a.alias.localeCompare(b.alias, 'ca'));
    const streaks: StreakRow[] = [];
    streakList.forEach((p, i) => {
      const rank = i > 0 && streakList[i - 1].goals.currentStreak === p.goals.currentStreak ? streaks[i - 1].rank : i + 1;
      streaks.push({ rank, alias: p.alias, days: p.goals.currentStreak, me: p === viewer });
    });

    return {
      me,
      allTime: rows('points'),
      weekly: rows('weeklyPoints'),
      streaks: streaks.filter((r, i) => i < TOP_STREAKS || r.me),
      weekStartsAt: weekStart(now).toISOString(),
    };
  }

  // Goal progress for the player behind any of these usernames, for the Friday
  // goal reminder. Null if they have no answers.
  async goalsFor(usernames: string[], now = new Date()): Promise<Goals | null> {
    const players = await this.players(now, usernames[0]);
    const player = players.find((p) => p.members.some((m) => usernames.includes(m)));
    return player ? toGoals(player.goals) : null;
  }

  async preferences(username: string): Promise<PlayerPreferences> {
    const defaults: PlayerPreferences = { alias: null, gamificationEnabled: true, hiddenFromRanking: false, returning: false };
    if (!isPlayerUsername(username)) return defaults;
    const members = await this.groupOf(username);
    const firstVote = await this.votes
      .createQueryBuilder('v')
      .select('MIN(v.created_at)', 'first')
      .where('v.username IN (:...members)', { members })
      .getRawOne<{ first: string | null }>();
    if (!firstVote?.first) {
      // Not a player yet; preferences may still have been saved ahead of time.
      const own = await this.profiles.findOneBy({ username });
      return own ? { ...defaults, gamificationEnabled: !own.gamificationDisabled, hiddenFromRanking: own.hiddenFromRanking } : defaults;
    }
    const withVotes = (await this.votes
      .createQueryBuilder('v')
      .select('DISTINCT v.username', 'username')
      .where('v.username IN (:...members)', { members })
      .getRawMany<{ username: string }>()).map((r) => r.username);
    const profiles = [...(await this.ensureProfiles(withVotes)).values()];
    const all = await this.profiles.find({ where: { username: In(members) } });
    const oldest = [...profiles].sort((a, b) => a.createdAt.localeCompare(b.createdAt))[0];
    return {
      alias: oldest.alias,
      gamificationEnabled: !all.some((p) => p.gamificationDisabled),
      hiddenFromRanking: all.some((p) => p.hiddenFromRanking),
      returning: Date.parse(oldest.createdAt) - Date.parse(firstVote.first) > RETURNING_GAP_MS,
    };
  }

  // Applies to every browser linked to this player. Only these two settings
  // can change: the alias is fixed on purpose.
  async setPreferences(username: string, changes: { gamificationEnabled?: boolean; hiddenFromRanking?: boolean }): Promise<PlayerPreferences> {
    if (!isPlayerUsername(username)) throw new NotFoundException('unknown player');
    const members = await this.groupOf(username);
    const existing = new Set((await this.profiles.find({ where: { username: In(members) }, select: ['username'] })).map((p) => p.username));
    // Someone who hasn't answered yet gets a profile now, so the choice sticks.
    if (!existing.has(username)) await this.ensureProfiles([username]);
    const update: Partial<PlayerProfile> = {};
    if (changes.gamificationEnabled !== undefined) update.gamificationDisabled = !changes.gamificationEnabled;
    if (changes.hiddenFromRanking !== undefined) update.hiddenFromRanking = changes.hiddenFromRanking;
    if (Object.keys(update).length > 0) {
      await this.profiles.update({ username: In([...new Set([...members, username])]) }, update);
    }
    return this.preferences(username);
  }

  // Admin: every player's agreement with the others, the likeliest random
  // voters first. Aliases only, so even this list never exposes who anyone is.
  async quality(now = new Date()): Promise<PlayerQuality[]> {
    const players = await this.players(now);
    return players
      .map((p) => ({
        alias: p.alias,
        points: p.score.points,
        answers: p.score.answers,
        judged: p.score.judged,
        agreed: p.score.agreed,
        agreementRate: p.score.judged > 0 ? p.score.agreed / p.score.judged : null,
        suspect: isSuspect(p.score),
        shadowbanned: p.shadowbanned,
        hidden: p.hidden,
        lastVoteAt: p.score.lastVoteAt,
      }))
      .sort(
        (a, b) =>
          Number(b.suspect) - Number(a.suspect) ||
          (a.agreementRate ?? 2) - (b.agreementRate ?? 2) ||
          b.judged - a.judged,
      );
  }

  // Admin: shadowban (or lift it from) the player behind an alias, across all
  // their linked browsers. Their irrelevance flags stop counting, so a clip that
  // only crossed the two-flag threshold because of them becomes eligible again.
  async setShadowban(alias: string, banned: boolean, reason: string | null): Promise<void> {
    const profile = await this.profiles.findOne({ where: { alias } });
    if (!profile) throw new NotFoundException(`no player called ${alias}`);
    const members = await this.groupOf(profile.username);
    await this.profiles.update(
      { username: In(members) },
      banned
        ? { shadowbanned: true, shadowbannedAt: new Date().toISOString(), shadowbanReason: reason }
        : { shadowbanned: false, shadowbannedAt: null, shadowbanReason: null },
    );
    await this.shadowbans.reload();
    if (banned) await this.restoreClipsFlaggedBy(members);
  }

  private async restoreClipsFlaggedBy(members: string[]): Promise<void> {
    const flags = await this.votes.find({ where: { username: In(members), dimension: 'relevance' }, select: ['clipId'] });
    for (const clipId of new Set(flags.map((f) => f.clipId))) {
      const all = await this.votes.find({ where: { clipId, dimension: 'relevance', value: -1 }, select: ['username'] });
      const counted = all.filter((v) => !this.shadowbans.isBanned(v.username)).length;
      if (all.length >= 2 && counted < 2) await this.clips.update({ clipId, isRelevant: false }, { isRelevant: null });
    }
  }

  // All UUIDs that count as the same player as `username`: those sharing a
  // confirmed email address with it, transitively.
  private async groupOf(username: string): Promise<string[]> {
    const links = await this.links.find();
    return this.groups([username], links).get(username) ?? [username];
  }

  // Union-find over email links: username → every username in its group.
  private groups(usernames: string[], links: EmailUuidLink[]): Map<string, string[]> {
    const parent = new Map<string, string>();
    const find = (u: string): string => {
      if (!parent.has(u)) parent.set(u, u);
      let root = u;
      while (parent.get(root) !== root) root = parent.get(root)!;
      parent.set(u, root);
      return root;
    };
    for (const u of usernames) find(u);
    const bySubscription = new Map<number, string>();
    for (const l of links) {
      const first = bySubscription.get(l.subscriptionId);
      if (first === undefined) bySubscription.set(l.subscriptionId, l.username);
      else parent.set(find(l.username), find(first));
    }
    const members = new Map<string, string[]>();
    for (const u of parent.keys()) {
      const root = find(u);
      if (!members.has(root)) members.set(root, []);
      members.get(root)!.push(u);
    }
    const result = new Map<string, string[]>();
    for (const group of members.values()) for (const u of group) result.set(u, group);
    return result;
  }

  private async playerUsernames(extra?: string): Promise<string[]> {
    if (!this.usernamesCache || this.usernamesCache.expiresAt <= Date.now()) {
      const rows = await this.votes
        .createQueryBuilder('v')
        .select('DISTINCT v.username', 'username')
        .getRawMany<{ username: string }>();
      this.usernamesCache = { value: rows.map((r) => r.username).filter(isPlayerUsername), expiresAt: Date.now() + USERNAMES_TTL_MS };
    }
    const value = this.usernamesCache.value;
    if (extra && isPlayerUsername(extra) && !value.includes(extra)) {
      // A brand-new evaluator's first vote: refresh so they show up at once.
      if ((await this.votes.count({ where: { username: extra } })) > 0) value.push(extra);
    }
    return value;
  }

  private async ensureProfiles(usernames: string[]): Promise<Map<string, PlayerProfile>> {
    const existing = new Map<string, PlayerProfile>();
    for (let i = 0; i < usernames.length; i += SQLITE_CHUNK) {
      for (const p of await this.profiles.find({ where: { username: In(usernames.slice(i, i + SQLITE_CHUNK)) } })) {
        existing.set(p.username, p);
      }
    }
    const missing = usernames.filter((u) => !existing.has(u));
    if (missing.length > 0) {
      const taken = new Set((await this.profiles.find({ select: ['alias'] })).map((p) => p.alias));
      const createdAt = new Date().toISOString();
      for (const username of missing) {
        const alias = pickAlias(taken);
        taken.add(alias);
        const profile = this.profiles.create({ username, alias, createdAt, hiddenFromRanking: false, shadowbanned: false });
        // orIgnore: a concurrent request may have created this profile already.
        await this.profiles.createQueryBuilder().insert().values(profile).orIgnore().execute();
      }
      for (const p of await this.profiles.find({ where: { username: In(missing) } })) existing.set(p.username, p);
    }
    return existing;
  }

  private players(now: Date, viewer?: string): Promise<Player[]> {
    // Concurrent requests share one calculation.
    if (!this.inFlight) {
      this.inFlight = this.computePlayers(now, viewer).finally(() => {
        this.inFlight = null;
      });
      return this.inFlight;
    }
    return this.inFlight.then((players) =>
      viewer && isPlayerUsername(viewer) && !players.some((p) => p.members.includes(viewer))
        ? this.computePlayers(now, viewer)
        : players,
    );
  }

  private async computePlayers(now: Date, viewer?: string): Promise<Player[]> {
    const usernames = await this.playerUsernames(viewer);
    const votes: ScoredVote[] = [];
    for (let i = 0; i < usernames.length; i += SQLITE_CHUNK) {
      const rows = await this.votes.find({
        where: { username: In(usernames.slice(i, i + SQLITE_CHUNK)) },
        select: ['clipId', 'dimension', 'targetId', 'username', 'value', 'createdAt'],
      });
      votes.push(...rows);
    }
    const humanTranscriptionIds = new Set(
      (await this.transcriptions.find({ where: { origin: 'human' }, select: ['id'] })).map((t) => String(t.id)),
    );
    const profiles = await this.ensureProfiles(usernames);
    const groups = this.groups(usernames, await this.links.find());

    // A ban on any of a player's browsers covers all of them, including ones
    // linked by email after the ban.
    const toBan = usernames.filter(
      (u) => !profiles.get(u)?.shadowbanned && (groups.get(u) ?? [u]).some((m) => profiles.get(m)?.shadowbanned),
    );
    if (toBan.length > 0) {
      await this.profiles.update({ username: In(toBan) }, { shadowbanned: true, shadowbannedAt: now.toISOString(), shadowbanReason: 'linked to a shadowbanned browser' });
      for (const u of toBan) profiles.get(u)!.shadowbanned = true;
      await this.shadowbans.reload();
    }

    const consensus = buildConsensus(votes.filter((v) => !profiles.get(v.username)?.shadowbanned));
    const votesByUser = new Map<string, ScoredVote[]>();
    for (const v of votes) {
      if (!votesByUser.has(v.username)) votesByUser.set(v.username, []);
      votesByUser.get(v.username)!.push(v);
    }

    const weekStartIso = weekStart(now).toISOString();
    const today = barcelonaDay(now);
    const weekStartDay = barcelonaDay(weekStart(now));
    const seen = new Set<string>();
    const players: Player[] = [];
    for (const username of usernames) {
      if (seen.has(username)) continue;
      const members = (groups.get(username) ?? [username]).filter((m) => profiles.has(m));
      members.forEach((m) => seen.add(m));
      const memberProfiles = members.map((m) => profiles.get(m)!).sort((a, b) => a.createdAt.localeCompare(b.createdAt));
      const shadowbanned = memberProfiles.some((p) => p.shadowbanned);
      const score = scorePlayer(
        members.flatMap((m) => votesByUser.get(m) ?? []),
        consensus,
        !shadowbanned,
        humanTranscriptionIds,
        weekStartIso,
      );
      players.push({
        members,
        alias: memberProfiles[0].alias,
        hidden: memberProfiles.some((p) => p.hiddenFromRanking),
        shadowbanned,
        score,
        level: levelFor(score.points),
        goals: goalProgress(score.answeredAt.map(barcelonaDay), today, weekStartDay),
      });
    }

    this.metrics.players.set({ state: 'total' }, players.length);
    this.metrics.players.set({ state: 'active_week' }, players.filter((p) => p.score.weeklyPoints > 0).length);
    this.metrics.players.set({ state: 'hidden' }, players.filter((p) => p.hidden).length);
    this.metrics.players.set({ state: 'suspect' }, players.filter((p) => isSuspect(p.score) && !p.shadowbanned).length);
    this.metrics.players.set({ state: 'shadowbanned' }, players.filter((p) => p.shadowbanned).length);
    return players;
  }
}
