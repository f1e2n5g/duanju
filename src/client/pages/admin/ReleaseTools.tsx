import { useCallback, useEffect, useState } from "react";
import { Link } from "react-router";
import { api, ApiError, CSRF_HEADER, errorText } from "../../api";

/**
 * 后台代发与排程发布共用元件：
 *   - AuthorPicker：作者二选一（站内会员 / 外部作者名称）
 *   - ReleasePanel：立即发布或设定时间，可选发到官方群、全站通知
 *   - AdminReleases：所有排程的总表（可取消）
 */
export type ReleaseType = "novel" | "podcast" | "reward";
export interface Release {
  id: string; target_type: ReleaseType; target_id: string; title: string; publish_at: string;
  push_group: boolean; notify_all: boolean; notify_title: string; notify_body: string;
  status: "pending" | "running" | "done" | "canceled" | "failed";
  result: { group_messages?: number; notified?: number } | null; error: string | null; created_at: string; done_at: string | null;
}

const fmt = new Intl.DateTimeFormat("zh-CN", { timeZone: "Asia/Shanghai", month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit", hour12: false });
export const bjTime = (iso: string) => fmt.format(new Date(iso));
const TYPE_LABEL: Record<ReleaseType, string> = { novel: "小说", podcast: "播客", reward: "贴图包 / 商品" };
const STATUS_LABEL: Record<Release["status"], string> = { pending: "等待发布", running: "发布中", done: "已发布", canceled: "已取消", failed: "失败" };
const targetLink = (r: Pick<Release, "target_type" | "target_id">) =>
  r.target_type === "novel" ? `/admin/novels/${r.target_id}` : r.target_type === "podcast" ? `/podcasts/${r.target_id}` : `/admin/rewards`;

/** datetime-local（北京时间）⇄ ISO */
function bjLocalToIso(v: string) {
  return v ? new Date(`${v}:00+08:00`).toISOString() : null;
}
function defaultBjLocal() {
  const d = new Date(Date.now() + 8 * 3600_000 + 3600_000);
  d.setUTCMinutes(0, 0, 0);
  return d.toISOString().slice(0, 16);
}

export interface AuthorValue { mode: "self" | "member" | "name"; member: string; name: string }
export const emptyAuthor: AuthorValue = { mode: "self", member: "", name: "" };

export function AuthorPicker({ value, onChange, selfLabel = "官方（我自己）" }: { value: AuthorValue; onChange: (v: AuthorValue) => void; selfLabel?: string }) {
  const [found, setFound] = useState<string | null>(null);
  const check = async () => {
    setFound(null);
    if (!value.member.trim()) return;
    try {
      const r = await api<{ name: string; login_name: string }>("GET", `/admin/releases/member?q=${encodeURIComponent(value.member.trim())}`);
      setFound(`✓ ${r.data.name}（登录名 ${r.data.login_name}）`);
    } catch (e) { setFound(`✗ ${errorText(e)}`); }
  };
  return (
    <fieldset className="stack" style={{ gap: 6, border: 0, padding: 0, margin: 0 }}>
      <legend className="muted"><small>作者</small></legend>
      <div className="row" style={{ gap: 12, flexWrap: "wrap" }}>
        {(["self", "member", "name"] as const).map((m) => (
          <label key={m} className="row" style={{ gap: 4 }}>
            <input type="radio" checked={value.mode === m} onChange={() => onChange({ ...value, mode: m })} />
            {m === "self" ? selfLabel : m === "member" ? "代站内会员发布" : "外部作者（只写名称）"}
          </label>
        ))}
      </div>
      {value.mode === "member" && (
        <div className="row" style={{ gap: 6, flexWrap: "wrap" }}>
          <input placeholder="会员登录名、昵称或主页 ID" value={value.member} maxLength={64} onChange={(e) => { setFound(null); onChange({ ...value, member: e.target.value }); }} onBlur={() => void check()} />
          <button type="button" className="btn small ghost" onClick={() => void check()}>查找</button>
          {found && <small className={found.startsWith("✓") ? "" : "error"}>{found}</small>}
        </div>
      )}
      {value.mode === "member" && <small className="muted">作品会算在这位会员名下，显示在他的主页，周榜也算他的。</small>}
      {value.mode === "name" && <input placeholder="作者名称，例如：某某（授权转载）" value={value.name} maxLength={40} onChange={(e) => onChange({ ...value, name: e.target.value })} />}
    </fieldset>
  );
}

/** 立即发布 / 排程发布；同一作品已有排程时显示排程并可取消 */
export function ReleasePanel({ type, id, live, onDone }: { type: ReleaseType; id: string; live: boolean; onDone?: () => void }) {
  const [list, setList] = useState<Release[] | null>(null);
  const [when, setWhen] = useState<"now" | "later">("later");
  const [at, setAt] = useState(defaultBjLocal);
  const [pushGroup, setPushGroup] = useState(true);
  const [notifyAll, setNotifyAll] = useState(false);
  const [nTitle, setNTitle] = useState("");
  const [nBody, setNBody] = useState("");
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ kind: "ok" | "error"; text: string } | null>(null);

  const load = useCallback(async () => {
    try { setList((await api<Release[]>("GET", `/admin/releases?type=${type}&target_id=${encodeURIComponent(id)}`)).data); } catch { setList([]); }
  }, [type, id]);
  useEffect(() => { void load(); }, [load]);
  const pending = list?.find((r) => r.status === "pending" || r.status === "running");
  const last = list?.find((r) => r.status === "done" || r.status === "failed");

  const submit = async () => {
    const publish_at = when === "now" ? null : bjLocalToIso(at);
    if (when === "later" && (!publish_at || Date.parse(publish_at) < Date.now())) { setMsg({ kind: "error", text: "请选一个未来的时间" }); return; }
    if (notifyAll && !confirm("到时会给全站所有会员各发一则通知，确定吗？")) return;
    setBusy(true); setMsg(null);
    try {
      const r = await api<Release>("POST", "/admin/releases", { target_type: type, target_id: id, publish_at, push_group: pushGroup, notify_all: notifyAll, notify_title: nTitle.trim(), notify_body: nBody.trim() });
      setMsg({ kind: "ok", text: r.data.status === "done" ? `已发布${r.data.result?.group_messages ? `，官方群已发卡片` : ""}${r.data.result?.notified ? `，已通知 ${r.data.result.notified} 位会员` : ""}` : `已排程，将在 ${bjTime(r.data.publish_at)}（北京时间）发布` });
      await load(); onDone?.();
    } catch (e) { setMsg({ kind: "error", text: errorText(e) }); } finally { setBusy(false); }
  };
  const cancel = async (r: Release) => {
    if (!confirm("取消这个排程？作品会保持未公开。")) return;
    try { await api("POST", `/admin/releases/${r.id}/cancel`); setMsg({ kind: "ok", text: "已取消排程" }); await load(); onDone?.(); } catch (e) { setMsg({ kind: "error", text: errorText(e) }); }
  };

  return (
    <div className="stack" style={{ gap: 8 }}>
      {msg && <div className={`alert ${msg.kind}`} role="status">{msg.text}</div>}
      {pending ? (
        <div className="row between" style={{ flexWrap: "wrap", gap: 8 }}>
          <span>⏰ 将在 <b>{bjTime(pending.publish_at)}</b>（北京时间）发布{pending.push_group ? " · 发到官方群" : ""}{pending.notify_all ? " · 通知全站" : ""}</span>
          {pending.status === "pending" && <button className="btn small ghost danger" onClick={() => void cancel(pending)}>取消排程</button>}
        </div>
      ) : (
        <>
          {live && <small className="muted">这个作品已经公开了。选「立即」只会补发官方群卡片和通知；要排程请先下架。</small>}
          <div className="row" style={{ gap: 12, flexWrap: "wrap" }}>
            <label className="row" style={{ gap: 4 }}><input type="radio" checked={when === "now"} onChange={() => setWhen("now")} />立即发布</label>
            <label className="row" style={{ gap: 4 }}><input type="radio" checked={when === "later"} onChange={() => setWhen("later")} disabled={live} />定时发布</label>
            {when === "later" && <input type="datetime-local" value={at} onChange={(e) => setAt(e.target.value)} aria-label="发布时间（北京时间）" />}
            {when === "later" && <small className="muted">北京时间，每 5 分钟检查一次</small>}
          </div>
          <label className="row" style={{ gap: 4 }}><input type="checkbox" checked={pushGroup} onChange={(e) => setPushGroup(e.target.checked)} />发布时在官方群发分享卡片</label>
          <label className="row" style={{ gap: 4 }}><input type="checkbox" checked={notifyAll} onChange={(e) => setNotifyAll(e.target.checked)} />发布时给全站会员发站内通知（有开浏览器推送的也会收到推送）</label>
          {notifyAll && (
            <div className="stack" style={{ gap: 6 }}>
              <input placeholder="通知标题（留空自动产生，例如「新播客上线：标题」）" value={nTitle} maxLength={60} onChange={(e) => setNTitle(e.target.value)} />
              <input placeholder="通知内容（留空 = 点开就能看）" value={nBody} maxLength={200} onChange={(e) => setNBody(e.target.value)} />
            </div>
          )}
          <div><button className="btn" disabled={busy} onClick={() => void submit()}>{busy ? "处理中…" : when === "now" ? "立即发布" : "确定排程"}</button></div>
        </>
      )}
      {!pending && last && <small className="muted">上次：{STATUS_LABEL[last.status]} {last.done_at ? bjTime(last.done_at) : ""}{last.error ? `（${last.error}）` : ""}</small>}
    </div>
  );
}

/** multipart 上传（带 CSRF），错误转成 ApiError */
export async function uploadForm<T>(path: string, form: FormData): Promise<T> {
  const res = await fetch(`/api/v1${path}`, { method: "POST", body: form, credentials: "same-origin", headers: { Accept: "application/json", [CSRF_HEADER]: "1" } });
  const json = await res.json().catch(() => null);
  if (!res.ok) throw new ApiError(json?.error?.code ?? "INTERNAL_ERROR", json?.error?.message ?? "上传失败", res.status, json?.error?.details);
  return json.data as T;
}

/** 后台页：排程发布总表 */
export function AdminReleases() {
  const [list, setList] = useState<Release[] | null>(null);
  const [msg, setMsg] = useState<{ kind: "ok" | "error"; text: string } | null>(null);
  const load = useCallback(async () => {
    try { setList((await api<Release[]>("GET", "/admin/releases")).data); } catch (e) { setMsg({ kind: "error", text: errorText(e) }); }
  }, []);
  useEffect(() => { void load(); }, [load]);
  const cancel = async (r: Release) => {
    if (!confirm(`取消《${r.title}》的排程？作品会保持未公开。`)) return;
    try { await api("POST", `/admin/releases/${r.id}/cancel`); setMsg({ kind: "ok", text: "已取消" }); await load(); } catch (e) { setMsg({ kind: "error", text: errorText(e) }); }
  };
  return (
    <div className="stack">
      <h1>排程发布</h1>
      <p className="muted">
        小说、播客、贴图包都可以设定发布时间，到点自动公开，并可选在官方群发卡片、给全站会员发通知。
        在 <Link to="/admin/novels">小说管理</Link>、<Link to="/admin/podcasts">播客管理</Link>、<Link to="/admin/rewards">积分商城</Link> 的作品上点「发布 / 排程」设定。
      </p>
      {msg && <div className={`alert ${msg.kind}`} role="status" onClick={() => setMsg(null)}>{msg.text}</div>}
      {!list ? <p className="muted">正在加载…</p> : list.length === 0 ? <div className="empty compact">还没有排程</div> : (
        <div className="table-wrap">
          <table>
            <thead><tr><th>类型</th><th>作品</th><th>发布时间（北京）</th><th>推送</th><th>状态</th><th></th></tr></thead>
            <tbody>
              {list.map((r) => (
                <tr key={r.id}>
                  <td>{TYPE_LABEL[r.target_type]}</td>
                  <td><Link to={targetLink(r)}>{r.title || r.target_id}</Link></td>
                  <td>{bjTime(r.publish_at)}</td>
                  <td><small>{[r.push_group && "官方群", r.notify_all && "全站通知"].filter(Boolean).join("、") || "—"}</small></td>
                  <td>
                    {STATUS_LABEL[r.status]}
                    {r.status === "done" && r.result && <small className="muted"><br />{r.result.group_messages ? `群卡片 ${r.result.group_messages}` : ""}{r.result.notified ? ` 通知 ${r.result.notified} 人` : ""}</small>}
                    {r.error && <small className="error"><br />{r.error}</small>}
                  </td>
                  <td>{r.status === "pending" && <button className="btn small ghost danger" onClick={() => void cancel(r)}>取消</button>}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
