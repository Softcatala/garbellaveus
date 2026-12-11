import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, Repository } from 'typeorm';
import { EmailSubscription } from '../domain/email-subscription.entity';
import { Vote } from '../domain/vote.entity';
import { EmailService } from '../email/email.service';
import { MetricsService } from '../observability/metrics.service';
import { ClipService } from './clip.service';
import { TranscriptionService } from './transcription.service';
import { deduplicateTranscriptions } from './unique-transcriptions';
import { RankingService, weekStart } from './ranking.service';
import { WEEKLY_GOAL } from './scoring';
import { barcelonaOffsetMs } from './barcelona-time';

// Same rules as Arena's reminder_service.py: at most one reminder a week, only
// once the person has been quiet for a week, and at most three in a row without
// them voting again.
export const REMINDER_INTERVAL_MS = 7 * 24 * 3_600_000;
export const MAX_REMINDERS = 3;

// Friday goal reminder: only for people who answered something in the last two
// weeks (the Monday reminder handles everyone else), at most once a week, and
// not within a few days of a Monday reminder.
export const GOAL_REMINDER_WEEKDAY = 5; // Friday, two days before the week ends
export const GOAL_REMINDER_ACTIVE_WITHIN_MS = 14 * 24 * 3_600_000;
export const GOAL_REMINDER_MIN_GAP_MS = 6 * 24 * 3_600_000;
export const GOAL_REMINDER_AFTER_REMINDER_MS = 4 * 24 * 3_600_000;
const MAX_CARD_CHARS = 300;


// Next `weekday` (0 = Sunday, 1 = Monday…) at 10:00 Barcelona time strictly
// after `now`. Monday is Arena's weekly reminder slot.
export function nextRun(now: Date, weekday = 1): Date {
  for (let k = 0; k < 9; k++) {
    const day = new Date(now.getTime() + k * 24 * 3_600_000);
    const local = new Date(day.getTime() + barcelonaOffsetMs(day));
    if (local.getUTCDay() !== weekday) continue;
    const wall = Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate(), 10);
    let candidate = new Date(wall - barcelonaOffsetMs(new Date(wall)));
    candidate = new Date(wall - barcelonaOffsetMs(candidate)); // settle across a DST edge
    if (candidate.getTime() > now.getTime()) return candidate;
  }
  throw new Error('unreachable');
}

@Injectable()
export class ReminderService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(ReminderService.name);
  private timers: NodeJS.Timeout[] = [];

  constructor(
    @InjectRepository(EmailSubscription) private readonly subscriptions: Repository<EmailSubscription>,
    @InjectRepository(Vote) private readonly votes: Repository<Vote>,
    private readonly email: EmailService,
    private readonly clips: ClipService,
    private readonly transcriptions: TranscriptionService,
    private readonly metrics: MetricsService,
    private readonly ranking: RankingService,
  ) {}

  onModuleInit(): void {
    if (process.env.NODE_ENV === 'test' || process.env.REMINDERS_ENABLED === 'false') return;
    if (!this.email.smtpConfigured) {
      this.logger.warn('SMTP_HOST not configured; reminders are disabled');
      return;
    }
    this.schedule('Reminder', 1, () => this.sendDueReminders());
    this.schedule('Goal reminder', GOAL_REMINDER_WEEKDAY, () => this.sendGoalReminders());
  }

  onModuleDestroy(): void {
    this.timers.forEach(clearTimeout);
  }

  private schedule(label: string, weekday: number, run: () => Promise<number>): void {
    const at = nextRun(new Date(), weekday);
    this.logger.log(`Next ${label.toLowerCase()} run: ${at.toISOString()}`);
    const timer = setTimeout(() => {
      this.timers = this.timers.filter((t) => t !== timer);
      run()
        .then((sent) => this.logger.log(`${label}s sent: ${sent}`))
        .catch((error) => this.logger.error(`${label} run failed: ${(error as Error).name}`))
        .finally(() => this.schedule(label, weekday, run));
    }, at.getTime() - Date.now());
    timer.unref();
    this.timers.push(timer);
  }

  // A clip to show in the email: one none of the address's linked usernames has
  // answered yet, with its best transcription. Null (the email then just links to
  // the site) when nothing suitable is found or anything goes wrong.
  private async pickClip(usernames: string[]): Promise<{ clipId: string; text: string } | null> {
    try {
      const skip: string[] = [];
      for (let attempt = 0; attempt < 5; attempt++) {
        const clip = await this.clips.nextForEvaluation(usernames[0], 'transcription', skip);
        if (!clip) return null;
        const answered = await this.votes.count({ where: { clipId: clip.clipId, username: In(usernames) } });
        if (answered === 0) {
          const [best] = deduplicateTranscriptions(await this.transcriptions.findByClip(clip.clipId));
          const text = (best?.text ?? clip.candidate1 ?? clip.candidate2 ?? '').trim();
          return text ? { clipId: clip.clipId, text: text.slice(0, MAX_CARD_CHARS) } : null;
        }
        skip.push(clip.clipId);
      }
    } catch (error) {
      this.logger.warn(`Could not pick a clip for a reminder: ${(error as Error).name}`);
    }
    return null;
  }

  async sendDueReminders(now = new Date()): Promise<number> {
    let sent = 0;
    const subscriptions = await this.subscriptions.find({ relations: { links: true } });
    for (const sub of subscriptions) {
      const usernames = sub.links.map((l) => l.username);
      if (!usernames.length) continue;
      const stats = await this.votes
        .createQueryBuilder('v')
        .select('MAX(v.created_at)', 'lastVote')
        .addSelect('COUNT(DISTINCT v.clip_id)', 'clips')
        .where({ username: In(usernames) })
        .getRawOne<{ lastVote: string | null; clips: string }>();
      const lastVote = stats?.lastVote;
      await this.scoreReminderOutcome(sub, lastVote, now);
      if (!lastVote) continue;

      // Activity since the last reminder resets the cap.
      const count = sub.reminderSentAt && lastVote <= sub.reminderSentAt ? sub.reminderCount : 0;
      const baseline = [lastVote, sub.consentedAt, sub.reminderSentAt ?? lastVote].reduce((a, b) => (a > b ? a : b));
      const tooRecent = now.getTime() - new Date(baseline).getTime() < REMINDER_INTERVAL_MS;
      if (tooRecent || count >= MAX_REMINDERS) continue;

      let accepted = false;
      try {
        accepted = await this.email.send(this.email.buildReminder(sub.email, Number(stats?.clips) || 0, (await this.pickClip(usernames)) ?? undefined));
      } catch (error) {
        // Neither the address nor the error text: only the error type.
        this.logger.error(`Could not send reminder: ${(error as Error).name}`);
      }
      if (accepted) {
        await this.subscriptions.update(sub.id, { reminderSentAt: now.toISOString(), reminderCount: count + 1 });
        sent++;
      }
    }
    return sent;
  }

  // Scores whether the most recently sent reminder brought the person back,
  // exactly once, a week after it went out (so a return just before that point
  // isn't missed, and one that never comes isn't counted early). Independent of
  // whether a new reminder ends up being sent this run, so someone who keeps
  // voting every few days still gets their reminder scored on schedule.
  private async scoreReminderOutcome(sub: EmailSubscription, lastVote: string | null | undefined, now: Date): Promise<void> {
    if (!sub.reminderSentAt || sub.reminderOutcomeAt === sub.reminderSentAt) return;
    if (now.getTime() - new Date(sub.reminderSentAt).getTime() < REMINDER_INTERVAL_MS) return;

    const returned = !!lastVote && lastVote > sub.reminderSentAt;
    this.metrics.reminderOutcomesTotal.inc({ outcome: returned ? 'returned' : 'no_return' });
    await this.subscriptions.update(sub.id, { reminderOutcomeAt: sub.reminderSentAt });
  }

  // Friday: tell recently active subscribers how far they are from this week's
  // goal. Skipped for anyone who turned rankings and goals off.
  async sendGoalReminders(now = new Date()): Promise<number> {
    let sent = 0;
    const subscriptions = await this.subscriptions.find({ relations: { links: true } });
    for (const sub of subscriptions) {
      const usernames = sub.links.map((l) => l.username);
      if (!usernames.length) continue;
      await this.scoreGoalReminderOutcome(sub, usernames, now);

      const last = await this.votes
        .createQueryBuilder('v')
        .select('MAX(v.created_at)', 'lastVote')
        .where({ username: In(usernames) })
        .getRawOne<{ lastVote: string | null }>();
      const since = (iso: string | null | undefined) => (iso ? now.getTime() - new Date(iso).getTime() : Infinity);
      if (since(last?.lastVote) > GOAL_REMINDER_ACTIVE_WITHIN_MS) continue;
      if (since(sub.goalReminderSentAt) < GOAL_REMINDER_MIN_GAP_MS) continue;
      if (since(sub.reminderSentAt) < GOAL_REMINDER_AFTER_REMINDER_MS) continue;

      const prefs = await this.ranking.preferences(usernames[0]);
      if (!prefs.gamificationEnabled) continue;
      const goals = await this.ranking.goalsFor(usernames, now);
      if (!goals || goals.weekly.done >= goals.weekly.target) continue;

      let accepted = false;
      try {
        accepted = await this.email.send(
          this.email.buildGoalReminder(
            sub.email,
            { done: goals.weekly.done, target: goals.weekly.target, streak: goals.currentStreak },
            (await this.pickClip(usernames)) ?? undefined,
          ),
        );
      } catch (error) {
        this.logger.error(`Could not send goal reminder: ${(error as Error).name}`);
      }
      if (accepted) {
        await this.subscriptions.update(sub.id, { goalReminderSentAt: now.toISOString() });
        sent++;
      }
    }
    return sent;
  }

  // Once the week a goal reminder was sent in is over, records exactly once
  // whether that week's goal was met, or they at least came back, or neither.
  private async scoreGoalReminderOutcome(sub: EmailSubscription, usernames: string[], now: Date): Promise<void> {
    const sentAt = sub.goalReminderSentAt;
    if (!sentAt || sub.goalReminderOutcomeAt === sentAt) return;
    const start = weekStart(new Date(sentAt));
    const end = new Date(start.getTime() + 7 * 24 * 3_600_000);
    if (now < end) return;

    const answers = await this.votes
      .createQueryBuilder('v')
      .select('v.clip_id', 'clipId')
      .addSelect('v.dimension', 'dimension')
      .addSelect('MIN(v.created_at)', 'first')
      .where({ username: In(usernames) })
      .groupBy('v.clip_id')
      .addGroupBy('v.dimension')
      .getRawMany<{ first: string | null }>();
    const inWeek = answers.filter((a) => a.first && a.first >= start.toISOString() && a.first < end.toISOString());
    const returned = inWeek.some((a) => a.first! > sentAt);
    const outcome = inWeek.length >= WEEKLY_GOAL ? 'goal_met' : returned ? 'returned' : 'no_return';
    this.metrics.goalReminderOutcomesTotal.inc({ outcome });
    await this.subscriptions.update(sub.id, { goalReminderOutcomeAt: sentAt });
  }
}
