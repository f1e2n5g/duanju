import { beforeAll, describe, expect, it } from "vitest";
import { Client, ORIGIN, PASSWORD, advance, createBootstrapToken, db, inviteStaff, makeOwner, membershipOf, startClock } from "./helpers";

let owner: Client;
let seriesA: string;
let seriesB: string;

beforeAll(async () => {
  startClock();
  owner = await makeOwner("owner1");
  const a = await owner.post("/api/v1/admin/series", { slug: "wkkw", title: "武凯凯武" });
  const b = await owner.post("/api/v1/admin/series", { slug: "other", title: "演示作品二" });
  expect(a.status).toBe(201);
  seriesA = a.json.data.id;
  seriesB = b.json.data.id;
});

describe("ID01 站主初始化与邀请", () => {
  it("已有站主后，新的初始化令牌被拒绝", async () => {
    const token = await createBootstrapToken();
    const c = new Client();
    const r = await c.post("/api/v1/auth/owner-bootstrap/accept", { token, login_name: "owner-dup", password: PASSWORD, display_name: "x" });
    expect(r.status).toBe(409);
    expect(r.json.error.code).toBe("OWNER_ALREADY_EXISTS");
    // 整个批次回滚：账号没有被创建
    const u = await db().prepare(`SELECT 1 FROM users WHERE login_name = 'owner-dup'`).first();
    expect(u).toBeNull();
  });

  it("过期的初始化令牌无效", async () => {
    const token = await createBootstrapToken(-1000);
    const r = await new Client().post("/api/v1/auth/owner-bootstrap/accept", { token, login_name: "owner-exp", password: PASSWORD, display_name: "x" });
    expect(r.json.error.code).toBe("INVITATION_INVALID");
  });

  it("邀请令牌只能使用一次", async () => {
    const inv = await owner.post("/api/v1/admin/account-invitations", {}, { "Idempotency-Key": "acct-inv-0001" });
    expect(inv.status).toBe(201);
    const token = new URL(inv.json.data.invite_url).hash.replace("#token=", "");
    const a1 = await new Client().post("/api/v1/auth/invitations/accept", { token, login_name: "viewer1", password: PASSWORD, display_name: "观众一" });
    expect(a1.status).toBe(201);
    const a2 = await new Client().post("/api/v1/auth/invitations/accept", { token, login_name: "viewer2", password: PASSWORD, display_name: "观众二" });
    expect(a2.json.error.code).toBe("INVITATION_INVALID");
  });

  it("幂等：同 key 同正文重放原结果，同 key 不同正文冲突", async () => {
    const r1 = await owner.post("/api/v1/admin/account-invitations", { note: "幂等测试" }, { "Idempotency-Key": "idem-test-0001" });
    const r2 = await owner.post("/api/v1/admin/account-invitations", { note: "幂等测试" }, { "Idempotency-Key": "idem-test-0001" });
    expect(r1.status).toBe(201);
    expect(r2.json.data.invitation_id).toBe(r1.json.data.invitation_id);
    expect(r2.json.meta.idempotent_replay).toBe(true);
    const r3 = await owner.post("/api/v1/admin/account-invitations", { note: "另一份正文" }, { "Idempotency-Key": "idem-test-0001" });
    expect(r3.json.error.code).toBe("IDEMPOTENCY_CONFLICT");
    const n = await db().prepare(`SELECT COUNT(*) AS n FROM account_invitations WHERE note = '幂等测试'`).first<{ n: number }>();
    expect(n!.n).toBe(1);
  });

  it("普通观众无后台权限", async () => {
    const v = new Client();
    await v.login("viewer1", PASSWORD);
    const d = await v.get("/api/v1/admin/dashboard");
    expect(d.status).toBe(403);
    const me = await v.get("/api/v1/me");
    expect(me.json.data.staff).toBeNull();
  });

  it("错误密码与不存在账号返回同一错误", async () => {
    const a = await new Client().post("/api/v1/auth/sessions", { login_name: "owner1", password: "wrong-password!" });
    const b = await new Client().post("/api/v1/auth/sessions", { login_name: "nobody-here", password: "wrong-password!" });
    expect(a.status).toBe(401);
    expect(b.status).toBe(401);
    expect(a.json.error.code).toBe(b.json.error.code);
  });
});

async function setMfaRequired(value: boolean) {
  const list = await owner.get("/api/v1/admin/settings");
  const s = list.json.data.find((x: { key: string }) => x.key === "security.admin_mfa_required");
  expect(s).toBeTruthy();
  await owner.reauth(PASSWORD);
  return owner.patch("/api/v1/admin/settings/security.admin_mfa_required", { value, expected_version: s.version, reason: "测试二次验证开关" });
}

describe("后台二次验证开关（默认关闭）", () => {
  it("默认关闭：已绑定验证器的站主只用密码即可登录后台、重新验证不需验证码", async () => {
    const c = new Client();
    const s = await c.post("/api/v1/auth/sessions", { login_name: "owner1", password: PASSWORD });
    expect(s.json.data.next_step).toBe("done");
    expect((await c.get("/api/v1/admin/dashboard")).status).toBe(200);
    const me = (await c.get("/api/v1/me")).json.data;
    expect(me.staff.mfa_required).toBe(false);
    expect(me.staff.mfa_enforced).toBe(false);
    expect((await c.post("/api/v1/auth/reauth", { password: PASSWORD })).status).toBe(200);
  });

  it("站主自己未绑定验证器时不能开启", async () => {
    await db().prepare(`UPDATE mfa_credentials SET status = 'revoked' WHERE user_id = (SELECT id FROM users WHERE login_name = 'owner1') AND status = 'confirmed'`).run();
    try {
      const r = await setMfaRequired(true);
      expect(r.status).toBe(409);
      expect(r.json.error.details.reason).toBe("mfa_not_enrolled");
    } finally {
      await db().prepare(`UPDATE mfa_credentials SET status = 'confirmed' WHERE user_id = (SELECT id FROM users WHERE login_name = 'owner1') AND status = 'revoked' AND confirmed_at IS NOT NULL`).run();
    }
  });
});

describe("登录与密码（开启后：站主 / 超管强制二次验证，D-026）", () => {
  beforeAll(async () => {
    const r = await setMfaRequired(true);
    expect(r.status).toBe(200);
  });

  it("站主只输密码进不了后台，输入验证码后才可以", async () => {
    const c = new Client();
    c.totpSecret = owner.totpSecret;
    const s = await c.post("/api/v1/auth/sessions", { login_name: "owner1", password: PASSWORD });
    expect(s.json.data.next_step).toBe("mfa_verify");
    const blocked = await c.get("/api/v1/admin/dashboard");
    expect(blocked.status).toBe(401);
    expect(blocked.json.error.code).toBe("MFA_REQUIRED");
    // 绕过 requireStaff 直接走权限判断的接口同样无权
    expect((await c.get("/api/v1/me")).json.data.staff.permissions).toEqual({});
    const bad = await c.post("/api/v1/auth/mfa/verify", { challenge_id: s.json.data.challenge_id, code: "000000" });
    expect(bad.status).toBe(401);
    const v = await c.post("/api/v1/auth/mfa/verify", { challenge_id: s.json.data.challenge_id, code: c.code() });
    expect(v.status).toBe(200);
    expect((await c.get("/api/v1/admin/dashboard")).status).toBe(200);
  });

  it("尚未绑定验证器的超管被要求先绑定", async () => {
    expect((await owner.reauth(PASSWORD)).status).toBe(200);
    const inv = await owner.post("/api/v1/admin/staff/invitations", { role: { role_key: "superadmin", scope_mode: "all", series_ids: [] } }, { "Idempotency-Key": `sa-nomfa-${Date.now()}` });
    expect(inv.status).toBe(201);
    const token = new URL(inv.json.data.invite_url).hash.replace("#token=", "");
    const c = new Client();
    expect((await c.post("/api/v1/auth/invitations/accept", { token, login_name: "sa-nomfa", password: PASSWORD, display_name: "超管" })).status).toBe(201);
    const r = await c.get("/api/v1/admin/dashboard");
    expect(r.status).toBe(401);
    expect(r.json.error.details.reason).toBe("enrollment_required");
    expect((await c.get("/api/v1/me")).json.data.staff.mfa_required).toBe(true);
    await c.enrollMfa(PASSWORD);
    expect((await c.get("/api/v1/admin/dashboard")).status).toBe(200);
    // 重新验证需要验证码
    const noCode = await c.post("/api/v1/auth/reauth", { password: PASSWORD });
    expect(noCode.json.error.code).toBe("MFA_REQUIRED");
    expect((await c.reauth(PASSWORD)).status).toBe(200);
  });

  it("其他角色（如审核员）仍只需密码", async () => {
    await owner.reauth(PASSWORD);
    await inviteStaff(owner, { role_key: "reviewer", scope_mode: "all" }, "rev-pw-only");
    const c = new Client();
    const s = await c.post("/api/v1/auth/sessions", { login_name: "rev-pw-only", password: PASSWORD });
    expect(s.json.data.next_step).toBe("done");
    expect((await c.get("/api/v1/me")).json.data.staff.admin_ready).toBe(true);
  });

  it("密码至少 8 位且须同时包含英文与数字", async () => {
    const inv = await owner.post("/api/v1/admin/account-invitations", {}, { "Idempotency-Key": "pw-rule-0001" });
    const token = new URL(inv.json.data.invite_url).hash.replace("#token=", "");
    for (const bad of ["abc12", "abcdefgh", "12345678"]) {
      const r = await new Client().post("/api/v1/auth/invitations/accept", { token, login_name: "pwtest", password: bad, display_name: "x" });
      expect(r.status).toBe(422);
    }
    const ok = await new Client().post("/api/v1/auth/invitations/accept", { token, login_name: "pwtest", password: "abcd1234", display_name: "x" });
    expect(ok.status).toBe(201);
  });
});
describe("A01 小编改 API 参数仍不能越权", () => {
  let editor: Client;
  beforeAll(async () => {
    editor = await inviteStaff(owner, { role_key: "content_editor", scope_mode: "series", series_ids: [seriesA] }, "editor1");
  });

  it("小编只能看到指派剧集", async () => {
    const r = await editor.get("/api/v1/admin/series");
    expect(r.status).toBe(200);
    expect(r.json.data.map((s: { id: string }) => s.id)).toEqual([seriesA]);
  });

  it("小编不能邀请、不能改角色、不能自升权、不能看工作人员列表", async () => {
    expect((await editor.post("/api/v1/admin/staff/invitations", { role: { role_key: "owner", scope_mode: "all", series_ids: [] } }, { "Idempotency-Key": "editor-try-1" })).status).toBe(403);
    expect((await editor.get("/api/v1/admin/staff")).status).toBe(403);
    const m = await membershipOf("editor1");
    await editor.reauth(PASSWORD);
    const r = await editor.patch(`/api/v1/admin/staff/${m!.id}/roles`, {
      roles: [{ role_key: "owner", scope_mode: "all", series_ids: [] }],
      expected_version: m!.version,
      reason: "试图自升权",
    });
    expect(r.status).toBe(403);
  });

  it("小编不能新建作品", async () => {
    expect((await editor.post("/api/v1/admin/series", { slug: "hack", title: "x" })).status).toBe(403);
  });

  it("请求正文多余字段被拒绝", async () => {
    const r = await new Client().post("/api/v1/auth/sessions", { login_name: "editor1", password: PASSWORD, role: "owner" });
    expect(r.status).toBe(422);
  });

  it("A03 撤权后旧会话下一次请求即失效", async () => {
    expect((await editor.get("/api/v1/admin/series")).status).toBe(200);
    const m = await membershipOf("editor1");
    await owner.reauth(PASSWORD);
    const r = await owner.patch(`/api/v1/admin/staff/${m!.id}/roles`, { roles: [], expected_version: m!.version, reason: "撤销小编" });
    expect(r.status).toBe(200);
    const after = await editor.get("/api/v1/admin/series");
    expect(after.status).toBe(401);
    // 审计记录可追溯
    const audit = await owner.get("/api/v1/admin/audit-events?action=staff.roles_change");
    const okEvent = audit.json.data.find((e: { result: string; reason: string }) => e.result === "success" && e.reason === "撤销小编");
    expect(okEvent.actor_login).toBe("owner1");
  });

  it("版本冲突整批回滚", async () => {
    const m = await membershipOf("editor1");
    await owner.reauth(PASSWORD);
    const r = await owner.patch(`/api/v1/admin/staff/${m!.id}/roles`, {
      roles: [{ role_key: "reviewer", scope_mode: "series", series_ids: [seriesB] }],
      expected_version: m!.version - 1,
      reason: "旧版本",
    });
    expect(r.json.error.code).toBe("VERSION_CONFLICT");
    const roles = await db().prepare(`SELECT COUNT(*) AS n FROM role_assignments WHERE membership_id = ?1 AND revoked_at IS NULL`).bind(m!.id).first<{ n: number }>();
    expect(roles!.n).toBe(0);
  });
});

describe("超管边界与 ID03", () => {
  let superadmin: Client;
  beforeAll(async () => {
    await owner.reauth(PASSWORD);
    superadmin = await inviteStaff(owner, { role_key: "superadmin", scope_mode: "all" }, "super1");
  });

  it("超管不能邀请站主或超管，也不能修改站主", async () => {
    await superadmin.reauth(PASSWORD);
    expect((await superadmin.post("/api/v1/admin/staff/invitations", { role: { role_key: "owner", scope_mode: "all", series_ids: [] } }, { "Idempotency-Key": "super-owner-1" })).status).toBe(403);
    expect((await superadmin.post("/api/v1/admin/staff/invitations", { role: { role_key: "superadmin", scope_mode: "all", series_ids: [] } }, { "Idempotency-Key": "super-super-1" })).status).toBe(403);
    const om = await membershipOf("owner1");
    const r = await superadmin.patch(`/api/v1/admin/staff/${om!.id}/roles`, { roles: [], expected_version: om!.version, reason: "越权" });
    expect(r.status).toBe(403);
  });

  it("超管可以邀请审核员（按剧集）", async () => {
    const r = await superadmin.post("/api/v1/admin/staff/invitations", { role: { role_key: "reviewer", scope_mode: "series", series_ids: [seriesA] } }, { "Idempotency-Key": "super-rev-1" });
    expect(r.status).toBe(201);
  });

  it("敏感操作需要近期重新验证", async () => {
    advance(6 * 60_000);
    await superadmin.get("/api/v1/me"); // 保持活跃
    const em = await membershipOf("editor1");
    const r = await superadmin.patch(`/api/v1/admin/staff/${em!.id}/roles`, { roles: [{ role_key: "support", scope_mode: "all", series_ids: [] }], expected_version: em!.version, reason: "改为客服" });
    expect(r.json.error.code).toBe("REAUTH_REQUIRED");
  });
});

describe("A02 最后站主保护", () => {
  it("唯一站主不能自我降权", async () => {
    await owner.reauth(PASSWORD);
    const om = await membershipOf("owner1");
    const r = await owner.patch(`/api/v1/admin/staff/${om!.id}/roles`, { roles: [], expected_version: om!.version, reason: "测试" });
    expect(r.json.error.code).toBe("LAST_OWNER_PROTECTED");
    const still = await db().prepare(`SELECT COUNT(*) AS n FROM effective_owners`).first<{ n: number }>();
    expect(still!.n).toBe(1);
  });

  it("未接受的站主邀请不计入人数", async () => {
    await owner.reauth(PASSWORD);
    await owner.post("/api/v1/admin/staff/invitations", { role: { role_key: "owner", scope_mode: "all", series_ids: [] } }, { "Idempotency-Key": "owner-pending-1" });
    const om = await membershipOf("owner1");
    const r = await owner.patch(`/api/v1/admin/staff/${om!.id}/roles`, { roles: [], expected_version: om!.version, reason: "测试" });
    expect(r.json.error.code).toBe("LAST_OWNER_PROTECTED");
  });

  it("两位站主并发互相降权，始终保留一位有效站主", async () => {
    await owner.reauth(PASSWORD);
    const owner2 = await inviteStaff(owner, { role_key: "owner", scope_mode: "all" }, "owner2");
    expect((await db().prepare(`SELECT COUNT(*) AS n FROM effective_owners`).first<{ n: number }>())!.n).toBe(2);
    await owner.reauth(PASSWORD);
    await owner2.reauth(PASSWORD);
    const m1 = await membershipOf("owner1");
    const m2 = await membershipOf("owner2");
    const [r1, r2] = await Promise.all([
      owner.patch(`/api/v1/admin/staff/${m2!.id}/roles`, { roles: [], expected_version: m2!.version, reason: "并发" }),
      owner2.patch(`/api/v1/admin/staff/${m1!.id}/roles`, { roles: [], expected_version: m1!.version, reason: "并发" }),
    ]);
    const statuses = [r1.status, r2.status].sort();
    expect(statuses[0]).toBe(200);
    expect(statuses[1]).not.toBe(200);
    expect((await db().prepare(`SELECT COUNT(*) AS n FROM effective_owners`).first<{ n: number }>())!.n).toBe(1);
  });
});

describe("请求安全", () => {
  it("缺少同源 Origin 的写请求被拒绝", async () => {
    const r = await new Client().req("POST", "/api/v1/auth/sessions", { login_name: "owner1", password: PASSWORD }, { Origin: "https://evil.example" });
    expect(r.json.error.code).toBe("CSRF_REJECTED");
  });

  it("App 内置浏览器缺少 Origin / Sec-Fetch-Site 时，凭自定义头或本站 Referer 放行", async () => {
    const login = { login_name: "owner1", password: PASSWORD };
    const bad = (h: Record<string, string>) => new Client().req("POST", "/api/v1/auth/sessions", login, h).then((r) => r.json?.error?.code);
    // 没有任何来源证明、Origin 为 "null"、他站 Origin 即使带自定义头、他站 Referer：都拒绝
    expect(await bad({ Origin: "" })).toBe("CSRF_REJECTED");
    expect(await bad({ Origin: "null" })).toBe("CSRF_REJECTED");
    expect(await bad({ Origin: "https://evil.example", "X-WKKW-Request": "1" })).toBe("CSRF_REJECTED");
    expect(await bad({ Origin: "", Referer: "https://evil.example/x" })).toBe("CSRF_REJECTED");
    expect(await bad({ Origin: "", Referer: `${ORIGIN}.evil.example/` })).toBe("CSRF_REJECTED");
    // iOS 微信这类代发请求：没有 Origin，但带了自定义头或本站 Referer
    expect(await bad({ Origin: "", "X-WKKW-Request": "1" })).not.toBe("CSRF_REJECTED");
    expect(await bad({ Origin: "null", "X-WKKW-Request": "1" })).not.toBe("CSRF_REJECTED");
    expect(await bad({ Origin: "", Referer: `${ORIGIN}/rewards` })).not.toBe("CSRF_REJECTED");
    expect(await bad({ Origin: "", "Sec-Fetch-Site": "same-origin" })).not.toBe("CSRF_REJECTED");
  });

  it("审计记录只能追加", async () => {
    await expect(db().prepare(`UPDATE audit_events SET reason = 'x'`).run()).rejects.toThrow(/APPEND_ONLY/);
    await expect(db().prepare(`DELETE FROM audit_events`).run()).rejects.toThrow(/APPEND_ONLY/);
  });
});
