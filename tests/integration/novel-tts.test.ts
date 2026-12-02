import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { Client, PASSWORD, db, makeOwner, startClock } from "./helpers";
import { mp3DurationMs, stripMp3, ttsChunks, ttsTimeline } from "../../src/worker/routes/novel-audio";

// 小说 AI 朗读（阿里云 CosyVoice，测试用 fetch 替身）
let owner: Client;
let alice: Client;
let novelId: string;

/** 假 MP3：ID3v2 标签 + Info 信息帧 + n 个音频帧（MPEG-2 Layer III、24 kHz、128 kbps、每帧 384 字节） */
function fakeMp3(n: number, fill: number): Uint8Array {
  const id3 = new Uint8Array([0x49, 0x44, 0x33, 3, 0, 0, 0, 0, 0, 6, 1, 2, 3, 4, 5, 6]);
  const frame = (tag: boolean, v: number) => {
    const f = new Uint8Array(384).fill(v);
    f.set([0xff, 0xf3, 0xc4, 0x64], 0);
    if (tag) f.set([0x49, 0x6e, 0x66, 0x6f], 36); // "Info"
    return f;
  };
  const frames = [frame(true, 0), ...Array.from({ length: n }, () => frame(false, fill))];
  const out = new Uint8Array(id3.length + frames.length * 384);
  out.set(id3, 0);
  frames.forEach((f, i) => out.set(f, id3.length + i * 384));
  return out;
}

let calls: string[] = [];
function mockDashScope(opts: { fail?: boolean } = {}) {
  calls = [];
  return vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url === "https://dashscope.aliyuncs.com/api/v1/services/audio/tts/SpeechSynthesizer") {
      const body = JSON.parse(String(init?.body));
      expect(body).toMatchObject({ model: "cosyvoice-v3-flash", input: { voice: "longxiu_v3", format: "mp3" } });
      expect(new Headers(init?.headers).get("Authorization")).toBe("Bearer test-dashscope-key");
      calls.push(body.input.text);
      if (opts.fail) return new Response(JSON.stringify({ code: "Throttling", message: "Too many requests." }), { status: 429 });
      return Response.json({ output: { finish_reason: "stop", audio: { url: `https://oss.test/a${calls.length}.mp3`, data: "" } }, usage: { characters: body.input.text.length * 2 } });
    }
    if (url.startsWith("https://oss.test/")) return new Response(fakeMp3(2, 7));
    throw new Error(`unexpected fetch ${url}`);
  });
}

async function member(login: string) {
  const inv = await owner.post("/api/v1/admin/account-invitations", {}, { "Idempotency-Key": `tts-${login}-0001` });
  const c = new Client();
  const r = await c.post("/api/v1/auth/invitations/accept", { token: new URL(inv.json.data.invite_url).hash.replace("#token=", ""), login_name: login, password: PASSWORD, display_name: login });
  expect(r.status).toBe(201);
  return c;
}

beforeAll(async () => {
  startClock();
  owner = await makeOwner("owner_tts");
  alice = await member("alice_tts");
  const created = await owner.post("/api/v1/admin/novels", { title: "朗读测试", author_pen_name: "官方", category: "official_lore", synopsis: "测试用", tags: [], submit: true });
  expect(created.status).toBe(201);
  novelId = created.json.data.id;
  const batch = await owner.post(`/api/v1/admin/novels/${novelId}/chapters/batch`, {
    chapters: [
      { title: "第一章", body_text: "雪被踩实的嘎吱声断了，只剩下风。".repeat(90), author_note: "" },
      { title: "第二章", body_text: "短短一句。", author_note: "" },
    ],
    submit: true,
  });
  expect(batch.status).toBe(201);
});

afterEach(() => vi.restoreAllMocks());

describe("切段与 MP3 拼接", () => {
  it("按句切段，每段不超过 600 字，内容不丢", () => {
    const t = "雪被踩实的嘎吱声断了，只剩下风。".repeat(90);
    const parts = ttsChunks(t);
    expect(parts.length).toBe(3);
    expect(parts.every((p) => p.length <= 600)).toBe(true);
    expect(parts.join("")).toBe(t);
  });
  it("去掉 ID3 标签与 Info 信息帧，只留音频帧", () => {
    const s = stripMp3(fakeMp3(3, 9));
    expect(s.length).toBe(3 * 384);
    expect([s[0], s[1], s[4]]).toEqual([0xff, 0xf3, 9]);
  });
  it("逐帧算时长：MPEG-2 24 kHz 每帧 24 毫秒", () => {
    expect(mp3DurationMs(stripMp3(fakeMp3(5, 1)))).toBe(120);
  });
  it("文字同步时间轴：段落序号、段内字位置与阅读页一致，时间递增", () => {
    const body = "　　第一段第一句。第一段第二句！\n\n  第二段，只有一句。\n第三段";
    const tl = ttsTimeline(body, null, 10_000);
    const paras = body.split(/\n+/).map((s) => s.trim()).filter(Boolean);
    expect(tl.map(([, p, s, e]) => paras[p]!.slice(s, e))).toEqual(["第一段第一句。", "第一段第二句！", "第二段，只有一句。", "第三段"]);
    expect(tl[0]![0]).toBe(0);
    expect(tl.every((x, i) => i === 0 || x[0] > tl[i - 1]![0])).toBe(true);
    expect(tl.at(-1)![0]).toBeLessThan(10_000);
    // 按段实际时长：第二段从第一段时长处开始
    const long = "甲".repeat(400) + "。\n" + "乙".repeat(400) + "。";
    const t2 = ttsTimeline(long, [3000, 5000], 8000);
    expect(t2).toEqual([[0, 0, 0, 401], [3000, 1, 0, 401]]);
  });
});

describe("小说 AI 朗读", () => {
  const base = () => `/api/v1/novels/${novelId}/chapters/1/audio`;

  it("还没生成：会员看到「未生成」且不能触发；工作人员可以", async () => {
    const a = await alice.get(base());
    expect(a.status).toBe(200);
    expect(a.json.data).toMatchObject({ enabled: true, status: "none", can_generate: false, url: null });
    expect((await alice.post(`${base()}/step`, {})).status).toBe(403);
    expect((await owner.get(base())).json.data.can_generate).toBe(true);
  });

  it("工作人员分步生成：每步最多 3 段，完成后拼成整章，会员可播放（支持断点续传）", async () => {
    mockDashScope();
    const r = await owner.post(`${base()}/step`, {});
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    expect(r.json.data).toMatchObject({ status: "ready", progress: { done: 3, total: 3 } });
    expect(calls.length).toBe(3);
    const usage = await db().prepare(`SELECT COUNT(*) AS n, SUM(billed_chars) AS c FROM tts_usage`).first<{ n: number; c: number }>();
    expect(usage).toEqual({ n: 3, c: "雪被踩实的嘎吱声断了，只剩下风。".length * 90 * 2 });
    // 已生成：不再调用接口
    await owner.post(`${base()}/step`, {});
    expect(calls.length).toBe(3);

    const info = (await alice.get(base())).json.data;
    expect(info).toMatchObject({ status: "ready", voice: "longxiu_v3" });
    expect(info.url).toMatch(/^\/api\/v1\/novels\/.+\/chapters\/1\/audio\.mp3\?v=/);
    expect(info.timeline_precise).toBe(true);
    expect(info.timeline.length).toBe(90);
    expect(info.duration_ms).toBe(3 * 2 * 24);
    // 防下载：没有签名、签名不对、直接在地址栏打开都拒绝
    expect((await alice.req("HEAD", info.url.replace(/&t=.*$/, ""))).status).toBe(404);
    expect((await alice.req("HEAD", info.url.replace(/.$/, (ch: string) => (ch === "A" ? "B" : "A")))).status).toBe(404);
    expect((await alice.req("GET", info.url, undefined, { "Sec-Fetch-Mode": "navigate", "Sec-Fetch-Dest": "document" })).status).toBe(403);
    expect((await alice.req("GET", info.url, undefined, { "User-Agent": "yt-dlp/2026.01" })).status).toBe(403);
    const audio = await alice.req("HEAD", info.url);
    expect(audio.status).toBe(200);
    expect(audio.headers.get("Content-Type")).toBe("audio/mpeg");
    expect(audio.headers.get("Content-Length")).toBe(String(3 * 2 * 384));
    const range = await alice.req("GET", info.url, undefined, { Range: "bytes=0-99" });
    expect(range.status).toBe(206);
    expect(range.headers.get("Content-Range")).toBe(`bytes 0-99/${3 * 2 * 384}`);
    const obj = await db().prepare(`SELECT storage_key, size_bytes FROM novel_chapter_audio WHERE status = 'ready'`).first<{ storage_key: string; size_bytes: number }>();
    expect(obj!.size_bytes).toBe(3 * 2 * 384);
  });

  it("正文改了要重新生成；接口失败时提示稍后再试且不记账；超过每日额度时停止", async () => {
    const ch = await db().prepare(`SELECT id FROM novel_chapters WHERE novel_id = ?1 AND chapter_no = 2`).bind(novelId).first<{ id: string }>();
    const b2 = `/api/v1/novels/${novelId}/chapters/2/audio`;
    mockDashScope({ fail: true });
    const f = await owner.post(`${b2}/step`, {});
    expect(f.status).toBe(503);
    expect((await db().prepare(`SELECT COUNT(*) AS n FROM tts_usage WHERE chapter_id = ?1`).bind(ch!.id).first<{ n: number }>())!.n).toBe(0);
    vi.restoreAllMocks();

    await db().prepare(`UPDATE site_settings SET value_json = '10' WHERE key = 'tts.daily_char_budget'`).run();
    mockDashScope();
    const over = await owner.post(`${b2}/step`, {});
    expect(over.status).toBe(429);
    expect(calls.length).toBe(0);
    await db().prepare(`UPDATE site_settings SET value_json = '300000' WHERE key = 'tts.daily_char_budget'`).run();
    expect((await owner.post(`${b2}/step`, {})).json.data.status).toBe("ready");

    // 改正文 → 旧朗读不再提供
    await db().prepare(`UPDATE novel_chapters SET body_text = '改过的正文。' WHERE id = ?1`).bind(ch!.id).run();
    expect((await alice.get(b2)).json.data.status).toBe("none");
  });

  it("只有站长能生成朗读；关闭朗读后不显示", async () => {
    await db().prepare(`UPDATE site_settings SET value_json = 'true' WHERE key = 'tts.reader_generate'`).run();
    mockDashScope();
    const b2 = `/api/v1/novels/${novelId}/chapters/2/audio`;
    expect((await alice.get(b2)).json.data.can_generate).toBe(false);
    expect((await alice.post(`${b2}/step`, {})).status).toBe(403);
    await db().prepare(`UPDATE site_settings SET value_json = 'false' WHERE key = 'tts.enabled'`).run();
    expect((await alice.get(b2)).json.data).toMatchObject({ enabled: false, url: null });
    await db().prepare(`UPDATE site_settings SET value_json = 'true' WHERE key = 'tts.enabled'`).run();
  });
});
