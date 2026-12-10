import { Injectable, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, Repository, Like } from 'typeorm';
import { Clip } from '../domain/clip.entity';
import { Transcription } from '../domain/transcription.entity';
import { Vote } from '../domain/vote.entity';
import { IssueReport } from '../domain/issue-report.entity';
import { MetricsService } from '../observability/metrics.service';
import { ShadowbanService } from './shadowban.service';

export interface ClipWithBest {
  clip: Clip;
  bestTranscription: Transcription | null;
  voteSummary: Record<string, number>; // dimension -> net votes for golden item
}

// Categories for why a clip was flagged irrelevant, stored as the 'relevance'
// vote's targetId — lets us tell "not Catalan" apart from "multiple speakers"
// etc. for future post-processing (e.g. splitting multi-speaker clips).
export const IRRELEVANT_REASONS = [
  'not_catalan',
  'multiple_speakers',
  'code_switching',
  'no_speech',
  'unintelligible',
] as const;
export type IrrelevantReason = (typeof IRRELEVANT_REASONS)[number];

// A search is a substring scan of every clip, so shorter terms match most of
// the table and are ignored, and counting matches stops at the cap.
export const MIN_SEARCH_LENGTH = 3;
export const SEARCH_COUNT_CAP = 1000;

// Share of clips served from those other evaluators already answered, instead of
// at random. Overlap is what lets votes reach consensus (golden) and what lets
// the ranking check each player's votes against other people's. Only clips with
// fewer than OVERLAP_MAX_VOTERS evaluators so far qualify.
export const OVERLAP_SHARE = 0.25;
export const OVERLAP_MAX_VOTERS = 3;
// SQL LIKE shape of a browser UUID: real evaluators, not script voters.
const PLAYER_USERNAME_LIKE = '________-____-____-____-____________';

export interface ClipPage {
  items: ClipWithBest[];
  total: number;
  // True when a search matched more than SEARCH_COUNT_CAP clips, so `total` is a lower bound.
  totalCapped: boolean;
}

@Injectable()
export class ClipService {
  constructor(
    @InjectRepository(Clip) private readonly clips: Repository<Clip>,
    @InjectRepository(Transcription) private readonly transcriptions: Repository<Transcription>,
    @InjectRepository(Vote) private readonly votes: Repository<Vote>,
    @InjectRepository(IssueReport) private readonly issueReports: Repository<IssueReport>,
    private readonly metrics: MetricsService,
    private readonly shadowbans: ShadowbanService,
  ) {}

  async list(search: string, page: number, limit: number): Promise<ClipPage> {
    const term = search.trim();
    const skip = (page - 1) * limit;

    if (term.length < MIN_SEARCH_LENGTH) {
      const [clips, total] = await this.clips.findAndCount({ skip, take: limit, order: { clipId: 'ASC' } });
      return { items: await Promise.all(clips.map((c) => this.enrichClip(c))), total, totalCapped: false };
    }

    const pattern = `%${term}%`;
    const where = [{ candidate1: Like(pattern) }, { candidate2: Like(pattern) }, { clipId: Like(pattern) }];
    const clips = await this.clips.find({ where, skip, take: limit, order: { clipId: 'ASC' } });

    // A short page means the scan ran to the end, so the total is known without a second scan.
    // Only a full page, or an empty page past the first, leaves it unknown.
    let n = skip + clips.length;
    if (clips.length === limit || (clips.length === 0 && page > 1)) {
      const [{ n: counted }] = await this.clips.query(
        `SELECT COUNT(*) AS n FROM (
           SELECT 1 FROM clips WHERE candidate_1 LIKE ?1 OR candidate_2 LIKE ?1 OR clip_id LIKE ?1 LIMIT ?2
         )`,
        [pattern, SEARCH_COUNT_CAP + 1],
      );
      n = counted;
    }
    const totalCapped = n > SEARCH_COUNT_CAP;
    const items = await Promise.all(clips.map((c) => this.enrichClip(c)));
    return { items, total: totalCapped ? SEARCH_COUNT_CAP : n, totalCapped };
  }

  async findOne(clipId: string): Promise<ClipWithBest> {
    const clip = await this.clips.findOne({ where: { clipId } });
    if (!clip) throw new NotFoundException(`Clip ${clipId} not found`);
    return this.enrichClip(clip);
  }

  async upsert(data: Partial<Clip>): Promise<Clip> {
    await this.clips.upsert(data as Clip, ['clipId']);
    return this.clips.findOneOrFail({ where: { clipId: data.clipId! } });
  }

  async updateTarIndex(clipId: string, tarFile: number, tarOffset: number, tarSize: number): Promise<void> {
    await this.clips.update({ clipId }, { tarFile, tarOffset, tarSize });
  }

  async remove(clipId: string): Promise<void> {
    const clip = await this.clips.findOne({ where: { clipId } });
    if (!clip) throw new NotFoundException(`Clip ${clipId} not found`);
    // FKs are ON DELETE NO ACTION, so children must go first.
    await this.votes.delete({ clipId });
    await this.transcriptions.delete({ clipId });
    await this.issueReports.delete({ clipId });
    await this.clips.delete({ clipId });
  }

  // Returns clips that the given username hasn't voted on for the given dimension
  async nextForEvaluation(username: string, dimension: string, skipIds: string[] = []): Promise<Clip | null> {
    // tar_file IS NOT NULL: never send the evaluator to a clip with no
    // indexed audio — there'd be nothing to listen to.
    const baseWhere = "(clip.is_relevant IS NULL OR clip.is_relevant = 1) AND clip.tar_file IS NOT NULL";
    const baseQb = () => this.clips.createQueryBuilder('clip').where(baseWhere);

    // Any extra predicate on top of baseWhere here — a NOT IN/NOT EXISTS
    // exclusion, the dialect-signal filter below — makes SQLite fall off
    // the fast path for `ORDER BY RANDOM() LIMIT n` on a clips-sized table:
    // benchmarked at 150-200ms with only baseWhere vs. 1.4-2s+ with one
    // more AND clause added, *regardless* of which clause (confirmed this
    // isn't NOT IN specifically — NOT EXISTS and a LEFT JOIN anti-join cost
    // the same). So: sample randomly with only baseWhere (cheap — LIMIT
    // barely matters, the cost is the sort, not rows returned), then apply
    // exclusion/preference against the sample in application code.
    const SAMPLE_SIZE = 200;

    const excludedIds = new Set<string>(skipIds);
    // Clips this user flagged irrelevant are off-limits in every dimension and
    // even when the queue is exhausted: a single flag doesn't make the clip
    // globally irrelevant (that takes a second reviewer), so without this it
    // would keep coming back to the person who already rejected it.
    const flaggedByUser = new Set<string>();
    if (username) {
      const voted = await this.votes.find({ where: { username, dimension }, select: ['clipId'] });
      for (const v of voted) excludedIds.add(v.clipId);
      if (dimension !== 'relevance') {
        const flagged = await this.votes.find({ where: { username, dimension: 'relevance' }, select: ['clipId'] });
        for (const v of flagged) {
          flaggedByUser.add(v.clipId);
          excludedIds.add(v.clipId);
        }
      }
    }

    if (username && Math.random() < OVERLAP_SHARE) {
      const shared = await this.sharedClip(dimension, excludedIds);
      if (shared) return shared;
    }

    const sample = await baseQb().orderBy('RANDOM()').limit(SAMPLE_SIZE).getMany();
    const candidates = sample.filter((c) => !excludedIds.has(c.clipId));

    if (candidates.length > 0) {
      // For dialect: most clips have no dialect signal at all (no Gemini
      // guess, no town-derived vote — see scripts/infer_dialect.py), which
      // sends the evaluator to a dead-end clip with nothing to
      // confirm/correct. Prefer clips that DO have a signal — either
      // clip.detected_dialect, or an existing 'dialect' vote (e.g. from the
      // bulk town-inference import) — scoped to just this sample's ids so
      // it stays a cheap indexed lookup instead of pulling every
      // dialect-voted clip in the database.
      if (dimension === 'dialect') {
        const withoutOwnSignal = candidates.filter((c) => !c.detectedDialect);
        const signalIds =
          withoutOwnSignal.length > 0
            ? new Set(
                (
                  await this.votes
                    .createQueryBuilder('v')
                    .select('DISTINCT v.clip_id', 'clipId')
                    .where('v.dimension = :dimension', { dimension: 'dialect' })
                    .andWhere('v.clip_id IN (:...ids)', { ids: withoutOwnSignal.map((c) => c.clipId) })
                    .getRawMany<{ clipId: string }>()
                ).map((v) => v.clipId),
              )
            : new Set<string>();
        const withSignal = candidates.find((c) => c.detectedDialect || signalIds.has(c.clipId));
        if (withSignal) return withSignal;
      }

      return candidates[Math.floor(Math.random() * candidates.length)];
    }

    // The sample was exhausted entirely by exclusions (this user has voted
    // on most of what currently matches baseWhere) — fall back to the
    // accurate, exclusion-filtered query. Same cost profile as above
    // (1-2s), but rare: only hit once a user nears the end of the dataset.
    const excludedList = [...excludedIds];
    const fallbackQb = baseQb();
    if (excludedList.length > 0) {
      fallbackQb.andWhere('clip.clip_id NOT IN (:...ids)', { ids: excludedList });
    }
    const fallback = await fallbackQb.orderBy('RANDOM()').limit(1).getOne();
    if (fallback) return fallback;

    // If user has evaluated all clips, cycle back (but still exclude irrelevant,
    // including clips this user flagged themselves)
    if (excludedList.length > 0) {
      const cycleQb = baseQb();
      if (flaggedByUser.size > 0) {
        cycleQb.andWhere('clip.clip_id NOT IN (:...flagged)', { flagged: [...flaggedByUser] });
      }
      return cycleQb.orderBy('RANDOM()').limit(1).getOne();
    }

    return null;
  }

  // A clip other evaluators have already answered in this dimension, that this
  // evaluator hasn't, with audio and not ruled irrelevant. Null when none.
  async sharedClip(dimension: string, excludedIds: ReadonlySet<string>): Promise<Clip | null> {
    const rows = await this.votes
      .createQueryBuilder('v')
      .select('v.clip_id', 'clipId')
      .where('v.dimension = :dimension', { dimension })
      .andWhere('v.username LIKE :shape', { shape: PLAYER_USERNAME_LIKE })
      .andWhere(...this.shadowbans.sqlExclusion())
      .groupBy('v.clip_id')
      .having('COUNT(DISTINCT v.username) < :max', { max: OVERLAP_MAX_VOTERS })
      .getRawMany<{ clipId: string }>();
    const ids = rows.map((r) => r.clipId).filter((id) => !excludedIds.has(id));
    for (let i = ids.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [ids[i], ids[j]] = [ids[j], ids[i]];
    }
    if (ids.length === 0) return null;
    const clips = await this.clips.find({ where: { clipId: In(ids.slice(0, 50)) } });
    const usable = clips.filter((c) => c.isRelevant !== false && c.tarFile != null);
    return usable.length > 0 ? usable[Math.floor(Math.random() * usable.length)] : null;
  }

  // Irrelevance flags that count: shadowbanned flags are left out.
  private async countedFlags(clipId: string): Promise<number> {
    const flags = await this.votes.find({ where: { clipId, dimension: 'relevance', value: -1 }, select: ['username'] });
    return flags.filter((f) => !this.shadowbans.isBanned(f.username)).length;
  }

  async flagIrrelevant(clipId: string, username: string, reason: IrrelevantReason): Promise<void> {
    this.metrics.clipsFlaggedIrrelevantTotal.inc({ reason });
    // One 'relevance' vote per user per clip, regardless of reason — if the
    // user already flagged this clip (perhaps with a different reason), update
    // it in place rather than inserting a second row for the same opinion.
    const existing = await this.votes.findOne({ where: { clipId, dimension: 'relevance', username } });
    if (existing) {
      await this.votes.update(existing.id, { targetId: reason, value: -1, createdAt: new Date().toISOString() });
    } else {
      await this.votes.save(
        this.votes.create({
          clipId,
          dimension: 'relevance',
          targetId: reason,
          username,
          value: -1,
          createdAt: new Date().toISOString(),
        }),
      );
    }
    // If 2+ users flag it, mark it irrelevant
    const flags = await this.countedFlags(clipId);
    if (flags >= 2) {
      await this.clips.update({ clipId }, { isRelevant: false });
    }
  }

  // Retracts this user's irrelevance flag. If their flag is what pushed the
  // clip over the 2-flag threshold, the clip becomes eligible again; a clip
  // marked irrelevant by other means (e.g. the language-ID pipeline) is left
  // as is, since its flag count never reached the threshold.
  async unflagIrrelevant(clipId: string, username: string): Promise<void> {
    const existing = await this.votes.findOne({ where: { clipId, dimension: 'relevance', username } });
    if (!existing) return;
    const flagsBefore = await this.countedFlags(clipId);
    await this.votes.delete(existing.id);
    const flagsAfter = await this.countedFlags(clipId);
    if (existing.value === -1 && flagsBefore >= 2 && flagsAfter < 2) {
      await this.clips.update({ clipId }, { isRelevant: null });
    }
  }

  private async enrichClip(clip: Clip): Promise<ClipWithBest> {
    const allTranscriptions = await this.transcriptions.find({
      where: { clipId: clip.clipId },
      order: { id: 'ASC' },
    });

    // Best transcription: pick by net votes, fall back to first non-candidate, then first candidate
    const counts = (v: Vote) => !this.shadowbans.isBanned(v.username);
    const allVotes = (await this.votes.find({ where: { clipId: clip.clipId, dimension: 'transcription' } })).filter(counts);
    const netByTarget: Record<string, number> = {};
    for (const v of allVotes) {
      if (v.targetId) {
        netByTarget[v.targetId] = (netByTarget[v.targetId] ?? 0) + v.value;
      }
    }

    // On a net-votes tie, prefer the punctuated second-pass candidate
    // (scripts/whisper_transcribe — issue #8) over the older, unpunctuated
    // ones — otherwise a strict `net > bestNet` always keeps whichever
    // transcription was inserted first (candidate_1/2, or an earlier Gemini
    // pass), since the whisper pass is posted later with no votes yet.
    let bestTranscription: Transcription | null = null;
    let bestNet = -Infinity;
    for (const t of allTranscriptions) {
      const net = netByTarget[String(t.id)] ?? 0;
      const isBetter =
        net > bestNet ||
        (net === bestNet &&
          t.origin === 'whisper-large-v3-turbo' &&
          bestTranscription?.origin !== 'whisper-large-v3-turbo');
      if (isBetter) {
        bestNet = net;
        bestTranscription = t;
      }
    }
    if (!bestTranscription && allTranscriptions.length > 0) {
      bestTranscription = allTranscriptions.find((t) => !t.origin.startsWith('candidate')) ?? allTranscriptions[0];
    }

    // Vote summary: dimension -> net votes for the winning target
    const voteSummary: Record<string, number> = {};
    for (const [targetId, net] of Object.entries(netByTarget)) {
      voteSummary['transcription'] = Math.max(voteSummary['transcription'] ?? 0, net);
    }
    const genderVotes = (await this.votes.find({ where: { clipId: clip.clipId, dimension: 'gender' } })).filter(counts);
    voteSummary['gender'] = genderVotes.reduce((s, v) => s + v.value, 0);

    return { clip, bestTranscription, voteSummary };
  }
}
