import { useEffect, useState } from "react";
import { Link, useSearchParams } from "react-router";
import { api, errorText } from "../../api";
import { SiteMediaGallery, type SiteMedia } from "../../components/SiteMedia";
import { STATUS_LABEL } from "../support";
import "../polls.css";

/** 后台「客服反馈」：查看会员 / 访客反馈、截图，回复、结案、内部备注（站主 2026-11-28） */
type Status = "open" | "processing" | "replied" | "closed";
interface Row {
  id: string; ticket_no: number; category: string; category_label: string; subject: string; status: Status; created_at: string; last_message_at: string;
  member: { user_id: string; login_name: string | null; display_name: string | null } | null; contact: string; messages: number; images: number; preview: string;
}
interface ListResp { counts: Record<string, number>; categories: { key: string; label: string }[]; tickets: Row[] }
interface Detail {
  id: string; ticket_no: number; category_label: string; subject: string; status: Status; created_at: string; body: string; contact: string; page_url: string; device: string; internal_note: string;
  member: { user_id: string; login_name: string; display_name: string | null; email: string | null; registered_at: string | null; account_status?: string; email_verified: boolean; points: number; tickets: number } | null;
  media: SiteMedia[]; messages: { id: string; author: "member" | "staff"; body: string; created_at: string; name: string | null }[];
}
const fmt = (iso: string | null) => (iso ? new Date(iso).toLocaleString("zh-CN", { timeZone: "Asia/Shanghai", month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit", hour12: false }) : "—");
const FILTERS: [string, string][] = [["active", "待处理"], ["replied", "已回复"], ["closed", "已结案"], ["all", "全部"]];

export function AdminSupport() {
  const [sp, setSp] = useSearchParams();
  const sel = sp.get("t");
  const [status, setStatus] = useState("active");
  const [cat, setCat] = useState("");
  const [q, setQ] = useState("");
  const [d, setD] = useState<ListResp | null>(null);
  const [err, setErr] = useState("");
  const load = () => api<ListResp>("GET", `/admin/support/tickets?status=${status}&category=${cat}&q=${encodeURIComponent(q)}`).then((r) => setD(r.data)).catch((e) => setErr(errorText(e)));
  useEffect(() => { void load(); }, [status, cat]);
  const pending = (d?.counts.open ?? 0) + (d?.counts.processing ?? 0);
  return (
    <div className="stack">
      <div className="row" style={{ justifyContent: "space-between", flexWrap: "wrap" }}>
        <h1 style={{ margin: 0 }}>客服反馈{pending > 0 && <span className="badge-count" style={{ marginLeft: 8 }}>{pending}</span>}</h1>
        <Link className="btn small ghost" to="/admin/settings">寄信通知设置 ›</Link>
      </div>
      <p className="muted" style={{ margin: 0 }}>会员在「我的 › 联系客服」提交的问题。新反馈按「站点设置 › 客服反馈」寄到站长信箱；回复后会员会收到站内通知，访客的回复会寄到对方留的邮箱。</p>
      <div className="row" style={{ gap: 6, flexWrap: "wrap" }}>
        {FILTERS.map(([k, l]) => <button key={k} className={`btn small ${status === k ? "primary" : "ghost"}`} onClick={() => setStatus(k)}>{l}{k === "active" && pending ? ` ${pending}` : ""}</button>)}
        <select value={cat} onChange={(e) => setCat(e.target.value)}><option value="">全部类型</option>{d?.categories.map((c) => <option key={c.key} value={c.key}>{c.label}</option>)}</select>
        <form onSubmit={(e) => { e.preventDefault(); void load(); }} className="row" style={{ gap: 4 }}>
          <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="搜索编号、标题、会员" />
          <button className="btn small">搜索</button>
        </form>
      </div>
      {err && <div className="alert error">{err}</div>}
      <div className="support-admin">
        <div className="ticket-list">
          {!d ? <p className="muted">正在加载…</p> : d.tickets.length === 0 ? <p className="muted">没有反馈</p> : d.tickets.map((t) => (
            <button key={t.id} type="button" className={`ticket-item${sel === t.id ? " on" : ""}`} onClick={() => setSp({ t: t.id })}>
              <span className="row" style={{ justifyContent: "space-between" }}><b>#{t.ticket_no} {t.subject}</b><span className={`tag ${t.status === "open" ? "warn" : t.status === "replied" ? "accent" : ""}`}>{STATUS_LABEL[t.status]}</span></span>
              <small className="muted">{t.category_label} · {t.member ? `${t.member.display_name ?? t.member.login_name}（@${t.member.login_name}）` : `访客 ${t.contact}`} · {fmt(t.last_message_at)}</small>
              <small className="muted">{t.preview}{t.images ? ` · 截图 ${t.images}` : ""}{t.messages ? ` · 往来 ${t.messages}` : ""}</small>
            </button>
          ))}
        </div>
        <div>{sel ? <TicketPane key={sel} id={sel} onChanged={() => void load()} /> : <div className="card"><p className="muted">选择左边一条反馈查看详情</p></div>}</div>
      </div>
    </div>
  );
}

function TicketPane({ id, onChanged }: { id: string; onChanged: () => void }) {
  const [t, setT] = useState<Detail | null>(null);
  const [err, setErr] = useState("");
  const [msg, setMsg] = useState("");
  const [reply, setReply] = useState("");
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const load = () => api<Detail>("GET", `/admin/support/tickets/${id}`).then((r) => { setT(r.data); setNote(r.data.internal_note); }).catch((e) => setErr(errorText(e)));
  useEffect(() => { void load(); }, [id]);
  if (err) return <div className="alert error">{err}</div>;
  if (!t) return <p className="muted">正在加载…</p>;
  const send = async (close: boolean) => {
    if (!reply.trim()) return;
    setBusy(true); setMsg("");
    try {
      const r = await api<{ emailed: boolean }>("POST", `/admin/support/tickets/${id}/reply`, { body: reply, close });
      setReply(""); await load(); onChanged();
      setMsg(t.member ? "已回复，会员会收到站内通知" : r.data.emailed ? "已回复，并寄到访客邮箱" : "已保存回复，但寄给访客的邮件没有寄出");
    } catch (e) { setErr(errorText(e)); } finally { setBusy(false); }
  };
  const patch = async (body: { status?: Status; internal_note?: string }) => {
    setBusy(true);
    try { await api("PATCH", `/admin/support/tickets/${id}`, body); await load(); onChanged(); setMsg("已保存"); } catch (e) { setErr(errorText(e)); } finally { setBusy(false); }
  };
  return (
    <div className="stack">
      <section className="card">
        <div className="row" style={{ justifyContent: "space-between", flexWrap: "wrap" }}>
          <h2 style={{ margin: 0 }}>#{t.ticket_no} {t.subject}</h2>
          <select value={t.status} disabled={busy} onChange={(e) => void patch({ status: e.target.value as Status })}>
            {(Object.keys(STATUS_LABEL) as Status[]).map((s) => <option key={s} value={s}>{STATUS_LABEL[s]}</option>)}
          </select>
        </div>
        <small className="muted">{t.category_label} · {fmt(t.created_at)}{t.page_url ? ` · 来自页面 ${t.page_url}` : ""}</small>
        <p style={{ whiteSpace: "pre-wrap" }}>{t.body}</p>
        <SiteMediaGallery media={t.media} />
        {t.contact && <p className="muted">联系方式：{t.contact}</p>}
        <details><summary className="muted">设备信息</summary><small className="muted" style={{ wordBreak: "break-all" }}>{t.device || "—"}</small></details>
      </section>
      <section className="card">
        <h3 style={{ marginTop: 0 }}>会员资料</h3>
        {t.member ? (
          <ul className="list">
            <li><span>会员</span><b>{t.member.display_name ?? t.member.login_name}（@{t.member.login_name}）</b></li>
            <li><span>邮箱</span><b>{t.member.email ?? "未绑定"}{t.member.email ? (t.member.email_verified ? " ✓ 已验证" : "（未验证）") : ""}</b></li>
            <li><span>注册时间</span><b>{fmt(t.member.registered_at)}</b></li>
            <li><span>账号状态</span><b>{t.member.account_status === "active" ? "正常" : t.member.account_status ?? "—"}</b></li>
            <li><span>积分余额</span><b>{t.member.points}</b></li>
            <li><span>历史反馈</span><b>{t.member.tickets} 条</b></li>
          </ul>
        ) : <p className="muted">访客提交（没有登录），回复会寄到 {t.contact}</p>}
        {t.member && <Link className="btn small ghost" to={`/admin/members?q=${encodeURIComponent(t.member.login_name)}`}>到会员管理查看 ›</Link>}
      </section>
      {t.messages.map((m) => (
        <section key={m.id} className={`card support-msg ${m.author}`}>
          <small className="muted">{m.author === "staff" ? "客服回复" : "会员补充"} · {fmt(m.created_at)}</small>
          <p style={{ whiteSpace: "pre-wrap", margin: "6px 0 0" }}>{m.body}</p>
        </section>
      ))}
      <section className="card">
        <div className="field"><label htmlFor="sa-reply">回复会员</label><textarea id="sa-reply" rows={4} maxLength={3000} value={reply} onChange={(e) => setReply(e.target.value)} placeholder="会以「官方客服」名义显示" /></div>
        <div className="row" style={{ gap: 8 }}>
          <button className="btn primary" disabled={busy || !reply.trim()} onClick={() => void send(false)}>回复</button>
          <button className="btn" disabled={busy || !reply.trim()} onClick={() => void send(true)}>回复并结案</button>
        </div>
        {msg && <div className="alert ok" role="status" style={{ marginTop: 8 }}>{msg}</div>}
      </section>
      <section className="card">
        <div className="field"><label htmlFor="sa-note">内部备注（会员看不到）</label><textarea id="sa-note" rows={2} maxLength={2000} value={note} onChange={(e) => setNote(e.target.value)} /></div>
        <button className="btn small" disabled={busy || note === t.internal_note} onClick={() => void patch({ internal_note: note })}>保存备注</button>
      </section>
    </div>
  );
}
