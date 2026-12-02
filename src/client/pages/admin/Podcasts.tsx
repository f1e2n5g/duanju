import { Fragment, useCallback, useEffect, useState } from "react";
import { Link } from "react-router";
import { api, errorText } from "../../api";
import { can, useSession } from "../../session";
import { AuthorPicker, emptyAuthor, ReleasePanel, uploadForm, type AuthorValue } from "./ReleaseTools";

/** 后台：播客统一管理（全部节目、搜索排序、下架 / 恢复 / 改标题 / 永久删除、整体数据） */
interface Item {
  id: string; title: string; status: "published" | "hidden"; hidden_reason: string | null;
  play_count: number; week_plays: number; duration_ms: number | null; audio_bytes: number; created_at: string;
  cover_url: string | null; author: { id: string | null; user_id: string; name: string; staff: boolean; external?: boolean };
}
interface Stats { published: number; hidden: number; bytes: number; plays: number; week_new: number; week_plays: number }

const day = new Intl.DateTimeFormat("zh-CN", { timeZone: "Asia/Shanghai", year: "numeric", month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit", hour12: false });
const mb = (b: number) => (b >= 1073741824 ? `${(b / 1073741824).toFixed(2)} GB` : `${(b / 1048576).toFixed(1)} MB`);
const mins = (ms: number | null) => (ms ? `${Math.floor(ms / 60000)}:${String(Math.round((ms % 60000) / 1000)).padStart(2, "0")}` : "—");

export function AdminPodcasts() {
  const { me } = useSession();
  const [status, setStatus] = useState<"all" | "published" | "hidden">("all");
  const [sort, setSort] = useState<"new" | "week" | "plays">("new");
  const [q, setQ] = useState("");
  const [query, setQuery] = useState("");
  const [items, setItems] = useState<Item[] | null>(null);
  const [stats, setStats] = useState<Stats | null>(null);
  const [next, setNext] = useState<number | null>(null);
  const [msg, setMsg] = useState<{ kind: "ok" | "error"; text: string } | null>(null);
  const [open, setOpen] = useState<{ id: string; tab: "release" | "author" } | null>(null);
  const [author, setAuthor] = useState<AuthorValue>(emptyAuthor);
  const saveAuthor = async (it: Item) => {
    try {
      await api("PATCH", `/admin/podcasts/${it.id}/author`, author.mode === "member" ? { member: author.member.trim() } : { name: author.name.trim() });
      setMsg({ kind: "ok", text: "已修改作者" }); setOpen(null); await load(0);
    } catch (e) { setMsg({ kind: "error", text: errorText(e) }); }
  };

  const load = useCallback(async (offset = 0) => {
    try {
      const qs = new URLSearchParams({ status, sort, q: query, offset: String(offset) });
      const r = await api<{ stats: Stats; items: Item[]; next_offset: number | null }>("GET", `/admin/podcasts?${qs}`);
      setStats(r.data.stats);
      setItems((old) => (offset ? [...(old ?? []), ...r.data.items] : r.data.items));
      setNext(r.data.next_offset);
    } catch (e) { setMsg({ kind: "error", text: errorText(e) }); }
  }, [status, sort, query]);
  useEffect(() => { setItems(null); void load(0); }, [load]);

  const patch = async (it: Item, body: Record<string, unknown>, done: string) => {
    try { await api("PATCH", `/admin/podcasts/${it.id}`, body); setMsg({ kind: "ok", text: done }); await load(0); } catch (e) { setMsg({ kind: "error", text: errorText(e) }); }
  };
  const hide = (it: Item) => {
    const reason = prompt(`下架《${it.title}》？会员将看不到这期节目，作者会收到通知。\n请填写原因：`, "");
    if (reason?.trim()) void patch(it, { status: "hidden", reason: reason.trim() }, "已下架");
  };
  const rename = (it: Item) => {
    const title = prompt("修改标题：", it.title);
    if (title?.trim() && title.trim() !== it.title) void patch(it, { title: title.trim(), reason: "后台修改标题" }, "已修改标题");
  };
  const remove = async (it: Item) => {
    const reason = prompt(`永久删除《${it.title}》？音频文件会一起删除，无法恢复。\n请填写原因：`, "");
    if (!reason?.trim()) return;
    try { await api("DELETE", `/admin/podcasts/${it.id}?reason=${encodeURIComponent(reason.trim())}`); setMsg({ kind: "ok", text: "已永久删除" }); await load(0); } catch (e) { setMsg({ kind: "error", text: errorText(e) }); }
  };

  return (
    <div className="stack">
      <h1>播客管理</h1>
      <p className="muted">
        全站会员发表的播客都在这里。下架后会员看不到、作者会收到通知，可随时恢复；永久删除会连音频文件一起删掉。
        {can(me, "settings.community") && <> 发表开关、发表奖励在 <Link to="/admin/settings">站点设置 › 播客</Link>，热播榜名额与积分在 <Link to="/admin/settings">站点设置 › 每周必看 · 播客热播榜</Link>，本期榜单预览在 <Link to="/admin/weekly">每周必看</Link>。</>}
      </p>
      {msg && <div className={`alert ${msg.kind}`} role="status" onClick={() => setMsg(null)}>{msg.text}</div>}

      <PodcastUpload onDone={(t) => { setMsg({ kind: "ok", text: t }); setStatus("hidden"); void load(0); }} />

      {stats && (
        <div className="pc-admin-stats">
          <div><b>{stats.published}</b><small>已发布</small></div>
          <div><b>{stats.hidden}</b><small>已下架</small></div>
          <div><b>{stats.week_new}</b><small>近 7 天新发表</small></div>
          <div><b>{stats.week_plays}</b><small>近 7 天收听人次</small></div>
          <div><b>{stats.plays}</b><small>累计播放</small></div>
          <div><b>{mb(stats.bytes)}</b><small>音频占用空间</small></div>
        </div>
      )}

      <section className="card stack">
        <div className="row pc-admin-filters" style={{ flexWrap: "wrap", gap: 8 }}>
          <div className="seg" role="group" aria-label="状态">
            {(["all", "published", "hidden"] as const).map((s) => <button key={s} type="button" aria-pressed={status === s} className={status === s ? "on" : ""} onClick={() => setStatus(s)}>{s === "all" ? "全部" : s === "published" ? "已发布" : "已下架"}</button>)}
          </div>
          <select aria-label="排序" value={sort} onChange={(e) => setSort(e.target.value as typeof sort)}>
            <option value="new">最新发表</option>
            <option value="week">近 7 天热播</option>
            <option value="plays">累计播放</option>
          </select>
          <form className="row" style={{ gap: 6 }} onSubmit={(e) => { e.preventDefault(); setQuery(q.trim()); }}>
            <input type="search" placeholder="搜标题或作者" value={q} maxLength={60} onChange={(e) => setQ(e.target.value)} />
            <button className="btn small">搜索</button>
          </form>
        </div>

        {!items ? <p className="muted">正在加载…</p> : items.length === 0 ? <div className="empty compact">没有符合条件的播客</div> : (
          <div className="table-wrap">
            <table>
              <thead><tr><th>节目</th><th>作者</th><th>时长</th><th>近 7 天</th><th>累计</th><th>大小</th><th>发表时间</th><th>状态</th><th>管理</th></tr></thead>
              <tbody>
                {items.map((it) => (
                  <Fragment key={it.id}>
                  <tr>
                    <td>
                      <span className="pc-admin-title">
                        <span className="pc-cover pc-cover-s">{it.cover_url ? <img src={it.cover_url} alt="" loading="lazy" /> : <span aria-hidden="true">♪</span>}</span>
                        <Link to={`/podcasts/${it.id}`}>{it.title}</Link>
                      </span>
                    </td>
                    <td>{it.author.id ? <Link to={`/u/${it.author.id}`}>{it.author.name}</Link> : it.author.name}{it.author.external && <small className="muted"> · 外部</small>}{it.author.staff && !it.author.external && <small className="muted"> · 员工</small>}</td>
                    <td>{mins(it.duration_ms)}</td>
                    <td>{it.week_plays}</td>
                    <td>{it.play_count}</td>
                    <td>{mb(it.audio_bytes)}</td>
                    <td><small>{day.format(new Date(it.created_at))}</small></td>
                    <td>{it.status === "published" ? "已发布" : <span className="muted">已下架{it.hidden_reason ? <><br /><small>{it.hidden_reason}</small></> : null}</span>}</td>
                    <td>
                      <span className="row" style={{ gap: 6, flexWrap: "nowrap" }}>
                        {it.status === "published"
                          ? <button className="btn small ghost danger" onClick={() => hide(it)}>下架</button>
                          : <button className="btn small" onClick={() => void patch(it, { status: "published", reason: "恢复上架" }, "已恢复上架")}>恢复</button>}
                        <button className="btn small ghost" onClick={() => rename(it)}>改标题</button>
                        <button className="btn small ghost" onClick={() => setOpen(open?.id === it.id && open.tab === "release" ? null : { id: it.id, tab: "release" })}>发布 / 排程</button>
                        <button className="btn small ghost" onClick={() => { setAuthor({ ...emptyAuthor, mode: "member" }); setOpen(open?.id === it.id && open.tab === "author" ? null : { id: it.id, tab: "author" }); }}>作者</button>
                        <button className="btn small ghost danger" onClick={() => void remove(it)}>删除</button>
                      </span>
                    </td>
                  </tr>
                  {open?.id === it.id && (
                    <tr><td colSpan={9}>
                      {open.tab === "release"
                        ? <ReleasePanel type="podcast" id={it.id} live={it.status === "published"} onDone={() => void load(0)} />
                        : <div className="stack" style={{ gap: 8 }}>
                            <AuthorPicker value={author} onChange={setAuthor} selfLabel="（不改）" />
                            <div><button className="btn small" disabled={author.mode === "self"} onClick={() => void saveAuthor(it)}>保存作者</button></div>
                          </div>}
                    </td></tr>
                  )}
                  </Fragment>
                ))}
              </tbody>
            </table>
          </div>
        )}
        {next != null && <button className="btn small ghost" onClick={() => void load(next)}>加载更多</button>}
      </section>
    </div>
  );
}

/** 后台上传播客：上传后先不公开，再到列表点「发布 / 排程」 */
function PodcastUpload({ onDone }: { onDone: (text: string) => void }) {
  const [show, setShow] = useState(false);
  const [title, setTitle] = useState("");
  const [desc, setDesc] = useState("");
  const [audio, setAudio] = useState<File | null>(null);
  const [cover, setCover] = useState<File | null>(null);
  const [author, setAuthor] = useState<AuthorValue>(emptyAuthor);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const submit = async () => {
    setErr("");
    if (!title.trim() || !audio) { setErr("请填写标题并选择音频"); return; }
    if (author.mode === "member" && !author.member.trim()) { setErr("请填写会员"); return; }
    if (author.mode === "name" && !author.name.trim()) { setErr("请填写作者名称"); return; }
    setBusy(true);
    try {
      const duration = await new Promise<number>((resolve) => {
        const a = new Audio(); const url = URL.createObjectURL(audio);
        a.preload = "metadata"; a.onloadedmetadata = () => { URL.revokeObjectURL(url); resolve(Number.isFinite(a.duration) ? Math.round(a.duration * 1000) : 0); };
        a.onerror = () => { URL.revokeObjectURL(url); resolve(0); }; a.src = url;
      });
      const f = new FormData();
      f.set("title", title.trim()); f.set("description", desc.trim()); f.set("audio", audio);
      if (cover) f.set("cover", cover);
      if (duration) f.set("duration_ms", String(duration));
      if (author.mode === "member") f.set("member", author.member.trim());
      if (author.mode === "name") f.set("author_name", author.name.trim());
      await uploadForm("/admin/podcasts", f);
      setTitle(""); setDesc(""); setAudio(null); setCover(null); setAuthor(emptyAuthor); setShow(false);
      onDone("已上传，节目先不公开。在下方列表点「发布 / 排程」上架。");
    } catch (e) { setErr(errorText(e)); } finally { setBusy(false); }
  };
  if (!show) return <div><button className="btn" onClick={() => setShow(true)}>＋ 上传播客</button></div>;
  return (
    <section className="card stack">
      <div className="row between"><h2 style={{ margin: 0 }}>上传播客</h2><button className="btn small ghost" onClick={() => setShow(false)}>收起</button></div>
      <label className="stack" style={{ gap: 4 }}><small className="muted">标题</small><input value={title} maxLength={80} onChange={(e) => setTitle(e.target.value)} /></label>
      <label className="stack" style={{ gap: 4 }}><small className="muted">简介</small><textarea rows={3} value={desc} maxLength={2000} onChange={(e) => setDesc(e.target.value)} /></label>
      <label className="stack" style={{ gap: 4 }}><small className="muted">音频（MP3、M4A、WAV 等，最大 95 MB）</small><input type="file" accept="audio/*" onChange={(e) => setAudio(e.target.files?.[0] ?? null)} /></label>
      <label className="stack" style={{ gap: 4 }}><small className="muted">封面（选填，最大 5 MB）</small><input type="file" accept="image/*" onChange={(e) => setCover(e.target.files?.[0] ?? null)} /></label>
      <AuthorPicker value={author} onChange={setAuthor} />
      {err && <div className="alert error">{err}</div>}
      <div><button className="btn" disabled={busy} onClick={() => void submit()}>{busy ? "上传中…" : "上传"}</button></div>
    </section>
  );
}