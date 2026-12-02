import { useEffect, useState } from "react";
import { Link } from "react-router";
import { api, errorText, fieldErrors } from "../../api";
import { useSession } from "../../session";

interface Series { id: string; slug: string; title: string; update_status: string; visibility: string; planned_episode_count: number | null; is_demo: boolean }

const UPDATE: Record<string, string> = { upcoming: "未开播", ongoing: "连载中", completed: "已完结", paused: "暂停更新" };

export function AdminSeries() {
  const { me } = useSession();
  const [list, setList] = useState<Series[] | null>(null);
  const [slug, setSlug] = useState("");
  const [title, setTitle] = useState("");
  const [err, setErr] = useState<string | null>(null);
  const [fe, setFe] = useState<Record<string, string>>({});
  const canCreate = me?.staff?.permissions["content.draft.write"]?.series_ids === null;

  const load = () => api<Series[]>("GET", "/admin/series").then((r) => setList(r.data)).catch((e) => setErr(errorText(e)));
  useEffect(() => { void load(); }, []);

  return (
    <div className="stack">
      <h1>作品与集数</h1>
      <p className="muted">点击作品进入集数管理、上传影片、送审与发布。作品目录也用于给小编和审核员按剧集授权。</p>
      {err && <div className="alert error" role="alert">{err}</div>}
      {!list ? <p className="muted">正在加载…</p> : list.length === 0 ? <div className="empty">暂无作品</div> : (
        <div className="table-wrap">
          <table>
            <thead><tr><th>作品</th><th>标识</th><th>更新状态</th><th>前台可见</th></tr></thead>
            <tbody>
              {list.map((s) => (
                <tr key={s.id}>
                  <td><Link to={`/admin/series/${s.id}`}>{s.title}</Link>{s.is_demo && <span className="tag warn">演示</span>}</td>
                  <td className="mono">{s.slug}</td>
                  <td>{UPDATE[s.update_status] ?? s.update_status}{s.planned_episode_count ? ` · 计划 ${s.planned_episode_count} 集` : ""}</td>
                  <td>{s.visibility === "visible" ? "可见" : "隐藏"}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {canCreate && (
        <form className="card form" onSubmit={async (e) => {
          e.preventDefault();
          setErr(null); setFe({});
          try { await api("POST", "/admin/series", { slug, title }); setSlug(""); setTitle(""); await load(); }
          catch (e2) { setFe(fieldErrors(e2)); setErr(errorText(e2)); }
        }}>
          <h2>新建作品</h2>
          <div className="field"><label htmlFor="t">作品名</label><input id="t" value={title} maxLength={60} onChange={(e) => setTitle(e.target.value)} required />{fe.title && <span className="err">{fe.title}</span>}</div>
          <div className="field"><label htmlFor="s">网址标识</label><input id="s" value={slug} onChange={(e) => setSlug(e.target.value)} required /><span className="hint">用于 /series/标识，例如 wkkw；只能小写字母、数字和连字符</span>{fe.slug && <span className="err">{fe.slug}</span>}</div>
          <button className="btn primary">建立（默认隐藏）</button>
        </form>
      )}
    </div>
  );
}
