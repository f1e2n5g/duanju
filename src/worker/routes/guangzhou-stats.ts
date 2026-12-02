import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { guangzhouStats } from "../../shared/guangzhou-stats";
import { requireStaff } from "../auth/session";
import type { AppBindings } from "../env";
import { timingSafeEqualStr } from "../lib/crypto";
import { AppError, ok } from "../lib/http";

const snapshotKey = "ops/guangzhou/trial-2026-11.json";
export const guangzhouInternalRoutes = new Hono<AppBindings>();
export const guangzhouAdminRoutes = new Hono<AppBindings>();

guangzhouInternalRoutes.put("/stats", async (c, next) => {
  const secret = c.env.GUANGZHOU_STATS_SECRET;
  const supplied = c.req.header("X-Guangzhou-Stats-Auth");
  if (!secret || !supplied || !timingSafeEqualStr(secret, supplied)) throw new AppError("PERMISSION_DENIED");
  await next();
}, bodyLimit({
  maxSize: 16_384,
  onError: () => { throw new AppError("VALIDATION_FAILED"); },
}), async (c) => {
  const parsed = guangzhouStats.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success || Math.abs(Date.now() - Date.parse(parsed.data.collected_at)) > 600_000) {
    throw new AppError("VALIDATION_FAILED");
  }
  await c.env.UPLOAD_BUCKET.put(snapshotKey, JSON.stringify(parsed.data));
  return ok(c, { received: true });
});

guangzhouAdminRoutes.get("/guangzhou", async (c) => {
  const actor = requireStaff(c);
  if (!actor.staff.roles.some((r) => r.roleKey === "owner")) throw new AppError("PERMISSION_DENIED");
  c.header("Cache-Control", "private, no-store");
  const snapshot = await c.env.UPLOAD_BUCKET.get(snapshotKey);
  return ok(c, snapshot ? guangzhouStats.parse(await snapshot.json()) : null);
});
