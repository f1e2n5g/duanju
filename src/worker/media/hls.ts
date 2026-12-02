/**
 * HLS 清单核验：所有嵌套 URI（变体、分片、EXT-X-MAP、EXT-X-MEDIA、EXT-X-KEY）
 * 必须是同一媒体版本内已登记的相对路径；禁止外部 URL、绝对路径与路径穿越。
 */
export interface ResourceRef {
  relative_path: string;
  resource_type: string;
  storage_key: string;
  size_bytes: number;
  uploaded_at: number | null;
}

export function resolveRelative(fromPath: string, uri: string): string | null {
  if (/^[a-z][a-z0-9+.-]*:/i.test(uri) || uri.startsWith("/") || uri.startsWith("\\")) return null;
  const clean = uri.split("?")[0]!.split("#")[0]!;
  const base = fromPath.includes("/") ? fromPath.slice(0, fromPath.lastIndexOf("/") + 1) : "";
  const parts: string[] = [];
  for (const seg of (base + clean).split("/")) {
    if (seg === "" || seg === ".") continue;
    if (seg === "..") {
      // 允许回到上级目录，但不能越出该媒体版本根目录
      if (parts.length === 0) return null;
      parts.pop();
      continue;
    }
    parts.push(seg);
  }
  return parts.join("/");
}

export function extractUris(playlist: string): string[] {
  const out: string[] = [];
  for (const raw of playlist.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    if (line.startsWith("#")) {
      const m = line.match(/URI="([^"]*)"/);
      if (m) out.push(m[1]!);
    } else out.push(line);
  }
  return out;
}

export async function validateHls(
  bucket: R2Bucket,
  masterPath: string,
  resources: Map<string, ResourceRef>,
): Promise<string[]> {
  const errors: string[] = [];
  for (const r of resources.values()) {
    if (!r.uploaded_at) errors.push(`未上传：${r.relative_path}`);
  }
  if (errors.length) return errors;
  for (const r of resources.values()) {
    const head = await bucket.head(r.storage_key);
    if (!head) errors.push(`对象不存在：${r.relative_path}`);
    else if (head.size !== r.size_bytes) errors.push(`大小不符：${r.relative_path}`);
  }
  if (errors.length) return errors;

  const master = resources.get(masterPath);
  if (!master || master.resource_type !== "master_playlist") return ["主清单未登记"];
  const referenced = new Set<string>([masterPath]);
  const readText = async (r: ResourceRef) => (await (await bucket.get(r.storage_key))!.text());

  const masterText = await readText(master);
  if (!masterText.startsWith("#EXTM3U")) return ["主清单格式错误"];
  const variants = extractUris(masterText);
  if (variants.length === 0) errors.push("主清单没有任何档位");
  for (const v of variants) {
    const p = resolveRelative(masterPath, v);
    const vr = p ? resources.get(p) : undefined;
    if (!p || !vr) {
      errors.push(`主清单引用了未登记的资源：${v}`);
      continue;
    }
    referenced.add(p);
    if (vr.resource_type === "subtitle") continue;
    if (vr.resource_type !== "variant_playlist") {
      errors.push(`主清单引用的不是变体清单：${v}`);
      continue;
    }
    const text = await readText(vr);
    if (!text.startsWith("#EXTM3U")) errors.push(`变体清单格式错误：${p}`);
    if (!text.includes("#EXT-X-ENDLIST")) errors.push(`变体清单不是完整 VOD：${p}`);
    for (const s of extractUris(text)) {
      const sp = resolveRelative(p, s);
      const sr = sp ? resources.get(sp) : undefined;
      if (!sp || !sr) errors.push(`${p} 引用了未登记的资源：${s}`);
      else {
        if (!["segment", "init_segment", "key", "subtitle"].includes(sr.resource_type)) errors.push(`${p} 引用了非法类型：${s}`);
        referenced.add(sp);
      }
    }
  }
  for (const r of resources.values()) {
    if (!referenced.has(r.relative_path) && !["poster", "thumbnail"].includes(r.resource_type)) errors.push(`登记了未被引用的资源：${r.relative_path}`);
  }
  return errors;
}

/**
 * 起播档位：原生 HLS（iPhone、微信等）从主清单第一个变体起播。
 * 把带宽不超过 START_MAX_BPS 的最高档放到第一位（没有则放最低档），其余按带宽从高到低，
 * 让弱网/跨境线路先快速出画面，再由播放器自适应往上调。不改动任何 URI。
 */
export const START_MAX_BPS = 1_600_000;
export function reorderMasterForStartup(text: string): string {
  const lines = text.split(/\r?\n/);
  const head: string[] = [];
  const variants: { inf: string; uri: string; bw: number }[] = [];
  const tail: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i]!;
    if (l.startsWith("#EXT-X-STREAM-INF:")) {
      let j = i + 1;
      while (j < lines.length && (lines[j]!.trim() === "" || (lines[j]!.startsWith("#") && !lines[j]!.startsWith("#EXT-X-STREAM-INF:")))) j++;
      // 变体与 URI 之间夹有其他标签时不改写，保持原样
      if (j !== i + 1 || j >= lines.length) return text;
      variants.push({ inf: l, uri: lines[j]!, bw: Number(l.match(/[:,]BANDWIDTH=(\d+)/)?.[1] ?? 0) });
      i = j;
    } else if (variants.length === 0) head.push(l);
    else tail.push(l);
  }
  if (variants.length < 2 || tail.some((l) => l.trim() !== "")) return text;
  const byBwDesc = [...variants].sort((a, b) => b.bw - a.bw);
  const start = byBwDesc.find((v) => v.bw <= START_MAX_BPS) ?? byBwDesc[byBwDesc.length - 1]!;
  const ordered = [start, ...byBwDesc.filter((v) => v !== start)];
  return [...head, ...ordered.flatMap((v) => [v.inf, v.uri])].join("\n") + "\n";
}
