import { PlayerProfile } from '../domain/player-profile.entity';
import { ShadowbanService } from './shadowban.service';
import { Test } from '@nestjs/testing';
import { TypeOrmModule, getRepositoryToken } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { ClipService, MIN_SEARCH_LENGTH, SEARCH_COUNT_CAP } from './clip.service';
import { Clip } from '../domain/clip.entity';
import { Transcription } from '../domain/transcription.entity';
import { Vote } from '../domain/vote.entity';
import { IssueReport } from '../domain/issue-report.entity';
import { MetricsService } from '../observability/metrics.service';

describe('ClipService', () => {
  let service: ClipService;
  let clips: Repository<Clip>;
  let votes: Repository<Vote>;
  let transcriptions: Repository<Transcription>;

  beforeEach(async () => {
    const module = await Test.createTestingModule({
      imports: [
        TypeOrmModule.forRoot({
          type: 'sqlite',
          database: ':memory:',
          entities: [Clip, Transcription, Vote, IssueReport, PlayerProfile],
          synchronize: true,
        }),
        TypeOrmModule.forFeature([Clip, Transcription, Vote, IssueReport, PlayerProfile]),
      ],
      providers: [ShadowbanService, ClipService, MetricsService],
    }).compile();

    service = module.get(ClipService);
    clips = module.get(getRepositoryToken(Clip));
    votes = module.get(getRepositoryToken(Vote));
    transcriptions = module.get(getRepositoryToken(Transcription));
  });

  describe('list search', () => {
    beforeEach(async () => {
      await clips.save([
        clips.create({ clipId: 'a1', candidate1: 'una casa blanca' }),
        clips.create({ clipId: 'a2', candidate2: 'la CASA gran' }),
        clips.create({ clipId: 'a3', candidate1: 'un carrer' }),
      ]);
    });

    it('finds substrings in either candidate and reports an exact total', async () => {
      const res = await service.list('casa', 1, 20);
      expect(res.items.map((i) => i.clip.clipId)).toEqual(['a1', 'a2']);
      expect(res.total).toBe(2);
      expect(res.totalCapped).toBe(false);
    });

    it(`ignores terms shorter than ${MIN_SEARCH_LENGTH} characters and lists everything`, async () => {
      const res = await service.list('ca', 1, 20);
      expect(res.items).toHaveLength(3);
      expect(res.total).toBe(3);
      expect(res.totalCapped).toBe(false);
    });

    // One INSERT of ~1000 rows exceeds SQLite's expression depth limit.
    async function insertMatching(count: number) {
      for (let from = 0; from < count; from += 100) {
        const rows = Array.from({ length: Math.min(100, count - from) }, (_, i) =>
          clips.create({ clipId: `bulk-${from + i}`, candidate1: 'xilòfon' }),
        );
        await clips.insert(rows);
      }
    }

    it('treats a whitespace-only or padded term by its trimmed length', async () => {
      expect((await service.list('   ', 1, 20)).total).toBe(3);
      expect((await service.list(' casa ', 1, 20)).total).toBe(2);
    });

    it('reports an exact total when the last page is short, and when nothing matches', async () => {
      expect((await service.list('casa', 1, 5)).total).toBe(2);
      expect((await service.list('casa', 2, 1)).total).toBe(2);
      expect((await service.list('inexistent', 1, 20)).total).toBe(0);
      expect((await service.list('casa', 9, 20)).total).toBe(2);
    });

    it('still pages through results beyond the first page', async () => {
      const res = await service.list('casa', 2, 1);
      expect(res.items.map((i) => i.clip.clipId)).toEqual(['a2']);
      expect(res.total).toBe(2);
    });

    it(`caps the total at ${SEARCH_COUNT_CAP} and flags it`, async () => {
      await insertMatching(SEARCH_COUNT_CAP + 1);
      const res = await service.list('xilòfon', 1, 20);
      expect(res.items).toHaveLength(20);
      expect(res.total).toBe(SEARCH_COUNT_CAP);
      expect(res.totalCapped).toBe(true);
    });

    it('does not flag a result set that is exactly at the cap', async () => {
      await insertMatching(SEARCH_COUNT_CAP);
      const res = await service.list('xilòfon', 1, 20);
      expect(res.total).toBe(SEARCH_COUNT_CAP);
      expect(res.totalCapped).toBe(false);
    });
  });

  describe('nextForEvaluation dialect priority', () => {
    it('prefers a clip with a dialect signal (detectedDialect or an existing vote) over one with none', async () => {
      await clips.save(clips.create({ clipId: 'no-signal', tarFile: 1, tarOffset: 0, tarSize: 100 }));
      await clips.save(
        clips.create({ clipId: 'has-detected-dialect', tarFile: 1, tarOffset: 0, tarSize: 100, detectedDialect: 'central' }),
      );

      // Only one candidate has a signal, so it must be the one returned —
      // no need to rely on randomness/repetition to prove the ordering.
      const picked = await service.nextForEvaluation('alice', 'dialect', ['no-signal']);
      expect(picked?.clipId).toBe('has-detected-dialect');
    });

    it('also treats an existing dialect vote (e.g. from scripts/infer_dialect.py) as a signal', async () => {
      await clips.save(clips.create({ clipId: 'no-signal', tarFile: 1, tarOffset: 0, tarSize: 100 }));
      await clips.save(clips.create({ clipId: 'bot-voted', tarFile: 1, tarOffset: 0, tarSize: 100 }));
      await votes.save(votes.create({
        clipId: 'bot-voted',
        dimension: 'dialect',
        targetId: 'valencian',
        username: 'derivat-de-poblacio',
        value: 1,
        createdAt: new Date().toISOString(),
      }));

      const picked = await service.nextForEvaluation('alice', 'dialect', ['no-signal']);
      expect(picked?.clipId).toBe('bot-voted');
    });

    it('falls back to a no-signal clip once every signalled clip is excluded', async () => {
      await clips.save(clips.create({ clipId: 'no-signal', tarFile: 1, tarOffset: 0, tarSize: 100 }));
      await clips.save(
        clips.create({ clipId: 'has-detected-dialect', tarFile: 1, tarOffset: 0, tarSize: 100, detectedDialect: 'central' }),
      );

      const picked = await service.nextForEvaluation('alice', 'dialect', ['has-detected-dialect']);
      expect(picked?.clipId).toBe('no-signal');
    });
  });

  describe('unflagIrrelevant', () => {
    const indexed = { tarFile: 1, tarOffset: 0, tarSize: 100 };

    it('removes the user\'s flag and makes the clip eligible for them again', async () => {
      await clips.save(clips.create({ clipId: 'clip-1', ...indexed }));
      await service.flagIrrelevant('clip-1', 'alice', 'not_catalan');

      await service.unflagIrrelevant('clip-1', 'alice');

      expect(await votes.count({ where: { clipId: 'clip-1', dimension: 'relevance' } })).toBe(0);
      const picked = await service.nextForEvaluation('alice', 'transcription', []);
      expect(picked?.clipId).toBe('clip-1');
    });

    it('restores a clip that this retraction takes back under the 2-flag threshold', async () => {
      await clips.save(clips.create({ clipId: 'clip-1', ...indexed }));
      await service.flagIrrelevant('clip-1', 'alice', 'not_catalan');
      await service.flagIrrelevant('clip-1', 'bob', 'no_speech');
      expect((await clips.findOneOrFail({ where: { clipId: 'clip-1' } })).isRelevant).toBe(0);

      await service.unflagIrrelevant('clip-1', 'alice');

      expect((await clips.findOneOrFail({ where: { clipId: 'clip-1' } })).isRelevant).toBeNull();
      expect(await votes.count({ where: { clipId: 'clip-1', dimension: 'relevance', username: 'bob' } })).toBe(1);
    });

    it('keeps the clip irrelevant when two other flags remain', async () => {
      await clips.save(clips.create({ clipId: 'clip-1', ...indexed }));
      for (const u of ['alice', 'bob', 'carol']) await service.flagIrrelevant('clip-1', u, 'not_catalan');

      await service.unflagIrrelevant('clip-1', 'alice');

      expect((await clips.findOneOrFail({ where: { clipId: 'clip-1' } })).isRelevant).toBe(0);
    });

    it('does not un-hide a clip marked irrelevant by the language pipeline when a lone flag is retracted', async () => {
      await clips.save(clips.create({ clipId: 'clip-1', ...indexed, isRelevant: false }));
      await service.flagIrrelevant('clip-1', 'alice', 'not_catalan');

      await service.unflagIrrelevant('clip-1', 'alice');

      expect((await clips.findOneOrFail({ where: { clipId: 'clip-1' } })).isRelevant).toBe(0);
    });

    it('is a no-op when the user never flagged the clip', async () => {
      await clips.save(clips.create({ clipId: 'clip-1', ...indexed }));
      await service.flagIrrelevant('clip-1', 'bob', 'not_catalan');

      await service.unflagIrrelevant('clip-1', 'alice');

      expect(await votes.count({ where: { clipId: 'clip-1', dimension: 'relevance' } })).toBe(1);
    });
  });

  describe('nextForEvaluation relevance flags', () => {
    const indexed = { tarFile: 1, tarOffset: 0, tarSize: 100 };

    it.each(['transcription', 'gender', 'dialect'])(
      'never returns a clip the user flagged irrelevant, in the %s dimension',
      async (dimension) => {
        await clips.save(clips.create({ clipId: 'flagged', ...indexed }));
        await clips.save(clips.create({ clipId: 'other', ...indexed }));
        await service.flagIrrelevant('flagged', 'alice', 'not_catalan');

        for (let i = 0; i < 10; i++) {
          const picked = await service.nextForEvaluation('alice', dimension, []);
          expect(picked?.clipId).toBe('other');
        }
      },
    );

    it('returns null rather than the flagged clip when it is the only one left', async () => {
      await clips.save(clips.create({ clipId: 'flagged', ...indexed }));
      await service.flagIrrelevant('flagged', 'alice', 'no_speech');

      expect(await service.nextForEvaluation('alice', 'transcription', [])).toBeNull();
    });

    it('does not cycle back to a flagged clip once every other clip is excluded', async () => {
      await clips.save(clips.create({ clipId: 'flagged', ...indexed }));
      await clips.save(clips.create({ clipId: 'skipped', ...indexed }));
      await service.flagIrrelevant('flagged', 'alice', 'no_speech');

      const picked = await service.nextForEvaluation('alice', 'transcription', ['skipped']);
      expect(picked?.clipId).toBe('skipped');
    });

    it('still offers the clip to a different reviewer for a second opinion', async () => {
      await clips.save(clips.create({ clipId: 'flagged', ...indexed }));
      await service.flagIrrelevant('flagged', 'alice', 'not_catalan');

      const picked = await service.nextForEvaluation('bob', 'transcription', []);
      expect(picked?.clipId).toBe('flagged');
    });
  });

  describe('nextForEvaluation audio-indexed requirement', () => {
    it('never returns a transcription-dimension clip without indexed audio', async () => {
      await clips.save(clips.create({ clipId: 'not-indexed' }));
      await clips.save(clips.create({ clipId: 'indexed', tarFile: 1, tarOffset: 0, tarSize: 100 }));

      const picked = await service.nextForEvaluation('alice', 'transcription', []);
      expect(picked?.clipId).toBe('indexed');
    });

    it('never returns a gender-dimension clip without indexed audio', async () => {
      await clips.save(clips.create({ clipId: 'not-indexed', gender: 'female' }));
      await clips.save(clips.create({ clipId: 'indexed', tarFile: 1, tarOffset: 0, tarSize: 100, gender: 'male' }));

      const picked = await service.nextForEvaluation('alice', 'gender', []);
      expect(picked?.clipId).toBe('indexed');
    });

    it('cycles back to an indexed clip rather than surfacing an unindexed one once every indexed clip is excluded', async () => {
      await clips.save(clips.create({ clipId: 'not-indexed' }));
      await clips.save(clips.create({ clipId: 'indexed', tarFile: 1, tarOffset: 0, tarSize: 100 }));

      const picked = await service.nextForEvaluation('alice', 'gender', ['indexed']);
      expect(picked?.clipId).toBe('indexed');
    });
  });

  describe('flagIrrelevant', () => {
    it('records the chosen reason as the vote targetId', async () => {
      await clips.save(clips.create({ clipId: 'clip-1' }));

      await service.flagIrrelevant('clip-1', 'alice', 'multiple_speakers');

      const vote = await votes.findOne({ where: { clipId: 'clip-1', dimension: 'relevance', username: 'alice' } });
      expect(vote?.targetId).toBe('multiple_speakers');
      expect(vote?.value).toBe(-1);
    });

    it('updates the same vote in place when the same user re-flags with a different reason, instead of adding a second row', async () => {
      await clips.save(clips.create({ clipId: 'clip-1' }));

      await service.flagIrrelevant('clip-1', 'alice', 'not_catalan');
      await service.flagIrrelevant('clip-1', 'alice', 'code_switching');

      const aliceVotes = await votes.find({ where: { clipId: 'clip-1', dimension: 'relevance', username: 'alice' } });
      expect(aliceVotes).toHaveLength(1);
      expect(aliceVotes[0].targetId).toBe('code_switching');
    });

    it('does not mark the clip irrelevant on a single flag', async () => {
      await clips.save(clips.create({ clipId: 'clip-1' }));

      await service.flagIrrelevant('clip-1', 'alice', 'no_speech');

      // is_relevant is a raw 'integer' column (no boolean transformer), so
      // SQLite hands back 0/1 rather than false/true — 0 is the "marked
      // irrelevant" state, null is "untouched".
      const clip = await clips.findOne({ where: { clipId: 'clip-1' } });
      expect(clip?.isRelevant).not.toBe(0);
    });

    it('marks the clip irrelevant once 2 distinct users flag it, even with different reasons', async () => {
      await clips.save(clips.create({ clipId: 'clip-1' }));

      await service.flagIrrelevant('clip-1', 'alice', 'not_catalan');
      await service.flagIrrelevant('clip-1', 'bob', 'unintelligible');

      const clip = await clips.findOne({ where: { clipId: 'clip-1' } });
      expect(clip?.isRelevant).toBe(0);
    });

    it('re-flagging by the same user alone never trips the 2-flag threshold', async () => {
      await clips.save(clips.create({ clipId: 'clip-1' }));

      await service.flagIrrelevant('clip-1', 'alice', 'not_catalan');
      await service.flagIrrelevant('clip-1', 'alice', 'code_switching');

      const clip = await clips.findOne({ where: { clipId: 'clip-1' } });
      expect(clip?.isRelevant).not.toBe(0);
    });
  });
});
