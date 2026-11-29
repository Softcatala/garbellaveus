import { BadRequestException, HttpException, HttpStatus, Injectable, OnModuleInit } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { EmailSubscription } from '../domain/email-subscription.entity';
import { EmailUuidLink } from '../domain/email-uuid-link.entity';
import { Vote } from '../domain/vote.entity';
import { EmailService } from '../email/email.service';
import { MetricsService } from '../observability/metrics.service';
import { normalizeEmail, verifyConfirmToken, verifyUnsubscribeToken } from '../email/email-token';

// Bumped whenever the consent wording shown in the prompt changes materially.
export const CONSENT_VERSION = 'v1';

export interface ReminderEffectiveness {
  confirmedSubscribers: number;
  everReminded: number;
  returnedSinceLastReminder: number;
  noReturnSinceLastReminder: number;
  neverReminded: number;
  // How often the never-reminded keep returning on their own, i.e. without a
  // nudge. Median rather than mean so one binge-voter can't skew it.
  neverRemindedCadence: {
    withEnoughHistory: number; // at least 2 votes spanning at least a full day
    tooFewOrSameDayVotes: number;
    medianVotesPerWeek: number | null;
  };
}

// Confirmation requests are unauthenticated and, being stateless, would otherwise
// let anyone make us mail an arbitrary address. Cooldowns per address and per
// anonymous username, plus a global hourly cap, bound that. In-memory is enough:
// a restart only resets the counters.
const COOLDOWN_MS = 60_000;
const GLOBAL_HOURLY_CAP = 100;
const HOUR_MS = 3_600_000;

@Injectable()
export class SubscriptionService implements OnModuleInit {
  private readonly lastRequest = new Map<string, number>();
  private recentRequests: number[] = [];

  constructor(
    @InjectRepository(EmailSubscription) private readonly subscriptions: Repository<EmailSubscription>,
    @InjectRepository(EmailUuidLink) private readonly links: Repository<EmailUuidLink>,
    @InjectRepository(Vote) private readonly votes: Repository<Vote>,
    private readonly email: EmailService,
    private readonly metrics: MetricsService,
  ) {}

  // Prime the gauge from the database so it is right after a restart.
  async onModuleInit(): Promise<void> {
    await this.refreshSubscriberGauge();
  }

  private async refreshSubscriberGauge(): Promise<void> {
    this.metrics.emailSubscribers.set(await this.subscriptions.count());
  }

  private checkRateLimit(email: string, username: string, now: number): void {
    this.recentRequests = this.recentRequests.filter((t) => now - t < HOUR_MS);
    const keys = [`e:${email}`, `u:${username}`];
    const busy = this.recentRequests.length >= GLOBAL_HOURLY_CAP;
    const coolingDown = keys.some((k) => now - (this.lastRequest.get(k) ?? -Infinity) < COOLDOWN_MS);
    if (busy || coolingDown) {
      this.metrics.emailSubscriptionEventsTotal.inc({ event: 'rate_limited' });
      // `reason` lets the form say whether waiting a minute helps (cooldown) or
      // not (busy: the hourly cap clears gradually).
      throw new HttpException(
        { statusCode: HttpStatus.TOO_MANY_REQUESTS, message: 'Too many requests', reason: busy ? 'busy' : 'cooldown' },
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
    for (const k of keys) this.lastRequest.set(k, now);
    this.recentRequests.push(now);
    // Opportunistic cleanup so the map cannot grow without bound.
    if (this.lastRequest.size > 10_000) {
      for (const [k, t] of this.lastRequest) if (now - t >= COOLDOWN_MS) this.lastRequest.delete(k);
    }
  }

  // Step 1 of the double opt-in. Persists nothing: the signed token in the email
  // is the pending request. Always looks the same to the caller, so the response
  // does not reveal whether an address is already subscribed.
  async requestConfirmation(rawEmail: string, username: string): Promise<void> {
    const email = normalizeEmail(rawEmail);
    this.checkRateLimit(email, username, Date.now());

    this.metrics.emailSubscriptionEventsTotal.inc({ event: 'requested' });
    const existing = await this.subscriptions.findOne({ where: { email } });
    if (existing && (await this.links.findOne({ where: { subscriptionId: existing.id, username } }))) {
      return; // already confirmed from this browser; nothing to do
    }
    // Sent in the background: an SMTP outage must not fail the request, and the
    // person can simply ask again.
    void this.email.sendQuietly(this.email.buildConfirmation(email, username), 'confirmation');
  }

  // Step 2: the emailed link was opened. Idempotent.
  async confirm(token: string): Promise<void> {
    const payload = verifyConfirmToken(token);
    if (!payload) throw new BadRequestException('Invalid or expired link');

    let subscription = await this.subscriptions.findOne({ where: { email: payload.email } });
    if (!subscription) {
      subscription = await this.subscriptions.save(
        this.subscriptions.create({
          email: payload.email,
          consentedAt: new Date().toISOString(),
          consentVersion: CONSENT_VERSION,
          reminderSentAt: null,
          reminderCount: 0,
        }),
      );
    }
    const link = await this.links.findOne({ where: { subscriptionId: subscription.id, username: payload.username } });
    if (!link) {
      await this.links.save(this.links.create({ subscriptionId: subscription.id, username: payload.username }));
      this.metrics.emailSubscriptionEventsTotal.inc({ event: 'confirmed' });
    }
    await this.refreshSubscriberGauge();
  }

  // Drives the prompt: how many clips this username has answered (positive or
  // negative — skips are never stored server-side) and whether it already has a
  // confirmed address.
  async status(username: string): Promise<{ subscribed: boolean; validations: number }> {
    const row = await this.votes
      .createQueryBuilder('v')
      .select('COUNT(DISTINCT v.clip_id)', 'n')
      .where('v.username = :username', { username })
      .getRawOne<{ n: string }>();
    const subscribed = (await this.links.count({ where: { username } })) > 0;
    return { subscribed, validations: Number(row?.n) || 0 };
  }

  // Deletes the address and every link to a username. Votes are untouched: they
  // only ever held the anonymous username, so afterwards nothing connects the
  // address to any validation. Idempotent and silent about unknown addresses.
  async unsubscribe(token: string): Promise<void> {
    const email = verifyUnsubscribeToken(token);
    if (!email) throw new BadRequestException('Invalid link');
    const subscription = await this.subscriptions.findOne({ where: { email } });
    if (!subscription) return;
    await this.links.delete({ subscriptionId: subscription.id });
    await this.subscriptions.delete(subscription.id);
    this.metrics.emailSubscriptionEventsTotal.inc({ event: 'unsubscribed' });
    await this.refreshSubscriberGauge();
  }

  // One query over the whole subscription/vote history, for an immediate answer
  // rather than waiting for catvoice_reminder_outcomes_total to accumulate going
  // forward (see MetricsService). "Returned" means at least one of the address's
  // linked usernames voted after its last reminder was sent.
  async reminderEffectiveness(): Promise<ReminderEffectiveness> {
    const rows = await this.subscriptions
      .createQueryBuilder('s')
      .leftJoin(EmailUuidLink, 'l', 'l.subscription_id = s.id')
      .leftJoin(Vote, 'v', 'v.username = l.username')
      .select('s.id', 'id')
      .addSelect('s.reminder_sent_at', 'reminderSentAt')
      .addSelect('MIN(v.created_at)', 'firstVote')
      .addSelect('MAX(v.created_at)', 'lastVote')
      .addSelect('COUNT(v.id)', 'voteCount')
      .groupBy('s.id')
      .getRawMany<{ id: number; reminderSentAt: string | null; firstVote: string | null; lastVote: string | null; voteCount: string }>();

    let everReminded = 0;
    let returned = 0;
    let noReturn = 0;
    let neverReminded = 0;
    const votesPerWeek: number[] = [];
    let tooFewOrSameDayVotes = 0;
    for (const row of rows) {
      if (row.reminderSentAt) {
        everReminded++;
        if (row.lastVote && row.lastVote > row.reminderSentAt) returned++;
        else noReturn++;
        continue;
      }

      neverReminded++;
      const voteCount = Number(row.voteCount) || 0;
      const spanDays = row.firstVote && row.lastVote ? (new Date(row.lastVote).getTime() - new Date(row.firstVote).getTime()) / 86_400_000 : 0;
      if (voteCount >= 2 && spanDays >= 1) votesPerWeek.push((voteCount / spanDays) * 7);
      else tooFewOrSameDayVotes++;
    }
    votesPerWeek.sort((a, b) => a - b);

    return {
      confirmedSubscribers: rows.length,
      everReminded,
      returnedSinceLastReminder: returned,
      noReturnSinceLastReminder: noReturn,
      neverReminded,
      neverRemindedCadence: {
        withEnoughHistory: votesPerWeek.length,
        tooFewOrSameDayVotes,
        medianVotesPerWeek: votesPerWeek.length ? votesPerWeek[Math.floor(votesPerWeek.length / 2)] : null,
      },
    };
  }
}
