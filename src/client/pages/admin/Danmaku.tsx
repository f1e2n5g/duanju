import { useCallback, useEffect, useState } from "react";
import { api, errorText } from "../../api";
import { DANMAKU_MODE_LABEL } from "../../../shared/danmaku";

interface Row { id: string; t_ms: number; body_text: string; mode: number; color: number; status: string; created_at: string; content_id: string; user_id: string; login_name: string; display_name: string; content_title: string | null; episode_no: number | null; kind: string; muted_until: string | null }

const clock = (ms: number) => `${Math.floor(ms / 60000)}:${String(Math.floor((ms / 1000) % 60)).padStart(2, "0")}`;

export function AdminDanmaku() {
  const [status, setStatus] = useState<"visible" | "hidden">("visible");
  const [q, setQ] = useState("");
  const [query, setQuery] = useState("");
  const [d, setD] = useState<{ total: number; items: Row[] } | null>(null);
  const [msg, setMsg] = useState<{ kind: "ok" | "error"; text: string } | null>(null);
  const load = useCallback(async () => {
    try { setD((await api<{ total: number; items: Row[] }>("GET", `/admin/danmaku?status=${status}&q=${encodeURIComponent(query)}`)).data); } catch (e) { setMsg({ kind: "error", text: errorText(e) }); }
  }, [status, query]);
  useEffect(() => { void load(); }, [load]);
  const act = async (r: Row, hidden: boolean) => {
    try {
      await api("POST", `/admin/danmaku/${r.id}/hide`, { hidden, reason: hidden ? "后台隐藏" : "后台恢复" });
      setMsg({ kind: "ok", text: hidden ? "已隐藏，所有人都看不到这条弹幕了" : "已恢复显示" });
      await load();
    } catch (e) { setMsg({ kind: "error", text: errorText(e) }); }
  };
  return (
    <div className="stack">
      <h1 style={{ margin: 0 }}>弹幕管理</h1>
      <p className="muted" style={{ margin: 0 }}>全站显示中的弹幕共 {d?.total ?? "—"} 条。要禁言发弹幕的人，到「贴吧管理」或「会员管理」操作，禁言后评论和弹幕都不能发。</p>
      {msg && <div className={`alert ${msg.kind}`} role="status" onClick={() => setMsg(null)}>{msg.text}</div>}
      <form className="row" onSubmit={(e) => { e.preventDefault(); setQuery(q.trim()); }}>
        <button type="button" className={`btn small${status === "visible" ? " primary" : ""}`} onClick={() => setStatus("visible")}>显示中</button>
        <button type="button" className={`btn small${status === "hidden" ? " primary" : ""}`} onClick={() => setStatus("hidden")}>已隐藏</button>
        <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="搜索弹幕内容或账号" maxLength={40} style={{ flex: 1, minWidth: 160 }} />
        <button className="btn small">搜索</button>
      </form>
      {!d ? <p className="muted">正在加载…</p> : d.items.length === 0 ? <p className="muted">没有弹幕。</p> : (
        <div className="table-wrap">
          <table>
            <thead><tr><th>发送时间</th><th>视频</th><th>时间点</th><th>弹幕</th><th>会员</th><th></th></tr></thead>
            <tbody>
              {d.items.map((r) => (
                <tr key={r.id}>
                  <td>{new Date(r.created_at).toLocaleString("zh-CN", { timeZone: "Asia/Shanghai" })}</td>
                  <td>{r.kind === "fan_work" ? "二创 · " : r.episode_no ? `第 ${r.episode_no} 集 · ` : ""}{r.content_title ?? "—"}</td>
                  <td>{clock(r.t_ms)} · {DANMAKU_MODE_LABEL[r.mode] ?? ""}</td>
                  <td><span style={{ color: r.color === 0xffffff ? undefined : `#${r.color.toString(16).padStart(6, "0")}` }}>{r.body_text}</span></td>
                  <td>{r.display_name} <small className="muted">@{r.login_name}{r.muted_until && new Date(r.muted_until) > new Date() ? " · 禁言中" : ""}</small></td>
                  <td>{status === "visible" ? <button className="btn small danger" onClick={() => void act(r, true)}>隐藏</button> : <button className="btn small" onClick={() => void act(r, false)}>恢复</button>}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
