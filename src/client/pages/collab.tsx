import { useCallback, useEffect, useState } from "react";
import { Link } from "react-router";
import { api, errorText, fieldErrors } from "../api";

export interface Collaborator { user_id: string; status: "pending" | "accepted" | "declined"; display_name: string | null; login_name: string }

const CO_STATUS: Record<string, string> = { pending: "等待对方接受", accepted: "已接受", declined: "已拒绝" };

/** 投稿编辑页：邀请 / 移除合作者（作品发布过之后锁定） */
export function CollabSection({ contentId, collaborator, editable, onChange }: { contentId: string; collaborator: Collaborator | null; editable: boolean; onChange: () => void }) {
  const [name, setName] = useState("");
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  if (!editable && !collaborator) return null;
  async function invite() {
    setBusy(true); setErr(null);
    try { await api("PUT", `/submissions/${contentId}/collaborator`, { name }); setName(""); onChange(); }
    catch (e) { const fe = fieldErrors(e); setErr(fe.name ?? errorText(e)); }
    finally { setBusy(false); }
  }
  async function remove() {
    if (!confirm("移除合作者？作品会改回你一个人投稿。")) return;
    setBusy(true); setErr(null);
    try { await api("DELETE", `/submissions/${contentId}/collaborator`); onChange(); }
    catch (e) { setErr(errorText(e)); }
    finally { setBusy(false); }
  }
  return (
    <section className="card stack">
      <h2 style={{ margin: 0 }}>联合投稿（选填）</h2>
      <p className="muted" style={{ margin: 0 }}>和一位会员共同署名：对方接受邀请后才能送审；上架奖励、热度奖励、周榜奖励两人平分（奇数多的 1 分归你）。作品违规时两人都会被记违规。</p>
      {collaborator ? (
        <div className="row" style={{ justifyContent: "space-between" }}>
          <span>合作者：<b>@{collaborator.display_name ?? collaborator.login_name}</b> <span className={`tag ${collaborator.status === "declined" ? "warn" : ""}`}>{CO_STATUS[collaborator.status]}</span></span>
          {editable && <button className="btn small ghost danger" disabled={busy} onClick={() => void remove()}>移除</button>}
        </div>
      ) : null}
      {editable && (!collaborator || collaborator.status === "declined") && (
        <div className="row">
          <input aria-label="合作者账号或昵称" placeholder="对方的登录账号或昵称" value={name} maxLength={60} onChange={(e) => setName(e.target.value)} style={{ flex: 1, minWidth: 0 }} />
          <button className="btn small" disabled={busy || !name.trim()} onClick={() => void invite()}>{collaborator ? "改邀请这位" : "发送邀请"}</button>
        </div>
      )}
      {!editable && collaborator && <small className="muted">作品送审或发布后不能更换合作者。</small>}
      {err && <span className="err">{err}</span>}
    </section>
  );
}

interface Invite { content_id: string; status: string; title: string; inviter: string | null; publication_status: string; created_at: string }

/** 我的投稿：收到的联合投稿邀请、参与的作品 */
export function CollabInvites() {
  const [items, setItems] = useState<Invite[] | null>(null);
  const [msg, setMsg] = useState<{ kind: "ok" | "error"; text: string } | null>(null);
  const load = useCallback(async () => {
    try { setItems((await api<Invite[]>("GET", "/me/collab-invites")).data); } catch { setItems([]); }
  }, []);
  useEffect(() => { void load(); }, [load]);
  useEffect(() => { if (items?.length && location.hash === "#collab") document.getElementById("collab")?.scrollIntoView(); }, [items]);
  if (!items || items.length === 0) return null;
  async function respond(id: string, accept: boolean) {
    if (!accept && !confirm("拒绝这个联合投稿邀请？")) return;
    try { await api("POST", `/me/collab-invites/${id}`, { accept }); setMsg({ kind: "ok", text: accept ? "已接受，作品发布后你会一起署名并平分积分" : "已拒绝" }); await load(); }
    catch (e) { setMsg({ kind: "error", text: errorText(e) }); }
  }
  return (
    <section id="collab" className="stack">
      <h2 style={{ margin: "12px 0 0" }}>联合投稿</h2>
      {msg && <div className={`alert ${msg.kind}`} role="status">{msg.text}</div>}
      {items.map((v) => (
        <article key={v.content_id} className="card stack">
          <div className="row" style={{ justifyContent: "space-between" }}>
            <b>《{v.title}》</b>
            <span className="tag">{v.status === "pending" ? "待你回复" : v.status === "accepted" ? (v.publication_status === "published" ? "已发布 · 共同署名" : "已接受") : "已拒绝"}</span>
          </div>
          <small>@{v.inviter ?? "会员"} 邀请你共同署名，作品的积分奖励两人平分</small>
          {v.status === "pending" && (
            <div className="row">
              <button className="btn small primary" onClick={() => void respond(v.content_id, true)}>接受</button>
              <button className="btn small" onClick={() => void respond(v.content_id, false)}>拒绝</button>
            </div>
          )}
          {v.status === "accepted" && v.publication_status === "published" && <Link to={`/posts/${v.content_id}`}>查看作品 ›</Link>}
        </article>
      ))}
    </section>
  );
}
