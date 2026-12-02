import { useEffect, useRef, useState } from "react";
import { Link, useSearchParams } from "react-router";
import { api, errorText, fieldErrors } from "../api";
import { useSession } from "../session";
import { TurnstileBox, type TurnstileHandle } from "../components/Turnstile";
import "./polls.css";
import { SiteMediaGallery, SiteMediaPicker, type SiteMedia } from "../components/SiteMedia";

/** 联系客服（站主 2026-11-28）：反映问题、上传截图；客服回复后站内通知。没登录也能提交（留联系邮箱） */
interface Config { enabled: boolean; guest_allowed: boolean; max_images: number; categories: { key: string; label: string }[] }
interface TicketItem { id: string; ticket_no: number; category: string; category_label: string; subject: string; status: Status; unread: boolean; created_at: string; last_message_at: string }
type Status = "open" | "processing" | "replied" | "closed";
interface TicketDetail extends TicketItem { body: string; contact: string; page_url: string; media: SiteMedia[]; messages: { id: string; author: "member" | "staff"; body: string; created_at: string; name: string | null }[] }

export const STATUS_LABEL: Record<Status, string> = { open: "等待处理", processing: "处理中", replied: "客服已回复", closed: "已结案" };
const fmt = (iso: string) => new Date(iso).toLocaleString("zh-CN", { timeZone: "Asia/Shanghai", month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit", hour12: false });

export function SupportPage() {
  const { me, site, loading } = useSession();
  const [cfg, setCfg] = useState<Config | null>(null);
  const [list, setList] = useState<TicketItem[] | null>(null);
  const [sp, setSp] = useSearchParams();
  const open = sp.get("t");
  const [err, setErr] = useState("");
  const loadList = () => { if (me) void api<TicketItem[]>("GET", "/support/tickets").then((r) => setList(r.data)).catch((e) => setErr(errorText(e))); };
  useEffect(() => { void api<Config>("GET", "/support/config").then((r) => setCfg(r.data)).catch((e) => setErr(errorText(e))); }, []);
  useEffect(loadList, [me?.user_id]);
  if (loading || !cfg) return <p className="muted">正在加载…</p>;
  if (!cfg.enabled) return <div className="empty"><p>客服反馈暂未开放。</p></div>;
  if (open && me) return <TicketView id={open} onBack={() => { setSp({}); loadList(); }} />;
  return (
    <div className="stack">
      <h1>联系客服</h1>
      <p className="muted">遇到问题、发现 Bug 或有建议都可以告诉我们。附上截图会更快找到原因，客服会在站内回复你。</p>
      {err && <div className="alert error">{err}</div>}
      {!me && !cfg.guest_allowed && <div className="alert warn">请先 <Link to="/login" state={{ from: "/support" }}>登录</Link> 再反馈。</div>}
      {(me || cfg.guest_allowed) && <NewTicketForm cfg={cfg} guest={!me} turnstileKey={site?.turnstile_site_key ?? null} onCreated={(id) => { loadList(); if (me) setSp({ t: id }); }} />}
      {me && (
        <section className="card">
          <h2>我的反馈</h2>
          {!list ? <p className="muted">正在加载…</p> : list.length === 0 ? <p className="muted">还没有反馈记录</p> : (
            <ul className="list">
              {list.map((t) => (
                <li key={t.id}>
                  <button type="button" className="linklike support-row" onClick={() => setSp({ t: t.id })}>
                    <span><b>#{t.ticket_no} {t.subject}</b>{t.unread && <span className="badge-count">新回复</span>}<small className="muted menu-sub">{t.category_label} · {fmt(t.created_at)}</small></span>
                    <span className={`tag ${t.status === "replied" ? "accent" : t.status === "closed" ? "" : "warn"}`}>{STATUS_LABEL[t.status]}</span>
                  </button>
                </li>
              ))}
            </ul>
          )}
        </section>
      )}
    </div>
  );
}

function NewTicketForm({ cfg, guest, turnstileKey, onCreated }: { cfg: Config; guest: boolean; turnstileKey: string | null; onCreated: (id: string) => void }) {
  const { me } = useSession();
  const [f, setF] = useState({ category: "", subject: "", body: "", contact: "" });
  const [media, setMedia] = useState<SiteMedia[]>([]);
  const [uploading, setUploading] = useState(false);
  const [fe, setFe] = useState<Record<string, string>>({});
  const [msg, setMsg] = useState<{ kind: "ok" | "error"; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [ts, setTs] = useState("");
  const tsRef = useRef<TurnstileHandle>(null);
  const from = typeof document !== "undefined" ? (document.referrer && new URL(document.referrer, location.origin).origin === location.origin ? new URL(document.referrer).pathname : "") : "";
  return (
    <section className="card">
      <h2>新建反馈</h2>
      {me && <p className="muted" style={{ marginTop: 0 }}>会以 <b>{me.identity?.display_name}</b>（@{me.login_name}）的身份提交，客服能看到你的会员资料，方便查账号问题。</p>}
      {msg && <div className={`alert ${msg.kind}`} role="status">{msg.text}</div>}
      <form className="form" noValidate onSubmit={async (e) => {
        e.preventDefault();
        setFe({}); setMsg(null);
        if (!f.category) { setFe({ category: "请选择问题类型" }); return; }
        setBusy(true);
        try {
          const r = await api<{ id: string; ticket_no: number }>("POST", "/support/tickets", {
            category: f.category, subject: f.subject, body: f.body, contact: f.contact, page_url: from, media_ids: media.map((m) => m.id), ...(ts ? { turnstile_token: ts } : {}),
          });
          setF({ category: "", subject: "", body: "", contact: "" }); setMedia([]);
          setMsg({ kind: "ok", text: guest ? `已收到你的反馈 #${r.data.ticket_no}，客服会回复到你留的邮箱。` : `已提交反馈 #${r.data.ticket_no}，客服回复后会通知你。` });
          onCreated(r.data.id);
        } catch (e2) {
          setFe(fieldErrors(e2)); setMsg({ kind: "error", text: errorText(e2) });
          tsRef.current?.reset();
        } finally { setBusy(false); }
      }}>
        <div className="field">
          <label htmlFor="sp-cat">问题类型</label>
          <select id="sp-cat" value={f.category} onChange={(e) => setF({ ...f, category: e.target.value })} aria-invalid={!!fe.category}>
            <option value="">请选择</option>
            {cfg.categories.map((c) => <option key={c.key} value={c.key}>{c.label}</option>)}
          </select>
          {fe.category && <span className="err">{fe.category}</span>}
        </div>
        <div className="field">
          <label htmlFor="sp-sub">标题</label>
          <input id="sp-sub" value={f.subject} maxLength={80} placeholder="一句话说明问题，例如：积分兑换后没收到表情" onChange={(e) => setF({ ...f, subject: e.target.value })} aria-invalid={!!fe.subject} />
          {fe.subject && <span className="err">{fe.subject}</span>}
        </div>
        <div className="field">
          <label htmlFor="sp-body">详细说明</label>
          <textarea id="sp-body" rows={6} maxLength={3000} value={f.body} placeholder="发生了什么？在哪个页面？用的是手机还是电脑、什么浏览器？" onChange={(e) => setF({ ...f, body: e.target.value })} aria-invalid={!!fe.body} />
          <span className="hint">{[...f.body].length} / 3000</span>
          {fe.body && <span className="err">{fe.body}</span>}
        </div>
        <div className="field">
          <label>截图（选填，最多 {cfg.max_images} 张）</label>
          <SiteMediaPicker items={media} purpose="support" max={cfg.max_images} guest={guest} label="添加截图" onChange={(m, b) => { setMedia(m); setUploading(b); }} />
        </div>
        <div className="field">
          <label htmlFor="sp-contact">{guest ? "联系邮箱（必填，客服回复会寄到这里）" : "其他联系方式（选填，QQ / 微信 / 邮箱）"}</label>
          <input id="sp-contact" value={f.contact} maxLength={120} type={guest ? "email" : "text"} onChange={(e) => setF({ ...f, contact: e.target.value })} aria-invalid={!!fe.contact} />
          {fe.contact && <span className="err">{fe.contact}</span>}
        </div>
        {guest && <TurnstileBox ref={tsRef} siteKey={turnstileKey} action="support" onToken={setTs} />}
        <button className="btn primary" disabled={busy || uploading}>{busy ? "正在提交…" : uploading ? "截图上传中…" : "提交反馈"}</button>
        {guest && <small className="muted">已有账号？<Link to="/login" state={{ from: "/support" }}>登录</Link>后提交，可以在站内看到客服回复。</small>}
      </form>
    </section>
  );
}

function TicketView({ id, onBack }: { id: string; onBack: () => void }) {
  const [t, setT] = useState<TicketDetail | null>(null);
  const [err, setErr] = useState("");
  const [reply, setReply] = useState("");
  const [busy, setBusy] = useState(false);
  const load = () => api<TicketDetail>("GET", `/support/tickets/${id}`).then((r) => setT(r.data)).catch((e) => setErr(errorText(e)));
  useEffect(() => { void load(); }, [id]);
  return (
    <div className="stack">
      <button type="button" className="btn ghost small" onClick={onBack} style={{ alignSelf: "flex-start" }}>‹ 返回我的反馈</button>
      {err && <div className="alert error">{err}</div>}
      {!t ? <p className="muted">正在加载…</p> : (
        <>
          <section className="card">
            <div className="row" style={{ justifyContent: "space-between" }}>
              <h1 style={{ margin: 0 }}>#{t.ticket_no} {t.subject}</h1>
              <span className={`tag ${t.status === "replied" ? "accent" : t.status === "closed" ? "" : "warn"}`}>{STATUS_LABEL[t.status]}</span>
            </div>
            <small className="muted">{t.category_label} · 提交于 {fmt(t.created_at)}</small>
            <p style={{ whiteSpace: "pre-wrap" }}>{t.body}</p>
            <SiteMediaGallery media={t.media} />
          </section>
          {t.messages.map((m) => (
            <section key={m.id} className={`card support-msg ${m.author}`}>
              <small className="muted">{m.author === "staff" ? "官方客服" : "我"} · {fmt(m.created_at)}</small>
              <p style={{ whiteSpace: "pre-wrap", margin: "6px 0 0" }}>{m.body}</p>
            </section>
          ))}
          {t.status !== "closed" ? (
            <section className="card">
              <form className="form" onSubmit={async (e) => {
                e.preventDefault(); if (!reply.trim()) return; setBusy(true);
                try { await api("POST", `/support/tickets/${id}/messages`, { body: reply }); setReply(""); await load(); } catch (e2) { setErr(errorText(e2)); } finally { setBusy(false); }
              }}>
                <div className="field"><label htmlFor="sp-more">补充说明</label><textarea id="sp-more" rows={3} maxLength={3000} value={reply} onChange={(e) => setReply(e.target.value)} /></div>
                <button className="btn" disabled={busy || !reply.trim()}>发送</button>
              </form>
            </section>
          ) : <p className="muted">这条反馈已结案。还有问题的话，请返回新建一条反馈。</p>}
        </>
      )}
    </div>
  );
}
