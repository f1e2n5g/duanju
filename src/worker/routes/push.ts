import { Hono } from "hono";
import { z } from "zod";
import type { AppBindings, Env } from "../env";
import { AppError, ok, parseJson } from "../lib/http";
import { requireUser } from "../auth/session";
import { nowMs } from "../lib/time";
import { sendPush, type VapidKeys } from "../lib/webpush";

/**
 * 浏览器推送（离开网站也能收到）：
 *   GET    /push/config        公钥（未配置时 enabled=false）
 *   POST   /push/subscribe     保存本浏览器订阅
 *   POST   /push/unsubscribe   取消
 *   POST   /push/test          给自己发一条测试推送
 * 触发：新私信 / 群聊消息即时推送；站内通知由定时任务每 5 分钟补推。
 */
export const pushRoutes = new Hono<AppBindings>();

type PushEnv = Env & { VAPID_PUBLIC_KEY?: string; VAPID_PRIVATE_KEY?: string };
export function vapid(env: Env): VapidKeys | null {
  const e = env as PushEnv;
  if (!e.VAPID_PUBLIC_KEY || !e.VAPID_PRIVATE_KEY) return null;
  return { publicKey: e.VAPID_PUBLIC_KEY, privateKey: e.VAPID_PRIVATE_KEY, subject: "mailto:noreply@example.com" };
}

export interface PushMessage { title: string; body: string; url: string; tag?: string }

/** 推给某些用户的全部浏览器；失效订阅自动删除。失败不抛出。 */
export async function pushToUsers(env: Env, userIds: string[], msg: PushMessage): Promise<number> {
  const v = vapid(env);
  if (!v || !userIds.length) return 0;
  const subs = await env.DB.prepare(`SELECT endpoint, p256dh, auth FROM push_subscriptions WHERE user_id IN (SELECT value FROM json_each(?1)) LIMIT 500`)
    .bind(JSON.stringify([...new Set(userIds)])).all<{ endpoint: string; p256dh: string; auth: string }>();
  let sent = 0;
  const dead: string[] = [];
  await Promise.all(subs.results.map(async (s) => {
    try {
      const st = await sendPush(s, msg, v);
      if (st === 404 || st === 410) dead.push(s.endpoint);
      else if (st < 300) sent++;
    } catch { /* 忽略单个失败 */ }
  }));
  if (dead.length) await env.DB.prepare(`DELETE FROM push_subscriptions WHERE endpoint IN (SELECT value FROM json_each(?1))`).bind(JSON.stringify(dead)).run();
  return sent;
}

pushRoutes.get("/push/config", (c) => {
  const v = vapid(c.env);
  return ok(c, { enabled: !!v, public_key: v?.publicKey ?? null });
});

const Sub = z.object({
  endpoint: z.string().url().max(1000).refine((u) => u.startsWith("https://"), "https only"),
  keys: z.object({ p256dh: z.string().min(20).max(200), auth: z.string().min(8).max(100) }),
}).passthrough();

pushRoutes.post("/push/subscribe", async (c) => {
  const actor = requireUser(c);
  if (!vapid(c.env)) throw new AppError("FEATURE_NOT_IMPLEMENTED", { user_message: "推送尚未开启" });
  const s = await parseJson(c, Sub);
  const n = await c.env.DB.prepare(`SELECT COUNT(*) AS n FROM push_subscriptions WHERE user_id = ?1`).bind(actor.userId).first<{ n: number }>();
  if ((n?.n ?? 0) >= 10) await c.env.DB.prepare(`DELETE FROM push_subscriptions WHERE endpoint = (SELECT endpoint FROM push_subscriptions WHERE user_id = ?1 ORDER BY created_at LIMIT 1)`).bind(actor.userId).run();
  await c.env.DB.prepare(`INSERT INTO push_subscriptions (endpoint, user_id, p256dh, auth, user_agent, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6)
      ON CONFLICT(endpoint) DO UPDATE SET user_id = excluded.user_id, p256dh = excluded.p256dh, auth = excluded.auth, user_agent = excluded.user_agent`)
    .bind(s.endpoint, actor.userId, s.keys.p256dh, s.keys.auth, (c.req.header("User-Agent") ?? "").slice(0, 200), nowMs()).run();
  return ok(c, { subscribed: true });
});

pushRoutes.post("/push/unsubscribe", async (c) => {
  const actor = requireUser(c);
  const { endpoint } = await parseJson(c, z.object({ endpoint: z.string().max(1000) }).passthrough());
  await c.env.DB.prepare(`DELETE FROM push_subscriptions WHERE endpoint = ?1 AND user_id = ?2`).bind(endpoint, actor.userId).run();
  return ok(c, { subscribed: false });
});

pushRoutes.post("/push/test", async (c) => {
  const actor = requireUser(c);
  const sent = await pushToUsers(c.env, [actor.userId], { title: "武凯凯武主群", body: "推送已开启，离开网站也能收到消息提醒", url: "/me", tag: "test" });
  return ok(c, { sent });
});

/** 定时任务：把最近 30 分钟内还没推送过的站内通知推到浏览器 */
export async function pushPendingNotifications(env: Env, now: number): Promise<number> {
  if (!vapid(env)) return 0;
  const rows = await env.DB.prepare(`SELECT n.id, n.user_id, n.title, n.body, n.link_path FROM notifications n
      WHERE n.pushed_at IS NULL AND n.created_at > ?1 AND EXISTS (SELECT 1 FROM push_subscriptions s WHERE s.user_id = n.user_id)
      ORDER BY n.created_at LIMIT 200`).bind(now - 30 * 60_000).all<{ id: string; user_id: string; title: string; body: string | null; link_path: string | null }>();
  if (!rows.results.length) return 0;
  await env.DB.prepare(`UPDATE notifications SET pushed_at = ?2 WHERE id IN (SELECT value FROM json_each(?1))`).bind(JSON.stringify(rows.results.map((r) => r.id)), now).run();
  let sent = 0;
  for (const r of rows.results) {
    sent += await pushToUsers(env, [r.user_id], { title: r.title, body: (r.body ?? "").slice(0, 140), url: r.link_path || "/notifications", tag: `n-${r.id}` });
  }
  return sent;
}
