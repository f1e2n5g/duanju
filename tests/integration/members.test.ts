import { beforeAll, describe, expect, it } from "vitest";
import { Client, PASSWORD, db, makeOwner, startClock } from "./helpers";

// 会员管理加强：筛选、统计、汇出、批量操作、备注、强制退出
let owner: Client;
const ids: Record<string, string> = {};

async function newViewer(login: string) {
  const inv = await owner.post("/api/v1/admin/account-invitations", {}, { "Idempotency-Key": `mem-${login}-000001` });
  const v = new Client();
  const r = await v.post("/api/v1/auth/invitations/accept", { token: new URL(inv.json.data.invite_url).hash.replace("#token=", ""), login_name: login, password: PASSWORD, display_name: `昵称${login}` });
  expect(r.status).toBe(201);
  ids[login] = (await db().prepare(`SELECT id FROM users WHERE login_name = ?1`).bind(login).first<{ id: string }>())!.id;
  return v;
}

beforeAll(async () => {
  startClock();
  owner = await makeOwner("ownermem");
  const a = await newViewer("mema");
  await newViewer("memb");
  await newViewer("memc");
  await db().prepare(`UPDATE users SET email = 'mema@example.com', email_verified_at = 1 WHERE login_name = 'mema'`).run();
  await db().prepare(`INSERT INTO oauth_accounts (id, user_id, provider, provider_user_id, created_at) VALUES ('oac_mem_1', ?1, 'line', 'U-mem', 1)`).bind(ids.mema).run();
  await db().prepare(`UPDATE users SET registered_via = 'oauth_line', email = '=cmd@example.com' WHERE login_name = 'memc'`).run();
  void a;
});

const list = (qs: string) => owner.get(`/api/v1/admin/users?${qs}`).then((r) => r.json.data as { items: Array<{ login_name: string; providers: string[] }>; total: number });
const names = (d: { items: Array<{ login_name: string }> }) => d.items.map((i) => i.login_name).sort();

describe("会员筛选", () => {
  it("邮箱、第三方登录、注册方式、角色、排序", async () => {
    expect(names(await list("email=verified&role=member"))).toEqual(["mema"]);
    expect(names(await list("provider=line"))).toEqual(["mema"]);
    expect((await list("provider=line")).items[0]!.providers).toEqual(["line"]);
    expect(names(await list("provider=none&role=member"))).toEqual(["memb", "memc"]);
    expect(names(await list("via=oauth"))).toEqual(["memc"]);
    expect(names(await list("role=staff"))).toEqual(["ownermem"]);
    expect((await list("sort=name&role=member")).items.map((i) => i.login_name)).toEqual(["mema", "memb", "memc"]);
    // 不合法的筛选值直接拒绝（不会拼进 SQL）
    expect((await owner.get("/api/v1/admin/users?sort=1;DROP")).status).toBe(422);
    expect((await owner.get("/api/v1/admin/users?provider=evil")).status).toBe(422);
    expect((await owner.get("/api/v1/admin/users?created_from=2026-13-99")).status).toBe(422);
  });

  it("注册日期区间与活跃度", async () => {
    expect((await list("created_from=2026-11-19&created_to=2026-11-19&role=member")).total).toBe(3);
    expect((await list("created_from=2026-11-20&role=member")).total).toBe(0);
    expect((await list("active=d1&role=member")).total).toBe(3);
  });
});

describe("统计", () => {
  it("总数、新增、来源、第三方登录、30 天每日新增", async () => {
    const s = (await owner.get("/api/v1/admin/users/stats")).json.data;
    expect(s.overview.total).toBe(4);
    expect(s.overview.staff).toBe(1);
    expect(s.overview.email_verified).toBe(1);
    expect(s.by_provider).toEqual([{ key: "line", n: 1 }]);
    expect(s.by_registration.find((x: { key: string }) => x.key === "oauth_line").n).toBe(1);
    expect(s.daily_new_30d).toHaveLength(30);
    expect(s.daily_new_30d.at(-1)).toEqual({ day: "2026-11-19", n: 4 });
  });
});

describe("汇出 CSV", () => {
  it("需要重新验证；内容带 BOM、防公式注入；写入审计", async () => {
    owner.jar.size; // 会话仍有效
    const { advance } = await import("./helpers");
    advance(6 * 60_000);
    expect((await owner.get("/api/v1/admin/users/export?role=member")).status).toBe(401);
    await owner.reauth(PASSWORD);
    const r = await owner.get("/api/v1/admin/users/export?role=member&sort=name");
    expect(r.status).toBe(200);
    expect(r.headers.get("Content-Type")).toContain("text/csv");
    expect(r.headers.get("X-Export-Rows")).toBe("3");
    const lines = r.text.replace(/^﻿/, "").trim().split("\r\n");
    expect(lines[0]).toContain("会员编号,登录名,昵称,邮箱");
    expect(lines[1]).toContain("mema@example.com");
    expect(lines[3]).toContain(`"'=cmd@example.com"`);
    const audit = await db().prepare(`SELECT COUNT(*) AS n FROM audit_events WHERE action = 'user.exported'`).first<{ n: number }>();
    expect(audit!.n).toBe(1);
  });
});

describe("批量操作、备注、强制退出", () => {
  it("批量停用会跳过工作人员；批量恢复", async () => {
    const ownerId = (await db().prepare(`SELECT id FROM users WHERE login_name = 'ownermem'`).first<{ id: string }>())!.id;
    const r = await owner.post("/api/v1/admin/users/bulk", { ids: [ids.memb, ids.memc, ownerId], action: "suspend", reason: "批量测试" });
    expect(r.status).toBe(200);
    expect(r.json.data.done).toBe(2);
    expect(r.json.data.skipped).toEqual([{ id: ownerId, reason: "staff" }]);
    expect(names(await list("status=suspended"))).toEqual(["memb", "memc"]);
    expect((await owner.post("/api/v1/admin/users/bulk", { ids: [ids.memb, ids.memc], action: "activate", reason: "恢复" })).json.data.done).toBe(2);
  });

  it("批量发积分需要重新验证；余额不足的扣分会跳过", async () => {
    await owner.reauth(PASSWORD);
    const add = await owner.post("/api/v1/admin/users/bulk", { ids: [ids.mema, ids.memb], action: "points", delta: 30, reason: "活动奖励" });
    expect(add.json.data.done).toBe(2);
    const sub = await owner.post("/api/v1/admin/users/bulk", { ids: [ids.mema, ids.memc], action: "points", delta: -10, reason: "扣回" });
    expect(sub.json.data.done).toBe(1);
    expect(sub.json.data.skipped).toEqual([{ id: ids.memc, reason: "insufficient_points" }]);
    expect(names(await list("min_points=20"))).toEqual(["mema", "memb"]);
  });

  it("备注只有工作人员看得到；强制退出所有设备", async () => {
    expect((await owner.put(`/api/v1/admin/users/${ids.memb}/note`, { note: "  活动联系人  " })).status).toBe(200);
    const d = await owner.get(`/api/v1/admin/users/${ids.memb}`);
    expect(d.json.data.user.admin_note).toBe("活动联系人");
    expect(names(await list("noted=1"))).toEqual(["memb"]);
    const victim = new Client();
    await victim.login("memb", PASSWORD);
    expect((await victim.get("/api/v1/me")).status).toBe(200);
    const r = await owner.post(`/api/v1/admin/users/${ids.memb}/sessions/revoke`);
    expect(r.json.data.revoked).toBeGreaterThanOrEqual(1);
    expect((await victim.get("/api/v1/me")).status).toBe(401);
    expect((await victim.get("/api/v1/me")).json.data).toBeUndefined();
  });

  it("工作人员账号：可调整积分、退出设备、停用账号；不能对自己操作，不能直接注销", async () => {
    await owner.reauth(PASSWORD);
    const p = await owner.post("/api/v1/admin/staff/promotions", { user_id: ids.memc, role: { role_key: "content_editor", scope_mode: "all", series_ids: [] }, reason: "测试提升" });
    expect(p.status).toBe(201);
    await owner.reauth(PASSWORD);
    const pts = await owner.post(`/api/v1/admin/users/${ids.memc}/points`, { delta: 15, reason: "员工奖励" });
    expect(pts.status).toBe(200);
    expect(pts.json.data.balance).toBe(15);
    expect((await owner.post(`/api/v1/admin/users/${ids.memc}/sessions/revoke`)).status).toBe(200);
    expect((await owner.post(`/api/v1/admin/users/${ids.memc}/status`, { status: "suspended", reason: "测试停用" })).json.data.changed).toBe(true);
    expect((await owner.post(`/api/v1/admin/users/${ids.memc}/status`, { status: "active", reason: "恢复" })).json.data.changed).toBe(true);
    const del = await owner.post(`/api/v1/admin/users/${ids.memc}/deletion`, { confirm_login_name: "memc", reason: "x" });
    expect(del.status).toBe(403);
    const ownerId = (await db().prepare(`SELECT id FROM users WHERE login_name = 'ownermem'`).first<{ id: string }>())!.id;
    const self = await owner.post(`/api/v1/admin/users/${ownerId}/points`, { delta: 100, reason: "自己加分" });
    expect(self.status).toBe(200); // 站主可以调整自己的积分
    expect((await owner.post(`/api/v1/admin/users/${ownerId}/status`, { status: "suspended", reason: "x" })).status).toBe(403);
  });

  it("会员不能调用这些接口", async () => {
    const m = new Client();
    await m.login("mema", PASSWORD);
    expect((await m.get("/api/v1/admin/users/stats")).status).toBe(403);
    expect((await m.get("/api/v1/admin/users/export")).status).toBe(403);
    expect((await m.post("/api/v1/admin/users/bulk", { ids: [ids.memb], action: "suspend", reason: "x" })).status).toBe(403);
  });
});
