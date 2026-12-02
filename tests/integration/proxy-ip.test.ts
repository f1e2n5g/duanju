import { describe, expect, it } from "vitest";
import { clientInfo, clientIp, viaTrustedProxy } from "../../src/worker/lib/client-info";

// 香港转发入口：只有带正确共享密钥的请求，才采用转发服务器写入的观众 IP
const SECRET = "s".repeat(40);
function ctx(headers: Record<string, string>, secret: string | undefined = SECRET) {
  const h = new Headers(headers);
  const raw = new Request("https://wkkw.example/", { headers: h });
  Object.defineProperty(raw, "cf", { value: { country: "HK", city: "Hong Kong", asn: 132203, asOrganization: "Tencent" } });
  return { req: { header: (n: string) => h.get(n) ?? undefined, raw }, env: { PROXY_SHARED_SECRET: secret } };
}

describe("经香港转发的观众 IP", () => {
  it("密钥正确：取 X-WKKW-Client-IP，地区留空并标为转发", () => {
    const c = ctx({ "CF-Connecting-IP": "43.161.222.190", "X-WKKW-Proxy-Auth": SECRET, "X-WKKW-Client-IP": "223.104.1.2" });
    expect(viaTrustedProxy(c)).toBe(true);
    expect(clientIp(c)).toBe("223.104.1.2");
    expect(clientInfo(c)).toMatchObject({ ip: "223.104.1.2", country: null, city: null, asn: null, asOrg: "经香港入口转发" });
  });

  it("密钥错误、缺少或未配置：忽略转发头，仍用 CF-Connecting-IP", () => {
    for (const c of [
      ctx({ "CF-Connecting-IP": "1.2.3.4", "X-WKKW-Proxy-Auth": "x".repeat(40), "X-WKKW-Client-IP": "9.9.9.9" }),
      ctx({ "CF-Connecting-IP": "1.2.3.4", "X-WKKW-Client-IP": "9.9.9.9" }),
      ctx({ "CF-Connecting-IP": "1.2.3.4", "X-WKKW-Proxy-Auth": SECRET, "X-WKKW-Client-IP": "9.9.9.9" }, ""),
      ctx({ "CF-Connecting-IP": "1.2.3.4", "X-WKKW-Proxy-Auth": "short", "X-WKKW-Client-IP": "9.9.9.9" }, "short"),
    ]) {
      expect(viaTrustedProxy(c)).toBe(false);
      expect(clientIp(c)).toBe("1.2.3.4");
      expect(clientInfo(c).country).toBe("HK");
    }
  });

  it("转发头里的 IP 格式不对时退回 CF-Connecting-IP", () => {
    const c = ctx({ "CF-Connecting-IP": "43.161.222.190", "X-WKKW-Proxy-Auth": SECRET, "X-WKKW-Client-IP": "1.2.3.4, 5.6.7.8" });
    expect(clientIp(c)).toBe("43.161.222.190");
    const v6 = ctx({ "CF-Connecting-IP": "43.161.222.190", "X-WKKW-Proxy-Auth": SECRET, "X-WKKW-Client-IP": "2409:8a00::1" });
    expect(clientIp(v6)).toBe("2409:8a00::1");
  });
});
