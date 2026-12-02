import { useState } from "react";
import { useSession } from "../session";
import { Link, useLocation } from "react-router";
import { api, errorText } from "../api";
import { BottomSheet } from "./Sheet";

/** 举报：点选原因（不再手打数字），可补充说明 */
const REASONS = [
  { code: "harassment", label: "人身攻击", hint: "辱骂、引战、针对个人" },
  { code: "spam", label: "垃圾内容", hint: "广告、刷屏、引流" },
  { code: "infringement", label: "侵权", hint: "盗用作品、搬运未授权内容" },
  { code: "spoiler", label: "剧透", hint: "未标注的剧情透露" },
  { code: "other", label: "其他", hint: "请在下方写明原因" },
] as const;

export function ReportSheet({ target, onClose, onDone }: { target: { type: "content" | "comment"; id: string; fan?: boolean } | null; onClose: () => void; onDone: (msg: string) => void }) {
  const [code, setCode] = useState<string | null>(null);
  const [detail, setDetail] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  if (!target) return null;
  const close = () => { setCode(null); setDetail(""); setErr(null); onClose(); };
  async function send() {
    if (!code || !target) return;
    setBusy(true); setErr(null);
    try {
      const r = await api<{ message: string }>("POST", "/reports", { target_type: target.type, target_id: target.id, reason_code: code, detail_text: detail.trim() });
      close();
      onDone(r.data.message);
    } catch (e) { setErr(errorText(e)); } finally { setBusy(false); }
  }
  return (
    <BottomSheet label="举报" className="report-sheet" onClose={close} head={<div className="sheet-head"><b>举报{target.type === "comment" ? "这条评论" : target.fan ? "这部二创作品" : "这篇帖子"}</b><button className="btn small ghost" onClick={close} aria-label="关闭">✕</button></div>}>
      <div className="report-reasons" role="radiogroup" aria-label="举报原因">
        {REASONS.map((r) => (
          <button key={r.code} type="button" role="radio" aria-checked={code === r.code} className="report-reason" onClick={() => setCode(r.code)}>
            <b>{r.label}</b><small>{r.hint}</small>
          </button>
        ))}
      </div>
      <textarea rows={2} maxLength={500} value={detail} onChange={(e) => setDetail(e.target.value)} placeholder={code === "other" ? "请写明原因（必填）" : "补充说明（选填）"} aria-label="补充说明" />
      {err && <div className="alert error" role="alert">{err}</div>}
      <button className="btn primary block" disabled={!code || busy || (code === "other" && !detail.trim())} onClick={send}>{busy ? "正在提交…" : "提交举报"}</button>
    </BottomSheet>
  );
}

/** 未登录操作：留在原页，说明原因，再让用户选择去登录（不再一闪就跳走） */
export function ContentReportButton({ id, fan, className = "btn small ghost" }: { id: string; fan?: boolean; className?: string }) {
  const { me } = useSession();
  const location = useLocation();
  const [open, setOpen] = useState(false);
  const [message, setMessage] = useState("");
  return <>
    <button className={className} aria-label={fan ? "举报二创作品" : "举报帖子"} onClick={() => { setMessage(""); setOpen(true); }}>举报</button>
    {open && (me
      ? <ReportSheet target={{ type: "content", id, fan }} onClose={() => setOpen(false)} onDone={setMessage} />
      : <LoginSheet text="登录后可以举报" next={location.pathname + location.search} onClose={() => setOpen(false)} />)}
    {message && <div className="toast" role="status">{message}<button className="btn small" onClick={() => setMessage("")}>知道了</button></div>}
  </>;
}

export function LoginSheet({ text, next, onClose }: { text: string | null; next: string; onClose: () => void }) {
  if (!text) return null;
  return (
    <BottomSheet label="需要登录" className="login-sheet" onClose={onClose} head={<div className="sheet-head"><b>{text}</b><button className="btn small ghost" onClick={onClose} aria-label="关闭">✕</button></div>}>
      <p className="muted" style={{ margin: 0 }}>登录后就能点赞、评论、发帖和举报，浏览不受影响。</p>
      <div className="row" style={{ flexWrap: "nowrap" }}>
        <Link className="btn primary" style={{ flex: 1 }} to="/login" state={{ from: next }}>登录</Link>
        <Link className="btn" style={{ flex: 1 }} to="/register" state={{ from: next }}>注册</Link>
      </div>
    </BottomSheet>
  );
}
