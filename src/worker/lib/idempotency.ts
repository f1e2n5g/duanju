import type { Context } from "hono";
import type { AppBindings } from "../env";
import { AppError } from "./http";
import { sha256Hex } from "./crypto";
import { DAY, nowMs } from "./time";

/**
 * 幂等：作用域为 actor + operation + key（规格 05 §8.1）。
 * - 同 key 同正文：返回第一次的业务结果（meta.idempotent_replay=true）
 * - 同 key 不同正文：409 IDEMPOTENCY_CONFLICT
 * - 处理中：409 IDEMPOTENCY_IN_PROGRESS
 * 业务唯一约束独立存在；换 key 重放由业务约束阻止。
 */
export async function withIdempotency(
  c: Context<AppBindings>,
  actorKey: string,
  operation: string,
  bodyText: string,
  handler: () => Promise<{ status: 200 | 201; data: unknown }>,
): Promise<Response> {
  const key = c.req.header("Idempotency-Key");
  if (!key || key.length < 8 || key.length > 128 || !/^[A-Za-z0-9_.:-]+$/.test(key)) {
    throw new AppError("VALIDATION_FAILED", { reason: "idempotency_key_required" });
  }
  const db = c.env.DB;
  const requestHash = await sha256Hex(bodyText);
  const now = nowMs();
  const inserted = await db
    .prepare(
      `INSERT INTO idempotency_records (actor_key, operation, idem_key, request_hash, created_at, expires_at)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6) ON CONFLICT DO NOTHING`,
    )
    .bind(actorKey, operation, key, requestHash, now, now + 7 * DAY)
    .run();

  if (inserted.meta.changes === 0) {
    const rec = await db
      .prepare(
        `SELECT request_hash, response_status, response_body FROM idempotency_records
         WHERE actor_key = ?1 AND operation = ?2 AND idem_key = ?3`,
      )
      .bind(actorKey, operation, key)
      .first<{ request_hash: string; response_status: number | null; response_body: string | null }>();
    if (!rec) throw new AppError("IDEMPOTENCY_IN_PROGRESS");
    if (rec.request_hash !== requestHash) throw new AppError("IDEMPOTENCY_CONFLICT");
    if (rec.response_status == null || rec.response_body == null) {
      throw new AppError("IDEMPOTENCY_IN_PROGRESS", undefined, { "Retry-After": "2" });
    }
    return c.json(
      { data: JSON.parse(rec.response_body), meta: { request_id: c.get("requestId"), server_time: new Date().toISOString(), idempotent_replay: true } },
      rec.response_status as 200,
      { "Cache-Control": "no-store" },
    );
  }

  try {
    const result = await handler();
    await db
      .prepare(
        `UPDATE idempotency_records SET response_status = ?4, response_body = ?5
         WHERE actor_key = ?1 AND operation = ?2 AND idem_key = ?3`,
      )
      .bind(actorKey, operation, key, result.status, JSON.stringify(result.data))
      .run();
    return c.json(
      { data: result.data, meta: { request_id: c.get("requestId"), server_time: new Date().toISOString(), idempotent_replay: false } },
      result.status,
      { "Cache-Control": "no-store" },
    );
  } catch (e) {
    // 失败不保留占位，允许用同一 key 重试；业务唯一约束保证不会重复产生副作用
    await db
      .prepare(`DELETE FROM idempotency_records WHERE actor_key = ?1 AND operation = ?2 AND idem_key = ?3 AND response_status IS NULL`)
      .bind(actorKey, operation, key)
      .run();
    throw e;
  }
}
