import { Hono, type Context } from "hono";
import type { Actor, AppBindings, Env } from "../env";
import { AppError, ok } from "../lib/http";
import { requireUser } from "../auth/session";
import { decide } from "../auth/authz";
import { auditStmt } from "../lib/audit";
import { businessDate, iso, nowMs } from "../lib/time";
import { newId } from "../lib/ids";
import { rateLimit } from "../lib/rate-limit";
import { hmacSha256, sha256Hex, timingSafeEqualStr } from "../lib/crypto";
import { loadSettings, viewerAccess, type SiteSettings } from "../services/settings";
import { serveR2Object } from "../media/range";
import { canReadAdminNovels, ensureNovelsEnabled, isSiteOwner, loadNovelRow, staffCanPreviewNovel } from "./novels";

/**
 * 小说 AI 朗读（站主 2026-11-27）：阿里云百炼 CosyVoice（cosyvoice-v3-flash，非流式 HTTP）。
 * - 同一章、同一音色、同一正文只合成一次，整章 MP3 存 R2，之后所有读者直接播放（不再计费）。
 * - 分段合成：正文按句切成约 600 字的段，每次「步进」最多并发 3 段（阿里云限 3 RPS），段结果先存 R2；
 *   全部完成后去掉各段 MP3 头再拼接为整章。步进由前端轮询驱动，读者离开后下一次请求接着做，不会重复计费。
 * - 谁能生成：能管理小说的工作人员；后台开「读者可自动生成」后，登录会员也可触发。每日预算按阿里云计费字符控制。
 */
export const novelAudioRoutes = new Hono<AppBindings>();

const MODEL = "cosyvoice-v3-flash";
const CHUNK_CHARS = 600;
const PARALLEL = 3;
const LEASE_MS = 90_000;

interface AudioRow {
  chapter_id: string; voice: string; text_hash: string; status: "generating" | "ready" | "failed";
  parts_total: number; parts_done: number; storage_key: string | null; size_bytes: number | null; duration_ms: number | null;
  billed_chars: number; error: string | null; lease_until: number; updated_at: number; parts_ms_json: string | null;
}

// ── 防下载：音频地址带 3 小时有效的签名，并拒绝跨站、直接打开与常见下载器 ──
const URL_TTL_MS = 3 * 3600_000;
const DOWNLOADER_UA = /AndroidDownloadManager|Dalvik\/|okhttp|aria2|curl\/|Wget|ffmpeg|Lavf\/|libmpv|VLC\/|yt-dlp|youtube-dl|python-requests|python-urllib|Go-http-client|Java\/|N_m3u8DL|\bIDM\b|\bADM\/|\b1DM\b|M3U8Downloader|you-get|lux\//i;
const signAudio = (env: Env, chapterId: string, voice: string, exp: number) => hmacSha256(`${env.PLAYBACK_SIGNING_KEY_CURRENT}|novel-audio-v1`, `${chapterId}|${voice}|${exp}`);
async function audioToken(env: Env, chapterId: string, voice: string) {
  // 按 30 分钟取整，同一时段内地址不变，浏览器缓存才有效
  const exp = Math.ceil((nowMs() + URL_TTL_MS) / 1_800_000) * 1_800_000;
  return `${exp}.${await signAudio(env, chapterId, voice, exp)}`;
}
async function checkAudioRequest(c: Context<AppBindings>, chapterId: string, voice: string) {
  const site = c.req.header("Sec-Fetch-Site");
  if (site && site !== "same-origin" && site !== "none") throw new AppError("PERMISSION_DENIED", { reason: "cross_site" });
  if (c.req.header("Sec-Fetch-Mode") === "navigate" || c.req.header("Sec-Fetch-Dest") === "document") throw new AppError("PERMISSION_DENIED", { reason: "direct_open", user_message: "音频只能在本站听书页收听" });
  if (DOWNLOADER_UA.test(c.req.header("User-Agent") ?? "")) throw new AppError("PERMISSION_DENIED", { reason: "downloader" });
  const [expS, sig] = (c.req.query("t") ?? "").split(".");
  const exp = Number(expS);
  if (!sig || !Number.isFinite(exp) || exp < nowMs() || !timingSafeEqualStr(sig, await signAudio(c.env, chapterId, voice, exp))) throw new AppError("RESOURCE_NOT_FOUND");
}

/** 按句末标点切段，每段不超过 max 字；同时返回每段由哪些句子组成（文字同步用） */
export function ttsChunkSentences(text: string, max = CHUNK_CHARS): { text: string; sentences: string[] }[] {
  const sentences = text.replace(/\r/g, "").split(/(?<=[。！？!?…”」』\n])/u).map((s) => s.trim()).filter(Boolean);
  const out: { text: string; sentences: string[] }[] = [];
  let cur = "";
  let list: string[] = [];
  for (const s of sentences) {
    if (cur && cur.length + s.length > max) { out.push({ text: cur, sentences: list }); cur = ""; list = []; }
    if (s.length > max) { for (let i = 0; i < s.length; i += max) out.push({ text: s.slice(i, i + max), sentences: [s.slice(i, i + max)] }); continue; }
    cur += /[。！？!?…”」』]$/.test(s) ? s : `${s}\n`;
    list.push(s);
  }
  if (cur.trim()) out.push({ text: cur, sentences: list });
  return out;
}

/** 按句末标点切段，每段不超过 max 字（与本地试转脚本一致） */
export function ttsChunks(text: string, max = CHUNK_CHARS): string[] {
  return ttsChunkSentences(text, max).map((c) => c.text);
}

/** 句子朗读时长的权重：字数 + 标点停顿 */
function speechWeight(s: string): number {
  let w = 0;
  for (const ch of s) {
    if (/[，、；：,;:]/.test(ch)) w += 1.6;
    else if (/[。！？!?…]/.test(ch)) w += 2.6;
    else if (/[“”「」『』（）()《》—\s]/.test(ch)) w += 0.2;
    else w += 1;
  }
  return Math.max(1, w);
}

/**
 * 文字同步时间轴：[开始毫秒, 段落序号, 句首字位置, 句末字位置]。
 * 段落与阅读页一致：正文按换行切开、去掉首尾空白、跳过空行。
 * partsMs 为每段实际时长；没有时（旧记录）把整章当一段按字数估算。
 */
export function ttsTimeline(body: string, partsMs: number[] | null, totalMs: number): [number, number, number, number][] {
  const text = body.replace(/\r/g, "");
  const chunks = ttsChunkSentences(text);
  // 段落起点（去掉行首空白后）
  const paras: { start: number; end: number }[] = [];
  const re = /[^\n]+/g;
  for (let m = re.exec(text); m; m = re.exec(text)) {
    const lead = m[0].length - m[0].trimStart().length;
    const t = m[0].trim();
    if (t) paras.push({ start: m.index + lead, end: m.index + lead + t.length });
  }
  const groups = partsMs && partsMs.length === chunks.length ? chunks.map((c, i) => ({ sentences: c.sentences, ms: partsMs[i]! })) : [{ sentences: chunks.flatMap((c) => c.sentences), ms: totalMs }];
  const out: [number, number, number, number][] = [];
  let cursor = 0;
  let p = 0;
  let t0 = 0;
  for (const g of groups) {
    const total = g.sentences.reduce((a, s) => a + speechWeight(s), 0) || 1;
    let t = t0;
    for (const s of g.sentences) {
      const pos = text.indexOf(s, cursor);
      const dur = (g.ms * speechWeight(s)) / total;
      if (pos >= 0) {
        cursor = pos + s.length;
        while (p < paras.length - 1 && paras[p]!.end <= pos) p++;
        const para = paras[p];
        if (para) out.push([Math.round(t), p, Math.max(0, pos - para.start), Math.min(para.end, pos + s.length) - para.start]);
      }
      t += dur;
    }
    t0 += g.ms;
  }
  return out;
}

/** 逐帧累计 MP3 实际时长（毫秒） */
export function mp3DurationMs(b: Uint8Array): number {
  let i = 0;
  let samples = 0;
  let sr = 0;
  while (i < b.length) {
    const len = frameLen(b, i);
    if (!len) { i++; continue; }
    const ver = (b[i + 1]! >> 3) & 3;
    const sri = (b[i + 2]! >> 2) & 3;
    sr = (ver === 3 ? [44100, 48000, 32000] : ver === 2 ? [22050, 24000, 16000] : [11025, 12000, 8000])[sri]!;
    samples += ver === 3 ? 1152 : 576;
    i += len;
  }
  return sr ? Math.round((samples * 1000) / sr) : 0;
}

/** MPEG 音频帧长度；不是 Layer III 帧头时返回 0 */
function frameLen(b: Uint8Array, i: number): number {
  if (i + 4 > b.length || b[i] !== 0xff || (b[i + 1]! & 0xe0) !== 0xe0) return 0;
  const ver = (b[i + 1]! >> 3) & 3;
  if (((b[i + 1]! >> 1) & 3) !== 1 || ver === 1) return 0;
  const bri = (b[i + 2]! >> 4) & 15, sri = (b[i + 2]! >> 2) & 3, pad = (b[i + 2]! >> 1) & 1;
  const br = (ver === 3 ? [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320] : [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160])[bri];
  const sr = (ver === 3 ? [44100, 48000, 32000] : ver === 2 ? [22050, 24000, 16000] : [11025, 12000, 8000])[sri];
  if (!br || !sr) return 0;
  return Math.floor(((ver === 3 ? 144000 : 72000) * br) / sr) + pad;
}

/** 帧内是否含 "Xing" 或 "Info"（LAME/Xing 信息帧，不是真正的音频） */
function hasTag(b: Uint8Array, from: number, to: number): boolean {
  for (let i = from; i + 4 <= to; i++) {
    if ((b[i] === 0x58 && b[i + 1] === 0x69 && b[i + 2] === 0x6e && b[i + 3] === 0x67) || (b[i] === 0x49 && b[i + 1] === 0x6e && b[i + 2] === 0x66 && b[i + 3] === 0x6f)) return true;
  }
  return false;
}

/** 去掉 ID3v2 / ID3v1 标签与 Xing/Info（LAME）信息帧，只留音频帧，便于多段直接拼接 */
export function stripMp3(buf: Uint8Array): Uint8Array {
  let start = 0;
  let end = buf.length;
  if (buf[0] === 0x49 && buf[1] === 0x44 && buf[2] === 0x33 && buf.length > 10) {
    start = 10 + ((buf[6]! & 0x7f) << 21) + ((buf[7]! & 0x7f) << 14) + ((buf[8]! & 0x7f) << 7) + (buf[9]! & 0x7f);
    if (buf[5]! & 0x10) start += 10; // footer
  }
  while (start < end && frameLen(buf, start) === 0 && start < 4096) start++;
  const first = frameLen(buf, start);
  if (first && hasTag(buf, start, Math.min(start + first, end))) start += first;
  if (end - start > 128 && buf[end - 128] === 0x54 && buf[end - 127] === 0x41 && buf[end - 126] === 0x47) end -= 128; // "TAG"
  return buf.subarray(start, end);
}

async function chapterFor(c: Context<AppBindings>) {
  const { actor } = await viewerAccess(c);
  const db = c.env.DB;
  await ensureNovelsEnabled(db, actor);
  const novelId = c.req.param("id") as string;
  const chapterNo = Number(c.req.param("chapterNo"));
  if (!Number.isInteger(chapterNo) || chapterNo < 1) throw new AppError("RESOURCE_NOT_FOUND");
  const r = await loadNovelRow(db, novelId, actor?.userId ?? null);
  if (r.visibility === "owner_only" && !isSiteOwner(actor)) throw new AppError("RESOURCE_NOT_FOUND");
  const isPrivileged = !!actor && (r.author_user_id === actor.userId || canReadAdminNovels(actor) || staffCanPreviewNovel(actor, novelId, r.publication_status));
  if (r.publication_status !== "published" && !isPrivileged) throw new AppError("RESOURCE_NOT_FOUND");
  const ch = await db.prepare(`SELECT id, status, body_text FROM novel_chapters WHERE novel_id = ?1 AND chapter_no = ?2`).bind(novelId, chapterNo).first<{ id: string; status: string; body_text: string }>();
  if (!ch || (ch.status !== "published" && !isPrivileged)) throw new AppError("RESOURCE_NOT_FOUND");
  return { actor, novelId, chapterNo, ch, hash: await sha256Hex(ch.body_text) };
}

function canGenerate(env: Env, s: SiteSettings, actor: Actor | null): boolean {
  if (!s["tts.enabled"] || !env.DASHSCOPE_API_KEY || !actor) return false;
  return isSiteOwner(actor) || (!!actor.staff && decide(actor, "tts.generate").allowed);
}

/** 本章可播放的朗读：正文未变；优先当前音色 */
async function currentAudio(db: D1Database, chapterId: string, hash: string, voice: string) {
  return db
    .prepare(`SELECT * FROM novel_chapter_audio WHERE chapter_id = ?1 AND text_hash = ?2 ORDER BY status = 'ready' DESC, voice = ?3 DESC LIMIT 1`)
    .bind(chapterId, hash, voice)
    .first<AudioRow>();
}

async function audioView(env: Env, row: AudioRow | null, base: string, extra: Record<string, unknown>, body?: string) {
  const ready = row?.status === "ready";
  let timeline: [number, number, number, number][] | null = null;
  if (ready && body != null && row!.duration_ms) {
    let parts: number[] | null = null;
    try { const v = row!.parts_ms_json ? JSON.parse(row!.parts_ms_json) : null; parts = Array.isArray(v) ? v.map(Number) : null; } catch { parts = null; }
    timeline = ttsTimeline(body, parts, row!.duration_ms);
  }
  return {
    status: row ? row.status : "none",
    progress: row ? { done: row.parts_done, total: row.parts_total } : null,
    url: ready ? `${base}/audio.mp3?v=${row!.text_hash.slice(0, 12)}-${row!.voice}&t=${await audioToken(env, row!.chapter_id, row!.voice)}` : null,
    duration_ms: ready ? row!.duration_ms : null,
    voice: row?.voice ?? null,
    // 文字同步：[开始毫秒, 段落序号, 句首, 句末]；precise=false 表示旧音频按整章估算
    timeline,
    timeline_precise: ready ? !!row!.parts_ms_json : false,
    ...extra,
  };
}

novelAudioRoutes.get("/novels/:id/chapters/:chapterNo/audio", async (c) => {
  const { actor, novelId, chapterNo, ch, hash } = await chapterFor(c);
  const { values: s } = await loadSettings(c.env.DB);
  if (!s["tts.enabled"]) return ok(c, { enabled: false, status: "none", progress: null, url: null, duration_ms: null, voice: null, timeline: null, can_generate: false });
  const row = await currentAudio(c.env.DB, ch.id, hash, s["tts.voice"]);
  c.header("Cache-Control", "private, no-store");
  return ok(c, await audioView(c.env, row, `/api/v1/novels/${novelId}/chapters/${chapterNo}`, { enabled: true, can_generate: canGenerate(c.env, s, actor) && ch.status === "published" }, ch.body_text));
});

novelAudioRoutes.on(["GET", "HEAD"], "/novels/:id/chapters/:chapterNo/audio.mp3", async (c) => {
  const { ch, hash } = await chapterFor(c);
  const { values: s } = await loadSettings(c.env.DB);
  if (!s["tts.enabled"]) throw new AppError("RESOURCE_NOT_FOUND");
  const row = await currentAudio(c.env.DB, ch.id, hash, s["tts.voice"]);
  if (!row || row.status !== "ready" || !row.storage_key || !row.size_bytes) throw new AppError("RESOURCE_NOT_FOUND");
  await checkAudioRequest(c, row.chapter_id, row.voice);
  const res = await serveR2Object(c.req.raw, c.env.MEDIA_BUCKET, row.storage_key, { size: row.size_bytes, mime: "audio/mpeg", etag: `${row.text_hash.slice(0, 16)}-${row.voice}`, cacheControl: "private, max-age=10800" });
  const h = new Headers(res.headers);
  h.set("Content-Disposition", "inline");
  h.set("Cross-Origin-Resource-Policy", "same-origin");
  h.set("X-Content-Type-Options", "nosniff");
  return new Response(res.body, { status: res.status, headers: h });
});

async function synthesize(env: Env, text: string, voice: string): Promise<{ bytes: Uint8Array; billed: number }> {
  const res = await fetch(`${env.DASHSCOPE_BASE_URL ?? "https://dashscope.aliyuncs.com"}/api/v1/services/audio/tts/SpeechSynthesizer`, {
    method: "POST",
    headers: { Authorization: `Bearer ${env.DASHSCOPE_API_KEY}`, "Content-Type": "application/json" },
    body: JSON.stringify({ model: MODEL, input: { text, voice, format: "mp3", sample_rate: 24000, language_hints: ["zh"] } }),
  });
  const j = (await res.json().catch(() => null)) as { output?: { audio?: { url?: string } }; usage?: { characters?: number }; code?: string; message?: string } | null;
  const url = j?.output?.audio?.url;
  if (!res.ok || !url) throw new Error(`dashscope ${res.status} ${j?.code ?? ""} ${(j?.message ?? "").slice(0, 120)}`);
  const a = await fetch(url);
  if (!a.ok) throw new Error(`audio download ${a.status}`);
  return { bytes: stripMp3(new Uint8Array(await a.arrayBuffer())), billed: j?.usage?.characters ?? text.length * 2 };
}

/** 生成一步：最多合成 3 段；全部完成后拼接整章。返回最新状态 */
novelAudioRoutes.post("/novels/:id/chapters/:chapterNo/audio/step", async (c) => {
  const actor = requireUser(c);
  const { novelId, chapterNo, ch, hash } = await chapterFor(c);
  const env = c.env;
  const db = env.DB;
  const { values: s } = await loadSettings(db);
  const base = `/api/v1/novels/${novelId}/chapters/${chapterNo}`;
  if (!s["tts.enabled"]) throw new AppError("FEATURE_NOT_IMPLEMENTED", { reason: "tts_disabled", user_message: "AI 朗读暂未开放" });
  if (!env.DASHSCOPE_API_KEY) throw new AppError("SERVICE_NOT_CONFIGURED", { service: "dashscope", user_message: "AI 朗读服务尚未接入" });
  if (!canGenerate(env, s, actor) || ch.status !== "published") throw new AppError("PERMISSION_DENIED", { reason: "tts_generate", user_message: "这一章还没有朗读，请等站长生成" });
  const existing = await currentAudio(db, ch.id, hash, s["tts.voice"]);
  if (existing?.status === "ready") return ok(c, await audioView(env, existing, base, { enabled: true, can_generate: true }, ch.body_text));
  await rateLimit(db, `tts:${actor.userId}`, 60, 60_000);

  const voice = s["tts.voice"];
  const parts = ttsChunks(ch.body_text);
  const now = nowMs();
  const prefix = `tts/${ch.id}/${voice}/${hash.slice(0, 16)}`;
  // 建立或重置任务（正文变了 / 上次失败 → 从头开始）
  const row = await db.prepare(`SELECT * FROM novel_chapter_audio WHERE chapter_id = ?1 AND voice = ?2`).bind(ch.id, voice).first<AudioRow>();
  if (!row) {
    await db
      .prepare(`INSERT OR IGNORE INTO novel_chapter_audio (chapter_id, voice, text_hash, status, parts_total, parts_done, requested_by, created_at, updated_at) VALUES (?1, ?2, ?3, 'generating', ?4, 0, ?5, ?6, ?6)`)
      .bind(ch.id, voice, hash, parts.length, actor.userId, now)
      .run();
  } else if (row.text_hash !== hash || row.status !== "generating") {
    await db
      .prepare(`UPDATE novel_chapter_audio SET text_hash = ?3, status = 'generating', parts_total = ?4, parts_done = 0, storage_key = NULL, size_bytes = NULL, duration_ms = NULL, parts_ms_json = NULL, billed_chars = 0, error = NULL, requested_by = ?5, updated_at = ?6 WHERE chapter_id = ?1 AND voice = ?2 AND lease_until < ?6`)
      .bind(ch.id, voice, hash, parts.length, actor.userId, now)
      .run();
  }
  // 取得租约：同一章同时只有一个请求在合成，避免重复计费
  const lease = await db.prepare(`UPDATE novel_chapter_audio SET lease_until = ?3 WHERE chapter_id = ?1 AND voice = ?2 AND status = 'generating' AND lease_until < ?4`).bind(ch.id, voice, now + LEASE_MS, now).run();
  const cur = async () => db.prepare(`SELECT * FROM novel_chapter_audio WHERE chapter_id = ?1 AND voice = ?2`).bind(ch.id, voice).first<AudioRow>();
  if (lease.meta.changes !== 1) return ok(c, await audioView(env, await cur(), base, { enabled: true, can_generate: true }, ch.body_text));
  const release = () => db.prepare(`UPDATE novel_chapter_audio SET lease_until = 0, updated_at = ?3 WHERE chapter_id = ?1 AND voice = ?2`).bind(ch.id, voice, nowMs()).run();

  try {
    const job = (await cur())!;
    // 每日预算（北京日期）
    const today = businessDate(now);
    const used = (await db.prepare(`SELECT COALESCE(SUM(billed_chars), 0) AS n FROM tts_usage WHERE business_date = ?1`).bind(today).first<{ n: number }>())?.n ?? 0;
    if (s["tts.daily_char_budget"] <= 0 || used >= s["tts.daily_char_budget"]) {
      await release();
      throw new AppError("RATE_LIMITED", { reason: "tts_daily_budget", user_message: "今天的 AI 朗读生成额度已用完，明天再来听吧" });
    }
    const idx = Array.from({ length: Math.min(PARALLEL, job.parts_total - job.parts_done) }, (_, k) => job.parts_done + k);
    const results = await Promise.allSettled(
      idx.map(async (i) => {
        const r = await synthesize(env, parts[i]!, voice);
        await env.MEDIA_BUCKET.put(`${prefix}/p${String(i).padStart(4, "0")}.mp3`, r.bytes, { httpMetadata: { contentType: "audio/mpeg" } });
        return r;
      }),
    );
    let advanced = 0;
    for (const r of results) { if (r.status !== "fulfilled") break; advanced++; }
    const billed = results.reduce((a, r) => a + (r.status === "fulfilled" ? r.value.billed : 0), 0);
    const stmts: D1PreparedStatement[] = results.flatMap((r, k) =>
      r.status === "fulfilled" ? [db.prepare(`INSERT INTO tts_usage (id, chapter_id, voice, part_no, billed_chars, business_date, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)`).bind(newId("tts"), ch.id, voice, idx[k]!, r.value.billed, today, now)] : [],
    );
    const failed = results.find((r) => r.status === "rejected") as PromiseRejectedResult | undefined;
    stmts.push(
      db
        .prepare(`UPDATE novel_chapter_audio SET parts_done = parts_done + ?3, billed_chars = billed_chars + ?4, error = ?5, updated_at = ?6 WHERE chapter_id = ?1 AND voice = ?2`)
        .bind(ch.id, voice, advanced, billed, failed ? String(failed.reason?.message ?? failed.reason).slice(0, 300) : null, nowMs()),
    );
    await db.batch(stmts);
    if (failed && advanced === 0) {
      console.error(JSON.stringify({ level: "error", job: "tts", chapter: ch.id, message: String(failed.reason?.message ?? failed.reason).slice(0, 300) }));
      await release();
      throw new AppError("PROVIDER_UNAVAILABLE", { service: "dashscope", user_message: "AI 朗读服务暂时不可用，请稍后再试" });
    }

    const after = (await cur())!;
    if (after.parts_done >= after.parts_total) {
      // 拼接整章
      const bufs: Uint8Array[] = [];
      for (let i = 0; i < after.parts_total; i++) {
        const o = await env.MEDIA_BUCKET.get(`${prefix}/p${String(i).padStart(4, "0")}.mp3`);
        if (!o) throw new Error(`missing part ${i}`);
        bufs.push(new Uint8Array(await o.arrayBuffer()));
      }
      const total = bufs.reduce((a, b) => a + b.length, 0);
      const full = new Uint8Array(total);
      let off = 0;
      for (const b of bufs) { full.set(b, off); off += b.length; }
      const key = `${prefix}/full.mp3`;
      await env.MEDIA_BUCKET.put(key, full, { httpMetadata: { contentType: "audio/mpeg" } });
      const fin = nowMs();
      // 每段实际时长（逐帧累计），供文字同步；整章时长为各段之和
      const partsMs = bufs.map(mp3DurationMs);
      const durationMs = partsMs.reduce((a, b) => a + b, 0) || Math.round((total * 8) / 128);
      await db.batch([
        db
          .prepare(`UPDATE novel_chapter_audio SET status = 'ready', storage_key = ?3, size_bytes = ?4, duration_ms = ?5, parts_ms_json = ?7, lease_until = 0, error = NULL, updated_at = ?6 WHERE chapter_id = ?1 AND voice = ?2`)
          .bind(ch.id, voice, key, total, durationMs, fin, JSON.stringify(partsMs)),
        auditStmt(db, { actor, action: "novel.tts_generated", targetType: "novel_chapter", targetId: ch.id, after: { voice, parts: after.parts_total, billed_chars: after.billed_chars, bytes: total }, requestId: c.get("requestId"), at: fin }),
      ]);
      await env.MEDIA_BUCKET.delete(Array.from({ length: after.parts_total }, (_, i) => `${prefix}/p${String(i).padStart(4, "0")}.mp3`)).catch(() => undefined);
    } else {
      await release();
    }
    return ok(c, await audioView(env, (await cur())!, base, { enabled: true, can_generate: true }, ch.body_text));
  } catch (e) {
    if (e instanceof AppError) throw e;
    await release();
    throw e;
  }
});

/** 后台：最近生成记录与今日用量 */
novelAudioRoutes.get("/admin/novels/tts/usage", async (c) => {
  const actor = requireUser(c);
  if (!canReadAdminNovels(actor)) throw new AppError("PERMISSION_DENIED");
  const db = c.env.DB;
  const { values: s } = await loadSettings(db);
  const today = businessDate(nowMs());
  const [day, recent] = await Promise.all([
    db.prepare(`SELECT business_date, SUM(billed_chars) AS chars FROM tts_usage GROUP BY business_date ORDER BY business_date DESC LIMIT 30`).all<{ business_date: string; chars: number }>(),
    db
      .prepare(
        `SELECT a.chapter_id, a.voice, a.status, a.parts_done, a.parts_total, a.billed_chars, a.size_bytes, a.duration_ms, a.updated_at, ch.title AS chapter_title, ch.chapter_no, n.title AS novel_title, n.id AS novel_id
         FROM novel_chapter_audio a JOIN novel_chapters ch ON ch.id = a.chapter_id JOIN novels n ON n.id = ch.novel_id ORDER BY a.updated_at DESC LIMIT 100`,
      )
      .all<{ updated_at: number } & Record<string, unknown>>(),
  ]);
  return ok(c, {
    configured: !!c.env.DASHSCOPE_API_KEY,
    budget: s["tts.daily_char_budget"],
    today_chars: day.results.find((d) => d.business_date === today)?.chars ?? 0,
    days: day.results,
    items: recent.results.map((r) => ({ ...r, updated_at: iso(r.updated_at) })),
  });
});
