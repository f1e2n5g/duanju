import { z } from "zod";

const count = z.int().nonnegative();
const metrics = z.object({
  members: count,
  starts: count,
  bytes: count,
  hits: count,
  segments: count,
  requests: count,
  errors: count,
});

export const guangzhouStats = z.object({
  collected_at: z.iso.datetime(),
  logging_since: z.iso.datetime({ offset: true }).nullable(),
  free_bytes: count,
  cache_bytes: count.nullable(),
  live: metrics,
  trial: metrics,
  days: z.array(metrics.extend({ date: z.iso.date() })).max(32),
  peaks: z.array(metrics.extend({ hour: z.string().regex(/^\d{4}-\d{2}-\d{2} \d{2}:00$/) })).max(8),
});

export type GuangzhouStats = z.infer<typeof guangzhouStats>;
