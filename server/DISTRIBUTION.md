# Incremental distribution (version 2)

The existing DB binding, raw_games, settings, cursor, queue and collection schedule are unchanged.
DIST is a separate D1 database (migrations in distribution-migrations). Initial deployment:
```powershell
cd server
npm ci
npx wrangler d1 migrations apply DIST --remote
npm test
npx wrangler deploy
```
If provisioning a different account, create the second database with wrangler d1 create, change the DIST binding ID, and install ADMIN_VERIFIER as before. Use the Free plan; no R2 or paid plan is required.

## Data contract

Public (GET only, no management credential):
* /api/distribution/manifest returns dataset, version=2, sequence, and files in sequence order. Each file has id, sequence, format=ndjson, name, size (uncompressed UTF-8 bytes), records (including tombstones), parts, hash (SHA256 part chain), hash_algorithm, created_at, published_at, state.
* /api/distribution/files/{id}/part?offset={byte-offset} returns exactly one newline-terminated NDJSON segment, with X-Part-SHA256, X-Next-Offset, X-Has-More. The chain begins at 64 zeroes and for each part becomes SHA256(UTF8(previousHex+":"+partHex)). The final chain equals the manifest hash. File limit 32 MiB; part limit 64 KiB/256 lines.
* A line is {source,id,hash,previous_hash,record}. record is a UTF-8 JSON **string** containing the v1 normalized game (source/id/mode/date/black/white/br/wr/br_after/wr_after/result/result_source/final_status/moves). hash is SHA256 of those exact UTF-8 bytes. No canonicalization by the server. A conflicting identity uses record=null, hash=SHA256("!"+source+":"+id); this is a tombstone, not an active game. previous_hash is null for a new identity or the last visible hash for a correction. Never deduplicate by moves.
* Each published file is immutable. Android applies in order, with one transaction per file; source,id primary key, correction replaces and tombstone excludes, completion marker is atomic. Dataset ID change resets local distribution tables (not personal notes, settings or Edax). Local cache stores partial file offset and rolling hash; a crash before updating the offset re-downloads the last part.

Admin (browser session or processor Bearer token; mutations require X-Scout-Request: admin):
* GET /api/distribution/status: dataset, sequence, rawThrough, validCount, organizedAt, updatedAt, files, bytes, active.
* POST /api/distribution/lookup {dataset,keys:[[source,id],...]} (max 256 keys) => effective index records incl. hash, file_id, part_offset, ordinal, deleted, sequence. This avoids scanning a million entries each time. PC obtains only the IDs for new raw batches; it fetches /api/distribution/record?source=...&id=... only on changed hashes to merge content.
* GET /api/distribution/index?dataset=...&sequence=...&source=...&id=... returns gzip NDJSON keyset pages (500 entries), X-Has-More. Begin with source/id absent; pass last source/game_id and same sequence for the next page. If published sequence changes, restart. Includes tombstones.
* POST /api/distribution/uploads {dataset,from,through,hash,size}: pins the 0–5000 raw sequence range and acquires singleton active upload. Same content/range returns existing attempt.
* PUT /api/distribution/uploads/{id}/part?offset=... (raw NDJSON, X-Part-SHA256): validate, gzip part for internal D1 storage; atomically stage index pointers and advance received. Same exact part is idempotent. Reject stale previous hash and duplicate keys even across parts.
* POST /api/distribution/uploads/{id}/publish: atomically flips status, manifest sequence, valid count and raw cursor only after full chain match. Pending index points to old committed record until publication, including concurrent reads. An abandoned upload remains invisible; if a corrupted/incompatible pending file cannot be reproduced, admin may POST /api/distribution/uploads/{id}/abandon and rerun. Do not abandon a still-running PC. Stale staging rows and blobs are retained invisibly, and later catalog writes replace their pointers; occasional maintenance can remove abandoned blobs and old pointers after checking references.
* POST /api/distribution/checkpoint {dataset,from,through}: advance raw range only when no changes and no active uploader (trusted admin). Raw export remains unchanged. No local persistent PC DB, history or credential required. One run limits raw advancement to 20,000 records; use multiple runs spread across UTC quota days for initial large imports. If the Free limit is reached retry after reset, not upgrade.

## Capacity & later archives
A separate 500 MB Free D1 contains compact one-row-per-identity index and internally gzip-compressed immutable NDJSON parts, avoiding duplication of uncompressed game data. Normal distribution format remains NDJSON. Initial 1M import exceeds the Free daily write budget, so must be spread over days; daily collection consumes the same account quota. Storage and CPU depend on real data; monitor Cloudflare limits (https://developers.cloudflare.com/d1/platform/limits/). The existing raw DB itself still has its own 500 MB limit; this change intentionally does not shard or change raw collection. At future archive compaction, publish a **new dataset generation** with a new ID, full authoritative ordered files, explicit format/version and integrity hashes; clients validate support before resetting/importing. Do not rewrite files or reuse sequence numbers within a dataset. A future client can support both NDJSON and archive formats in a new manifest generation with disjoint ordered ranges or corrections using previous_hash. Old clients fail closed on unknown formats. There is no server research tree.

## Tests
`npm test`; `node scripts/benchmark-distribution.mjs <new-local-sqlite-path>` for synthetic storage and indexed lookup sizing (not Cloudflare billing). Android instrumentation runner DistributionInstrumentation verifies identity, correction, tombstone, atomic rollback and repeat sync against production after deployment. Build `:app:assembleDebug :app:assembleDebugAndroidTest -PscoutWithoutEdax` then install both APKs and run `adb shell am instrument -w com.shinpstudio.othelloscout.test/com.shinpstudio.othelloscout.DistributionInstrumentation`. The no-Edax flag is for testing only; normal build still bundles existing Edax libraries.

The optional Android scale benchmark uses an isolated temporary SQLite database: adb shell am instrument -w -e benchmark true com.shinpstudio.othelloscout.test/com.shinpstudio.othelloscout.DistributionInstrumentation. It checks 100k/1M independent IDs, full streaming imports and indexed prefix counts. Account game preview/statistics show up to the latest 1000 games explicitly; normal canonical branch counts use all matching locally stored games, including colour, opponent rating and time filters. Nicknames remain local; search includes matching note IDs.
