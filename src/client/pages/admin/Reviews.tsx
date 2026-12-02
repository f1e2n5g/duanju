import { useEffect, useState } from "react";
import { Link } from "react-router";
import { api, errorText } from "../../api";

interface Item { revision_id: string; content_id: string; revision_no: number; title: string; series_title: string | null; episode_no: number | null; submitted_at: string; submitted_by_login: string | null; self_involved: boolean }

export function AdminReviews() {
  const [items, setItems] = useState<Item[] | null>(null);
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => { api<Item[]>("GET", "/admin/reviews").then((r) => setItems(r.data)).catch((e) => setErr(errorText(e))); }, []);
  return (
    <div className="stack">
      <h1>审核中心</h1>
      {err && <div className="alert error">{err}</div>}
      {!items ? <p className="muted">正在加载…</p> : items.length === 0 ? <div className="empty">暂无待审核内容</div> : (
        <div className="table-wrap">
          <table>
            <thead><tr><th>作品</th><th>内容</th><th>送审人</th><th>送审时间（北京）</th></tr></thead>
            <tbody>
              {items.map((i) => (
                <tr key={i.revision_id}>
                  <td>{i.series_title}</td>
                  <td><Link to={`/admin/contents/${i.content_id}`}>{i.episode_no ? `第 ${i.episode_no} 集 · ` : ""}{i.title}（版本 {i.revision_no}）</Link>{i.self_involved && <span className="tag warn">你参与了此版本</span>}</td>
                  <td>{i.submitted_by_login}</td>
                  <td>{new Date(i.submitted_at).toLocaleString("zh-CN", { timeZone: "Asia/Shanghai" })}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
