import { beforeAll, describe, expect, it } from "vitest";
import { Client, PASSWORD, advance, db, startClock } from "./helpers";

// 同一 IP 重复注册检测：24 小时 1 个、30 天 2 个；该 IP 平时有别的账号在登录时 30 天只能再注册 1 个；白名单不限
const reg = (ip: string, login: string) =>
  new Client().req("POST", "/api/v1/auth/registrations", { login_name: login, display_name: login, password: PASSWORD }, { "CF-Connecting-IP": ip });
const check = (ip: string) => new Client().req("GET", "/api/v1/auth/registration-ip-check", undefined, { "CF-Connecting-IP": ip });
const DAY = 86_400_000;

beforeAll(async () => {
  startClock();
  await db().prepare(`UPDATE site_settings SET value_json = '"open"' WHERE key = 'site.registration_mode'`).run();
});

describe("同一 IP 重复注册", () => {
  it("没有老账号的 IP：24 小时内第 2 个被拒；隔天可再注册 1 个；30 天内第 3 个被拒", async () => {
    const ip = "203.0.113.10";
    expect((await check(ip)).json.data).toMatchObject({ allowed: true, ip_masked: "203.0.113.*" });
    expect((await reg(ip, "ipfresh1")).status).toBe(201);
    const second = await reg(ip, "ipfresh2");
    expect(second.status).toBe(429);
    expect(second.json.error.details.reason).toBe("register_ip_limit");
    expect(second.json.error.message).toBe("当前注册次数过多，无法注册");
    expect((await check(ip)).json.data).toMatchObject({ allowed: false, message: "当前注册次数过多，无法注册" });
    advance(DAY + 1000);
    expect((await reg(ip, "ipfresh3")).status).toBe(201);
    advance(DAY + 1000);
    expect((await reg(ip, "ipfresh4")).status).toBe(429);
  });

  it("平时有老账号在登录的 IP：30 天内只能再注册 1 个", async () => {
    const ip = "198.51.100.20";
    // 一个在别处注册、最近常从这个 IP 登录的老账号
    expect((await reg("192.0.2.99", "ipolduser")).status).toBe(201);
    const old = (await db().prepare(`SELECT id FROM users WHERE login_name = 'ipolduser'`).first<{ id: string }>())!.id;
    await db().prepare(`INSERT INTO user_ips (user_id, ip, first_seen_at, last_seen_at, hits) VALUES (?1, ?2, ?3, ?3, 5)`).bind(old, ip, Date.now() - DAY).run();
    expect((await reg(ip, "ipalt1")).status).toBe(201);
    advance(2 * DAY);
    expect((await reg(ip, "ipalt2")).json.error.details.reason).toBe("register_ip_limit");
  });

  it("白名单 IP 不受限制", async () => {
    const ip = "198.51.100.77";
    await db().prepare(`INSERT INTO ip_allowlist (ip, note, created_at) VALUES (?1, '测试', ?2)`).bind(ip, Date.now()).run().catch(async () => {
      await db().prepare(`INSERT INTO ip_allowlist (ip, note) VALUES (?1, '测试')`).bind(ip).run();
    });
    for (let i = 1; i <= 3; i++) expect((await reg(ip, `ipallow${i}`)).status).toBe(201);
  });
});
