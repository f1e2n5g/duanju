import { useEffect, useState } from "react";

/**
 * 会员头像：有图（表情模板 / 自己上传）显示图片，否则显示昵称首字（颜色按昵称固定）；官方账号用站标。
 * 图片加载失败（例如被工作人员重置）时退回昵称首字。
 */
const AV_COLORS = ["#7fb2ff", "#c7a4ff", "#ff9a8b", "#8fd6b4", "#f2c98a", "#ff8fb8"];

export function Avatar({ name, src, official, size = 36, className = "" }: { name: string; src?: string | null; official?: boolean; size?: number; className?: string }) {
  const [broken, setBroken] = useState(false);
  useEffect(() => setBroken(false), [src]);
  const ch = [...(name || "?").trim()][0] ?? "?";
  let h = 0;
  for (const c of name) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  const showImg = !official && !!src && !broken;
  return (
    <span
      className={`avatar ${official ? "official" : ""} ${showImg ? "has-img" : ""} ${className}`}
      style={{ width: size, height: size, fontSize: Math.round(size * 0.44), background: official || showImg ? undefined : AV_COLORS[h % AV_COLORS.length] }}
      aria-hidden="true"
    >
      {official ? <img src="/icons/duo-logo.webp" alt="" /> : showImg ? <img src={src!} alt="" loading="lazy" decoding="async" draggable={false} onError={() => setBroken(true)} /> : ch}
    </span>
  );
}
