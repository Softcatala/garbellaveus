import { Test } from '@nestjs/testing';
import { TypeOrmModule, getRepositoryToken } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { RankingService, weekStart } from './ranking.service';
import { ShadowbanService } from './shadowban.service';
import { ClipService } from './clip.service';
import { VoteService } from './vote.service';
import { Vote } from '../domain/vote.entity';
import { Clip } from '../domain/clip.entity';
import { Transcription } from '../domain/transcription.entity';
import { IssueReport } from '../domain/issue-report.entity';
import { PlayerProfile } from '../domain/player-profile.entity';
import { EmailSubscription } from '../domain/email-subscription.entity';
import { EmailUuidLink } from '../domain/email-uuid-link.entity';
import { MetricsService } from '../observability/metrics.service';

const ALICE = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const BOB = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const CARLA = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const CARLA_PHONE = 'cccccccc-0000-4ccc-8ccc-cccccccccccc';
const NOW = new Date('2026-12-10T12:00:00.000Z');
const THIS_WEEK = '2026-12-09T10:00:00.000Z';
const LAST_MONTH = '2026-11-10T10:00:00.000Z';

describe('RankingService', () => {
  let service: RankingService;
  let clipService: ClipService;
  let voteService: VoteService;
  let votes: Repository<Vote>;
  let clips: Repository<Clip>;
  let profiles: Repository<PlayerProfile>;
  let subscriptions: Repository<EmailSubscription>;
  let links: Repository<EmailUuidLink>;

  const cast = (username: string, clipId: string, value: number, createdAt = THIS_WEEK, dimension = 'transcription', targetId = '1') =>
    votes.save(votes.create({ username, clipId, value, createdAt, dimension, targetId }));

  beforeEach(async () => {
    const module = await Test.createTestingModule({
      imports: [
        TypeOrmModule.forRoot({
          type: 'sqlite',
          database: ':memory:',
          entities: [Vote, Clip, Transcription, IssueReport, PlayerProfile, EmailSubscription, EmailUuidLink],
          synchronize: true,
        }),
        TypeOrmModule.forFeature([Vote, Clip, Transcription, IssueReport, PlayerProfile, EmailSubscription, EmailUuidLink]),
      ],
      providers: [RankingService, ShadowbanService, ClipService, VoteService, MetricsService],
    }).compile();
    await module.init();

    service = module.get(RankingService);
    clipService = module.get(ClipService);
    voteService = module.get(VoteService);
    votes = module.get(getRepositoryToken(Vote));
    clips = module.get(getRepositoryToken(Clip));
    profiles = module.get(getRepositoryToken(PlayerProfile));
    subscriptions = module.get(getRepositoryToken(EmailSubscription));
    links = module.get(getRepositoryToken(EmailUuidLink));

    for (let i = 1; i <= 12; i++) await clips.save(clips.create({ clipId: `c${i}`, duration: 5, tarFile: 0 }));
  });

  it('ranks players by points under persistent aliases, never their UUIDs', async () => {
    for (let i = 1; i <= 5; i++) await cast(ALICE, `c${i}`, 1);
    for (let i = 6; i <= 8; i++) await cast(BOB, `c${i}`, 1);
    await cast('lid-signal', 'c9', -1); // script voters aren't players

    const view = await service.view(BOB, NOW);
    expect(view.allTime.map((r) => [r.rank, r.points, r.me])).toEqual([[1, 5, false], [2, 3, true]]);
    expect(view.me).toMatchObject({ rank: 2, total: 2, points: 3, level: 1, nextLevelAt: 10 });
    expect(view.me!.ahead).toEqual({ alias: view.allTime[0].alias, gap: 3 });

    const body = JSON.stringify(view);
    for (const id of [ALICE, BOB, 'lid-signal']) expect(body).not.toContain(id);

    // The alias is stored, so it survives the next calculation.
    expect((await service.view(BOB, NOW)).me!.alias).toBe(view.me!.alias);
    expect((await profiles.findOneBy({ username: BOB }))!.alias).toBe(view.me!.alias);
  });

  it('keeps a weekly board that only counts this week', async () => {
    for (let i = 1; i <= 5; i++) await cast(ALICE, `c${i}`, 1, LAST_MONTH);
    await cast(BOB, 'c6', 1, THIS_WEEK);

    const view = await service.view(BOB, NOW);
    expect(view.weekly).toEqual([expect.objectContaining({ rank: 1, points: 1, me: true })]);
    expect(view.me).toMatchObject({ weeklyRank: 1, weeklyTotal: 1, rank: 2 });
    expect(view.weekStartsAt).toBe(weekStart(NOW).toISOString());
  });

  it('starts the week on Monday at midnight in Barcelona', () => {
    expect(weekStart(NOW).toISOString()).toBe('2026-12-06T23:00:00.000Z');
    expect(weekStart(new Date('2026-07-01T12:00:00Z')).toISOString()).toBe('2026-06-28T22:00:00.000Z');
  });

  it('leaves out players who opted out, but still shows them their own place', async () => {
    for (let i = 1; i <= 5; i++) await cast(ALICE, `c${i}`, 1);
    await cast(BOB, 'c6', 1);
    await service.view(ALICE, NOW);
    await service.setPreferences(ALICE, { hiddenFromRanking: true });

    const bobView = await service.view(BOB, NOW);
    expect(bobView.allTime).toHaveLength(1);
    expect(bobView.me).toMatchObject({ rank: 1, total: 1 });

    const aliceView = await service.view(ALICE, NOW);
    expect(aliceView.me).toMatchObject({ rank: 1, total: 2, hidden: true });
  });

  it('counts browsers linked by the same email as one player', async () => {
    await cast(CARLA, 'c1', 1);
    await cast(CARLA_PHONE, 'c2', 1);
    const sub = await subscriptions.save(
      subscriptions.create({ email: 'x@example.cat', consentedAt: THIS_WEEK, consentVersion: '1', reminderSentAt: null, reminderCount: 0, reminderOutcomeAt: null }),
    );
    await links.save([links.create({ username: CARLA, subscriptionId: sub.id }), links.create({ username: CARLA_PHONE, subscriptionId: sub.id })]);

    const fromPhone = await service.view(CARLA_PHONE, NOW);
    const fromLaptop = await service.view(CARLA, NOW);
    expect(fromPhone.allTime).toHaveLength(1);
    expect(fromPhone.me).toMatchObject({ points: 2 });
    expect(fromLaptop.me!.alias).toBe(fromPhone.me!.alias);
    expect(JSON.stringify(fromPhone)).not.toContain('example.cat');
  });

  it('penalises a player whose votes contradict the others and flags them for review', async () => {
    // Bob and Carla agree on 20 clips; Alice says the opposite every time.
    for (let i = 0; i < 20; i++) {
      const clipId = `c${(i % 12) + 1}`;
      const targetId = String(i);
      await cast(BOB, clipId, 1, THIS_WEEK, 'transcription', targetId);
      await cast(CARLA, clipId, 1, THIS_WEEK, 'transcription', targetId);
      await cast(ALICE, clipId, -1, THIS_WEEK, 'transcription', targetId);
    }
    const quality = await service.quality(NOW);
    expect(quality[0]).toMatchObject({ suspect: true, agreed: 0, judged: 20, points: 0 });
    expect(quality.filter((q) => q.suspect)).toHaveLength(1);
    expect(JSON.stringify(quality)).not.toContain(ALICE);
  });

  it('shadowbans by alias: invisible to others, unchanged for themselves, and their votes stop counting', async () => {
    await cast(ALICE, 'c1', 1);
    await cast(ALICE, 'c2', 1);
    await cast(BOB, 'c3', 1);
    const alias = (await service.view(ALICE, NOW)).me!.alias;

    // Alice and Bob both flag c4: two flags rule it irrelevant.
    await clipService.flagIrrelevant('c4', ALICE, 'not_catalan');
    await clipService.flagIrrelevant('c4', BOB, 'not_catalan');
    expect(Boolean((await clips.findOneBy({ clipId: 'c4' }))!.isRelevant)).toBe(false);
    expect((await clips.findOneBy({ clipId: 'c4' }))!.isRelevant).not.toBeNull();

    await service.setShadowban(alias, true, 'random clicking');

    expect((await service.view(BOB, NOW)).allTime.map((r) => r.alias)).not.toContain(alias);
    const own = await service.view(ALICE, NOW);
    expect(own.me).toMatchObject({ alias, rank: 1 });
    expect(own.allTime.some((r) => r.me)).toBe(true);

    // Only Bob's flag still counts, so c4 is back in play.
    expect((await clips.findOneBy({ clipId: 'c4' }))!.isRelevant).toBeNull();
    // Alice's vote no longer moves the clip's summary for anyone else…
    expect(await voteService.summaryForClip('c1', BOB)).toEqual([]);
    // …but still does in her own view.
    expect(await voteService.summaryForClip('c1', ALICE)).toHaveLength(1);

    await service.setShadowban(alias, false, null);
    expect((await service.view(BOB, NOW)).allTime.map((r) => r.alias)).toContain(alias);
  });

  it('tracks daily and weekly goals and shows the longest current streaks', async () => {
    for (let i = 1; i <= 10; i++) {
      await cast(ALICE, `c${i}`, 1, '2026-12-09T10:00:00.000Z', 'transcription', '1'); // yesterday: goal met
      await cast(ALICE, `c${i}`, 1, '2026-12-10T09:00:00.000Z', 'dialect', 'central'); // today: goal met
      await cast(BOB, `c${i}`, 1, '2026-12-10T09:00:00.000Z', 'gender', 'female'); // today only
    }
    await cast(CARLA, 'c11', 1, '2026-12-10T09:00:00.000Z'); // active, no streak

    const view = await service.view(CARLA, NOW);
    expect(view.me!.goals).toEqual({ daily: { done: 1, target: 10 }, weekly: { done: 1, target: 30 }, currentStreak: 0, bestStreak: 0 });
    expect(view.streaks.map((r) => [r.rank, r.days])).toEqual([[1, 2], [2, 1]]);
    expect(JSON.stringify(view.streaks)).not.toContain(ALICE);

    const alice = await service.view(ALICE, NOW);
    expect(alice.me!.goals).toMatchObject({ daily: { done: 10 }, weekly: { done: 20 }, currentStreak: 2, bestStreak: 2 });
    expect(alice.streaks[0]).toMatchObject({ rank: 1, me: true });

    // An opted-out player's streak isn't shown to others.
    await service.setPreferences(ALICE, { hiddenFromRanking: true });
    expect((await service.view(CARLA, NOW)).streaks).toHaveLength(1);

    expect(await service.goalsFor([BOB], NOW)).toMatchObject({ daily: { done: 10 }, currentStreak: 1 });
  });

  it('tells returning players apart from brand-new ones', async () => {
    await cast(ALICE, 'c1', 1, LAST_MONTH); // answered long before rankings existed
    await cast(BOB, 'c2', 1, new Date().toISOString()); // just started
    const alice = await service.preferences(ALICE);
    const bob = await service.preferences(BOB);
    expect(alice).toMatchObject({ returning: true, gamificationEnabled: true, hiddenFromRanking: false });
    expect(alice.alias).toBeTruthy();
    expect(bob.returning).toBe(false);
    expect(await service.preferences(CARLA)).toEqual({ alias: null, gamificationEnabled: true, hiddenFromRanking: false, returning: false });
  });

  it('turns gamification off for every linked browser, and the choice survives before a first answer', async () => {
    await cast(CARLA, 'c1', 1);
    const sub = await subscriptions.save(
      subscriptions.create({ email: 'y@example.cat', consentedAt: THIS_WEEK, consentVersion: '1', reminderSentAt: null, reminderCount: 0, reminderOutcomeAt: null }),
    );
    await links.save([links.create({ username: CARLA, subscriptionId: sub.id }), links.create({ username: CARLA_PHONE, subscriptionId: sub.id })]);

    await service.setPreferences(CARLA_PHONE, { gamificationEnabled: false, hiddenFromRanking: true });
    expect(await service.preferences(CARLA)).toMatchObject({ gamificationEnabled: false, hiddenFromRanking: true });

    // Someone who hasn't answered yet can still opt out, and it sticks.
    await service.setPreferences(BOB, { gamificationEnabled: false });
    expect(await service.preferences(BOB)).toMatchObject({ gamificationEnabled: false, alias: null });
    await cast(BOB, 'c5', 1);
    expect(await service.preferences(BOB)).toMatchObject({ gamificationEnabled: false });
  });

  it('never lets a player change their alias', async () => {
    await cast(ALICE, 'c1', 1);
    const before = (await service.preferences(ALICE)).alias;
    await service.setPreferences(ALICE, { alias: 'Maria Garcia' } as never);
    expect((await service.preferences(ALICE)).alias).toBe(before);
  });

  it("doesn't count script suggestions towards agreement", async () => {
    await cast('derivat-de-poblacio', 'c1', 1, THIS_WEEK, 'dialect', 'central');
    await cast(BOB, 'c1', 1, THIS_WEEK, 'dialect', 'central');
    expect(await voteService.summaryForClip('c1')).toEqual([
      expect.objectContaining({ dimension: 'dialect', targetId: 'central', netVotes: 2, isGolden: false }),
    ]);
    await cast(CARLA, 'c1', 1, THIS_WEEK, 'dialect', 'central');
    expect((await voteService.summaryForClip('c1'))[0]).toMatchObject({ netVotes: 3, isGolden: true });
  });

  it('never serves a clip people already agree on in that dimension', async () => {
    await cast(BOB, 'c7', 1, THIS_WEEK, 'transcription', '1');
    await cast(CARLA, 'c7', 1, THIS_WEEK, 'transcription', '1');
    await cast('derivat-de-poblacio', 'c8', 1, THIS_WEEK, 'dialect', 'central');
    await cast(BOB, 'c8', 1, THIS_WEEK, 'dialect', 'central'); // one person + a script: still open

    expect(await clipService.sharedClip('transcription', new Set())).toBeNull();
    const served = new Set<string>();
    for (let i = 0; i < 40; i++) served.add((await clipService.nextForEvaluation(ALICE, 'transcription'))!.clipId);
    expect(served.has('c7')).toBe(false);
    expect(served.size).toBeGreaterThan(5);
    // Settled only in transcription: still fine to ask about its dialect.
    expect((await clipService.settledClips('dialect', ['c7', 'c8'])).size).toBe(0);
  });

  it('hides clips whose source video is gone, and shows them again once unlisted', async () => {
    await clips.update({ clipId: 'c1' }, { ytUrl: 'https://www.youtube.com/watch?v=AAAAAAAAAAA&t=10' });
    await clips.update({ clipId: 'c2' }, { ytUrl: 'https://www.youtube.com/watch?v=AAAAAAAAAAA&t=99' });
    await clips.update({ clipId: 'c3' }, { ytUrl: 'https://www.youtube.com/watch?v=BBBBBBBBBBB&t=5' });

    expect(await clipService.syncHiddenSourceVideos({ AAAAAAAAAAA: 'removed' })).toEqual({ hidden: 2, shown: 0 });
    expect(await clipService.syncHiddenSourceVideos({ AAAAAAAAAAA: 'removed' })).toEqual({ hidden: 0, shown: 0 });
    // Draws are random: c3 is one of 10 eligible clips, so 40 draws miss it
    // about 1.5% of the time. Keep drawing until it shows up (400 draws miss
    // it with probability ~5e-19) while checking that no draw is ever hidden.
    const served = new Set<string>();
    for (let i = 0; i < 400 && !served.has('c3'); i++) {
      served.add((await clipService.nextForEvaluation(ALICE, 'transcription'))!.clipId);
    }
    expect(served.has('c1') || served.has('c2')).toBe(false);
    expect(served.has('c3')).toBe(true);

    // Shared clips skip them too.
    await cast(BOB, 'c1', 1);
    expect(await clipService.sharedClip('transcription', new Set())).toBeNull();

    expect(await clipService.syncHiddenSourceVideos({})).toEqual({ hidden: 0, shown: 2 });
    expect((await clips.findOneBy({ clipId: 'c1' }))!.hiddenReason).toBeNull();
  });

  it('serves clips other players already answered, so votes can be compared', async () => {
    await cast(BOB, 'c7', 1);
    const shared = await clipService.sharedClip('transcription', new Set());
    expect(shared?.clipId).toBe('c7');
    expect(await clipService.sharedClip('transcription', new Set(['c7']))).toBeNull();
  });
});
