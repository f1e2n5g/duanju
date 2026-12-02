import { beforeAll, describe, expect, it } from "vitest";
import { Client, PASSWORD, db, makeOwner, startClock } from "./helpers";

// 0007：会员登录 IP 记录
let owner: Client;
const IP_A = "203.0.113.10";
const IP_B = "198.51.100.20";
const IP_C = "2001:db8:1:2::abcd";
const at = (ip: string) => ({ "CF-Connecting-IP": ip });

async function setSetting(key: string, value: unknown) {
  const list = await owner.get("/api/v1/admin/settings");
  const s = list.json.data.find((x: { key: string }) => x.key === key);
  await owner.reauth(PASSWORD);
  const r = await owner.patch(`/api/v1/admin/settings/${key}`, { value, expected_version: s.version, reason: "测试设置" });
  expect(r.status).toBe(200);
}

const events = (userId: string) =>
  db().prepare(`SELECT event, ip, failure_reason FROM login_events WHERE user_id = ?1 ORDER BY created_at, rowid`).bind(userId).all<{ event: string; ip: string; failure_reason: string | null }>();

let userId: string;

beforeAll(async () => {
  startClock();
  owner = await makeOwner("ownerh");
  await setSetting("site.registration_mode", "open");
});

describe("登录 IP 记录", () => {
  it("注册时记录 IP，会话保存登录 IP", async () => {
    const m = new Client();
    const r = await m.post("/api/v1/auth/registrations", { login_name: "ipuser", display_name: "ipuser", password: PASSWORD }, at(IP_A));
    expect(r.status).toBe(201);
    userId = r.json.data.user_id;
    expect((await events(userId)).results).toEqual([{ event: "register", ip: IP_A, failure_reason: null }]);
    const s = await db().prepare(`SELECT created_ip, last_ip FROM sessions WHERE user_id = ?1`).bind(userId).first();
    expect(s).toEqual({ created_ip: IP_A, last_ip: IP_A });
  });

  it("登录失败也记录（密码错误 / 账号不存在），对外仍是同一个错误", async () => {
    const bad = await new Client().post("/api/v1/auth/sessions", { login_name: "ipuser", password: "wrong-password-123" }, at(IP_B));
    expect(bad.status).toBe(401);
    const unknown = await new Client().post("/api/v1/auth/sessions", { login_name: "nobody-here", password: "wrong-password-123" }, at(IP_B));
    expect(unknown.status).toBe(401);
    expect(unknown.json.error.code).toBe(bad.json.error.code);
    expect((await events(userId)).results.at(-1)).toEqual({ event: "login_failed", ip: IP_B, failure_reason: "bad_password" });
    const u = await db().prepare(`SELECT user_id, failure_reason, ip FROM login_events WHERE login_input = 'nobody-here'`).first();
    expect(u).toEqual({ user_id: null, failure_reason: "unknown_account", ip: IP_B });
  });

  it("登录成功记录 IP；已登录换到新 IP 记一次，切回用过的 IP 不重复记", async () => {
    const m = new Client();
    expect((await m.post("/api/v1/auth/sessions", { login_name: "ipuser", password: PASSWORD }, at(IP_B))).status).toBe(201);
    expect((await m.req("GET", "/api/v1/me", undefined, at(IP_B))).status).toBe(200);
    expect((await m.req("GET", "/api/v1/me", undefined, at(IP_C))).status).toBe(200);
    expect((await m.req("GET", "/api/v1/me", undefined, at(IP_B))).status).toBe(200);
    expect((await m.req("GET", "/api/v1/me", undefined, at(IP_C))).status).toBe(200);
    const list = (await events(userId)).results.map((e) => `${e.event}@${e.ip}`);
    expect(list).toEqual([`register@${IP_A}`, `login_failed@${IP_B}`, `login_success@${IP_B}`, `ip_change@${IP_C}`]);
    const ips = await db().prepare(`SELECT ip FROM user_ips WHERE user_id = ?1 ORDER BY ip`).bind(userId).all<{ ip: string }>();
    expect(ips.results.map((r) => r.ip).sort()).toEqual([IP_C, IP_B, IP_A].sort());
  });

  it("后台：会员详情显示 IP 与登录记录；可按 IP 反查账号；登录记录页可筛选", async () => {
    const d = await owner.get(`/api/v1/admin/users/${userId}`);
    expect(d.status).toBe(200);
    expect(d.json.data.ip_records.ips.map((r: { ip: string }) => r.ip)).toContain(IP_C);
    expect(d.json.data.ip_records.login_events.length).toBe(4);
    expect(d.json.data.ip_records.sessions.map((s: { last_ip: string }) => s.last_ip)).toContain(IP_C);

    const byIp = await owner.get(`/api/v1/admin/users?q=${encodeURIComponent("198.51.100.")}`);
    expect(byIp.json.data.items.map((u: { login_name: string }) => u.login_name)).toEqual(["ipuser"]);
    expect(byIp.json.data.items[0].last_ip).toBeTruthy();

    const le = await owner.get(`/api/v1/admin/login-events?ip=${IP_B}`);
    expect(le.status).toBe(200);
    expect(le.json.data.items.every((e: { ip: string }) => e.ip === IP_B)).toBe(true);
    expect(le.json.data.ip_accounts.map((a: { login_name: string }) => a.login_name)).toEqual(["ipuser"]);
    const failed = await owner.get(`/api/v1/admin/login-events?event=login_failed`);
    expect(failed.json.data.top_failed_ips_24h[0]).toMatchObject({ ip: IP_B, failures: 2, targets: 2 });
  });

  it("普通会员看不到登录记录", async () => {
    const m = new Client();
    await m.post("/api/v1/auth/sessions", { login_name: "ipuser", password: PASSWORD }, at(IP_A));
    expect((await m.get("/api/v1/admin/login-events")).status).toBe(403);
  });
});
