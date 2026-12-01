# Othello Scout server (Workers + D1)

Independent server for the Android research UI. No AI analysis or branching statistics run here. The public game archive is append-only; the private collector runs in small resumable ticks.

## Deployment — separate Cloudflare account

Use the dedicated project account, not the account used by other apps. Node.js 22+.

```powershell
cd server
npm install
npx wrangler login
npx wrangler d1 create othello-scout
```

If multiple accounts appear, select the Scout account; set `CLOUDFLARE_ACCOUNT_ID` explicitly if needed. Copy the returned database UUID into `wrangler.toml` (replace REPLACE_WITH_D1_DATABASE_ID). Set a unique database name if already in use. Then:

```powershell
npm test
npx wrangler d1 migrations apply othello-scout --remote
npx wrangler deploy
npx wrangler secret put ADMIN_TOKEN
npx wrangler secret put SYNC_TOKEN
```

Use two different random strings of at least 24 characters. The sync token is for personal testing; do not hard-code either token in a publicly distributed APK. Do not enable public archive redistribution until the source rights and terms are confirmed. No keys are committed.

## Collection

**Default: COLLECTION_ENABLED=false.** Confirm Quest permits automated collection and intended use first. The exact ranking API and its response shape have not been verified, so RANKING_PATH_1 and RANKING_PATH_5 are blank; do not guess URLs. Public history/game endpoints were previously used, but production Workers egress and schema have not been tested.

Initial target input: POST /admin/ranking, one mode per call; use the verified ranking list as input. Example with placeholder accounts:

```powershell
$headers = @{ Authorization = "Bearer $env:SCOUT_ADMIN_TOKEN" }
$body = @{ mode = 5; players = @(@{ id = "sample_player"; rating = 2300; rank = 1 }) } | ConvertTo-Json -Depth 5
Invoke-RestMethod -Method Post -Uri "$env:SCOUT_URL/admin/ranking" -Headers $headers -ContentType "application/json" -Body $body
```

The example is a placeholder; do not start collecting it. Repeat for 1-minute mode. The endpoint replaces the active list for that mode atomically, preserving already collected games. Top 100, rating >=2000 by default. Both modes are independent.

Once confirmed, set COLLECTION_ENABLED=true in wrangler.toml and redeploy. If a verified public JSON ranking path under https://questgames.net is available, set the corresponding RANKING_PATH; the adapter refreshes it daily, with six-hour retry backoff. Supported normalized schema: array, or players/rankings/ranking array containing id/name/player, numeric rating/rate/r, optional rank. Change adapter if the verified source differs.

- Cron every two minutes, at most one external request per tick, 300 requests/day UTC by default. History and game details interleave; persisted queue deduplicates IDs across targets. When 300 jobs are waiting, new history scans pause until the queue drains below that threshold. History interval is a target, not guaranteed coverage. The initial budget cannot keep up with all 200 players if active; measure upstream permissions, capacity and backlog before raising.
- 403/429: global pause at least 24 hours (or longer Retry-After); no bypass, redirects blocked. Other failures retry with backoff, 5 attempts before rejected. The upstream may return a limited history, so missed games are possible.
- Only finished standard 1m/5m games, at least one player with pre-game rating >=2000, legal replay, explicit/implicit passes. Nonstandard gtype/startPos/XOT indicators excluded. Unknown outcome remains null; nonterminal result inferred from opposite-sign rating changes is explicitly marked.
- Pending rows are durable D1 staging, so each collected game does incur staging writes. Publish 20 at a time; flush a smaller tail after one hour. Atomic INSERT + DELETE; sequence allocated on publication. No server-side analysis.
- D1 size/free quotas and Workers 10ms CPU are hard constraints; check the dashboard with actual traffic. The implementation is intentionally small-batch, but not yet benchmarked on Workers Free.

## Sync API

GET /v1/sync?after=0&limit=250 — Authorization: Bearer SYNC_TOKEN

```json
{"version":1,"head":1240,"next":250,"has_more":true,"games":[{"seq":1,"id":"example","mode":5,"date":"2026-11-01T00:00:00.000Z","black":"a","white":"b","br":2200,"wr":2150,"result":1,"result_source":"board","moves":[37,43,18]}]}
```

Example structure only, not a complete game. Moves are integers 0..63 (a1=0, h8=63), -1 pass; exactly matches the app sample representation. Result: black win 1, white win -1, draw 0, unknown null. Outcome-source must be preserved; exclude unknown results from win-rate denominator.

The first response pins head; next calls pass the returned head and next (as after). Persist each page and the cursor in one SQLite transaction; only advance after commit. When has_more=false, begin a later sync with after=next, omitting head. IDs unique; seq gaps are normal. HTTP 409 means cursor outside current archive; verify environment before resetting. Database recreation requires a deliberate client reset. Limit 1..500. Cloudflare negotiates gzip/br with supporting clients; test actual Content-Encoding after deploy. Android integration is not in this server PR.

GET /admin/status — ADMIN_TOKEN only; shows queue/pending, counts, last error, daily budget use and pause time. GET /health is public and exposes no dataset.

## Validation

```sh
npm test
npx wrangler d1 migrations apply othello-scout --local
npx wrangler dev --test-scheduled
```

Keep collection disabled in local tests. SQL staging and cursor invariants were checked with SQLite; core checked against 240 legal sample games, 119 explicit/implicit passes. Remote D1/Workers deployment, ranking adapter, gzip delivery and live collection are not verified yet.
