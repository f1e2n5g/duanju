import { describe, expect, it } from "vitest";
import { reorderMasterForStartup } from "../../src/worker/media/hls";

const master = (vs: Array<[number, string]>) =>
  ["#EXTM3U", "#EXT-X-VERSION:3", "#EXT-X-INDEPENDENT-SEGMENTS", ...vs.flatMap(([bw, p]) => [`#EXT-X-STREAM-INF:BANDWIDTH=${bw},RESOLUTION=1x1,CODECS="avc1.4d401f"`, p])].join("\n") + "\n";
const order = (t: string) => t.split("\n").filter((l) => l.endsWith(".m3u8"));

describe("主清单起播档位", () => {
  it("带宽 ≤1.6Mbps 的最高档排第一，其余从高到低", () => {
    const out = reorderMasterForStartup(master([[5478000, "1080p/index.m3u8"], [3124000, "720p/index.m3u8"], [1412000, "480p/index.m3u8"], [770000, "360p/index.m3u8"]]));
    expect(order(out)).toEqual(["480p/index.m3u8", "1080p/index.m3u8", "720p/index.m3u8", "360p/index.m3u8"]);
    expect(out.startsWith("#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-INDEPENDENT-SEGMENTS\n#EXT-X-STREAM-INF:BANDWIDTH=1412000")).toBe(true);
  });
  it("没有低于阈值的档位时用最低档起播；单档或结构异常时原样返回", () => {
    expect(order(reorderMasterForStartup(master([[5478000, "1080p/index.m3u8"], [3124000, "720p/index.m3u8"]])))[0]).toBe("720p/index.m3u8");
    const one = master([[1412000, "480p/index.m3u8"]]);
    expect(reorderMasterForStartup(one)).toBe(one);
    const odd = master([[3124000, "720p/index.m3u8"], [1412000, "480p/index.m3u8"]]) + "#EXT-X-MEDIA:TYPE=AUDIO\n";
    expect(reorderMasterForStartup(odd)).toBe(odd);
  });
});

import { ipPrefix } from "../../src/worker/lib/rate-limit";
describe("限流 IP 前缀", () => {
  it("IPv4 /24，IPv6 /64（含 :: 缩写）", () => {
    expect(ipPrefix("171.222.185.33")).toBe("171.222.185.0/24");
    expect(ipPrefix("2408:844d:ab0c:1234:5678::1")).toBe("2408:844d:ab0c:1234::/64");
    expect(ipPrefix("2408:844d:ab0c::1")).toBe("2408:844d:ab0c:0::/64");
    expect(ipPrefix("2408:844d:ab0c:1:2:3:4:5")).toBe("2408:844d:ab0c:1::/64");
    expect(ipPrefix(undefined)).toBe("unknown");
  });
});
