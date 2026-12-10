import { Injectable, ConflictException, OnModuleInit } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, IsNull, Repository } from 'typeorm';
import { Vote } from '../domain/vote.entity';
import { Clip } from '../domain/clip.entity';
import { Transcription } from '../domain/transcription.entity';
import { MetricsService } from '../observability/metrics.service';
import { ShadowbanService } from './shadowban.service';

export interface VoteSummary {
  dimension: string;
  targetId: string | null;
  netVotes: number;
  isGolden: boolean;
}

// Usernames used by scripts that cast votes programmatically rather than
// real evaluators (e.g. scripts/infer_dialect.py's town-derived dialect
// votes). Their votes still count normally everywhere else — including
// summaryForClip/resolveDimension, so they still surface as a candidate for
// a human to confirm or reject — but stats() excludes them so evaluation
// progress reflects actual human review, not bulk-imported suggestions.
const SYSTEM_VOTE_USERNAMES = ['derivat-de-poblacio'];

// Mirrors the "golden" threshold used by summaryForClip/isGolden below.
const GOLDEN_THRESHOLD = 2;

// stats() scans every non-relevance vote and takes ~1s on production data, and
// the home page calls it on every visit. Serve a snapshot at most this old.
const STATS_TTL_MS = 300_000;

export interface VoteStats {
  dimensions: { dimension: string; evaluated: number; golden: number; evaluatedHours: number; goldenHours: number }[];
  flaggedIrrelevant: number;
  totalHours: number;
}

@Injectable()
export class VoteService implements OnModuleInit {
  private statsCache: { value: VoteStats; expiresAt: number } | null = null;
  private statsInFlight: Promise<VoteStats> | null = null;

  constructor(
    @InjectRepository(Vote) private readonly repo: Repository<Vote>,
    @InjectRepository(Clip) private readonly clips: Repository<Clip>,
    @InjectRepository(Transcription) private readonly transcriptions: Repository<Transcription>,
    private readonly metrics: MetricsService,
    private readonly shadowbans: ShadowbanService,
  ) {}

  // Prime the catvoice_clips_golden_total gauge from existing data on boot —
  // otherwise it reads 0 after every restart until enough new votes are cast
  // to cross the threshold again.
  async onModuleInit(): Promise<void> {
    await this.reconcileDuplicateTranscriptionVotes();
    // Provider init order isn't guaranteed, and the golden count below must
    // already leave shadowbanned votes out.
    await this.shadowbans.reload();

    const rows = await this.repo
      .createQueryBuilder('v')
      .select('v.dimension', 'dimension')
      .addSelect('SUM(v.value)', 'net')
      // Same rule as stats(): bulk-imported suggestions don't count as human review.
      .where('v.username NOT IN (:...usernames)', { usernames: SYSTEM_VOTE_USERNAMES })
      .andWhere(...this.shadowbans.sqlExclusion())
      .groupBy('v.dimension')
      .addGroupBy('v.clip_id')
      .addGroupBy('v.target_id')
      .getRawMany<{ dimension: string; net: string }>();

    const goldenByDimension: Record<string, number> = {};
    for (const row of rows) {
      if (Number(row.net) >= GOLDEN_THRESHOLD) {
        goldenByDimension[row.dimension] = (goldenByDimension[row.dimension] || 0) + 1;
      }
    }
    for (const [dimension, count] of Object.entries(goldenByDimension)) {
      this.metrics.clipsGoldenTotal.set({ dimension }, count);
    }
  }

  // Transcription rows are deduplicated by (clipId, origin, text) on create but
  // by text alone when shown to evaluators (evaluate.controller), which uses the
  // lowest id as the candidate's representativeId. Votes must target that same
  // id, otherwise support for identical text is split across rows.
  private async canonicalTranscriptionTarget(clipId: string, targetId: string | undefined): Promise<string | undefined> {
    if (!targetId || !/^\d+$/.test(targetId)) return targetId;
    const voted = await this.transcriptions.findOne({ where: { id: Number(targetId), clipId } });
    if (!voted) return targetId;
    const first = await this.transcriptions.findOne({
      where: { clipId, text: voted.text },
      order: { id: 'ASC' },
    });
    return first ? String(first.id) : targetId;
  }

  // Moves votes cast on non-canonical duplicates onto the canonical id. When one
  // reviewer voted on several rows with the same text, only their most recent
  // opinion survives so it is counted once. Idempotent; a no-op once reconciled.
  async reconcileDuplicateTranscriptionVotes(): Promise<void> {
    const groups = await this.transcriptions
      .createQueryBuilder('t')
      .select('t.clip_id', 'clipId')
      .addSelect('MIN(t.id)', 'canonicalId')
      .addSelect('GROUP_CONCAT(t.id)', 'ids')
      .groupBy('t.clip_id')
      .addGroupBy('t.text')
      .having('COUNT(*) > 1')
      .getRawMany<{ clipId: string; canonicalId: number; ids: string }>();

    await this.repo.manager.transaction(async (em) => {
      const votes = em.getRepository(Vote);
      for (const group of groups) {
        const canonical = String(group.canonicalId);
        const duplicates = group.ids.split(',').filter((id) => id !== canonical);
        const stray = await votes.find({
          where: { clipId: group.clipId, dimension: 'transcription', targetId: In(duplicates) },
          order: { id: 'ASC' },
        });
        for (const vote of stray) {
          const kept = await votes.findOne({
            where: { clipId: group.clipId, dimension: 'transcription', targetId: canonical, username: vote.username },
          });
          if (!kept) {
            await votes.update(vote.id, { targetId: canonical });
            continue;
          }
          if ((vote.createdAt ?? '') > (kept.createdAt ?? '')) {
            await votes.update(kept.id, { value: vote.value, createdAt: vote.createdAt });
          }
          await votes.delete(vote.id);
        }
      }
    });
  }

  async cast(data: {
    clipId: string;
    dimension: string;
    targetId?: string;
    username: string;
    value: number; // +1 or -1
  }): Promise<Vote> {
    if (data.dimension === 'transcription') {
      data = { ...data, targetId: await this.canonicalTranscriptionTarget(data.clipId, data.targetId) };
    }
    // Upsert: one vote per user per clip per dimension per target — this lets a
    // user hold independent votes on competing candidates within the same dimension
    // (e.g. downvoting the current gender while upvoting the proposed alternative).
    const existing = await this.repo.findOne({
      where: {
        clipId: data.clipId,
        dimension: data.dimension,
        targetId: data.targetId ?? IsNull(),
        username: data.username,
      },
    });
    const oldValue = existing?.value ?? 0;

    let saved: Vote;
    if (existing) {
      existing.value = data.value;
      existing.createdAt = new Date().toISOString();
      saved = await this.repo.save(existing);
    } else {
      const vote = this.repo.create({
        ...data,
        createdAt: new Date().toISOString(),
      });
      saved = await this.repo.save(vote);
    }

    this.metrics.votesCastTotal.inc({ dimension: data.dimension, value: String(data.value) });
    // The gauge only reflects human votes (see SYSTEM_VOTE_USERNAMES), so a system
    // vote can neither create nor change a golden clip.
    if (!SYSTEM_VOTE_USERNAMES.includes(data.username) && !this.shadowbans.isBanned(data.username)) {
      await this.updateGoldenGauge(data.clipId, data.dimension, data.targetId, data.value - oldValue);
    }

    return saved;
  }

  private async updateGoldenGauge(
    clipId: string,
    dimension: string,
    targetId: string | undefined,
    delta: number,
  ): Promise<void> {
    if (delta === 0) return;

    const netRow = await this.repo
      .createQueryBuilder('v')
      .select('SUM(v.value)', 'net')
      .where('v.username NOT IN (:...usernames)', { usernames: SYSTEM_VOTE_USERNAMES })
      .andWhere(...this.shadowbans.sqlExclusion())
      .andWhere('v.clip_id = :clipId', { clipId })
      .andWhere('v.dimension = :dimension', { dimension })
      .andWhere(targetId ? 'v.target_id = :targetId' : 'v.target_id IS NULL', { targetId })
      .getRawOne<{ net: string | null }>();

    const net = Number(netRow?.net) || 0;
    const priorNet = net - delta;
    const wasGolden = priorNet >= GOLDEN_THRESHOLD;
    const isGolden = net >= GOLDEN_THRESHOLD;

    if (isGolden && !wasGolden) this.metrics.clipsGoldenTotal.inc({ dimension });
    else if (wasGolden && !isGolden) this.metrics.clipsGoldenTotal.dec({ dimension });
  }

  async removeByUser(username: string): Promise<void> {
    await this.repo.delete({ username });
  }

  // Shadowbanned votes don't count, except in the summary shown to the banned
  // person themselves, so their own view still reacts to what they do.
  async summaryForClip(clipId: string, viewer?: string): Promise<VoteSummary[]> {
    const votes = (await this.repo.find({ where: { clipId } })).filter(
      (v) => !this.shadowbans.isBanned(v.username) || v.username === viewer,
    );

    // Group by dimension + targetId
    const map: Record<string, { dimension: string; targetId: string | null; net: number }> = {};
    for (const v of votes) {
      const key = `${v.dimension}::${v.targetId ?? ''}`;
      if (!map[key]) map[key] = { dimension: v.dimension, targetId: v.targetId, net: 0 };
      map[key].net += v.value;
    }

    return Object.values(map).map((entry) => ({
      dimension: entry.dimension,
      targetId: entry.targetId,
      netVotes: entry.net,
      isGolden: entry.net >= 2,
    }));
  }

  async userVotesForClip(clipId: string, username: string): Promise<Vote[]> {
    return this.repo.find({ where: { clipId, username } });
  }

  // Cached for STATS_TTL_MS; concurrent callers on a cold cache share one query
  // instead of each running their own.
  async stats(): Promise<VoteStats> {
    if (this.statsCache && this.statsCache.expiresAt > Date.now()) return this.statsCache.value;
    if (!this.statsInFlight) {
      this.statsInFlight = this.computeStats()
        .then((value) => {
          this.statsCache = { value, expiresAt: Date.now() + STATS_TTL_MS };
          return value;
        })
        .finally(() => {
          this.statsInFlight = null;
        });
    }
    return this.statsInFlight;
  }

  private async computeStats(): Promise<VoteStats> {
    const rows = await this.repo
      .createQueryBuilder('v')
      .innerJoin('v.clip', 'c')
      .select('v.dimension', 'dimension')
      .addSelect('v.clip_id', 'clipId')
      .addSelect('SUM(v.value)', 'net')
      .addSelect('c.duration', 'duration')
      .where('v.username NOT IN (:...usernames)', { usernames: SYSTEM_VOTE_USERNAMES })
      .andWhere(...this.shadowbans.sqlExclusion())
      .groupBy('v.dimension')
      .addGroupBy('v.clip_id')
      .addGroupBy('c.duration')
      .getRawMany<{ dimension: string; clipId: string; net: string; duration: string | null }>();

    const map: Record<string, { evaluated: number; golden: number; evaluatedSeconds: number; goldenSeconds: number }> = {};
    let flaggedIrrelevant = 0;

    for (const row of rows) {
      const d = row.dimension;
      if (d === 'relevance') {
        flaggedIrrelevant++;
        continue;
      }
      if (!map[d]) map[d] = { evaluated: 0, golden: 0, evaluatedSeconds: 0, goldenSeconds: 0 };
      const seconds = Number(row.duration) || 0;
      map[d].evaluated++;
      map[d].evaluatedSeconds += seconds;
      if (Number(row.net) >= 2) {
        map[d].golden++;
        map[d].goldenSeconds += seconds;
      }
    }

    const dimensions = Object.entries(map).map(([dimension, { evaluated, golden, evaluatedSeconds, goldenSeconds }]) => ({
      dimension,
      evaluated,
      golden,
      evaluatedHours: evaluatedSeconds / 3600,
      goldenHours: goldenSeconds / 3600,
    }));

    const totalRow = await this.clips
      .createQueryBuilder('c')
      .select('SUM(c.duration)', 'total')
      .getRawOne<{ total: string | null }>();
    const totalHours = (Number(totalRow?.total) || 0) / 3600;

    return { dimensions, flaggedIrrelevant, totalHours };
  }
}
