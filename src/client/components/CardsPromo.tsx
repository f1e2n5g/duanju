import { useEffect, useState } from "react";
import { Link } from "react-router";
import { api } from "../api";

/** 积分商城里的入口横幅（系列不可见时不显示） */
export function CardsPromo() {
  const [s, setS] = useState<{ title: string; pack_cost: number; status: string } | null>(null);
  useEffect(() => { api<{ series: { title: string; pack_cost: number; status: string } }>("GET", "/cards").then((r) => setS(r.data.series)).catch(() => setS(null)); }, []);
  if (!s) return null;
  return (
    <Link to="/cards" className="cards-promo">
      <img src="/cards/pack-s1.webp" alt="" draggable={false} />
      <span>
        <small>新玩法 · 限量编号</small>
        <b>票根盲盒 · {s.title}</b>
        <span className="muted">{s.pack_cost} 积分一包，抽王武和赵凯的剧情票根{s.status === "draft" ? "（未开售，仅工作人员可见）" : ""}</span>
      </span>
      <span className="muted">›</span>
    </Link>
  );
}
