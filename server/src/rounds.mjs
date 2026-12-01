import { sql } from "./io.mjs";

const minute = 60000;
const utcDay = time => new Date(time).toISOString().slice(0, 10);

// Reserve a queue notification in D1. If delivery or the consumer is interrupted,
// Cron can reserve it again after the short reservation expires.
export async function enqueueRound(db, source, queue, roundId = null, now = Date.now()) {
  const job = await sql(db, `UPDATE collector_state SET queue_after=?
    WHERE source=? AND round_remaining>0 AND round_id IS NOT NULL
    AND (? IS NULL OR round_id=?) AND queue_after<=? AND lease_until<=? AND retry_at<=?
    AND (quota_day IS NULL OR quota_day<>? OR steps<1440)
    AND (round_trigger='manual' OR EXISTS(SELECT 1 FROM collector_settings WHERE source=? AND enabled=1))
    RETURNING round_id,round_remaining,manual_after`, now + 2 * minute, source, roundId, roundId,
    now, now, now, utcDay(now), source).first();
  if (!job) return null;
  await queue.send({ source, roundId: job.round_id }, {
    delaySeconds: Math.max(0, Math.ceil((job.manual_after - now) / 1000))
  });
  return job;
}

export async function launchRound(db, source, trigger, queue, clock = Date.now) {
  const now = clock();
  const id = crypto.randomUUID();
  const opened = await sql(db, `UPDATE collector_state SET round_id=?,round_trigger=?,round_started_at=?,
    round_total=(SELECT round_size FROM collector_settings WHERE source=?),
    round_remaining=(SELECT round_size FROM collector_settings WHERE source=?),
    round_saved=0,queue_after=0,next_at=?+(SELECT interval_min FROM collector_settings WHERE source=?)*?
    WHERE source=? AND round_remaining=0 AND lease_until<=? AND retry_at<=? AND manual_after<=?
    AND (quota_day IS NULL OR quota_day<>? OR steps<1440)
    AND (?='manual' OR (next_at<=? AND EXISTS(SELECT 1 FROM collector_settings WHERE source=? AND enabled=1)))
    RETURNING round_id,round_total`, id, trigger, now, source, source, Math.floor(now/minute)*minute, source, minute,
    source, now, now, now, utcDay(now), trigger, now, source).first();
  const queued = await enqueueRound(db, source, queue, opened?.round_id ?? null, now);
  if (!queued) return { outcome: "waiting" };
  return { outcome: "queued", roundId: queued.round_id, remaining: queued.round_remaining };
}
