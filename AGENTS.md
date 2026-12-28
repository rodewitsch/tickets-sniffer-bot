# AGENTS.md

Orientation for AI coding assistants (and humans) working in this project.
Auto-loaded by Claude Code, Cursor, and similar tools — keep it short and true.
Written in English; Russian strings quoted in «…» are real UI/log literals.

## What this project is

A **Telegram Mini App bot** that watches ticket sites (**24afisha.by**,
**bycard.by** — one backend — and **ticketpro.by**, plus **bezkassira.by**) and
notifies a user when tickets for a tracked keyword/event/venue go on sale, with a
preview and a buy link.

It's a plain **Node.js** app (hosted on a DigitalOcean Droplet). A small HTTP
server (`server.js`) receives Telegram webhooks, routes updates to `handlers/*`,
and stores data in **SQLite** via `better-sqlite3`. Everything runs in Docker
Compose (`bot`, `cron`, `web`/Caddy).

## Layout

| Path | What it is |
|------|-----------|
| `schema.js` | DB tables as named exports (`users`, `watchItems`, `events`, `notifications`, `meta`), defined with Drizzle `sqliteTable`. |
| `db.js` | SQLite layer: `drizzle(better-sqlite3)` handle + re-exported operators (`eq/and/desc/sql`). |
| `drizzle/` | Generated migration SQL + journal (from `drizzle-kit generate`), applied at startup. |
| `api.js` | Telegram Bot API: `api.<method>(params)` → unwrapped result, throws `BotApiError`. |
| `env.js` | Config from `process.env`: `BOT_TOKEN`, `PORT`, `DB_PATH`, `CHECK_SECRET`, `WEBHOOK_SECRET`, `API_HOST`. |
| `lib/` | Business logic: `checker`, `watch`, `menus`, `webapp`, `util`, `http`, `jsonld`, `normalize`, `cities`, `stats`, `ai-report`, `delivery`, `budget`, `search-cache`, `venue-queue`, `starve-watchdog`, `watchdog`, `meta-store`, `telegram-auth`, `feedback`, `feedback-bridge`, `reply`, `sources/{afisha,ticketpro,bezkassira}`, `config`. |
| `handlers/` | Webhook handlers, one per update type (`message`, `callback_query`). |
| `server.js` | HTTP server: `POST /webhook`, `GET /check`, `GET /health`. Entrypoint. |
| `migrate.js` | Applies `drizzle/` migrations. Runs at server startup and via `npm run migrate`. |
| `check.js` | One-shot check cycle (CLI). |
| `cron.js` | Loop that runs the check on a randomized schedule: peak 17:00–21:00 — 3–6 min, day 9:00–21:00 — 5–10 min, night — 30–60 min (docker `cron` service, TZ=Europe/Minsk). |
| `scripts/set-webhook.mjs` | Sets the Telegram webhook URL. |
| `Dockerfile`, `docker-compose.yml`, `Caddyfile` | Containerization + HTTPS reverse proxy. |
| `miniapp/` | Static Telegram Mini App (hosted on GitHub Pages, not served by the bot). |

## Rules that bite

- **Relative imports only** (no bare `sdk`/`schema`/`lib` specifiers — that was the
  old Telegram Serverless style, removed; do not bring it back). Each module imports
  its neighbours with `./`/`../` and a `.js` extension.
  - ✅ `import db from '../db.js'` / `import { users } from '../schema.js'`
- **All `db` calls are async** (Drizzle `db`). `db.select()...all()/get()`, `db.insert()...returning()`, `db.update()...run()`, `db.delete()...run()`.
- `db.js` exports `db` (default) and the operators `eq/and/desc/sql` (named). Import operators from there or from `drizzle-orm`.
- `api` lives in `api.js` (separate from `db.js`). Import it from wherever you need
  to call Telegram.
- **No foreign keys** in SQLite — enforce integrity in app code.
- **Watch-item city**: `watch_items.city` is a slug (`brest`), `'all'` (every city)
  or NULL (the city comes from the event URL). 24afisha events live at one URL per
  city (`/ru/<city>/event/<slug>`), and schedules/availability may differ per city.
- **City availability (afisha)** comes from the schedule API, not from JSON-LD:
  `GET api.24afisha.by/api/v2/schedule/events/<numeric event id>?cityId=<N>` →
  `data[0].objects[].sessions[].isSaleOpen`. City list: `GET /api/v2/cities` (slug→id).
  Cinemas are marked up in JSON-LD as `Movie` (no offers/location), so JSON-LD is
  useless there. **Without `&time=<unix start of today>&ignoreEndTime=1` the API
  returns ONLY today's sessions** — that is exactly how the site loads its schedule
  (`/_nuxt/…js`, `loadSh`). With them it returns every session from the given time
  (usually 2–3 days ahead) — the only way to show several dates on one card.
- **Ticket counts are NOT exposed by the sites.** Verified: an afisha session only
  carries `dateStr/timeStr/minPrice/maxPrice/isSaleOpen/isBooking/tags` (tags are just
  `2D` and `Продано` = id 51), the hall map is a private AJAX call (`Invalid owner! Access denied`),
  ticketpro `/api/events/<id>/tickets|seats` → 404, BezKassira `plan.freeHall = 0`.
  That is why the card lists the DATES that have tickets (`extraDates`, the line
  «🗓 Билеты есть и на: 23.11 · 24.11») instead of a number. Never promise users seat counts.
- **Venues (afisha)**: the old venue pages `/ru/<city>/events/<slug>` are broken
  (title «Билеты в undefined», no events) — do not scrape them. The working public
  page is `/ru/object/<slug>`; its data: `GET /api/v3/pages/objects/<slug>?cityId=0&lang=ru&slug=true&jsonld=0`
  → `object` (id/name/slug/cityId) + `more[]` (theatre/concert events with
  `sessions[].isSaleOpen`). Cinema sessions live separately: `GET /api/v2/schedule/objects/<numeric id>`
  → `data[0].events[]` (also `sessions[].isSaleOpen`). The checker merges both sources
  (cinemas have an empty `more[]`, theatres an empty `events[]`). Venue link: `/ru/object/<slug>`.
  See `fetchAfishaVenue(Events)` / `afishaVenueListingUrl` in `lib/sources/afisha.js`.
  Same-named venues differ by the city baked into their slug/id, not by a manual city choice.
- **Broken event pages (afisha)**: some `/ru/<city>/event/<slug>` pages fail during
  SSR — HTTP 500, «Server error» (e.g. `idioty-2`; caused by the review renderer:
  `TypeError: Cannot read property '200x200' of undefined`). Client-side navigation
  (site search) opens the same page fine. The fix is to substitute bycard.by (shared
  backend, the page always opens): `afishaWorkingEventUrl(url)` in
  `lib/sources/afisha.js` (cached) — applied when an event is added (`lib/webapp.js`),
  in notifications (`notifyIfDue` in `lib/checker.js`) and in the event position
  (`checkEventItem`). In the mini app the «Открыть» button leads to bycard.by.
- **Afisha `events.uid` is city-aware**: `'<slug>@<city>'` (built by `afishaUidForCity`).
  The same event is cached separately per city.
- **Server helper endpoint**: `GET /api/event-cities?url=…` (CORS) is used by the mini
  app to choose an event's cities; the URL host is validated (SSRF protection).
- Schema lives in `schema.js` (Drizzle `sqliteTable`). After editing the schema run
  `npm run db:generate` (`drizzle-kit generate`), then `npm run migrate` to apply it.
  `server.js` also applies migrations at startup.
- **Venues found by search go through the `venue_queue`**, not through an "inline
  crawl". Keywords only enqueue venues (`enqueueVenue`); the crawl itself is
  `runVenueCrawl()` inside `runCheck`, AFTER the position loop (otherwise fresh
  candidates would wait for the next cycle). `dueAt` is the next crawl time derived
  from event urgency (`venueIntervalMs`), `cursor` is the continuation point of a long
  schedule. A single URL is crawled ONCE per pass, and notifications go to every
  position whose search found it. Do not clamp `dueAt` with `Math.max(now, …)` — that
  breaks queue priority. The old `venueQueryCache` (in-memory Map) was removed: it
  produced 1296 "skips" for 85 crawls.
  **The recipient's city is checked BEFORE sending** (`crawlRecipientWantsCity` in
  `lib/checker.js`): `venue_queue` has no city, so it is read from `watch_items`
  (cached per cycle). Without that check a Gomel performance («451 градус по
  Фаренгейту») went out on a Minsk «Театр» subscription: the city used to be filtered
  only when the venue was enqueued — by slug, and for venues without a city in the
  slug the check never fired. The comparison is ONE function, `cityMatchesWatch(watchCity, ev)`
  in `lib/cities.js` (event city slug → the `/ru/<city>/event/…` URL segment → city
  label in the venue name; when nothing is known — do not filter). Do not copy
  `normText(ev.city) !== normText(cityLabel(city))` into new places: the copies
  diverged exactly that way and left the venue crawl without the check. Skips are
  counted in `check_log.venue_city_skipped` (not a "loss" and not an error —
  deliberate filtering).
- **Identify a venue by its numeric id, not by slug.** The site renames slugs
  (`332-zasluzhennyj-kollektiv-…` → `332-belorusskij-…-bolshoj-zal`), while the `id`
  at the start of the slug never changes. `resolveAfishaVenueUrl` looks for the same
  `id` first and only then by name. If the search for the full name comes back empty
  (the site may call a hall differently: «(Малая сцена)» vs «(Малый зал)»), retry
  without the parenthesised hint: searching by the theatre name returns every hall and
  the right one is recognised by `id`. An equal score for halls of the SAME theatre
  (same `id`) is not "ambiguity" — repair the link.
- **The venue on the card comes from that venue's crawl, not from the `events` row.**
  `events` holds one row per event (`<slug>@<city>`), while a film plays in dozens of
  halls: `venue` in that row is whatever path wrote it last (`nearSession` from
  `pages/events` = the nearest session, often another cinema). Both the `known.onSale`
  path (`checkVenueItem`) and the queue crawl (`runVenueCrawl`) therefore build the
  card from THEIR venue's data and check `known.venue` via `sameVenueRow`. Compare by
  NAME, not by numeric id: «Мир» has no id in its slug (`kinoteatr-mir-minsk`), and a
  "has id → compare" condition disabled the check entirely (prod 10.12.2026: a «Мир»
  subscription received «Комсомолец»).
  The same rule holds in the stale-event refill (`refillStaleEvents`): it re-reads the
  event WITHOUT a venue preference (`preferredVenueId` is not passed), so the card is
  the first schedule object's cinema. A venue position therefore gets the card only
  when `venueRecipientMatches` (name via `sameVenueRow`) says the venue is its own —
  prod 28.12.2026 the «Мир» subscription received «Билли и мир магии» with the
  АртКинотеатр ТЦ Европа dates, time and price. The in-memory extra-dates cache is
  keyed `uid|venue` for the same reason: the afisha `uid` is `<slug>@<city>`, shared by
  every cinema of the city. `sameVenueRow` strips the generic words with Unicode
  boundaries (`(?<![\p{L}\p{N}])…(?![\p{L}\p{N}])`): JS `\b` is ASCII-only, so
  `\bкинотеатр\b` never matched Cyrillic and «Кинотеатр Мир» ≠ «Мир».
- **A chat that blocked the bot is NOT an error — it is a reason to delete its data.**
  Telegram answers 403 «Forbidden: bot was blocked by the user» to every send. That
  used to fail the position and raise `errorItems`: two such chats produced 216
  "errors" a day (all 356 `item.failed` over 3 days were 403s) and the report went
  red. A `users.blocked_at` mark was tried first (positions skipped), but 405 positions
  of three chats stayed in the DB, wrote "skipped due to the block" every cycle, lived
  in `staleItems` and looked like dead subscriptions. Hence `markChatBlocked()` in
  `lib/delivery.js` now calls `deleteAllUserData()`. If the person comes back and
  writes to the bot, `handlers/message.js` recreates them (`insert ... onConflictDoUpdate`)
  and clears `blockedAt` if it is still there.
- **`resultsTruncated` is split by source.** `MAX_RESULTS_PER_QUERY` (10) truncates
  search output, but the price differs: for afisha the found venues go to `venue_queue`
  with a `dueAt` and are crawled later (`notifyFromAfishaVenues`), while ticketpro/bezkassira
  have no refill — their tail is lost for real. The report shows ⚠️ only for losses;
  afisha truncation is ℹ️. Do not confuse the aggregate `resultsTruncated` (old
  `check_log` rows) with the split columns.
  **Since 2026-11-22 the tail is not lost at all**: the window SLIDES from cycle to
  cycle (`rotationWindow` in `lib/search-cache.js`, a per-"source + query" cursor kept
  in process memory), so `ceil(len/10)` cycles cover the whole output. The window size
  did NOT grow — the load on the sites is the same. Do NOT reintroduce
  `slice(0, MAX_RESULTS_PER_QUERY)`: it was the cause of 325–380 unchecked results per
  day. The `searchWindowRotated` / `searchWindowFull` counters (`check_log`, migration
  `0018`) show that the rotation really happens.
- **«🔕 Больше не уведомлять» mutes an EVENT, not a subscription.** The word «театр»
  covers dozens of performances, so the button under a card writes a `muted_events`
  row (key = `dedupeKey`, the same unit the anti-duplicate uses:
  `ev:<title>:<day>`) and never touches `watch_items`. `notifyIfDue` checks `isMuted()`
  before requesting the event page. The mute applies to the whole chat, not to one
  position: the event will not arrive even if another subscription of the same chat
  finds it. The reverse path is the «🔕 Заглушённые события» screen (`muted:list` /
  `muted:un:<id>` / `muted:clear`), otherwise a muted event could not be restored. The
  old `mute:<id>` format from already sent messages keeps working (it deactivates the
  position) — do not break it.
  **The key must be stable.** The event day used to come only from `startsAt`, which is
  `null` for afisha schedule events (the date exists only as text), so the key became
  `ev:<title>:nodate` while the button restored the real day from the card — the mute
  "did not find" the event and it arrived again. Now the day is computed by ONE
  function — `notificationKey`/`dayFromDateText` in `lib/menus.js` (`startsAt`,
  otherwise `dateText` treated as UTC+3); `dedupeKeyFromCard` in
  `handlers/callback_query.js` uses the same one, with no arithmetic of its own. For
  debugging (`CHECK_LOG_LEVEL=debug`) the checker writes `mute.hit` and
  `mute.near-miss` (the event was delivered while the chat has mutes for the same day —
  a likely key mismatch).
- **A mute is auto-deleted ONLY after a month without a hit.** `isMuted()` before
  sending (`notifyIfDue` in `lib/checker.js`) updates `muted_events.last_hit_at` on
  every interception. `sweepMutedEvents()` in `lib/watch.js` (daily from `runCheck` via
  `sweepMutedEventsDaily`) deletes a row when `last_hit_at` (older rows: `muted_at`) is
  older than 30 days (`MUTED_IDLE_DAYS`). A live event that keeps arriving and being
  muted keeps its row forever. **The event's state on the site (`onSale`, `startsAt`,
  presence in `events`) does NOT affect deletion** — three such heuristics used to lift
  a mute before the month was over, the event came back and the person muted it again.
  Do not bring them back.
- **Feedback to the owner is stored in the DB, not only in a message.** «✍️ Сообщить
  об ошибке / пожелание» → `feedbackSession` → `handlers/message.js` writes a
  `feedback` row (`saveFeedback`) and sends a card to `STATS_CHAT_ID` with an
  «✏️ Ответить» button (`fb:reply:<id>`). Previously the text just went out as a
  message with no id — nobody could answer it and the owner had to write to the person
  directly. `fb:reply:` enables reply mode (`meta.feedbackReplyTo`, not module memory:
  it survives restarts); the owner's next update is intercepted by
  `lib/feedback-bridge.js` FIRST in `handlers/message.js` (text/photo/document) and the
  answer is sent to the author via `sendFeedbackReply`. The owner recognises themselves
  by `chatId === STATS_CHAT_ID`; in all other chats `fb:*` is ignored. The answer goes
  to the person from the bot, quoting the question. `deleteAllUserData()` also deletes
  this chat's `feedback`: "delete everything" includes the correspondence.
- **«🚪 Отключить бота» means deletion, not unsubscribing.** It lives in the «Помощь»
  section (`helpKeyboard()`, button `account:disable`), NOT as a separate reply button
  under the input field: a rare irreversible action must not sit under the thumb.
  `deleteAllUserData()` in `lib/watch.js` wipes `venue_queue` (the chat's rows AND the
  rows of its positions — otherwise orphans keep being crawled forever), `watch_items`,
  `notifications`, `muted_events` and `users`. `events` is NOT touched: it is a shared
  catalogue of the sites, not user data. Deletion is irreversible, so the chat always
  has two steps: the button (`account:disable`) → a confirmation with the number of
  positions → `account:disable:yes`. `:no` returns the normal screen and deletes
  NOTHING. After deletion we send `remove_keyboard: true` so the buttons do not stay
  with the person who asked to erase their data. The button text lives in the
  `DISABLE_BUTTON` constant and is used in the help inline button and as the `/stop`
  caption; it is no longer sent as a reply button (old messages carrying it are
  delivered as plain text — `handlers/message.js` still recognises the tap by text).
- **Server (Droplet): the disk is only 8.7 GB and it FILLED UP to 100%**
  (`/var/lib/containerd` accumulates old images after deploys; the symptom is
  `docker cp`/`scp`: `no space left on device`, `gc failed` in the logs). Before
  working on the server run `df -h /`; if space is short —
  `docker image prune -a -f && docker builder prune -a -f`.
- `SERVE_STATIC` is off in Docker; `miniapp/` is published to GitHub Pages.
- **`CHECK_SECRET` is mandatory**: with an empty value `GET /check` answers 503
  (`check_disabled`) instead of opening a full check cycle to anyone who asks.
- **`GET /health` is not only "the process is alive" but "polling is running".**
  `healthStatus()` in `lib/watchdog.js` reads `meta.lastCheckAt`: `status: ok|stale|none`,
  `ageMinutes`, `staleAfterMin` (env `STALE_CHECK_MIN`, default 90 min — the longest
  pause of 60 min plus a margin). The threshold is only "`lastCheckAt` is old", NOT
  "no new cycle started": while a cycle is running (280 s has happened) the next timer
  has not fired yet, so a red status would be false. `none` (no cycles yet) is
  `ok:true`, otherwise the Docker healthcheck would bring the app down on an empty DB.
  `stale` → HTTP **503** — that is the external alert: the Docker healthcheck and any
  monitor (UptimeRobot etc.) see not only a dead `bot` but also a dead `cron`.
- **Internal watchdog (`lib/watchdog.js`, called from `cron.js` after every cycle
  attempt).** It sends «🚨 Опрос билетов не работает» to `STATS_CHAT_ID` if `runCheck`
  threw or `lastCheckAt` is older than `STALE_CHECK_MIN`. Dedupe: the same reason at
  most once an hour (`meta.watchdogState`); recovery clears the mark so the next
  failure is reported immediately. Contract: no watchdog failure ever throws into cron
  or breaks the cycle.
- **Commits**: always in **English** and following **Conventional Commits**
  (`feat:`, `fix:`, `refactor:`, `chore:`, `docs:`, `test:`, `ci:`, etc.), e.g.
  `fix: refresh mini app watch list after delete`. Never write commit messages in
  Russian — project UI/docs are in Russian, but commit messages must be English.
- **«Query → event» matching lives only in `lib/match.js` (`strictTextMatches`).**
  The old `textMatchesQuery` (`lib/util.js`) treated ANY token as a SUBSTRING of
  "title + venue + city + slug", so a city in parentheses let any event of that city
  through: prod 09.12.2026 «Цветы для Элджернона (Минск)» → «Еврейское счастье» from
  another theatre. The new rule: ALL significant words (≥4 chars, otherwise ≥2) matched
  on word boundaries with stemming and transliteration, **the city is a filter, not
  evidence**, parentheses are dropped only as a city hint (`(Малая сцена)` — mandatory
  words). The rules are locked by a 39-case table in `smoke.mjs` — do not "simplify"
  them back to a substring. The file is copied into DO Functions by
  `experiments/do-functions-egress/lib/build.cmd` (forget it and the fix never ships).
- **Refill (`refillStaleEvents`) picks recipients BY PROVENANCE.** An event position is
  matched by the link slug (`eventSlug`, hosts differ for the same event), keyword and
  venue by the same strict matcher, and the "chat already received this event" branch
  uses `notifications.watch_item_id` (migration `0026`). Taking "any position of the
  chat" is forbidden: on 09.12.2026 that delivered a foreign event under a new date.

## Polling budget (do not undo)
`DETAIL_BUDGET` (180, of which 90 plain) is split: half is reserved for venues
(`VENUE_BUDGET_RESERVE`), the rest is the "plain pool" shared by watch items.
Seven rules keep it fair — each was added after production showed starved
subscriptions:

1. **Spend after deciding, not before.** In `checkQueryItem` the `budget.trySpend(1, …)`
   call must stay **below** the "is this event fresh?" check (`freshEventUids` in
   `lib/watch.js`). Doing it earlier burned a unit on an event that was then skipped,
   which showed up as 2852 `perChatDenied` per day at 23% pool usage.
2. **Free notifications cost nothing.** `known.onSale → notifyIfDue` must not call
   `trySpend` — no site request is made, so it must not consume a unit.
3. **"Hot" positions have their own wallet.** `isHotItem()` (event starts within
   `HOT_WINDOW_DAYS`) spends from `hotBudget` (`HOT_BUDGET_SHARE` of the pool, capped
   by `HOT_BUDGET_MAX`). The chat quota still applies to both branches, so a chat
   with 31 subscriptions cannot buy more units. `DETAIL_BUDGET` does not grow.

Counters `per_chat_denied` vs `hot_denied` (`check_log`, migration `0022`) are
deliberately separate: they are fixed by different settings.

4. **A position that spent nothing is not starving.** `runCheck` counts units the
   position actually spent (`scopedCounted` wrapper around `trySpend`/`spend`) and
   only bumps `deferStreak` on a real budget refusal. If it was the position's turn
   (`byDebt`), the budget was there, and nothing was spent, the data was fresh and
   no site request was needed — the debt is **false** (`defer_reason = 'free'`) and
   is cleared by `resetWatchItemDebt`. Production 05.12.2026: 25 positions in 9
   chats reached debt 177 with `detail_denied = 0` and `hot_denied = 0`, which
   raised the «Подписки проверяются слишком редко» alert and prompted "raise the
   budget" advice for a budget nobody was exhausting. `starvedChats`,
   `collectDiagnostics` and the daily report skip `defer_reason = 'free'`.

5. **The per-chat cap is inert while `plain pool < chat count`.**
   `planPerChatAllocation` starts with `fair = floor(total / chats)`; when that is 0
   it falls back to handing out single units in order, so only the first `total`
   chats get anything and everyone else gets **0**. The cap is then applied as
   `min(cap, 1)` — raising `DETAIL_BUDGET_MAX_PER_CHAT` from 8 to 16 changed
   nothing on production (05.12.2026: 63 chats, plain pool 36, 27 chats at 0).
   Raising `DETAIL_BUDGET` to 180 (plain 90) turned the proportionate path back on:
   no chat at 0 and the 31-item list went from ~31 cycles per round to ~16.
   **Before touching either number, simulate the real chat-size shape** — `npm test`
   does not catch a cap that never binds.

6. **A position with `last_checked_at IS NULL` gets its own quota.**
   Production 05.12.2026: `detail_denied = 0` for 3622 cycles, yet ~70 positions sat
   at debt 210+. All of them had **never** been checked once — the chat's quota was
   spent by *other* positions of the same chat, so `byDebt` led them to the front
   every cycle and they were deferred again, forever. `planPerChatAllocation` now adds
   **one unit per never-checked position** (above `DETAIL_BUDGET_MIN_PER_CHAT`), and
   the extra units are subtracted from the shared pool first. A subscription added
   ten minutes ago stops waiting behind the rest of the list. Never withholds that
   unit: if the pool is gone, the position is simply deferred as usual.

7. **The plan is built from ALL active positions, not just the healthy ones.**
   This was the actual root cause of item 6's remaining cases. `planned` used to be
   `healthy` (`deferStreak = 0 && failStreak < 3`), so a chat whose only position
   carried debt had **no plan entry at all** → `plainPlan.get(chatId) === undefined`
   → quota 0 → deferred → debt +1, forever. Production 05.12.2026: **all 26** chats
   that still carried debt had exactly one position, all in debt 226+, none checked
   for 46 hours, while the pool was only 30/90 spent (`detail_denied = 0`).

   The plan is now built from every deliverable position (healthy first, then debt
   ones, deduplicated by id — `healthy` is a *subset* of `effectiveItems`, so plain
   concatenation would double-count and inflate a chat's quota). The separate
   `debtGrant`/`debtPool` was **removed**: once debt positions are in the plan shape,
   adding debt on top grants the same unit twice and the sum invariant breaks. Debt
   now affects only the **order** (`byDebt`), never the quota size. Verified by
   simulating the real 61-chat / 138-position shape: chats with quota 0 went from 26
   to 0, sum of quotas exactly 90.

## Ask before irreversible actions

**Never commit, push, or touch the production server without explicit permission.**
Before each of these, ask the user in chat and wait for a clear "yes":

- `git commit` / `git add` + commit — even if the work is finished and tests pass;
- `git push` to any remote/branch (default target is `main`);
- any command on the Droplet/server (`ssh`, `docker …`, `docker compose up`,
  `npm run migrate` in prod, reading or editing files there).

A prior "go ahead" covers **only that one action**: permission for a commit does not
extend to a push, and permission for a push does not extend to manual server commands.
A CI/CD deploy triggered by a permitted push **is** covered by that push permission
(see «Run / deploy») — never ask for it separately. Read-only local commands
(`npm test`, `grep`, reading files) do not need permission.

## Who we may write to (hard rule)

**The AI assistant may message ONLY the bot owner (`STATS_CHAT_ID`).** Any
message to an end user / any other chat requires the owner's **explicit
permission, obtained for that specific message**. This applies to:

- the AI daily report prompt (`lib/ai-report.js`, `SYSTEM_PROMPT`) — it must never
  advise warning the user or writing into their chat; recommendations are technical
  only, and anything user-facing is marked as the owner's decision;
- the starvation watchdog (`lib/starve-watchdog.js`) — its alert goes to
  `STATS_CHAT_ID` only and its "what to do" text must not suggest mass messaging;
- any new broadcast, warning or notification feature.

If the task implies writing to users, **stop and ask the owner first.**

## Run / deploy

- Dev: `npm install`, set `BOT_TOKEN`, `npm run migrate`, `npm start`.
- **A push to `main` IS the deploy.** Workflow `Deploy to Droplet`
  (`.github/workflows/deploy.yml`, `on: push: branches: [main]`) builds the image,
  ships it to the Droplet and runs `docker compose up -d` by itself. **There is no
  separate deploy command** — never suggest "deploying" and never ask about the deploy
  after a push: it is already running (check `gh run list`, workflow `Deploy`).
- Manual path (only when CI is broken): `docker compose up -d --build` on the server
  brings up `bot` (webhook) and `cron` (checks); `web` (Caddy) serves HTTPS. See
  `docs/DEPLOY_DROPLET.md` and `docs/SERVER_GUIDE.md` (release broadcasts via
  `scripts/send-release.mjs` + `messages/` are described there too). This is a
  production-server command — it needs the owner's separate permission.
- CI/CD details: GitHub Actions → build image → `docker save` → scp to the droplet →
  `docker load` → `docker compose up -d` (no git on the server). Secrets: `DROPLET_HOST`,
  `DROPLET_USER`, `DROPLET_PASSWORD`. The project path is hardcoded (`/opt/tickets-bot`).
- Tests: `npm test` (= `npm run smoke`) validates the DB layer (Drizzle + SQLite) against a real DB.
  `npm run test:ai` covers the AI report (`scripts/test-ai-report.mjs`, no key needed).

## Daily AI report

`lib/ai-report.js` + `sendAiReport()` in `lib/stats.js` send a short human
analysis of the day's numbers right after the regular stats message.

- Model: DeepSeek (`deepseek-chat`), OpenAI-compatible API at `DEEPSEEK_API_BASE`.
- Context = `collectDiagnostics()` in `lib/stats.js`: today's counters, a 7-day
  trend from `check_log`, broken venues, stale watch items. **Never raw logs** —
  the snapshot is ~700 tokens; raw logs are megabytes.
- **Graceful degradation is a hard contract**: no `DEEPSEEK_API_KEY` ⇒ feature off;
  any HTTP/timeout/parse failure ⇒ `null`, never an exception into the stats path.
  The `lastStatsDay` marker is written *before* the AI step so a failure cannot
  trigger a duplicate base report.
- Answer is sent with `parse_mode: 'HTML'`, so model output must be escaped via
  `escapeHtml()` from `lib/util.js` — the model writes markdown/emoji freely.
- The request has its own `AbortSignal.timeout(AI_TIMEOUT_MS)`; a hung call
  blocked a check cycle once (`api.js` bug), don't repeat it.
