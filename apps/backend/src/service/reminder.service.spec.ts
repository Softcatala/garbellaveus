import { PlayerProfile } from '../domain/player-profile.entity';
import { ShadowbanService } from './shadowban.service';
import { RankingService } from './ranking.service';
import { Test } from '@nestjs/testing';
import { TypeOrmModule, getRepositoryToken } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { ReminderService, nextRun, REMINDER_INTERVAL_MS } from './reminder.service';
import { EmailService } from '../email/email.service';
import { MetricsService } from '../observability/metrics.service';
import { ClipService } from './clip.service';
import { TranscriptionService } from './transcription.service';
import { EmailSubscription } from '../domain/email-subscription.entity';
import { EmailUuidLink } from '../domain/email-uuid-link.entity';
import { Clip } from '../domain/clip.entity';
import { Transcription } from '../domain/transcription.entity';
import { Vote } from '../domain/vote.entity';
import { IssueReport } from '../domain/issue-report.entity';

const DAY = 24 * 3_600_000;
const NOW = new Date('2026-03-04T12:00:00Z');
const ago = (ms: number) => new Date(NOW.getTime() - ms).toISOString();

describe('ReminderService', () => {
  let service: ReminderService;
  let subs: Repository<EmailSubscription>;
  let links: Repository<EmailUuidLink>;
  let votes: Repository<Vote>;
  let metrics: MetricsService;
  let ranking: RankingService;
  let clipsRepo: Repository<Clip>;
  const email = {
    smtpConfigured: true,
    buildReminder: jest.fn((to: string, clips: number) => ({ to, clips })),
    buildGoalReminder: jest.fn((to: string, progress: { done: number; target: number; streak: number }) => ({ to, progress })),
    send: jest.fn().mockResolvedValue(true),
  };

  const clipService = { nextForEvaluation: jest.fn() };
  const transcriptionService = { findByClip: jest.fn() };

  beforeEach(async () => {
    jest.clearAllMocks();
    email.send.mockResolvedValue(true);
    clipService.nextForEvaluation.mockResolvedValue(null);
    transcriptionService.findByClip.mockResolvedValue([]);
    const module = await Test.createTestingModule({
      imports: [
        TypeOrmModule.forRoot({
          type: 'sqlite',
          database: ':memory:',
          entities: [EmailSubscription, EmailUuidLink, Clip, Transcription, Vote, IssueReport, PlayerProfile],
          synchronize: true,
        }),
        TypeOrmModule.forFeature([EmailSubscription, EmailUuidLink, Vote, Clip, PlayerProfile, Transcription]),
      ],
      providers: [ShadowbanService, RankingService, 
        ReminderService,
        MetricsService,
        { provide: EmailService, useValue: email },
        { provide: ClipService, useValue: clipService },
        { provide: TranscriptionService, useValue: transcriptionService },
      ],
    }).compile();
    service = module.get(ReminderService);
    metrics = module.get(MetricsService);
    ranking = module.get(RankingService);
    subs = module.get(getRepositoryToken(EmailSubscription));
    links = module.get(getRepositoryToken(EmailUuidLink));
    votes = module.get(getRepositoryToken(Vote));
    const clips: Repository<Clip> = module.get(getRepositoryToken(Clip));
    clipsRepo = clips;
    for (const id of ['c1', 'c2']) await clips.save(clips.create({ clipId: id }));
  });

  async function subscriber(opts: { lastVote?: string; consented?: string; sentAt?: string | null; count?: number; username?: string }) {
    const username = opts.username ?? 'u1';
    const sub = await subs.save(
      subs.create({
        email: `${username}@x.cat`,
        consentedAt: opts.consented ?? ago(60 * DAY),
        consentVersion: 'v1',
        reminderSentAt: opts.sentAt ?? null,
        reminderCount: opts.count ?? 0,
      }),
    );
    await links.save(links.create({ username, subscriptionId: sub.id }));
    if (opts.lastVote) {
      await votes.save(votes.create({ clipId: 'c1', dimension: 'transcription', username, targetId: '1', value: 1, createdAt: opts.lastVote }));
    }
    return sub;
  }

  it('reminds someone who has been quiet for a week, with their clip count', async () => {
    await subscriber({ lastVote: ago(8 * DAY) });
    expect(await service.sendDueReminders(NOW)).toBe(1);
    expect(email.buildReminder).toHaveBeenCalledWith('u1@x.cat', 1, undefined);
    const [sub] = await subs.find();
    expect(sub).toMatchObject({ reminderCount: 1, reminderSentAt: NOW.toISOString() });
  });

  it('skips people who voted within the last week', async () => {
    await subscriber({ lastVote: ago(2 * DAY) });
    expect(await service.sendDueReminders(NOW)).toBe(0);
  });

  it('skips someone who consented within the last week even if their last vote is old', async () => {
    await subscriber({ lastVote: ago(30 * DAY), consented: ago(1 * DAY) });
    expect(await service.sendDueReminders(NOW)).toBe(0);
  });

  it('never reminds someone with no votes', async () => {
    await subscriber({});
    expect(await service.sendDueReminders(NOW)).toBe(0);
  });

  it('spaces reminders a week apart and stops after three without activity', async () => {
    const sub = await subscriber({ lastVote: ago(60 * DAY), sentAt: ago(3 * DAY), count: 1 });
    expect(await service.sendDueReminders(NOW)).toBe(0); // sent 3 days ago
    await subs.update(sub.id, { reminderSentAt: ago(8 * DAY), reminderCount: 3 });
    expect(await service.sendDueReminders(NOW)).toBe(0); // cap reached
  });

  it('resets the cap once the person votes again after the last reminder', async () => {
    await subscriber({ lastVote: ago(8 * DAY), sentAt: ago(20 * DAY), count: 3 });
    expect(await service.sendDueReminders(NOW)).toBe(1);
    expect((await subs.find())[0].reminderCount).toBe(1);
  });

  it('does not record a send the SMTP server did not accept', async () => {
    await subscriber({ lastVote: ago(8 * DAY) });
    email.send.mockResolvedValue(false);
    expect(await service.sendDueReminders(NOW)).toBe(0);
    expect((await subs.find())[0]).toMatchObject({ reminderCount: 0, reminderSentAt: null });
  });

  it('survives an SMTP error and carries on with the next subscriber', async () => {
    await subscriber({ lastVote: ago(8 * DAY), username: 'u1' });
    await subscriber({ lastVote: ago(8 * DAY), username: 'u2' });
    email.send.mockRejectedValueOnce(new Error('boom')).mockResolvedValue(true);
    expect(await service.sendDueReminders(NOW)).toBe(1);
  });

  it('pools votes across every uuid linked to the address', async () => {
    const sub = await subscriber({ lastVote: ago(30 * DAY), username: 'old' });
    await links.save(links.create({ username: 'new', subscriptionId: sub.id }));
    await votes.save(votes.create({ clipId: 'c2', dimension: 'transcription', username: 'new', targetId: '1', value: 1, createdAt: ago(1 * DAY) }));
    expect(await service.sendDueReminders(NOW)).toBe(0); // voted yesterday from the other browser
  });

  describe('clip card', () => {
    const clip = (clipId: string, candidate1 = 'text del candidat') => ({ clipId, candidate1, candidate2: null });

    it('shows a clip with its best transcription', async () => {
      await subscriber({ lastVote: ago(8 * DAY) });
      clipService.nextForEvaluation.mockResolvedValue(clip('c2'));
      transcriptionService.findByClip.mockResolvedValue([
        { id: 1, clipId: 'c2', origin: 'gemini', text: 'hola bon dia' },
      ]);
      await service.sendDueReminders(NOW);
      expect(clipService.nextForEvaluation).toHaveBeenCalledWith('u1', 'transcription', []);
      expect(email.buildReminder).toHaveBeenCalledWith('u1@x.cat', 1, { clipId: 'c2', text: 'hola bon dia' });
    });

    it('falls back to the dataset candidate when the clip has no transcription rows', async () => {
      await subscriber({ lastVote: ago(8 * DAY) });
      clipService.nextForEvaluation.mockResolvedValue(clip('c2'));
      await service.sendDueReminders(NOW);
      expect(email.buildReminder).toHaveBeenCalledWith('u1@x.cat', 1, { clipId: 'c2', text: 'text del candidat' });
    });

    it('skips a clip another linked uuid already answered and picks the next', async () => {
      const sub = await subscriber({ lastVote: ago(8 * DAY), username: 'a' });
      await links.save(links.create({ username: 'b', subscriptionId: sub.id }));
      await votes.save(votes.create({ clipId: 'c2', dimension: 'transcription', username: 'b', targetId: '1', value: 1, createdAt: ago(9 * DAY) }));
      clipService.nextForEvaluation
        .mockResolvedValueOnce(clip('c2'))
        .mockResolvedValueOnce(clip('c3'));
      await service.sendDueReminders(NOW);
      expect(clipService.nextForEvaluation).toHaveBeenLastCalledWith('a', 'transcription', ['c2']);
      expect(email.buildReminder).toHaveBeenCalledWith('a@x.cat', 2, { clipId: 'c3', text: 'text del candidat' });
    });

    it('still sends the reminder, without a card, when no clip can be picked', async () => {
      await subscriber({ lastVote: ago(8 * DAY) });
      clipService.nextForEvaluation.mockRejectedValue(new Error('db down'));
      expect(await service.sendDueReminders(NOW)).toBe(1);
      expect(email.buildReminder).toHaveBeenCalledWith('u1@x.cat', 1, undefined);
    });
  });

  it('uses the weekly interval Arena uses', () => {
    expect(REMINDER_INTERVAL_MS).toBe(7 * DAY);
  });

  describe('reminder outcome scoring', () => {
    const outcomes = async () => {
      const out: Record<string, number> = {};
      for (const v of (await metrics.reminderOutcomesTotal.get()).values) out[v.labels.outcome as string] = v.value;
      return out;
    };

    it('scores a reminder as returned once the week is up and the person voted since', async () => {
      await subscriber({ lastVote: ago(8 * DAY), sentAt: ago(10 * DAY), count: 1 });
      await service.sendDueReminders(NOW);
      expect(await outcomes()).toEqual({ returned: 1 });
    });

    it('scores a reminder as no_return once the week is up with no new vote', async () => {
      await subscriber({ lastVote: ago(30 * DAY), sentAt: ago(8 * DAY), count: 1 });
      await service.sendDueReminders(NOW);
      expect(await outcomes()).toEqual({ no_return: 1 });
    });

    it('does not score before a week has passed since the reminder', async () => {
      await subscriber({ lastVote: ago(30 * DAY), sentAt: ago(3 * DAY), count: 1 });
      await service.sendDueReminders(NOW);
      expect(await outcomes()).toEqual({});
    });

    it('scores each reminder only once', async () => {
      // Capped at MAX_REMINDERS with no vote since, so no new reminder goes out
      // and reminderSentAt stays put across both runs.
      await subscriber({ lastVote: ago(30 * DAY), sentAt: ago(20 * DAY), count: 3 });
      await service.sendDueReminders(NOW);
      await service.sendDueReminders(NOW);
      expect(await outcomes()).toEqual({ no_return: 1 });
    });
  });

  describe('Friday goal reminder', () => {
    const PLAYER = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const FRIDAY = new Date('2026-03-06T09:00:00Z'); // week of Mon 2 March
    const answers = async (n: number, at: string, username = PLAYER) => {
      for (let i = 0; i < n; i++) {
        const clipId = `g${i}`;
        if (!(await clipsRepo.findOneBy({ clipId }))) await clipsRepo.save(clipsRepo.create({ clipId }));
        await votes.save(votes.create({ clipId, dimension: 'transcription', username, targetId: String(i), value: 1, createdAt: at }));
      }
    };

    it('tells a recently active player how far they are from the weekly goal', async () => {
      await subscriber({ username: PLAYER });
      await answers(12, '2026-03-04T10:00:00.000Z');
      expect(await service.sendGoalReminders(FRIDAY)).toBe(1);
      expect(email.buildGoalReminder).toHaveBeenCalledWith(`${PLAYER}@x.cat`, { done: 12, target: 30, streak: 0 }, undefined);
      expect((await subs.findOneBy({}))!.goalReminderSentAt).toBe(FRIDAY.toISOString());
      // Not twice in the same week.
      expect(await service.sendGoalReminders(new Date('2026-03-06T15:00:00Z'))).toBe(0);
    });

    it('skips players who met the goal, turned gamification off, or have been away', async () => {
      await subscriber({ username: PLAYER });
      await answers(30, '2026-03-03T10:00:00.000Z');
      expect(await service.sendGoalReminders(FRIDAY)).toBe(0);

      await votes.clear();
      await answers(5, '2026-03-03T10:00:00.000Z');
      await ranking.setPreferences(PLAYER, { gamificationEnabled: false });
      expect(await service.sendGoalReminders(FRIDAY)).toBe(0);

      await ranking.setPreferences(PLAYER, { gamificationEnabled: true });
      await votes.clear();
      await answers(5, '2026-02-01T10:00:00.000Z');
      expect(await service.sendGoalReminders(FRIDAY)).toBe(0);
    });

    it('never sends to script voters or people with no votes', async () => {
      await subscriber({ lastVote: ago(DAY) }); // username 'u1' is not a browser UUID
      expect(await service.sendGoalReminders(FRIDAY)).toBe(0);
    });

    it('scores each goal reminder once its week is over', async () => {
      await subscriber({ username: PLAYER });
      await answers(10, '2026-03-04T10:00:00.000Z');
      await service.sendGoalReminders(FRIDAY);
      await votes.save(votes.create({ clipId: 'c2', dimension: 'dialect', username: PLAYER, targetId: 'central', value: 1, createdAt: '2026-03-07T10:00:00.000Z' }));

      const inc = jest.spyOn(metrics.goalReminderOutcomesTotal, 'inc');
      await service.sendGoalReminders(new Date('2026-03-08T12:00:00Z')); // week not over yet (Sunday)
      expect(inc).not.toHaveBeenCalled();
      await service.sendGoalReminders(new Date('2026-03-13T09:00:00Z'));
      expect(inc).toHaveBeenCalledWith({ outcome: 'returned' });
      expect(inc).toHaveBeenCalledTimes(1);
      // That run sent the following week's reminder; it is scored on its own, once.
      await service.sendGoalReminders(new Date('2026-03-20T09:00:00Z'));
      await service.sendGoalReminders(new Date('2026-03-20T15:00:00Z'));
      expect(inc).toHaveBeenCalledTimes(2);
      expect(inc).toHaveBeenLastCalledWith({ outcome: 'no_return' });
    });
  });
});

describe('nextRun', () => {
  it('can target Friday 10:00 Barcelona time for the goal reminder', () => {
    expect(nextRun(new Date('2026-03-04T12:00:00Z'), 5).toISOString()).toBe('2026-03-06T09:00:00.000Z');
  });
  it('is the next Monday 10:00 Barcelona time (CET in winter)', () => {
    expect(nextRun(new Date('2026-03-04T12:00:00Z')).toISOString()).toBe('2026-03-09T09:00:00.000Z');
  });
  it('is 08:00 UTC in summer (CEST)', () => {
    expect(nextRun(new Date('2026-07-01T12:00:00Z')).toISOString()).toBe('2026-07-06T08:00:00.000Z');
  });
  it('rolls a week forward once this Monday 10:00 has passed', () => {
    expect(nextRun(new Date('2026-03-09T09:00:00Z')).toISOString()).toBe('2026-03-16T09:00:00.000Z');
    expect(nextRun(new Date('2026-03-09T08:59:00Z')).toISOString()).toBe('2026-03-09T09:00:00.000Z');
  });
  it('handles the DST change week', () => {
    // Clocks go forward on Sun 2026-03-29; Monday 30th 10:00 is CEST = 08:00Z.
    expect(nextRun(new Date('2026-03-27T12:00:00Z')).toISOString()).toBe('2026-03-30T08:00:00.000Z');
  });
});
