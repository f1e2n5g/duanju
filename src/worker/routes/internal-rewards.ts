import { Hono, type Context } from "hono";
import { z } from "zod";
import type { AppBindings } from "../env";
import { AppError, ok, parseJson, runBatch } from "../lib/http";
import { MINUTE, nowMs } from "../lib/time";
import { newId } from "../lib/ids";
import { sha256Hex } from "../lib/crypto";
import { auditStmt } from "../lib/audit";
import { rateLimit } from "../lib/rate-limit";
import type { RewardRow } from "./rewards";
import { CreateBody, MAX_PACK, PACK_SIG, adminView, loadReward, noHtml, readUpload, storePack } from "./admin-rewards";

/**
 * 上架机器人专用接口（例如「可爱插图师」上架表情包）。
 * 认证：Authorization: Bearer <凭证>，凭证只具备 rewards.products 能力（service_principals，可设到期、可随时撤销）。
 * 只能：查看商品列表、建立商品（草稿）、给自己建立的商品上传压缩包、上下架自己建立的商品。
 * 不能：修改或下架站主建立的商品、删除商品、查看兑换记录、建活动、发积分。
 * 机器人建立的商品 created_by 为空，并在审计里记下凭证编号。
 */
export const internalRewardRoutes = new Hono<AppBindings>();

interface Principal {
  id: string;
  name: string;
}

async function principal(c: Context<AppBindings>): Promise<Principal> {
  const auth = c.req.header("Authorization") ?? "";
  const m = auth.match(/^Bearer (wkrp_[A-Za-z0-9_-]{20,100})$/);
  if (!m) throw new AppError("AUTH_REQUIRED");
  const now = nowMs();
  const p = await c.env.DB.prepare(
    `SELECT id, name, capabilities, last_used_at FROM service_principals WHERE token_hash = ?1 AND revoked_at IS NULL AND expires_at > ?2`,
  )
    .bind(await sha256Hex(m[1]!), now)
    .first<{ id: string; name: string; capabilities: string; last_used_at: number | null }>();
  if (!p || !(JSON.parse(p.capabilities) as string[]).includes("rewards.products")) throw new AppError("AUTH_REQUIRED");
  await rateLimit(c.env.DB, `svc:${p.id}`, 300, 10 * MINUTE);
  if (!p.last_used_at || now - p.last_used_at > MINUTE) await c.env.DB.prepare(`UPDATE service_principals SET last_used_at = ?2 WHERE id = ?1`).bind(p.id, now).run();
  return { id: p.id, name: p.name };
}

/** 只能操作机器人自己建立的商品（created_by 为空，且审计里由本凭证建立） */
async function ownReward(c: Context<AppBindings>, p: Principal) {
  const db = c.env.DB;
  const r = await loadReward(db, c.req.param("id")!);
  const owner = await db.prepare(`SELECT created_by FROM rewards WHERE id = ?1`).bind(r.id).first<{ created_by: string | null }>();
  const mine = await db
    .prepare(`SELECT 1 FROM audit_events WHERE action = 'reward.created' AND target_id = ?1 AND actor_principal_id = ?2`)
    .bind(r.id, p.id)
    .first();
  if (owner?.created_by !== null || !mine) throw new AppError("PERMISSION_DENIED", { reason: "not_bot_reward", user_message: "只能操作本凭证建立的商品" });
  return r;
}

function svcAudit(db: D1Database, p: Principal, a: { action: string; targetId: string; after?: unknown; requestId: string; at: number }) {
  return db
    .prepare(
      `INSERT INTO audit_events (id, actor_user_id, actor_principal_id, actor_roles, action, target_type, target_id, before_json, after_json, reason, result, single_operator, request_id, created_at)
       VALUES (?1, NULL, ?2, '["service"]', ?3, 'reward', ?4, NULL, ?5, NULL, 'success', 0, ?6, ?7)`,
    )
    .bind(newId("aud"), p.id, a.action, a.targetId, a.after === undefined ? null : JSON.stringify({ ...(a.after as object), principal_name: p.name }), a.requestId, a.at);
}

internalRewardRoutes.get("/", async (c) => {
  await principal(c);
  const rows = await c.env.DB.prepare(`SELECT * FROM rewards ORDER BY sort_order, created_at LIMIT 500`).all<RewardRow & { created_by: string | null }>();
  return ok(
    c,
    rows.results.map((r) => {
      const v = adminView(r) as Record<string, unknown>;
      return { id: v.id, title: v.title, category: v.category, cost: v.cost, status: v.status, sort_order: v.sort_order, sticker_count: v.sticker_count, has_pack: v.has_pack, has_cover: v.has_cover, bot_created: r.created_by === null };
    }),
  );
});

internalRewardRoutes.post("/", async (c) => {
  const p = await principal(c);
  const body = await parseJson(c, CreateBody);
  noHtml(body.title);
  noHtml(body.description);
  const db = c.env.DB;
  const now = nowMs();
  const id = newId("rw");
  await runBatch(db, [
    db
      .prepare(
        `INSERT INTO rewards (id, title, description, category, cost, stock_total, per_user_limit, status, sale_ends_at, sort_order, created_by, created_at, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, 'draft', ?8, ?9, NULL, ?10, ?10)`,
      )
      .bind(id, body.title, body.description ?? "", body.category, body.cost, body.stock_total ?? null, body.per_user_limit ?? 1, body.sale_ends_at ? Date.parse(body.sale_ends_at) : null, body.sort_order ?? 0, now),
    svcAudit(db, p, { action: "reward.created", targetId: id, after: body, requestId: c.get("requestId"), at: now }),
  ]);
  return ok(c, adminView(await loadReward(db, id)), 201);
});

internalRewardRoutes.put("/:id/pack", async (c) => {
  const p = await principal(c);
  const db = c.env.DB;
  const r = await ownReward(c, p);
  const { buf: upload, sig } = await readUpload(c, MAX_PACK, PACK_SIG);
  const { stmt, after, now } = await storePack(c, r, upload, sig);
  await runBatch(db, [stmt, svcAudit(db, p, { action: "reward.pack_uploaded", targetId: r.id, after, requestId: c.get("requestId"), at: now })]);
  return ok(c, adminView(await loadReward(db, r.id)));
});

const StatusBody = z.object({ status: z.enum(["draft", "on_sale", "off_sale"]) }).strict();
internalRewardRoutes.post("/:id/status", async (c) => {
  const p = await principal(c);
  const { status } = await parseJson(c, StatusBody);
  const db = c.env.DB;
  const r = await ownReward(c, p);
  if (status === "on_sale" && !r.pack_key) throw new AppError("INVALID_STATE_TRANSITION", { reason: "pack_required", user_message: "请先上传压缩包再上架" });
  const now = nowMs();
  await runBatch(db, [
    db.prepare(`UPDATE rewards SET status = ?2, updated_at = ?3 WHERE id = ?1`).bind(r.id, status, now),
    svcAudit(db, p, { action: "reward.status_changed", targetId: r.id, after: { status }, requestId: c.get("requestId"), at: now }),
  ]);
  return ok(c, adminView(await loadReward(db, r.id)));
});
