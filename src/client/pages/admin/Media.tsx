import { useCallback, useEffect, useState } from "react";
import { Link } from "react-router";
import { api, errorText } from "../../api";
import { can, useSession } from "../../session";
import { useReauth } from "./Reauth";

interface Cred { id: string; name: string; status: string; expires_at: string; last_used_at: string | null; created_by_login: string }
interface Job { id: string; status: string; original_name: string; content_id: string; origin: "official" | "fan"; attempts: number; max_attempts: number; progress_stage: string | null; progress_percent: number | null; error_code: string | null; worker_name: string | null; created_at: string; uploader_login: string | null; uploader_name: string | null; uploader_status: string | null; uploader_is_staff: number }
const JOB_LABEL: Record<string, string> = { queued: "等待处理工具", claimed: "处理中", uploading: "上传输出中", validating: "服务端核验中", succeeded: "完成", failed: "失败", cancelled: "已取消" };
const fmt = (s: string | null) => (s ? new Date(s).toLocaleString("zh-CN", { timeZone: "Asia/Shanghai" }) : "—");

export function AdminMedia() {
  const { me } = useSession();
  const reauth = useReauth();
  const [creds, setCreds] = useState<Cred[]>([]);
  const [jobs, setJobs] = useState<Job[] | null>(null);
  const [name, setName] = useState("");
  const [token, setToken] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [origin, setOrigin] = useState<"" | "official" | "fan">("");
  const canProcess = can(me, "media.process");

  const load = useCallback(async () => {
    try {
      setJobs((await api<Job[]>("GET", `/admin/media/jobs${origin ? `?origin=${origin}` : ""}`)).data);
      if (canProcess) setCreds((await api<Cred[]>("GET", "/admin/media/processing-credentials")).data);
    } catch (e) { setErr(errorText(e)); }
  }, [canProcess, origin]);
  useEffect(() => { void load(); const t = setInterval(load, 10_000); return () => clearInterval(t); }, [load]);

  return (
    <div className="stack">
      <h1>媒体处理</h1>
      {err && <div className="alert error">{err}</div>}
      <section className="card">
        <h2>处理任务</h2>
        <div className="row" style={{ marginBottom: 8 }}>
          {([["", "全部"], ["official", "官方上传"], ["fan", "会员投稿"]] as const).map(([k, v]) => (
            <button key={k} className={`btn small ${origin === k ? "primary" : ""}`} onClick={() => { setJobs(null); setOrigin(k); }}>{v}</button>
          ))}
          <small className="muted">最近 200 个任务</small>
        </div>
        {!jobs ? <p className="muted">正在加载…</p> : jobs.length === 0 ? <p className="muted">暂无任务</p> : (
          <div className="table-wrap">
            <table>
              <thead><tr><th>文件</th><th>上传者</th><th>状态</th><th>处理机</th><th>尝试</th><th>建立（北京）</th></tr></thead>
              <tbody>{jobs.map((j) => (
                <tr key={j.id}>
                  <td>{j.origin === "fan" ? <span title={j.original_name}>{j.original_name}</span> : <Link to={`/admin/contents/${j.content_id}`}>{j.original_name}</Link>}</td>
                  <td>
                    {j.uploader_name ?? "—"}<br />
                    <small className="muted">{j.uploader_login ? `@${j.uploader_login}` : ""}</small>{" "}
                    <span className={`tag ${j.origin === "fan" ? "fan" : "accent"}`}>{j.origin === "fan" ? (j.uploader_is_staff ? "工作人员投稿" : "会员投稿") : "官方"}</span>
                    {j.uploader_status && j.uploader_status !== "active" && <span className="tag warn" style={{ marginLeft: 4 }}>{j.uploader_status === "deleted" ? "已注销" : "已停用"}</span>}
                  </td>
                  <td>{JOB_LABEL[j.status] ?? j.status}{j.progress_percent != null && ["claimed", "uploading"].includes(j.status) ? ` · ${j.progress_percent}%` : ""}{j.error_code && <small className="err"><br />{j.error_code}</small>}</td>
                  <td>{j.worker_name ?? "—"}</td>
                  <td>{j.attempts}/{j.max_attempts}</td>
                  <td>{fmt(j.created_at)}</td>
                </tr>
              ))}</tbody>
            </table>
          </div>
        )}
      </section>


      {canProcess && (
        <section className="card stack">
          <h2 style={{ margin: 0 }}>处理工具凭证</h2>
          <p className="muted">凭证只能领取和提交媒体处理任务，不能登录后台或读取其他数据。最长 30 天，可随时撤销。</p>
          {token && (
            <div className="stack">
              <div className="alert warn">凭证只显示这一次。请保存在处理机器上（例如写入一个只有你能读的文件），不要贴到聊天或工单里。</div>
              <div className="mono card">{token}</div>
              <p className="muted">在装有 ffmpeg 的电脑上，于项目目录运行（PowerShell）：</p>
              <pre className="mono card">{`$env:WKKW_MEDIA_TOKEN = Get-Content .\\media-token.txt\nnode scripts/media/wkkw-media.mjs work --server ${location.origin}`}</pre>
              <button className="btn small" onClick={() => { void navigator.clipboard.writeText(token); }}>复制凭证</button>
              <button className="btn small ghost" onClick={() => setToken(null)}>我已保存，关闭</button>
            </div>
          )}
          <form className="row" onSubmit={async (e) => {
            e.preventDefault();
            try { const r = await reauth(() => api<{ token: string }>("POST", "/admin/media/processing-credentials", { name, expires_in_days: 7 })); setToken(r.data.token); setName(""); await load(); }
            catch (e2) { setErr(errorText(e2)); }
          }}>
            <input aria-label="处理机名称" placeholder="处理机名称，例如：本机 Windows" value={name} maxLength={60} onChange={(e) => setName(e.target.value)} required style={{ maxWidth: 320 }} />
            <button className="btn primary">生成凭证（7 天）</button>
          </form>
          {creds.length > 0 && (
            <div className="table-wrap">
              <table>
                <thead><tr><th>名称</th><th>状态</th><th>最近使用</th><th>到期</th><th /></tr></thead>
                <tbody>{creds.map((c) => (
                  <tr key={c.id}><td>{c.name}</td><td>{c.status === "active" ? "有效" : c.status === "revoked" ? "已撤销" : "已过期"}</td><td>{fmt(c.last_used_at)}</td><td>{fmt(c.expires_at)}</td>
                    <td>{c.status === "active" && <button className="btn small ghost" onClick={async () => { await api("DELETE", `/admin/media/processing-credentials/${c.id}`); await load(); }}>撤销</button>}</td></tr>
                ))}</tbody>
              </table>
            </div>
          )}
        </section>
      )}
    </div>
  );
}
