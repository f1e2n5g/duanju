#!/usr/bin/env node
// 武凯凯武主群 · 离线媒体处理工具（配方 hls_h264_v1）
//
// 用法：
//   node scripts/media/wkkw-media.mjs check                       检查 ffmpeg / ffprobe
//   node scripts/media/wkkw-media.mjs probe <视频文件>             只探测并显示将生成的档位
//   node scripts/media/wkkw-media.mjs transcode <视频文件> <输出目录>  本机试转（不连服务器），用于排查某个文件能否处理
//   node scripts/media/wkkw-media.mjs work --server <站点地址> [--once] [--workdir .media-work] [--keep]
//
// 处理凭证：后台「媒体处理」生成，只显示一次。通过环境变量 WKKW_MEDIA_TOKEN 或 --token-file <文件> 提供，
// 不要写在命令行参数里（会出现在进程列表）。凭证只能领取媒体处理任务，不能访问其他数据。
//
// 流程：领取任务 → 下载该任务的隔离源文件 → ffprobe 探测 → 按源清晰度生成 H.264/AAC HLS（不放大）
// → 生成封面 → 计算 SHA-256 → 登记输出清单 → 上传（可断点续传）→ 提交完成，由服务端核验后才设为可播放。

import { spawn, execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";

const RECIPE = "hls_h264_v1"; // 配方版本 1：H.264/AAC HLS + AES-128 分片加密
const LADDER = [
  { short: 1080, vbr: 5000, profile: "high", level: "4.0", codec: "avc1.640028" },
  { short: 720, vbr: 2800, profile: "high", level: "3.1", codec: "avc1.64001f" },
  { short: 480, vbr: 1200, profile: "main", level: "3.1", codec: "avc1.4d401f" },
  // 弱网/跨境线路兜底档：约 0.6 Mbps，内地移动网络高峰也能连续播放
  { short: 360, vbr: 600, profile: "main", level: "3.0", codec: "avc1.4d401e" },
];
const AUDIO_KBPS = 128;
const MAX_FILES = 880;

const args = process.argv.slice(2);
const cmd = args[0];
const opt = (n, d) => {
  const i = args.indexOf(`--${n}`);
  return i >= 0 ? args[i + 1] : d;
};
const flag = (n) => args.includes(`--${n}`);
const log = (...m) => console.log(new Date().toLocaleTimeString("zh-CN", { hour12: false }), ...m);

class JobError extends Error {
  constructor(code, message, retryable) {
    super(message);
    this.code = code;
    this.retryable = retryable;
  }
}

function tool(name) {
  try {
    return execFileSync(name, ["-version"], { encoding: "utf8" }).split("\n")[0];
  } catch {
    return null;
  }
}

function run(bin, argv, onLine) {
  return new Promise((resolve, reject) => {
    const p = spawn(bin, argv, { stdio: ["ignore", "pipe", "pipe"] });
    // 同机还跑其他站点的转码时，让 wkkw 优先拿 CPU（高于一般；WKKW_MEDIA_PRIORITY=normal 可关闭）
    if (p.pid && process.env.WKKW_MEDIA_PRIORITY !== "normal") {
      try {
        os.setPriority(p.pid, os.constants.priority.PRIORITY_ABOVE_NORMAL);
      } catch {
        /* 没有权限就按一般优先级跑 */
      }
    }
    let err = "";
    p.stdout.on("data", (d) => onLine && String(d).split(/\r?\n/).forEach((l) => l && onLine(l)));
    p.stderr.on("data", (d) => (err = (err + d).slice(-4000)));
    p.on("error", reject);
    p.on("close", (code) => (code === 0 ? resolve() : reject(new Error(`${bin} 退出码 ${code}：${err.split("\n").slice(-6).join(" ")}`))));
  });
}

async function probe(file) {
  let out;
  try {
    out = execFileSync("ffprobe", ["-v", "error", "-print_format", "json", "-show_streams", "-show_format", file], { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });
  } catch (e) {
    throw new JobError("PROBE_FAILED", "ffprobe 无法读取源文件，文件可能已损坏", false);
  }
  const j = JSON.parse(out);
  const v = j.streams.find((s) => s.codec_type === "video" && s.disposition?.attached_pic !== 1);
  if (!v) throw new JobError("UNSUPPORTED_SOURCE", "源文件没有视频轨", false);
  const a = j.streams.find((s) => s.codec_type === "audio");
  let w = Number(v.width);
  let h = Number(v.height);
  const rot = Math.abs(Number(v.side_data_list?.find((s) => s.rotation !== undefined)?.rotation ?? v.tags?.rotate ?? 0)) % 180;
  if (rot === 90) [w, h] = [h, w]; // ffmpeg 默认自动旋转，输出按显示方向
  const duration = Number(j.format.duration ?? v.duration);
  if (!w || !h || !duration || duration <= 0) throw new JobError("UNSUPPORTED_SOURCE", "无法确定分辨率或时长", false);
  const [n, d] = String(v.avg_frame_rate || v.r_frame_rate || "30/1").split("/").map(Number);
  // HDR（iPhone 的 HEVC 默认是 HLG / 杜比视界，部分安卓是 PQ）：直接转 8 位会发灰，需要色调映射成 SDR
  const transfer = v.color_transfer ?? "";
  const hdr = transfer === "arib-std-b67" || transfer === "smpte2084" ? transfer : null;
  return { width: w, height: h, duration, fps: d ? n / d : 30, hasAudio: !!a, vcodec: v.codec_name, acodec: a?.codec_name ?? null, pixFmt: v.pix_fmt ?? null, hdr, primaries: v.color_primaries ?? null };
}

const MAX_FPS = 30; // 60/120 fps 的手机影片降到 30 fps：H.264 档位等级与手机解码负担都按 30 fps 设计

/** HDR → SDR（BT.709）色调映射滤镜；非 HDR 源为空 */
function toneMap(info) {
  if (!info.hdr) return [];
  const pin = info.primaries === "bt709" ? "bt709" : "bt2020";
  return [`zscale=tin=${info.hdr}:pin=${pin}:min=${pin === "bt709" ? "bt709" : "bt2020nc"}:t=linear:npl=100`, "format=gbrpf32le", "zscale=p=bt709", "tonemap=hable:desat=0", "zscale=t=bt709:m=bt709:r=tv"];
}

/** 视频滤镜：色调映射 → 限制帧率 → 缩放 → 8 位 4:2:0 */
function videoFilter(info, width, height) {
  return [...toneMap(info), ...(info.fps > MAX_FPS + 1 ? [`fps=${MAX_FPS}`] : []), `scale=${width}:${height}:flags=lanczos`, "format=yuv420p"].join(",");
}

const even = (x) => Math.max(2, Math.round(x / 2) * 2);

function plan(info) {
  const short = Math.min(info.width, info.height);
  let rungs = LADDER.filter((r) => r.short <= short);
  if (short < 480) rungs = [{ ...LADDER[2], short: even(short), vbr: 800 }]; // 低于 480 的源保持原清晰度，不放大
  const portrait = info.height > info.width;
  const renditions = rungs.map((r) => {
    const width = portrait ? r.short : even((info.width * r.short) / info.height);
    const height = portrait ? even((info.height * r.short) / info.width) : r.short;
    const bandwidth = Math.round(r.vbr * 1.07 * 1000) + (info.hasAudio ? AUDIO_KBPS * 1000 : 0);
    return { ...r, label: `${r.short}p`, width, height, bandwidth };
  });
  let hlsTime = 4;
  while ((info.duration / hlsTime + 2) * renditions.length + 2 > MAX_FILES) hlsTime += 2;
  return { renditions, hlsTime, portrait };
}

async function transcode(src, outDir, info, p, onProgress) {
  await fsp.mkdir(outDir, { recursive: true });
  // AES-128 分片加密：每个媒体版本独立密钥；密钥作为受控资源经播放会话下发（不是 DRM）
  const keyPath = path.join(outDir, "enc.key");
  await fsp.writeFile(keyPath, randomBytes(16));
  const keyInfo = path.join(outDir, "..", "keyinfo.txt");
  await fsp.writeFile(keyInfo, `../enc.key\n${keyPath}\n${randomBytes(16).toString("hex")}\n`);
  let done = 0;
  for (const r of p.renditions) {
    const dir = path.join(outDir, r.label);
    await fsp.mkdir(dir, { recursive: true });
    const argv = [
      "-hide_banner", "-y", "-i", src,
      "-map", "0:v:0", ...(info.hasAudio ? ["-map", "0:a:0"] : []),
      "-vf", videoFilter(info, r.width, r.height),
      "-color_primaries", "bt709", "-color_trc", "bt709", "-colorspace", "bt709",
      "-c:v", "libx264", "-profile:v", r.profile, "-level:v", r.level, "-preset", "medium",
      "-b:v", `${r.vbr}k`, "-maxrate", `${Math.round(r.vbr * 1.07)}k`, "-bufsize", `${Math.round(r.vbr * 1.5)}k`,
      "-force_key_frames", `expr:gte(t,n_forced*${p.hlsTime})`, "-sc_threshold", "0",
      ...(info.hasAudio ? ["-c:a", "aac", "-b:a", `${AUDIO_KBPS}k`, "-ac", "2", "-ar", "48000"] : ["-an"]),
      "-hls_time", String(p.hlsTime), "-hls_playlist_type", "vod", "-hls_flags", "independent_segments",
      "-hls_key_info_file", keyInfo,
      "-hls_segment_filename", path.join(dir, "seg_%05d.ts"),
      "-progress", "pipe:1", "-nostats",
      "-f", "hls", path.join(dir, "index.m3u8"),
    ];
    await run("ffmpeg", argv, (line) => {
      const m = line.match(/^out_time_us=(\d+)/);
      if (m) onProgress(Math.min(99, Math.round(((done + Number(m[1]) / 1e6 / info.duration) / p.renditions.length) * 100)));
    }).catch((e) => {
      throw new JobError("TRANSCODE_FAILED", String(e.message).slice(0, 400), true);
    });
    done++;
  }
  const lines = ["#EXTM3U", "#EXT-X-VERSION:3", "#EXT-X-INDEPENDENT-SEGMENTS"];
  for (const r of p.renditions) {
    const codecs = info.hasAudio ? `${r.codec},mp4a.40.2` : r.codec;
    lines.push(`#EXT-X-STREAM-INF:BANDWIDTH=${r.bandwidth},RESOLUTION=${r.width}x${r.height},CODECS="${codecs}"`, `${r.label}/index.m3u8`);
  }
  await fsp.writeFile(path.join(outDir, "master.m3u8"), lines.join("\n") + "\n");
  // 封面固定输出全范围 YUV：ffmpeg 8 的 JPEG 编码器拒收未标注色彩范围的源（部分手机 MP4、MTS）
  const posterShort = Math.min(720, Math.min(info.width, info.height));
  const scale = p.portrait ? `${even(posterShort)}:-2` : `-2:${even(posterShort)}`;
  await run("ffmpeg", ["-hide_banner", "-y", "-ss", String(Math.min(1, info.duration / 2)), "-i", src, "-frames:v", "1", "-vf", [...toneMap(info), `scale=${scale}`, "format=yuvj420p"].join(","), "-q:v", "3", path.join(outDir, "poster.jpg")]).catch((e) => {
    throw new JobError("TRANSCODE_FAILED", `封面生成失败：${e.message}`.slice(0, 400), true);
  });
}

async function listOutputs(outDir) {
  const files = [];
  async function walk(dir) {
    for (const e of await fsp.readdir(dir, { withFileTypes: true })) {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) await walk(full);
      else {
        const rel = path.relative(outDir, full).split(path.sep).join("/");
        const buf = await fsp.readFile(full);
        const type = rel === "master.m3u8" ? "master_playlist" : rel.endsWith(".m3u8") ? "variant_playlist" : rel.endsWith(".ts") ? "segment" : rel.endsWith(".jpg") ? "poster" : rel === "enc.key" ? "key" : null;
        if (!type) throw new JobError("INTERNAL", `未知输出文件：${rel}`, false);
        const mime = { master_playlist: "application/vnd.apple.mpegurl", variant_playlist: "application/vnd.apple.mpegurl", segment: "video/mp2t", poster: "image/jpeg", key: "application/octet-stream" }[type];
        files.push({ relative_path: rel, resource_type: type, mime, size_bytes: buf.length, sha256: createHash("sha256").update(buf).digest("hex") });
      }
    }
  }
  await walk(outDir);
  return files;
}

// ── 服务端通信 ────────────────────────────────────────────────
function client(server, token) {
  const base = server.replace(/\/+$/, "") + "/api/v1/internal/media/jobs";
  async function call(method, p, body, extra = {}) {
    for (let attempt = 1; ; attempt++) {
      let res;
      try {
        res = await fetch(base + p, {
          method,
          headers: { Authorization: `Bearer ${token}`, ...(body !== undefined && !(body instanceof Uint8Array) ? { "Content-Type": "application/json" } : {}), ...extra },
          body: body === undefined ? undefined : body instanceof Uint8Array ? body : JSON.stringify(body),
        });
      } catch (e) {
        if (attempt < 4) {
          await new Promise((r) => setTimeout(r, 1000 * 2 ** attempt));
          continue;
        }
        throw new JobError("UPLOAD_FAILED", `网络错误：${e.message}`, true);
      }
      if (res.status >= 500 && attempt < 4) {
        await new Promise((r) => setTimeout(r, 1000 * 2 ** attempt));
        continue;
      }
      const json = await res.json().catch(() => null);
      if (!res.ok) {
        const msg = json?.error ? `${json.error.code} ${json.error.message} ${JSON.stringify(json.error.details ?? "")}` : `HTTP ${res.status}`;
        const e = new Error(msg);
        e.status = res.status;
        e.code = json?.error?.code;
        throw e;
      }
      return json.data;
    }
  }
  return {
    claim: () => call("POST", "/claim", { recipes: [RECIPE] }),
    heartbeat: (id, stage, percent) => call("POST", `/${id}/heartbeat`, { stage, percent }),
    outputs: (id, body) => call("POST", `/${id}/outputs`, body),
    upload: (id, rel, buf) => call("PUT", `/${id}/files/${rel.split("/").map(encodeURIComponent).join("/")}`, buf, { "Content-Type": "application/octet-stream" }),
    complete: (id, master) => call("POST", `/${id}/complete`, { master_path: master }),
    fail: (id, code, message, retryable) => call("POST", `/${id}/fail`, { error_code: code, message: String(message).slice(0, 480), retryable }),
    async download(id, dest, expected) {
      const res = await fetch(`${base}/${id}/source`, { headers: { Authorization: `Bearer ${token}` } });
      if (!res.ok || !res.body) throw new JobError("SOURCE_UNREADABLE", `下载源文件失败：HTTP ${res.status}`, true);
      await pipeline(Readable.fromWeb(res.body), fs.createWriteStream(dest));
      const size = (await fsp.stat(dest)).size;
      if (size !== expected) throw new JobError("SOURCE_UNREADABLE", `源文件大小不符（${size} ≠ ${expected}）`, true);
    },
  };
}

async function processJob(api, job, workdir) {
  const dir = path.join(workdir, job.id);
  const src = path.join(dir, "source");
  const out = path.join(dir, "out");
  await fsp.rm(dir, { recursive: true, force: true });
  await fsp.mkdir(dir, { recursive: true });
  let stage = "downloading";
  let percent = 0;
  const hb = setInterval(() => api.heartbeat(job.id, stage, percent).catch((e) => log("心跳失败：", e.message)), 30_000);
  try {
    log(`领取任务 ${job.id}（第 ${job.attempt} 次），源文件 ${job.source.original_name}，${(job.source.size_bytes / 1048576).toFixed(1)} MiB`);
    await api.heartbeat(job.id, stage, 0);
    await api.download(job.id, src, job.source.size_bytes);
    stage = "probing";
    const info = await probe(src);
    const p = plan(info);
    log(`探测：${info.vcodec} ${info.width}x${info.height}${info.hdr ? ` HDR(${info.hdr})` : ""}，${info.duration.toFixed(1)} 秒，${info.hasAudio ? "有音轨" : "无音轨"}；档位 ${p.renditions.map((r) => `${r.label}(${r.width}x${r.height})`).join("、")}，分片 ${p.hlsTime} 秒`);
    stage = "transcoding";
    await transcode(src, out, info, p, (v) => (percent = v));
    stage = "uploading";
    percent = 0;
    const files = await listOutputs(out);
    const reg = await api.outputs(job.id, {
      recipe_version: 1,
      master_path: "master.m3u8",
      media: {
        duration_ms: Math.round(info.duration * 1000),
        width: info.width,
        height: info.height,
        has_audio: info.hasAudio,
        qualities: p.renditions.map((r) => ({ label: r.label, width: r.width, height: r.height, bandwidth: r.bandwidth })),
      },
      files,
    });
    const pending = new Set(reg.pending_paths);
    const todo = files.filter((f) => pending.has(f.relative_path));
    log(`输出 ${files.length} 个文件，待上传 ${todo.length} 个${reg.resumed ? "（续传）" : ""}`);
    let uploaded = 0;
    const queue = [...todo];
    await Promise.all(
      Array.from({ length: 4 }, async () => {
        for (let f = queue.shift(); f; f = queue.shift()) {
          await api.upload(job.id, f.relative_path, await fsp.readFile(path.join(out, ...f.relative_path.split("/"))));
          uploaded++;
          percent = Math.round((uploaded / todo.length) * 100);
        }
      }),
    );
    const done = await api.complete(job.id, "master.m3u8");
    log(`✔ 完成：媒体版本 ${done.media_version_id} 已通过服务端核验（${done.processing_status}）`);
    if (!flag("keep")) await fsp.rm(dir, { recursive: true, force: true });
  } catch (e) {
    const je = e instanceof JobError ? e : new JobError(e.status === 422 ? "UPLOAD_FAILED" : "INTERNAL", e.message, e.status !== 422 && e.status !== 409);
    log(`✖ 任务失败 [${je.code}] ${je.message}`);
    await api.fail(job.id, je.code, je.message, je.retryable).catch((x) => log("上报失败状态时出错：", x.message));
  } finally {
    clearInterval(hb);
  }
}

async function main() {
  if (cmd === "check") {
    const ff = tool("ffmpeg");
    const fp = tool("ffprobe");
    console.log(ff ?? "✖ 未找到 ffmpeg");
    console.log(fp ?? "✖ 未找到 ffprobe");
    process.exit(ff && fp ? 0 : 1);
  }
  if (cmd === "probe") {
    const file = args[1];
    if (!file) throw new Error("请提供视频文件路径");
    const info = await probe(file);
    console.log(JSON.stringify({ info, plan: plan(info) }, null, 2));
    return;
  }
  if (cmd === "transcode") {
    const [file, outDir] = [args[1], args[2]];
    if (!file || !outDir) throw new Error("用法：transcode <视频文件> <输出目录>");
    const info = await probe(file);
    const p = plan(info);
    log(`探测：${info.vcodec} ${info.width}x${info.height} ${info.fps.toFixed(2)}fps ${info.pixFmt}${info.hdr ? ` HDR(${info.hdr})` : ""}，档位 ${p.renditions.map((r) => r.label).join("、")}`);
    await transcode(file, path.resolve(outDir, "out"), info, p, (v) => process.stdout.write(`
转档 ${v}%  `));
    console.log();
    log(`✔ 完成，输出在 ${path.resolve(outDir, "out")}`);
    return;
  }
  if (cmd === "work") {
    const server = opt("server");
    if (!server || !/^https?:\/\//.test(server)) throw new Error("请用 --server 指定站点地址");
    const tokenFile = opt("token-file");
    const token = (tokenFile ? fs.readFileSync(tokenFile, "utf8") : process.env.WKKW_MEDIA_TOKEN ?? "").trim();
    if (!token.startsWith("wkmp_")) throw new Error("缺少处理凭证：设置环境变量 WKKW_MEDIA_TOKEN 或使用 --token-file");
    if (!tool("ffmpeg") || !tool("ffprobe")) throw new Error("未找到 ffmpeg/ffprobe，请先安装并加入 PATH");
    const workdir = path.resolve(opt("workdir", ".media-work"));
    const api = client(server, token);
    log(`处理工具已启动，服务端 ${server}，工作目录 ${workdir}`);
    for (;;) {
      const r = await api.claim();
      if (r.job) await processJob(api, r.job, workdir);
      else if (flag("once")) {
        log("队列中没有待处理任务");
        return;
      } else await new Promise((res) => setTimeout(res, 15_000));
      if (flag("once") && r.job) return;
    }
  }
  console.log("用法：check | probe <文件> | transcode <文件> <输出目录> | work --server <地址> [--once] [--workdir 目录] [--keep]");
  process.exit(cmd ? 1 : 0);
}

main().catch((e) => {
  console.error("✖", e.message);
  process.exit(1);
});
