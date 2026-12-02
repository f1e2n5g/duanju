import { useCallback, useEffect, useState } from "react";
import { api, errorText } from "../api";
import { FAN_APPEAL_REPLY_DAYS } from "../../shared/fanwork";

export interface FanViolation {
  id: string;
  content_id: string | null;
  content_title: string | null;
  category: string;
  category_label: string;
  redline: boolean;
  penalty: string;
  penalty_label: string;
  ban_until: string | null;
  ban_active: boolean;
  reason: string;
  took_down: boolean;
  status: string;
  created_at: string;
  revoked_at: string | null;
  revoke_reason: string | null;
  appeal: { id: string; status: string; body_text: string; reply: string | null; due_at: string; created_at: string; handled_at: string | null; overdue: boolean } | null;
  can_appeal: boolean;
}

export const fmtTime = (s: string | null) => (s ? new Date(s).toLocaleString("zh-CN", { timeZone: "Asia/Shanghai" }) : "—");
export const APPEAL_STATUS: Record<string, string> = { pending: "申诉处理中", upheld: "申诉未成立", overturned: "申诉成立，已撤销" };

export function penaltyText(v: FanViolation): string {
  if (v.penalty === "suspend") return `禁止投稿至 ${fmtTime(v.ban_until)}`;
  return v.penalty_label;
}

/** 「我的投稿」下方：自己的违规记录；每条可申诉一次 */
export function FanViolations() {
  const [items, setItems] = useState<FanViolation[] | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  const [text, setText] = useState("");
  const [msg, setMsg] = useState<{ kind: "ok" | "error"; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const load = useCallback(async () => {
    try { setItems((await api<FanViolation[]>("GET", "/me/fan-violations")).data); } catch { setItems([]); }
  }, []);
  useEffect(() => { void load(); }, [load]);
  useEffect(() => { if (items?.length && location.hash === "#violations") document.getElementById("violations")?.scrollIntoView(); }, [items]);
  if (!items || items.length === 0) return null;
  async function appeal(id: string) {
    setBusy(true); setMsg(null);
    try {
      const r = await api<{ message: string }>("POST", `/me/fan-violations/${id}/appeal`, { body_text: text });
      setMsg({ kind: "ok", text: r.data.message }); setOpen(null); setText(""); await load();
    } catch (e) { setMsg({ kind: "error", text: errorText(e) }); }
    finally { setBusy(false); }
  }
  return (
    <section id="violations" className="stack">
      <h2 style={{ margin: "12px 0 0" }}>违规记录</h2>
      <p className="muted" style={{ margin: 0 }}>依《二创投稿规范》：第一次违规下架并警告，第二次起每次禁止投稿 3 天；触犯红线（性内容、未成年、真人）永久禁止投稿。每条记录可申诉一次，管理员会在 {FAN_APPEAL_REPLY_DAYS} 天内回复。</p>
      {msg && <div className={`alert ${msg.kind}`} role="status">{msg.text}</div>}
      {items.map((v) => (
        <article key={v.id} className="card stack" style={v.status === "active" ? { borderColor: "var(--danger)" } : undefined}>
          <div className="row" style={{ justifyContent: "space-between" }}>
            <b>{v.content_title ? `《${v.content_title}》` : "投稿"}</b>
            <span className="row">
              {v.status === "revoked" ? <span className="tag">已撤销</span> : <span className={`tag ${v.ban_active ? "warn" : ""}`}>{penaltyText(v)}</span>}
              {v.appeal && <span className="tag">{APPEAL_STATUS[v.appeal.status] ?? v.appeal.status}</span>}
            </span>
          </div>
          <small>{fmtTime(v.created_at)} · {v.category_label}{v.took_down ? " · 作品已下架" : ""}</small>
          <p style={{ margin: 0 }}>说明：{v.reason}</p>
          {v.appeal && <p className="muted" style={{ margin: 0 }}>我的申诉：{v.appeal.body_text}{v.appeal.status === "pending" && `（${fmtTime(v.appeal.due_at)} 前回复）`}</p>}
          {v.appeal?.reply && <p style={{ margin: 0 }}>管理员回复：{v.appeal.reply}</p>}
          {v.can_appeal && (open === v.id ? (
            <div className="stack">
              <textarea rows={3} maxLength={1000} value={text} placeholder="说明你认为处理有误的理由（只能申诉一次，请一次写清楚）" onChange={(e) => setText(e.target.value)} />
              <div className="row">
                <button className="btn small primary" disabled={busy || text.trim().length < 5} onClick={() => void appeal(v.id)}>{busy ? "正在提交…" : "提交申诉"}</button>
                <button className="btn small ghost" onClick={() => setOpen(null)}>取消</button>
              </div>
            </div>
          ) : <div className="row"><button className="btn small" onClick={() => { setOpen(v.id); setText(""); setMsg(null); }}>申诉</button></div>)}
        </article>
      ))}
    </section>
  );
}
