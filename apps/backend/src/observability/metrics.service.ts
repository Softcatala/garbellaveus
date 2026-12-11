import { Injectable } from '@nestjs/common';
import * as client from 'prom-client';

// Single global registry for the process. Business counters live here rather
// than being scattered per-service so /metrics stays one coherent surface —
// mirrors the "expose our own /metrics, Prometheus scrapes it directly"
// approach used by the other softcatala services on docker/monitor.
@Injectable()
export class MetricsService {
  readonly registry = new client.Registry();

  readonly httpRequestDuration = new client.Histogram({
    name: 'catvoice_http_request_duration_seconds',
    help: 'HTTP request duration in seconds',
    labelNames: ['method', 'route', 'status'],
    buckets: [0.01, 0.05, 0.1, 0.3, 0.5, 1, 2, 5],
    registers: [this.registry],
  });

  readonly httpRequestsTotal = new client.Counter({
    name: 'catvoice_http_requests_total',
    help: 'Total HTTP requests',
    labelNames: ['method', 'route', 'status'],
    registers: [this.registry],
  });

  readonly votesCastTotal = new client.Counter({
    name: 'catvoice_votes_cast_total',
    help: 'Votes cast, by dimension and direction',
    labelNames: ['dimension', 'value'],
    registers: [this.registry],
  });

  readonly clipsGoldenTotal = new client.Gauge({
    name: 'catvoice_clips_golden_total',
    help: 'Clips whose net votes have reached the golden threshold, by dimension',
    labelNames: ['dimension'],
    registers: [this.registry],
  });

  readonly transcriptionsIngestedTotal = new client.Counter({
    name: 'catvoice_transcriptions_ingested_total',
    help: 'Transcriptions ingested via POST /transcriptions, by origin and whether it was a new row',
    labelNames: ['origin', 'outcome'], // outcome: created | duplicate
    registers: [this.registry],
  });

  readonly issueReportsTotal = new client.Counter({
    name: 'catvoice_issue_reports_total',
    help: 'Issue reports filed, by dimension',
    labelNames: ['dimension'],
    registers: [this.registry],
  });

  readonly clipsFlaggedIrrelevantTotal = new client.Counter({
    name: 'catvoice_clips_flagged_irrelevant_total',
    help: 'Clips flagged as irrelevant, by reason',
    labelNames: ['reason'],
    registers: [this.registry],
  });

  readonly audioProxyRequestsTotal = new client.Counter({
    name: 'catvoice_audio_proxy_requests_total',
    help: 'Audio proxy requests, by outcome',
    labelNames: ['outcome'], // ok | not_found | bad_range | upstream_error
    registers: [this.registry],
  });

  readonly audioCacheTotal = new client.Counter({
    name: 'catvoice_audio_cache_total',
    help: 'Audio clip lookups in the in-memory cache, by result',
    labelNames: ['result'], // hit | miss | coalesced (miss = one HuggingFace fetch)
    registers: [this.registry],
  });

  readonly audioCacheBytes = new client.Gauge({
    name: 'catvoice_audio_cache_bytes',
    help: 'Bytes currently held in the in-memory audio clip cache',
    registers: [this.registry],
  });

  readonly audioUpstreamErrorsTotal = new client.Counter({
    name: 'catvoice_audio_upstream_errors_total',
    help: 'Failed audio fetches from HuggingFace, by upstream HTTP status (429 = rate limited)',
    labelNames: ['status'], // HTTP status | timeout | network | incomplete
    registers: [this.registry],
  });

  readonly audioProxyDuration = new client.Histogram({
    name: 'catvoice_audio_proxy_duration_seconds',
    help: 'Time to stream a clip from HuggingFace to the client',
    buckets: [0.1, 0.3, 0.5, 1, 2, 5, 10],
    registers: [this.registry],
  });

  readonly audioProxyBytesTotal = new client.Counter({
    name: 'catvoice_audio_proxy_bytes_total',
    help: 'Bytes streamed from the audio proxy',
    registers: [this.registry],
  });

  readonly emailsTotal = new client.Counter({
    name: 'catvoice_emails_total',
    help: 'Transactional emails, by kind and outcome',
    labelNames: ['kind', 'outcome'], // kind: confirmation | reminder | goal_reminder; outcome: sent | failed | not_configured
    registers: [this.registry],
  });

  readonly emailSubscriptionEventsTotal = new client.Counter({
    name: 'catvoice_email_subscription_events_total',
    help: 'Email opt-in lifecycle events',
    labelNames: ['event'], // requested | rate_limited | confirmed | unsubscribed
    registers: [this.registry],
  });

  readonly emailSubscribers = new client.Gauge({
    name: 'catvoice_email_subscribers',
    help: 'Confirmed email addresses currently subscribed',
    registers: [this.registry],
  });

  readonly reminderOutcomesTotal = new client.Counter({
    name: 'catvoice_reminder_outcomes_total',
    help: 'Reminders scored a week after sending, by whether the subscriber voted again before being scored',
    labelNames: ['outcome'], // returned | no_return
    registers: [this.registry],
  });

  readonly goalReminderOutcomesTotal = new client.Counter({
    name: 'catvoice_goal_reminder_outcomes_total',
    help: 'Friday weekly-goal reminders scored once their week ended: goal met that week, voted but missed the goal, or did not vote again',
    labelNames: ['outcome'], // goal_met | returned | no_return
    registers: [this.registry],
  });

  readonly players = new client.Gauge({
    name: 'catvoice_players',
    help: 'Ranked players (anonymous UUIDs grouped by confirmed email), by state, as of the last ranking calculation',
    labelNames: ['state'], // total | active_week | hidden | suspect | shadowbanned
    registers: [this.registry],
  });

  constructor() {
    client.collectDefaultMetrics({ register: this.registry });
  }
}
