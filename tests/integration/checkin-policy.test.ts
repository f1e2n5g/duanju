import { beforeAll, describe, expect, it } from "vitest";
import { Client, PASSWORD, advance, db, makeOwner, startClock } from "./helpers";

// 后台签到规则：新增一版、最早明天生效、可取消未生效的、到期自动套用
let owner: Client;
let alice: Client;

beforeAll(async () => {
  startClock();
  owner = await makeOwner("owner_ckp");
  const inv = await owner.post("/api/v1/admin/account-invitations", {}, { "Idempotency-Key": "ckp-alice-0001" });
  alice = new Client();
  await alice.post("/api/v1/auth/invitations/accept", { token: new URL(inv.json.data.invite_url).hash.replace("#token=", ""), login_name: "alice_ckp", password: PASSWORD, display_name: "alice" });
});

describe("签到规则", () => {
  it("今天不能改；排定明天生效后可取消；到期后签到按新规则", async () => {
    const g = (await owner.get("/api/v1/admin/checkin-policy")).json.data;
    expect(g.current).toMatchObject({ version: 1, base_points: 5, streak_cycle_days: 7, streak_bonus: 10 });
    const today: string = g.today;
    const tomorrow = new Date(Date.parse(`${today}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);

    const bad = await owner.post("/api/v1/admin/checkin-policy", { base_points: 8, streak_cycle_days: 5, streak_bonus: 20, effective_date: today, reason: "测试" });
    expect(bad.status).toBe(422);
    expect((await alice.post("/api/v1/admin/checkin-policy", { base_points: 8, streak_cycle_days: 5, streak_bonus: 20, effective_date: tomorrow, reason: "x" })).status).toBe(403);

    const a = await owner.post("/api/v1/admin/checkin-policy", { base_points: 9, streak_cycle_days: 5, streak_bonus: 20, effective_date: tomorrow, reason: "先排一版" });
    expect(a.status).toBe(201);
    expect((await owner.get("/api/v1/admin/checkin-policy")).json.data.scheduled).toHaveLength(1);
    expect((await owner.post(`/api/v1/admin/checkin-policy/${a.json.data.version}/cancel`)).status).toBe(200);
    expect((await owner.post("/api/v1/admin/checkin-policy/1/cancel")).status).toBe(409); // 已生效的不能取消

    const b = await owner.post("/api/v1/admin/checkin-policy", { base_points: 8, streak_cycle_days: 5, streak_bonus: 20, effective_date: tomorrow, reason: "年底加码" });
    expect(b.status).toBe(201);
    const row = await db().prepare(`SELECT daily_cap FROM points_policies WHERE version = ?1`).bind(b.json.data.version).first<{ daily_cap: number }>();
    expect(row!.daily_cap).toBe(28);

    // 今天签到仍是旧规则；明天起新规则
    expect((await alice.post("/api/v1/check-ins", {})).json.data.original_reward.base_points).toBe(5);
    advance(24 * 3600_000);
    expect((await alice.post("/api/v1/check-ins", {})).json.data.original_reward.base_points).toBe(8);
    expect(await db().prepare(`SELECT COUNT(*) AS n FROM audit_events WHERE action = 'checkin_policy.created'`).first<{ n: number }>()).toEqual({ n: 2 });
  });
});
