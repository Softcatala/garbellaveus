# CatVoice

Human evaluation platform for the [softcatala/catalan-youtube-speech](https://huggingface.co/datasets/softcatala/catalan-youtube-speech) dataset.

## Project Layout

```
apps/backend/      NestJS + SQLite (TypeORM) — runs in Docker
apps/frontend/     React + Vite + Tailwind — runs in Docker
scripts/           Python transcription pipeline (runs on host)
data/              SQLite DB + tar_index.json + temp audio files
```

## Running Things

```bash
# Install deps
pnpm install

# Dev (backend on :3000, frontend on :5173)
pnpm dev:backend
pnpm dev:frontend

# Production (Docker)
docker compose up -d --build
```

## Transcription Pipeline (scripts/transcribe.py)

**Step 1 — Build TAR index (run once):**

```bash
python scripts/transcribe.py --build-index-only
```

This reads headers from all 51 tar files via HTTP range requests and saves
`data/tar_index.json` (clip_id → tar_file, byte offset, size).
It takes several minutes due to ~2000 range requests per tar file.

**Step 2 — Post index to backend:**

```bash
python scripts/transcribe.py --post-index
```

Updates all clip records in the DB with their audio positions.

**Step 3 — Transcribe:**

```bash
# Process all clips (run repeatedly — it's idempotent)
python scripts/transcribe.py

# Process N clips
python scripts/transcribe.py --max 100

# Different backend URL (defaults to http://localhost:3000)
python scripts/transcribe.py --api-url https://api.your-domain.example
```

The script:
- Reads clips from the HuggingFace dataset API (paginated, no full download)
- Fetches each audio clip from the tar file using HTTP range (one clip at a time)
- Runs `gemini --yolo` with the audio file path (Gemini reads it via file tool)
- Runs `claude --dangerously-skip-permissions -p` with text-only candidate transcriptions
- POSTs both results to the backend
- Deletes the temp WAV file immediately after (win or fail)
- Exponential backoff on CLI rate limit errors (5s → 10s → 20s → 40s → 120s)

## Dialect Inference (scripts/infer_dialect.py)

Infers a clip's dialect from the town its source YouTube video was recorded
in (most source videos are municipal plenary sessions — the speaker's home
town is a much stronger signal than guessing from a few seconds of audio).
Applied as a **vote** (`dimension: 'dialect'`, `username: 'derivat-de-poblacio'`)
via the existing `POST /votes` endpoint, not a direct write to
`clips.detected_dialect` — that column holds the transcription pipeline's
Gemini audio-based per-clip guess (`scripts/transcribe.py`'s `dialect_notes`),
and overwriting it would lose that value with no history. The frontend's
`resolveDimension()` (`apps/frontend/src/voteUtils.ts`) already shows
whichever candidate has the most net votes over the clip's stored value, so
one vote is enough to surface the inferred dialect as the leading (but not
yet "golden") candidate — a real evaluator can still confirm or overturn it,
and the original model guess is never touched.

`scripts/reference/town_dialects.tsv` is a hand-built gazetteer (town →
comarca → territori → dialecte) covering the whole Catalan-speaking domain
(Catalunya, País Valencià, Illes Balears, Catalunya Nord, Franja de Ponent,
Andorra, Alguer), sourced from Catalan Wikipedia's municipi lists plus the
standard IEC/GEC dialect classification. Rebuild it (e.g. after Wikipedia's
lists change) with:

```bash
python scripts/build_town_dialects.py
```

Three-step pipeline, mirroring `transcribe.py`'s style:

```bash
python scripts/infer_dialect.py --fetch-metadata   # oEmbed title+channel per distinct source video (resumable)
python scripts/infer_dialect.py --match             # match against the gazetteer -> scripts/reference/video_town_matches.tsv
python scripts/infer_dialect.py --apply --min-confidence high [--dry-run]  # cast dialect votes on matched clips
```

Not every source video is a town-council meeting — this dataset also
includes Generalitat de Catalunya seminars, Diputació sessions, and personal
channels — so `--match` tags every row with a `confidence` (`high`/`medium`/
`low`) and a `channel_level` (`municipi` vs `provincial-or-generalitat`) and
**review the TSV before applying**; nothing is written to any backend until
`--apply` is run explicitly. `--apply` checks each clip already exists via
`GET /clips/:id` before patching — it never lets the upsert silently create a
new, sparse clip for a `clipId` that isn't already in that environment's DB.

## Audio Format

- TAR files: `audio-0.tar` … `audio-50.tar` (~2.1 GB each, ~107 GB total)
- Audio format inside: WAV, named `audio/{clip_id}.wav`
- HF URL: `https://huggingface.co/datasets/softcatala/catalan-youtube-speech/resolve/main/audio-N.tar`
- The backend serves audio by proxying range requests to HuggingFace

## Dataset Schema

From HuggingFace (via Parquet/API):
- `clip_id` — UUID, primary key
- `source_id` — source YouTube video UUID
- `duration` — seconds (3–20s)
- `start`, `end` — timestamp in source video
- `gender` — `male` | `female`
- `candidate_1`, `candidate_2` — ASR transcription candidates
- `yt_url` — YouTube URL with timestamp
- `license` — CC-BY

## Voting System

- Dimensions: `transcription`, `dialect`, `gender` (extendable)
- **Gender is hidden in the UI** (commit `199b244`, "pending internal discussion"):
  it's not offered in the evaluate page's dimension picker, the home page stats
  grid, or the home/about copy. It is *not* removed — the backend, voting, stats
  and `?dimension=gender` deep links still work, and the `gender` column stays
  in the data. Don't describe gender as a feature of the project in user-facing
  text, and don't re-expose it without checking with the maintainers.
- One vote per user per clip per dimension (upserted on re-vote)
- Net votes ≥ 2 from real people → "golden" / "validat" (`service/consensus.ts`). Script
  votes (`derivat-de-poblacio`) and shadowbanned votes never count towards it;
  script votes still surface a candidate to confirm. Clips already golden in a
  dimension are not served for that dimension again
- Downvote (−1) reduces net votes
- Skip: tracked in browser localStorage, not persisted
- User identity: an anonymous UUID is generated on first visit and stored in localStorage (no auth, no user-chosen name). It is sent as the `username` field of votes.

## Hidden source videos

Clips whose YouTube source video was deleted or made private are never served
for evaluation or offered in emails (`clips.hidden_reason =
'source_unavailable'`). The list lives in
`apps/backend/src/service/hidden-source-videos.ts` and is applied on every
backend start (`ClipService.syncHiddenSourceVideos`): listed videos' clips are
hidden, and clips of videos removed from the list are shown again. The clip
explorer and direct links still work. Regenerate the list with
`scripts/youtube_availability/check_videos.py` (slow, sequential oEmbed checks;
`--api-key` adds exact public/unlisted status via the YouTube Data API).

## Backend Data Model

Main tables (SQLite via TypeORM, `synchronize: true` — schema follows the
entities in `apps/backend/src/domain/`):

- **clips** — one row per dataset clip (`clip_id` primary key). `POST /clips`
  is an upsert keyed on `clipId`.
- **transcriptions** — candidate/model/human transcriptions for a clip.
  `POST /transcriptions` is idempotent: re-posting the same
  `(clipId, origin, text)` returns the existing row instead of duplicating.
- **votes** — one row per `(clipId, dimension, username)`, upserted on
  re-vote (`POST /votes`).

Both `transcriptions` and `votes` have a foreign key to `clips` with
`ON DELETE NO ACTION` — **deleting a clip requires deleting its
transcriptions and votes first**, or the delete fails while children still
reference it (`ClipService.remove` does this in the right order — follow
that pattern if you add other cascading deletes).

## Email Reminders (opt-in)

Anonymous evaluators can leave an email to be told when more evaluation is
needed. Modelled on Arena Cat (`Softcatala/arena-cat`: `email_service.py`,
`reminder_service.py`) but without accounts or passwords.

- **Prompt** (`frontend/src/emailPrompt.ts`, `components/EmailPrompt.tsx`): shown
  after the evaluator has answered 5 clips (positive or negative — skips never
  count; server-side `COUNT(DISTINCT clip_id)` of their votes). "Ara no" asks
  again 30 answered clips later; "No ho demanis mai més" is stored in
  localStorage (`catvoice:email-prompt`) and never asks again from that browser.
  Not shown if the UUID already has a confirmed address.
- **Double opt-in is stateless**: `POST /subscriptions/request` stores nothing;
  the emailed link carries a token (`email/email-token.ts`, 24 h) holding
  `{email, username}`, encrypted with AES-256-GCM under a key derived from
  `HMAC_SECRET_KEY` so that the address can't be read from the URL (links end
  up in proxy access logs). Older `v1` tokens (signed only, address readable)
  are still accepted so emails already sent keep working. Opening `/confirma-correu` and pressing the button
  (not the GET itself, so link-prefetching scanners can't subscribe anyone)
  calls `/subscriptions/confirm`, which creates the rows. Requests are
  rate-limited in memory (60 s per address and per username, 100/h globally).
- **Tables**: `email_subscriptions` (confirmed addresses, reminder bookkeeping)
  and `email_uuid_links` (username ↔ subscription, many-to-many). Votes are
  never linked to an address except through this link table.
- **Unsubscribe / delete**: the unsubscribe token is the address, encrypted the
  same way (no expiry). It deletes the subscription and all its links; votes stay under
  their anonymous username. Every reminder carries the link plus
  `List-Unsubscribe` / `List-Unsubscribe-Post` headers.
- **Reminders** (`service/reminder.service.ts`, same rules as Arena): in-process
  scheduler, Mondays 10:00 Barcelona time. Remind someone whose last vote (across
  all UUIDs linked to the address) and last reminder are both over 7 days old;
  at most 3 in a row without a new vote. Disabled unless `SMTP_HOST` is set (or
  `REMINDERS_ENABLED=false`). Runs in the backend process rather than a separate
  container because the DB is a single SQLite file.
- **Feature flags**: client-side machinery in `frontend/src/flags.ts` (localStorage
  `catvoice:flags`, switchboard at the unlinked page `/banderes`). The email prompt
  used to be gated behind `emailReminders`; it is now generally available and no
  flags are currently defined. To ship something dark, add it to `FLAGS`, gate the
  code with `isEnabled('name')`, and toggle it per browser. UI only — not access
  control: backend routes stay reachable. The `/confirma-correu` and `/baixa-correu`
  pages are never gated so emailed links always work.
- **Clip card**: each reminder shows one clip's transcription with an "Escolta el
  tall i valida" button deep-linking to `/avalua?clipId=…&dimension=transcription`
  (picked with `ClipService.nextForEvaluation`, skipping clips any linked UUID has
  answered; no card if none is found). Email clients can't play audio and mail
  scanners prefetch links, so the link only opens the page — hearing the audio and
  voting happen on the site, never from the email. Reminders only ever go
  to people who opted in through the prompt.
- **Metrics**: `catvoice_emails_total{kind,outcome}` (sent | failed |
  not_configured), `catvoice_email_subscription_events_total{event}` (requested |
  rate_limited | confirmed | unsubscribed) and the gauge `catvoice_email_subscribers`,
  charted in the GarbellaVeus dashboard in `docker/monitor`. Reminder effectiveness:
  `catvoice_reminder_outcomes_total{outcome}` (returned | no_return), incremented once
  per reminder, exactly 7 days (`REMINDER_INTERVAL_MS`) after it was sent, based on
  whether the subscriber voted again in between (`ReminderService.scoreReminderOutcome`).
  Return rate = `returned / (returned + no_return)`.
- **Env**: `HMAC_SECRET_KEY` (required for these routes; at least 32 random
  characters, or token creation throws), `FRONTEND_BASE_URL`,
  `SMTP_HOST/PORT/SECURITY/USER/PASSWORD`, `EMAIL_FROM_ADDRESS/NAME`. With
  `SMTP_HOST` empty nothing is sent; the email text (with its links) is only
  logged when `NODE_ENV=development`.
- **Traces**: the OTel http instrumentation replaces the values of `token`,
  `username` and `email` query parameters with `REDACTED`
  (`observability/redact-query.ts`), so one-click unsubscribe tokens and
  player UUIDs never reach the trace backend.

## Rankings and levels (anonymous gamification)

Public page `/classificacio` plus a progress strip on the evaluate page.
Code: `service/scoring.ts` (pure rules), `service/ranking.service.ts`,
`service/player-names.ts`, `service/shadowban.service.ts`,
`inbound/ranking.controller.ts`, `domain/player-profile.entity.ts`.

- **Players**: only browser-UUID usernames count (`isPlayerUsername`), so
  script voters (`lid-*`, `derivat-de-poblacio`, …) never rank. UUIDs linked
  through a confirmed email (`email_uuid_links`, transitively) are one player.
- **Anonymity**: each UUID gets a stored random alias (native animal +
  agreeing adjective, every word checked in DIEC2), held in `player_profiles`.
  Public responses carry aliases, levels, points and ranks only: never a
  UUID, an email or a subscription id. The admin endpoints use aliases too.
  Players can opt out (`hidden_from_ranking`); they still see their own place.
  The alias can never be changed or chosen, so no real names or other
  personal data end up in rankings.
- **Preferences** (`/preferencies`, stored per player in `player_profiles`,
  applied to all linked browsers): appear in the public ranking, and show
  gamification at all (`gamification_disabled` hides the strip, the header
  link and the ranking page; future gamified reminder emails must honour it).
- **Announcement**: evaluators whose first vote is over 24 h older than their
  profile (i.e. who voted before rankings existed) get a one-off banner with
  "Entesos" and "Prefereixo no veure-ho" (turns gamification off and hides
  them from the ranking). Dismissal is remembered in localStorage
  (`catvoice:gamification-announcement`).
- **Points** (recomputed from the votes on every request, so they change as
  others vote): 1 per clip+dimension answered (vote or irrelevance flag), 3
  for a transcription correction (−1 on the shown text and +1 on a `human`
  transcription). Each vote that other players also judged: +1 if it agrees
  with their net opinion, −2 if not. Never below 0. Weekly points count votes
  since Monday 00:00 Barcelona time. Level n needs `5·n·(n−1)` points.
- **Quality and shadowban**: a player with ≥20 judged votes and <60%
  agreement is a suspect (`GET /ranking/admin/quality`, gauge
  `catvoice_players{state="suspect"}`). Banning is manual, by alias
  (`POST /ranking/admin/shadowban`). A shadowbanned player's votes stop
  counting in vote summaries, best-transcription choice, golden counts,
  stats, the two-flag irrelevance rule and other players' agreement checks,
  and they vanish from public boards, but their own view looks unchanged.
  Banning also restores clips that were only irrelevant because of their flags.
- **Goals and streaks** (`scoring.ts` `DAILY_GOAL` = 10, `WEEKLY_GOAL` = 30,
  counted in answers, not points, on Barcelona calendar days): the
  evaluate page's strip shows today's goal (quick daily reward) with streak,
  weekly progress and rank; the ranking page shows both goals, current/best
  streak and the longest current streaks (public players only). A streak is
  consecutive days meeting the daily goal; today only breaks it once over.
- **Friday goal reminder** (`ReminderService.sendGoalReminders`, Fridays 10:00
  Barcelona time, two days before the week ends): to subscribers who answered
  something in the last 14 days, haven't met the weekly goal, have
  gamification on, and got neither a goal reminder in the last 6 days nor a
  Monday reminder in the last 4. Scored once its week is over in
  `catvoice_goal_reminder_outcomes_total{outcome}` (goal_met | returned |
  no_return); emails count as `catvoice_emails_total{kind="goal_reminder"}`.
- **Overlap**: `ClipService.nextForEvaluation` serves `OVERLAP_SHARE` (25%)
  of clips from those that 1–2 other players already answered in that
  dimension without agreeing yet (`sharedClip`, a list kept in memory and
  rebuilt in the background every minute), so votes reach consensus and can
  be compared.
- **Next-clip latency**: random clips are drawn by random rowid (40
  primary-key lookups, ~30 ms) rather than `ORDER BY RANDOM()` over the whole
  clips table (~700 ms); exclusions and the settled check run on that draw.
  Keep `/evaluate/next` fast: it gates every answer.

## API Reference

| Method | Path | Notes |
|---|---|---|
| `GET` | `/clips?search=&page=&limit=` | Paginated list, enriched with best transcription + vote summary |
| `GET` | `/clips/:id` | Single clip |
| `GET` | `/clips/:id/transcriptions` | All transcriptions for a clip |
| `POST` | `/clips` 🔑 | Upsert (by `clipId`) |
| `POST` | `/clips/:id/tar-index` 🔑 | Set audio location (`tarFile`/`tarOffset`/`tarSize`) |
| `POST` | `/clips/:id/flag-irrelevant` | Records a relevance-flag vote |
| `DELETE` | `/clips/:id/flag-irrelevant?username=` | Retracts that user's flag; restores the clip if it drops back under 2 flags |
| `DELETE` | `/clips/:id` 🔑 | Cascades to the clip's transcriptions + votes |
| `POST` | `/transcriptions` | Create (idempotent by `clipId`+`origin`+`text`) |
| `DELETE` | `/transcriptions/:id` 🔑 | |
| `POST` | `/votes` | Cast/update a vote (upsert) |
| `DELETE` | `/votes?username=` 🔑 | Remove all of a user's votes |
| `GET` | `/votes/clip/:clipId` | Vote summary for a clip |
| `GET` | `/votes/clip/:clipId/user/:username` | One user's votes on a clip |
| `GET` | `/votes/stats` | Global stats |
| `POST` | `/issue-reports` | `{clipId, dimension, dimensionValue?, message, username}` — from the evaluate page |
| `GET` | `/issue-reports?status=` 🔑 | Triage (`scripts/monitor_progress.py`); rows carry the reporter's UUID |
| `PATCH` | `/issue-reports/:id/status` 🔑 | `{status: open|done}` |
| `GET` | `/subscriptions/status?username=` | `{subscribed, validations}` — drives the email prompt |
| `POST` | `/subscriptions/request` | `{email, username}` — emails a confirmation link; stores nothing; 429 when rate-limited |
| `POST` | `/subscriptions/confirm` | `{token}` — creates the subscription + uuid link (idempotent) |
| `POST` | `/subscriptions/unsubscribe` | `{token}` in body or `?token=` (RFC 8058 one-click) — deletes the address and its links |
| `GET` | `/subscriptions/reminder-effectiveness` 🔑 | Aggregate counts (never an address/username) joining the whole subscription/vote history: confirmed subscribers, how many were ever reminded, and of those, how many voted again since vs. not — an instant historical answer alongside `catvoice_reminder_outcomes_total`'s forward-looking per-reminder timeline. Also `neverRemindedCadence`: how often the never-reminded (no nudge needed) vote on their own — median votes/week among those with at least 2 votes spanning a full day, plus how many don't have enough history for a rate |
| `GET` | `/ranking?username=` | Weekly and all-time boards (top 10 plus the caller's neighbours), longest current streaks, and the caller's alias, level, rank, gap to the next player and goals/streaks. Aliases only |
| `GET` | `/ranking/preferences?username=` | `{alias, gamificationEnabled, hiddenFromRanking, returning}` |
| `POST` | `/ranking/preferences` | `{username, gamificationEnabled?, hiddenFromRanking?}` — the alias is not settable |
| `GET` | `/ranking/admin/quality` 🔑 | Every player's agreement with other players, likeliest random voters first. Aliases only |
| `POST` | `/ranking/admin/shadowban` 🔑 | `{alias, banned, reason?}` — shadowban or reinstate the player behind an alias |

🔑 = requires an `X-Api-Key` header matching the backend's `API_KEY` env var
(`ApiKeyGuard`, `apps/backend/src/inbound/api-key.guard.ts`). This only covers
routes that are never called by the frontend — every route the browser hits
directly (`POST /votes`, `POST /clips/:id/flag-irrelevant`, `POST
/transcriptions`, `POST /issue-reports`) stays open, since the SPA calls the
API straight from the browser with no secret-holding backend-for-frontend to
put a key behind. `scripts/transcribe.py`, `scripts/migrate_gemini_transcriptions.py`,
and `scripts/post_tar_index_fast.py` send this key via `--api-key`/
`--dest-api-key` (default `$CATVOICE_API_KEY`) on the 🔑 routes they call.

The open write routes still need the key when the write is a pipeline's
rather than a player's: `POST /transcriptions` with any `origin` other than
`human`, and votes or irrelevance flags as `derivat-de-poblacio` or `lid-*`
(`requireApiKeyForPipelineIdentity` in `api-key.guard.ts`). Players are never
asked for it: browsers send a random UUID, and players from before July 2026
kept the name they chose. `scripts/infer_dialect.py`,
`scripts/import_distilled_transcriptions.py`,
`scripts/whisper_transcribe/post_transcriptions.py` and
`scripts/language_id/detect_language.py` send it from `--api-key` /
`$CATVOICE_API_KEY`. Write DTOs also cap lengths (`MaxLength`) and restrict
`dimension` to the known dimensions.

## Deployment

The live site is **not** deployed by running `docker compose up -d --build`
locally — that only stands up your own instance (useful for self-hosting or
local testing against real Traefik/domain config). Pushing to `main` on
GitHub is what deploys the live site, via a CI/CD pipeline that lives
outside this repo. There's nothing else to do after `git push`.

The live site also runs behind a single domain with the API served under
`/api` (see `apps/frontend/src/api.ts` — `VITE_API_BASE_URL` defaults to
the relative path `/api`, baked into the frontend bundle at build time).
The two-domain setup in this repo's own `docker-compose.yml`/`.env.example`
is for standalone self-hosting, and doesn't reflect how the live site is
actually configured.
