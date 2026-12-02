import { env } from "cloudflare:test";
import { expect, it } from "vitest";
import type { Env } from "../../src/worker/env";
import { activeBlockIps, listEntry, normalizeIp, runIpBlockJob } from "../../src/worker/services/ip-blocks";
import { Client, db, makeOwner, startClock } from "./helpers";

async function fail(ip: string, input: string, n: number, at: number, reason = "unknown_account") {
  for (let i = 0; i < n; i++) {
    await db().prepare(`INSERT INTO login_events (id, login_input, event, failure_reason, ip, created_at) VALUES (?1, ?2, 'login_failed', ?5, ?3, ?4)`)
      .bind(crypto.randomUUID(), input, ip, at - i * 1000, reason).run();
  }
}

it("normalizes IPs and maps IPv6 to a /64 list entry", () => {
  expect(normalizeIp(" 1.2.3.4 ")).toBe("1.2.3.4");
  expect(normalizeIp("256.1.1.1")).toBeNull();
  expect(normalizeIp("1.2.3.4; DROP")).toBeNull();
  expect(normalizeIp("2001:DB8::1")).toBe("2001:db8::1");
  expect(listEntry("2001:db8:0:12:abcd::1")).toBe("2001:db8:0:12::/64");
});

it("auto-blocks by threshold, skips allowlist and known-good IPs, expires, and supports manual release", async () => {
  startClock();
  const owner = await makeOwner("ownerblk");
  const now = Date.now();
  await fail("9.9.9.1", "probe_x", 10, now);          // 不存在的账号失败 10 次（撞库）→ 封 3 天
  await fail("9.9.9.6", "realmember", 25, now, "bad_password"); // 同一账号反复输错密码（忘记密码）→ 不封
  await fail("9.9.9.2", "admin", 5, now);             // 猜管理员 5 次 → 封
  await fail("9.9.9.3", "someone", 9, now);           // 未达门槛
  await fail("198.51.100.121", "admin", 20, now);     // 白名单
  await fail("9.9.9.4", "admin", 20, now);            // 曾成功登录过
  await db().prepare(`INSERT INTO login_events (id, event, ip, created_at) VALUES ('ok1', 'login_success', '9.9.9.4', ?1)`).bind(now - 5000).run();
  await fail("9.9.9.5", "admin", 20, now - 2 * 3600_000); // 超过 1 小时窗口

  const r = await runIpBlockJob(env as unknown as Env, now);
  expect(r.ip_blocked).toBe(2);
  const blocked = (await db().prepare(`SELECT ip, expires_at FROM ip_blocks WHERE source = 'auto' ORDER BY ip`).all<{ ip: string; expires_at: number }>()).results;
  expect(blocked.map((b) => b.ip)).toEqual(["9.9.9.1", "9.9.9.2"]);
  expect(blocked[0]!.expires_at).toBe(now + 3 * 86400_000);
  expect(blocked[1]!.expires_at).toBe(now + 30 * 86400_000);
  expect((await runIpBlockJob(env as unknown as Env, now)).ip_blocked).toBe(0); // 幂等

  // 广州主机拉取：需密钥；包含手动 3 个 + 自动 2 个
  const visitor = new Client();
  expect((await visitor.get("/api/v1/internal/guangzhou/blocklist")).status).toBe(403);
  const list = await visitor.req("GET", "/api/v1/internal/guangzhou/blocklist", undefined, { "X-Guangzhou-Stats-Auth": "test-guangzhou-stats-secret" });
  expect(list.text.trim().split("\n").sort()).toEqual(["203.0.113.43", "203.0.113.47", "203.0.113.62", "9.9.9.1", "9.9.9.2"]);

  // 后台：仅站主
  expect((await visitor.get("/api/v1/admin/ip-blocks")).status).toBe(401);
  const page = await owner.get("/api/v1/admin/ip-blocks");
  expect(page.status).toBe(200);
  expect(page.json.data.active.length).toBe(5);

  // 手动解封并加入白名单，下一轮不再自动封
  const rel = await owner.post("/api/v1/admin/ip-blocks/9.9.9.2/release", { allow: true, note: "测试" });
  expect(rel.status).toBe(200);
  expect((await runIpBlockJob(env as unknown as Env, now + 60_000)).ip_blocked).toBe(0);
  // 白名单 IP 不能手动封
  expect((await owner.post("/api/v1/admin/ip-blocks", { ip: "9.9.9.2", days: 1, reason: "x" })).status).toBe(409);
  expect((await owner.post("/api/v1/admin/ip-blocks", { ip: "bad ip", days: 1, reason: "x" })).status).toBe(422);
  expect((await owner.post("/api/v1/admin/ip-blocks", { ip: "8.8.4.4", days: 1, reason: "手动" })).status).toBe(201);

  // 到期自动解封：30 天后 9.9.9.1 不再有效，手动 1 天的 8.8.4.4 也到期
  const later = Date.now() + 31 * 86400_000;
  expect(await activeBlockIps(db(), later)).toEqual(["203.0.113.43", "203.0.113.47", "203.0.113.62"]);
  expect((await runIpBlockJob(env as unknown as Env, later)).ip_block_active).toBe(3);
});
