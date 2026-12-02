import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Link, useNavigate, useParams } from "react-router";
import { api, errorText, fieldErrors } from "../../api";
import { EXTRA_LABEL, EXTRA_TYPES, extraLabel } from "../../labels";
import { useReauth } from "./Reauth";

interface Item { content_id: string; kind: string; extra_type: string | null; publication_status: string; episode_no: number | null; season_no: number | null; latest_title: string; latest_review_status: string; published_at: string | null; duration_ms: number | null }
interface Detail {
  series: { id: string; slug: string; title: string; synopsis: string; update_status: string; planned_episode_count: number | null; visibility: string; version: number };
  contents: Item[];
  permissions: { can_edit: boolean; can_publish: boolean; can_delete?: boolean };
}

export const PUB_LABEL: Record<string, string> = { unpublished: "未发布", scheduled: "已排程", published: "已发布", suspended: "已下架", archived: "已归档" };
export const REVIEW_LABEL: Record<string, string> = { draft: "草稿", submitted: "待审核", in_review: "审核中", changes_requested: "需修改", approved: "已批准", rejected: "已驳回" };
const UPDATE: Record<string, string> = { upcoming: "未开播", ongoing: "连载中", completed: "已完结", paused: "暂停更新" };

const dur = (ms: number | null) => (ms ? `${Math.floor(ms / 60000)}:${String(Math.round((ms % 60000) / 1000)).padStart(2, "0")}` : "—");
const typeText = (c: Item) => (c.kind === "official_episode" ? `第 ${c.episode_no} 集` : extraLabel(c.extra_type));

type TypeChoice = "official_episode" | "bloopers" | "trailer" | "behind";

export function AdminSeriesDetail() {
  const { id } = useParams();
  const nav = useNavigate();
  const reauth = useReauth();
  const [d, setD] = useState<Detail | null>(null);
  const [msg, setMsg] = useState<{ kind: "ok" | "error"; text: string } | null>(null);
  const [form, setForm] = useState({ title: "", synopsis: "", update_status: "upcoming", planned: "" });
  const [ep, setEp] = useState({ kind: "official_episode", extra_type: "trailer", episode_no: "", title: "" });
  const [fe, setFe] = useState<Record<string, string>>({});
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState(false);

  // 批量编辑集数
  const [order, setOrder] = useState<Array<{ content_id: string; no: string; title: string; status: string }> | null>(null);
  const dragFrom = useRef<number | null>(null);

  // 改类型
  const typeDlg = useRef<HTMLDialogElement>(null);
  const [typing, setTyping] = useState<Item[]>([]);
  const [typeChoice, setTypeChoice] = useState<TypeChoice>("bloopers");
  const [typeNo, setTypeNo] = useState("");
  const [closeGap, setCloseGap] = useState(true);
  const [shift, setShift] = useState(false);

  // 删除
  const delDlg = useRef<HTMLDialogElement>(null);
  const [deleting, setDeleting] = useState<Item[]>([]);
  const [delConfirm, setDelConfirm] = useState("");
  const [delReason, setDelReason] = useState("");
  const seriesDlg = useRef<HTMLDialogElement>(null);
  const [seriesConfirm, setSeriesConfirm] = useState("");

  const load = useCallback(async () => {
    try {
      const r = await api<Detail>("GET", `/admin/series/${id}`);
      setD(r.data);
      const s = r.data.series;
      setForm({ title: s.title, synopsis: s.synopsis, update_status: s.update_status, planned: s.planned_episode_count ? String(s.planned_episode_count) : "" });
      const nextNo = Math.max(0, ...r.data.contents.map((c) => c.episode_no ?? 0)) + 1;
      setEp((e) => ({ ...e, episode_no: String(nextNo) }));
      setSelected((sel) => new Set([...sel].filter((x) => r.data.contents.some((c) => c.content_id === x))));
    } catch (e) { setMsg({ kind: "error", text: errorText(e) }); }
  }, [id]);
  useEffect(() => { void load(); }, [load]);

  const episodes = useMemo(() => (d?.contents ?? []).filter((c) => c.kind === "official_episode").sort((a, b) => (a.season_no ?? 1) - (b.season_no ?? 1) || (a.episode_no ?? 0) - (b.episode_no ?? 0)), [d]);
  const extras = useMemo(() => (d?.contents ?? []).filter((c) => c.kind !== "official_episode"), [d]);
  const rows = [...episodes, ...extras];

  if (!d) return msg ? <div className="alert error">{msg.text}</div> : <p className="muted">正在加载…</p>;
  const s = d.series;
  const canEdit = d.permissions.can_edit;
  const canDelete = !!d.permissions.can_delete;
  const nextEpisodeNo = Math.max(0, ...episodes.map((c) => c.episode_no ?? 0)) + 1;
  const picked = rows.filter((c) => selected.has(c.content_id));
  const toggle = (cid: string) => setSelected((sel) => { const n = new Set(sel); if (n.has(cid)) n.delete(cid); else n.add(cid); return n; });

  // ── 批量编辑集数 ──
  const startOrder = () => { setOrder(episodes.map((c) => ({ content_id: c.content_id, no: String(c.episode_no ?? ""), title: c.latest_title, status: c.publication_status }))); setMsg(null); };
  const move = (from: number, to: number) => setOrder((o) => {
    if (!o || to < 0 || to >= o.length || from === to) return o;
    const n = [...o]; const [x] = n.splice(from, 1); n.splice(to, 0, x!); return n;
  });
  const renumber = () => setOrder((o) => o && o.map((x, i) => ({ ...x, no: String(i + 1) })));
  const saveOrder = async () => {
    if (!order) return;
    const nums = order.map((x) => Number(x.no));
    if (nums.some((n) => !Number.isInteger(n) || n < 1)) { setMsg({ kind: "error", text: "集数必须是大于 0 的整数" }); return; }
    const dup = nums.find((n, i) => nums.indexOf(n) !== i);
    if (dup !== undefined) { setMsg({ kind: "error", text: `第 ${dup} 集重复了` }); return; }
    setBusy(true);
    try {
      const r = await api<{ changed: number }>("PUT", `/admin/series/${s.id}/episodes`, { items: order.map((x) => ({ content_id: x.content_id, episode_no: Number(x.no) })) });
      setMsg({ kind: "ok", text: r.data.changed ? `已更新 ${r.data.changed} 集的集数` : "集数没有变化" });
      setOrder(null);
      await load();
    } catch (e) { setMsg({ kind: "error", text: errorText(e) }); }
    finally { setBusy(false); }
  };

  // ── 改类型 ──
  const openType = (items: Item[]) => {
    if (!items.length) return;
    setTyping(items);
    const first = items[0]!;
    setTypeChoice(items.length === 1 && first.kind === "official_extra" ? "official_episode" : first.kind === "official_extra" ? ((first.extra_type as TypeChoice) ?? "bloopers") : "bloopers");
    setTypeNo(String(nextEpisodeNo));
    setCloseGap(true);
    setShift(false);
    typeDlg.current?.showModal();
  };
  const saveType = async () => {
    setBusy(true);
    try {
      if (typeChoice === "official_episode") {
        const it = typing[0]!;
        await api("PATCH", `/admin/contents/${it.content_id}/type`, { kind: "official_episode", episode_no: Number(typeNo), shift_following: shift });
        setMsg({ kind: "ok", text: `《${it.latest_title}》已改为第 ${typeNo} 集` });
      } else {
        // 由后往前改，补位时不影响还没处理的集数
        const list = [...typing].sort((a, b) => (b.episode_no ?? 0) - (a.episode_no ?? 0));
        for (const it of list) {
          await api("PATCH", `/admin/contents/${it.content_id}/type`, { kind: "official_extra", extra_type: typeChoice, close_gap: closeGap });
        }
        setMsg({ kind: "ok", text: `已把 ${list.length} 项改为「${EXTRA_LABEL[typeChoice]}」` });
      }
      typeDlg.current?.close();
      setSelected(new Set());
      await load();
    } catch (e) { setMsg({ kind: "error", text: errorText(e) }); typeDlg.current?.close(); await load(); }
    finally { setBusy(false); }
  };
  const typingHasEpisode = typing.some((x) => x.kind === "official_episode");
  const canToEpisode = typing.length === 1 && typing[0]!.kind === "official_extra";

  // ── 删除 ──
  const openDelete = (items: Item[]) => { if (!items.length) return; setDeleting(items); setDelConfirm(""); setDelReason(""); delDlg.current?.showModal(); };
  const doDelete = async () => {
    setBusy(true);
    try {
      const r = await reauth(() => api<{ contents: number; r2_objects: number; r2_failed: number }>("POST", `/admin/series/${s.id}/contents/purge`, { content_ids: deleting.map((x) => x.content_id), confirm_count: deleting.length, reason: delReason }));
      delDlg.current?.close();
      setSelected(new Set());
      setMsg({ kind: r.data.r2_failed ? "error" : "ok", text: `已彻底删除 ${r.data.contents} 项，清除影片文件 ${r.data.r2_objects - r.data.r2_failed} 个${r.data.r2_failed ? `，另有 ${r.data.r2_failed} 个文件没删掉（已无引用，不会再被播放）` : ""}` });
      await load();
    } catch (e) { setMsg({ kind: "error", text: errorText(e) }); delDlg.current?.close(); }
    finally { setBusy(false); }
  };
  const doDeleteSeries = async () => {
    setBusy(true);
    try {
      await reauth(() => api("POST", `/admin/series/${s.id}/purge`, { confirm_title: seriesConfirm.trim() }));
      seriesDlg.current?.close();
      nav("/admin/series", { replace: true });
    } catch (e) { setMsg({ kind: "error", text: errorText(e) }); seriesDlg.current?.close(); }
    finally { setBusy(false); }
  };
  const publishedPicked = deleting.filter((x) => x.publication_status === "published").length;

  return (
    <div className="stack">
      <div><Link to="/admin/series" className="muted">← 作品与集数</Link><h1 style={{ marginTop: 8 }}>{s.title}</h1></div>
      {msg && <div className={`alert ${msg.kind}`} role="status">{msg.text}</div>}

      <section className="card">
        <div className="row" style={{ justifyContent: "space-between", flexWrap: "wrap", gap: 8 }}>
          <h2 style={{ margin: 0 }}>集数与内容 <small className="muted">· 正片 {episodes.length} 集 · 花絮/预告/幕后 {extras.length} 支</small></h2>
          <span className="muted">前台：{s.visibility === "visible" ? "可见" : "隐藏"}</span>
        </div>

        {order ? (
          <div className="stack" style={{ marginTop: 12 }}>
            <p className="muted">拖动整行或用 ↑ ↓ 调整顺序，再按「按当前顺序重新编号」；也可以直接改每一集的集数。保存后前台选集会按新集数排列，播放链接不变。</p>
            <div className="table-wrap">
              <table>
                <thead><tr><th style={{ width: 70 }}>顺序</th><th style={{ width: 120 }}>集数</th><th>标题</th><th>发布</th><th style={{ width: 110 }}>移动</th></tr></thead>
                <tbody>
                  {order.map((x, i) => (
                    <tr key={x.content_id} draggable
                      onDragStart={() => { dragFrom.current = i; }}
                      onDragOver={(e) => e.preventDefault()}
                      onDrop={(e) => { e.preventDefault(); if (dragFrom.current !== null) move(dragFrom.current, i); dragFrom.current = null; }}
                      style={{ cursor: "grab" }}>
                      <td className="muted">☰ {i + 1}</td>
                      <td><input aria-label={`${x.title} 的集数`} type="number" min={1} max={9999} value={x.no} style={{ width: 90 }} onChange={(e) => setOrder((o) => o && o.map((y) => (y.content_id === x.content_id ? { ...y, no: e.target.value } : y)))} /></td>
                      <td>{x.title}</td>
                      <td>{PUB_LABEL[x.status] ?? x.status}</td>
                      <td>
                        <button type="button" className="btn ghost" aria-label="上移" disabled={i === 0} onClick={() => move(i, i - 1)}>↑</button>
                        <button type="button" className="btn ghost" aria-label="下移" disabled={i === order.length - 1} onClick={() => move(i, i + 1)}>↓</button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <div className="row" style={{ flexWrap: "wrap", gap: 8 }}>
              <button type="button" className="btn" onClick={renumber}>按当前顺序重新编号（1 → {order.length}）</button>
              <button type="button" className="btn primary" disabled={busy} onClick={() => void saveOrder()}>保存集数</button>
              <button type="button" className="btn ghost" onClick={() => setOrder(null)}>取消</button>
            </div>
          </div>
        ) : rows.length === 0 ? <p className="muted">还没有内容。</p> : (
          <>
            {canEdit && (
              <div className="row" style={{ marginTop: 12, flexWrap: "wrap", gap: 8 }}>
                <button type="button" className="btn" disabled={episodes.length === 0} onClick={startOrder}>批量修改集数 / 调整顺序</button>
                <span className="muted">已选 {picked.length} 项</span>
                <button type="button" className="btn" disabled={picked.length === 0} onClick={() => openType(picked)}>修改类型</button>
                {canDelete && <button type="button" className="btn danger" disabled={picked.length === 0} onClick={() => openDelete(picked)}>彻底删除</button>}
              </div>
            )}
            <div className="table-wrap" style={{ marginTop: 12 }}>
              <table>
                <thead>
                  <tr>
                    {canEdit && <th style={{ width: 36 }}><input type="checkbox" aria-label="全选" checked={picked.length === rows.length} onChange={(e) => setSelected(e.target.checked ? new Set(rows.map((c) => c.content_id)) : new Set())} /></th>}
                    <th>集数 / 类型</th><th>标题（最新版本）</th><th>时长</th><th>审核</th><th>发布</th>{canEdit && <th>操作</th>}
                  </tr>
                </thead>
                <tbody>
                  {rows.map((c) => (
                    <tr key={c.content_id}>
                      {canEdit && <td><input type="checkbox" aria-label={`选择 ${c.latest_title}`} checked={selected.has(c.content_id)} onChange={() => toggle(c.content_id)} /></td>}
                      <td>{c.kind === "official_episode" ? typeText(c) : <span className="tag accent">{typeText(c)}</span>}</td>
                      <td><Link to={`/admin/contents/${c.content_id}`}>{c.latest_title}</Link></td>
                      <td className="mono">{dur(c.duration_ms)}</td>
                      <td>{REVIEW_LABEL[c.latest_review_status] ?? c.latest_review_status}</td>
                      <td>{PUB_LABEL[c.publication_status] ?? c.publication_status}</td>
                      {canEdit && (
                        <td style={{ whiteSpace: "nowrap" }}>
                          <button type="button" className="btn ghost" onClick={() => openType([c])}>改类型</button>
                          {canDelete && <button type="button" className="btn ghost danger" onClick={() => openDelete([c])}>删除</button>}
                        </td>
                      )}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </>
        )}
      </section>

      {canEdit && (
        <form className="card form" onSubmit={async (e) => {
          e.preventDefault(); setFe({});
          try {
            await api<{ content_id: string }>("POST", "/admin/contents", { kind: ep.kind, series_id: s.id, ...(ep.kind === "official_episode" ? { episode_no: Number(ep.episode_no) } : { extra_type: ep.extra_type }), title: ep.title });
            setMsg({ kind: "ok", text: "已建立草稿" });
            setEp({ ...ep, title: "" });
            await load();
          } catch (e2) { setFe(fieldErrors(e2)); setMsg({ kind: "error", text: errorText(e2) }); }
        }}>
          <h2>新建内容</h2>
          <div className="field"><label htmlFor="k">类型</label>
            <select id="k" value={ep.kind === "official_episode" ? "official_episode" : ep.extra_type} onChange={(e) => setEp(e.target.value === "official_episode" ? { ...ep, kind: "official_episode" } : { ...ep, kind: "official_extra", extra_type: e.target.value })}>
              <option value="official_episode">正片</option>
              {EXTRA_TYPES.map((t) => <option key={t} value={t}>{EXTRA_LABEL[t]}</option>)}
            </select>
          </div>
          {ep.kind === "official_episode" && <div className="field"><label htmlFor="no">集数</label><input id="no" type="number" min={1} value={ep.episode_no} onChange={(e) => setEp({ ...ep, episode_no: e.target.value })} required />{fe.episode_no && <span className="err">{fe.episode_no}</span>}</div>}
          <div className="field"><label htmlFor="et">标题</label><input id="et" maxLength={60} value={ep.title} onChange={(e) => setEp({ ...ep, title: e.target.value })} required /><span className="hint">选集标题不要透露关键剧情</span></div>
          <button className="btn primary">建立草稿</button>
        </form>
      )}

      {canEdit && (
        <form className="card form" onSubmit={async (e) => {
          e.preventDefault();
          try {
            const body: Record<string, unknown> = { title: form.title, synopsis: form.synopsis, update_status: form.update_status, planned_episode_count: form.planned ? Number(form.planned) : null, expected_version: s.version };
            await api("PATCH", `/admin/series/${s.id}`, body);
            setMsg({ kind: "ok", text: "作品信息已保存" });
            await load();
          } catch (e2) { setMsg({ kind: "error", text: errorText(e2) }); }
        }}>
          <h2>作品信息</h2>
          <div className="field"><label htmlFor="st">作品名</label><input id="st" maxLength={60} value={form.title} onChange={(e) => setForm({ ...form, title: e.target.value })} /></div>
          <div className="field"><label htmlFor="ss">简介</label><textarea id="ss" rows={4} maxLength={2000} value={form.synopsis} onChange={(e) => setForm({ ...form, synopsis: e.target.value })} /></div>
          <div className="field"><label htmlFor="su">更新状态</label><select id="su" value={form.update_status} onChange={(e) => setForm({ ...form, update_status: e.target.value })}>{Object.entries(UPDATE).map(([k, v]) => <option key={k} value={k}>{v}</option>)}</select></div>
          <div className="field"><label htmlFor="sp">计划总集数</label><input id="sp" type="number" min={1} value={form.planned} onChange={(e) => setForm({ ...form, planned: e.target.value })} /><span className="hint">未知可留空，前台显示“更新至第 X 集”</span></div>
          <button className="btn">保存</button>
        </form>
      )}

      {d.permissions.can_publish && (
        <section className="card">
          <h2>前台可见性</h2>
          <p className="muted">隐藏时作品与全部集数都不会出现在观众目录中，已发布集数也无法播放。只想暂时不给看，用隐藏就好，不必删除。</p>
          <button className="btn" onClick={async () => {
            try { await api("PATCH", `/admin/series/${s.id}`, { visibility: s.visibility === "visible" ? "hidden" : "visible", expected_version: s.version }); await load(); }
            catch (e) { setMsg({ kind: "error", text: errorText(e) }); }
          }}>{s.visibility === "visible" ? "设为隐藏" : "设为可见"}</button>
        </section>
      )}

      {canDelete && (
        <section className="card" style={{ borderColor: "var(--danger)" }}>
          <h2>彻底删除作品</h2>
          <p className="muted">删除「{s.title}」和其中全部 {rows.length} 项正片、花絮、预告、幕后，连同影片文件、评论、点赞、追剧和观看数据，无法恢复。引用这部作品的粉丝二创会保留，只是不再关联。操作会记入审计。</p>
          <button type="button" className="btn danger" onClick={() => { setSeriesConfirm(""); seriesDlg.current?.showModal(); }}>彻底删除作品…</button>
        </section>
      )}

      <dialog ref={typeDlg} aria-labelledby="type-title">
        {typing.length > 0 && (
          <form className="stack" onSubmit={(e) => { e.preventDefault(); void saveType(); }}>
            <h2 id="type-title">修改类型</h2>
            <p className="muted">{typing.length === 1 ? `《${typing[0]!.latest_title}》现在是「${typeText(typing[0]!)}」` : `已选 ${typing.length} 项`}</p>
            <div className="field">
              <span>改为</span>
              <div className="row" style={{ flexWrap: "wrap", gap: 12 }}>
                {canToEpisode && <label><input type="radio" name="tc" checked={typeChoice === "official_episode"} onChange={() => setTypeChoice("official_episode")} /> 正片</label>}
                {EXTRA_TYPES.map((t) => <label key={t}><input type="radio" name="tc" checked={typeChoice === t} onChange={() => setTypeChoice(t)} /> {EXTRA_LABEL[t]}</label>)}
              </div>
              {!canToEpisode && typing.length > 1 && <span className="hint">要把花絮类改回正片，请单独操作，因为需要指定集数。</span>}
            </div>
            {typeChoice === "official_episode" ? (
              <>
                <div className="field"><label htmlFor="tno">集数</label><input id="tno" type="number" min={1} max={9999} value={typeNo} onChange={(e) => setTypeNo(e.target.value)} required /></div>
                <label><input type="checkbox" checked={shift} onChange={(e) => setShift(e.target.checked)} /> 这个集数已被占用时，原来那集和后面的集数往后顺延</label>
              </>
            ) : typingHasEpisode ? (
              <label><input type="checkbox" checked={closeGap} onChange={(e) => setCloseGap(e.target.checked)} /> 后面的集数自动往前补位（例如第 3 集改成花絮，原第 4 集变成第 3 集）</label>
            ) : null}
            {typing.some((x) => x.publication_status === "published") && <div className="alert warn">其中有已发布的内容，保存后前台会立刻按新类型显示。</div>}
            <div className="row">
              <button className="btn primary" disabled={busy}>保存</button>
              <button type="button" className="btn ghost" onClick={() => typeDlg.current?.close()}>取消</button>
            </div>
          </form>
        )}
      </dialog>

      <dialog ref={delDlg} aria-labelledby="del-title">
        {deleting.length > 0 && (
          <form className="stack" onSubmit={(e) => { e.preventDefault(); void doDelete(); }}>
            <h2 id="del-title">彻底删除 {deleting.length} 项</h2>
            <ul style={{ margin: 0, paddingLeft: 20, maxHeight: 180, overflow: "auto" }}>
              {deleting.map((x) => <li key={x.content_id}>{typeText(x)} · {x.latest_title}{x.publication_status === "published" ? "（已发布）" : ""}</li>)}
            </ul>
            <div className="alert error">影片文件、所有版本、审核记录、评论、点赞和观看数据会一起删除，无法恢复。{publishedPicked > 0 ? ` 其中 ${publishedPicked} 项正在前台播放，删除后观众立刻看不到。` : ""}只想暂时不给看，请改用内容页的「下架」。</div>
            <div className="field"><label htmlFor="dr">原因（选填，写入审计）</label><input id="dr" maxLength={200} value={delReason} onChange={(e) => setDelReason(e.target.value)} /></div>
            <div className="field"><label htmlFor="dc">输入「删除」确认</label><input id="dc" value={delConfirm} onChange={(e) => setDelConfirm(e.target.value)} autoComplete="off" /></div>
            <div className="row">
              <button className="btn danger" disabled={busy || delConfirm.trim() !== "删除"}>彻底删除</button>
              <button type="button" className="btn ghost" onClick={() => delDlg.current?.close()}>取消</button>
            </div>
          </form>
        )}
      </dialog>

      <dialog ref={seriesDlg} aria-labelledby="sdel-title">
        <form className="stack" onSubmit={(e) => { e.preventDefault(); void doDeleteSeries(); }}>
          <h2 id="sdel-title">彻底删除作品「{s.title}」</h2>
          <div className="alert error">作品和其中全部 {rows.length} 项内容、影片文件、评论、追剧与观看数据都会删除，无法恢复。</div>
          <div className="field"><label htmlFor="sc">输入作品名确认</label><input id="sc" value={seriesConfirm} onChange={(e) => setSeriesConfirm(e.target.value)} autoComplete="off" placeholder={s.title} /></div>
          <div className="row">
            <button className="btn danger" disabled={busy || seriesConfirm.trim() !== s.title}>彻底删除作品</button>
            <button type="button" className="btn ghost" onClick={() => seriesDlg.current?.close()}>取消</button>
          </div>
        </form>
      </dialog>
    </div>
  );
}
