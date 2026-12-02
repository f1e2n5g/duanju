import { PollTabLink } from "./polls";
import { useCallback, useEffect, useRef, useState } from "react";
import { Link, useNavigate, useParams } from "react-router";
import { api, ApiError, errorText, fieldErrors } from "../api";
import { useSession } from "../session";
import { Feed, type FeedItem } from "../components/Feed";
import { Sticker } from "../components/Art";
import { EmailVerifyDialog, isEmailVerificationError, type GatedAction } from "../components/EmailVerifyDialog";
import { AutosaveNote, Note, detailText, useAutosave, type NoteMsg } from "../components/Autosave";
import { VIDEO_ACCEPT, VIDEO_FORMATS_TEXT, uploadVideo } from "../videoUpload";
import { SubmissionWeeklyEntry, WeeklyThemeSelect, type WeeklyTheme } from "./weekly";
import { FAN_MIN_SHORT_SIDE, FAN_WARNING_LABEL, FAN_WARNING_TAGS, episodeRangeText } from "../../shared/fanwork";
import { FanViolations } from "./fan-violations";
import { CollabInvites, CollabSection, type Collaborator } from "./collab";

/** 投稿门槛说明（现阶段不设门槛；以后若启用，会在后台“投稿门槛”设置并提前公告） */
export const SUBMIT_RULES_TEXT = "现阶段不设投稿门槛：所有登录用户都可以投稿二创，审核通过后公开。之后可能会根据签到天数、观看时长等设定门槛，届时会提前公告。";

/** 发现：粉丝二创全屏竖滑 */
export function DiscoverPage() {
  const { loading, me } = useSession();
  const [sort, setSort] = useState<"latest" | "hot">("latest");
  const [items, setItems] = useState<FeedItem[] | null>(null);
  const [needLogin, setNeedLogin] = useState(false);
  useEffect(() => {
    if (loading) return;
    setItems(null);
    api<{ items: FeedItem[] }>("GET", `/discover?sort=${sort}`)
      .then((r) => setItems(r.data.items))
      .catch((e) => { if (e instanceof ApiError && e.code === "AUTH_REQUIRED") setNeedLogin(true); setItems([]); });
  }, [loading, me, sort]);
  if (needLogin) return <div className="feed-empty feed-gate"><Sticker name="nav-discover" className="empty-sticker" /><h1>粉丝二创</h1><p className="muted">登录后查看粉丝二创。</p><Link className="btn primary" to="/login">登录</Link></div>;
  return (
    <div className="feed-wrap">
      <div className="feed-tabs feed-tabs-discover" role="group" aria-label="官方剧集与粉丝二创">
        <Link className="feed-tab-link" to="/series">官方剧集</Link>
        <button aria-pressed={sort === "latest"} onClick={() => setSort("latest")}>粉丝二创</button>
        <button aria-pressed={sort === "hot"} onClick={() => setSort("hot")}>热门</button>
        <PollTabLink place="discover" />
      </div>
      <Link className="feed-fab btn small primary" to="/submit">投稿</Link>
      {items && <Feed items={items} emptyText={`还没有粉丝二创，来投第一支吧！想看官方正片请点左上角“官方剧集”。${SUBMIT_RULES_TEXT}`} />}
    </div>
  );
}

export function PostPage() {
  const { id } = useParams();
  const { loading, me } = useSession();
  const [items, setItems] = useState<FeedItem[] | null>(null);
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => {
    if (loading) return;
    api<{ items: FeedItem[] }>("GET", `/discover?id=${id}`)
      .then((r) => (r.data.items.length ? setItems(r.data.items) : setErr("作品不存在或已下架")))
      .catch((e) => setErr(errorText(e)));
  }, [id, loading, me]);
  if (err) return <div className="empty"><h2>{err}</h2><Link className="btn" to="/discover">去看二创</Link></div>;
  if (!items) return <div className="feed-wrap" />;
  return <Feed items={items} />;
}

interface Eligibility { enabled: boolean; eligible: boolean; staff_exempt: boolean; email_required?: boolean; email_verified?: boolean; requirements: Array<{ key: string; label: string; unit: string; required: number; current: number; met: boolean }>; ban: { permanent: boolean; until: string | null; message: string } | null; terms_version: string; limits: { max_bytes: number; max_seconds: number; min_short_side: number | null; daily_count: number | null } }

export function SubmitPage() {
  const { me, loading } = useSession();
  const nav = useNavigate();
  const [el, setEl] = useState<Eligibility | null>(null);
  const [series, setSeries] = useState<Array<{ id: string; title: string }>>([]);
  const [form, setForm] = useState({ title: "", body_text: "", source_series_id: "", weekly_issue_id: "" });
  const [themes, setThemes] = useState<WeeklyTheme[]>([]);
  const [err, setErr] = useState<string | null>(null);
  const [fe, setFe] = useState<Record<string, string>>({});
  const [gate, setGate] = useState<GatedAction | null>(null);
  useEffect(() => {
    if (!me) return;
    void api<Eligibility>("GET", "/submissions/eligibility").then((r) => {
      setEl(r.data);
      // 后台要求先验证邮箱、而本人未验证：进入投稿页就提示
      if (r.data.enabled && r.data.email_required && !r.data.email_verified) setGate("submission");
    });
    void api<{ items: Array<{ series_id: string; series_title: string }> }>("GET", "/feed").then((r) => {
      const m = new Map(r.data.items.map((x) => [x.series_id, x.series_title]));
      const list = [...m].map(([id, title]) => ({ id, title }));
      setSeries(list);
      if (list[0]) setForm((f) => ({ ...f, source_series_id: f.source_series_id || list[0]!.id }));
    });
    void api<{ items: WeeklyTheme[] }>("GET", "/weekly/themes").then((r) => setThemes(r.data.items)).catch(() => setThemes([]));
  }, [me]);
  if (loading) return <p className="muted">正在加载…</p>;
  if (!me) return <div className="empty"><h2>投稿</h2><p>登录后才能投稿二创。</p><Link className="btn primary" to="/login">登录</Link></div>;
  if (!el) return <p className="muted">正在加载…</p>;
  const emailGate = !!el.email_required;
  return (
    <div className="stack" style={{ maxWidth: 640 }}>
      <h1>投稿二创</h1>
      <p className="muted" style={{ margin: 0 }}>投稿前请先阅读<Link to="/legal/fanwork">《二创专区投稿规范》</Link>：内容红线、素材使用、标签、处罚与申诉、激励周榜都在里面。</p>
      {!el.enabled && <div className="alert warn">投稿暂未开放。</div>}
      {el.ban && <div className="alert error" role="status">{el.ban.message} <Link to="/me/submissions#violations">查看违规记录</Link></div>}
      {el.enabled && emailGate && !el.email_verified && (
        <div className="alert warn">投稿前需要先完成邮箱验证。<Link to="/settings/account#email">去「账号设置」验证邮箱</Link></div>
      )}
      <section className="card">
        <h2>投稿门槛</h2>
        {el.staff_exempt && <p className="muted">工作人员不受投稿门槛限制。</p>}
        {el.requirements.length === 0 && !emailGate ? <p className="muted">{SUBMIT_RULES_TEXT}</p> : (
          <ul className="list req-list">
            {emailGate && (
              <li key="email"><span>完成邮箱验证</span>{el.email_verified ? <b className="met">✓ 已达成</b> : <Link className="unmet" to="/settings/account#email"><b>未验证 · 去验证</b></Link>}</li>
            )}
            {el.requirements.map((r) => (
              <li key={r.key}><span>{r.label} {r.required} {r.unit}</span><b className={r.met ? "met" : "unmet"}>{r.met ? "✓ 已达成" : `${r.current} / ${r.required}`}</b></li>
            ))}
          </ul>
        )}
        {!el.eligible && el.enabled && !el.ban && <p className="muted">完成以上条件后即可投稿：每天签到、追完正片都能累积。</p>}
      </section>
      {el.eligible && (
        <form className="card form" style={{ maxWidth: "none" }} onSubmit={async (e) => {
          e.preventDefault(); setErr(null); setFe({});
          try {
            const r = await api<{ content_id: string }>("POST", "/submissions", { ...form, weekly_issue_id: form.weekly_issue_id || null });
            nav(`/me/submissions/${r.data.content_id}`);
          } catch (e2) {
            if (isEmailVerificationError(e2)) return setGate("submission");
            setFe(fieldErrors(e2)); setErr(errorText(e2));
          }
        }}>
          <h2>新建投稿</h2>
          <div className="field"><label htmlFor="ft">标题</label><input id="ft" maxLength={60} value={form.title} onChange={(e) => setForm({ ...form, title: e.target.value })} required />{fe.title && <span className="err">{fe.title}</span>}</div>
          <div className="field-row">
            <div className="field"><label htmlFor="fs">关联原作</label>
              <select id="fs" value={form.source_series_id} onChange={(e) => setForm({ ...form, source_series_id: e.target.value })}>{series.map((s) => <option key={s.id} value={s.id}>{s.title}</option>)}</select>
            </div>
            {themes.length > 0 && <WeeklyThemeSelect id="fw" themes={themes} value={form.weekly_issue_id} onChange={(v) => setForm({ ...form, weekly_issue_id: v })} />}
          </div>
          {fe.weekly_issue_id && <span className="err">{fe.weekly_issue_id}</span>}
          <div className="field"><label htmlFor="fb">简介（选填）</label><textarea id="fb" rows={3} maxLength={2000} value={form.body_text} onChange={(e) => setForm({ ...form, body_text: e.target.value })} /></div>
          <p className="muted">下一步上传影片（{VIDEO_FORMATS_TEXT}）：单个文件不超过 {Math.round(el.limits.max_bytes / 1048576)} MB、时长不超过 {el.limits.max_seconds / 60} 分钟{el.limits.min_short_side ? `、清晰度 720p 以上（短边至少 ${el.limits.min_short_side} 像素，横竖屏都可以）` : ""}；{el.limits.daily_count === null ? "投稿次数不限" : `每天最多投稿 ${el.limits.daily_count} 件`}。</p>
          <div className="row">
            <button className="btn primary">下一步：上传影片</button>
            <Note msg={err ? { kind: "error", text: err } : null} />
          </div>
        </form>
      )}
      <Link to="/me/submissions">查看我的投稿 ›</Link>
      <EmailVerifyDialog action={gate} onClose={() => setGate(null)} />
    </div>
  );
}

const STATUS: Record<string, string> = { draft: "草稿", submitted: "待审核", in_review: "审核中", changes_requested: "需修改", approved: "已通过", rejected: "未通过" };
const JOB: Record<string, string> = { queued: "排队处理中", claimed: "处理中", uploading: "处理中", validating: "核验中", succeeded: "处理完成", failed: "处理失败", cancelled: "已取消" };

export function MySubmissionsPage() {
  const { me } = useSession();
  const nav = useNavigate();
  const [rows, setRows] = useState<Array<{ content_id: string; title: string; review_status: string; publication_status: string; review_reason: string | null; job_status: string | null; series_title: string; featured: boolean; created_at: string }> | null>(null);
  useEffect(() => { if (me) void api<NonNullable<typeof rows>>("GET", "/me/submissions").then((r) => setRows(r.data)); }, [me]);
  if (!me) return <div className="empty"><p>请先 <Link to="/login">登录</Link>。</p></div>;
  return (
    <div className="stack">
      <div className="row" style={{ justifyContent: "space-between" }}><h1 style={{ margin: 0 }}>我的投稿</h1><Link className="btn small primary" to="/submit">新投稿</Link></div>
      {!rows ? <p className="muted">正在加载…</p> : rows.length === 0 ? <div className="empty">还没有投稿</div> : rows.map((r) => (
        <Link key={r.content_id} to={r.publication_status === "published" ? `/posts/${r.content_id}` : `/me/submissions/${r.content_id}`} className="card" style={{ textDecoration: "none", color: "inherit" }}>
          <div className="row" style={{ justifyContent: "space-between" }}>
            <b>{r.title}</b>
            <span className="row">
              {r.featured && <span className="tag featured">首页精选</span>}
              <span className="tag">{r.publication_status === "published" ? "已发布" : STATUS[r.review_status] ?? r.review_status}</span>
            </span>
          </div>
          <small>原作：{r.series_title} · {r.job_status ? JOB[r.job_status] ?? r.job_status : "未上传影片"}</small>
          {r.review_reason && r.review_status !== "approved" && <p className="muted" style={{ margin: "6px 0 0" }}>审核意见：{r.review_reason}</p>}
          {r.publication_status === "published" && <small><button type="button" className="linklike" onClick={(e) => { e.preventDefault(); e.stopPropagation(); nav(`/me/submissions/${r.content_id}`); }}>管理 / 删除 ›</button></small>}
        </Link>
      ))}
      <CollabInvites />
      <FanViolations />
    </div>
  );
}

interface SubDetail {
  content: { id: string; publication_status: string; published_at: string | null };
  series: { id: string; title: string } | null;
  revisions: Array<{ processing_error?:string; pending_asset_id?:string; id: string; title: string; body_text: string; media_version_id: string | null; external_url?: string | null; ai_declaration: string; review_status: string; edit_version: number; terms_accepted: boolean; source_episodes: number[] | null; spoiler_upto: number | null; warning_tags: string[] | null }>;
  media: Array<{ asset_id: string; original_name: string; job_status: string | null; progress_percent: number | null; media_version_id: string | null; processing_status: string | null; duration_ms: number | null; width: number | null; height: number | null; failure_reason: string | null }>;
  reviews: Array<{ decision: string; reason: string; created_at: string }>;
  collaborator: Collaborator | null;
}

type FanForm = { title: string; body_text: string; ai: string; terms: boolean; media: string | null; douyin: string; eps: number[] | null; spoiler: number | null; tags: string[] | null };
type EditNotes = { media?: NoteMsg; submit?: NoteMsg; resubmit?: NoteMsg };

export function SubmissionEditPage() {
  const { id } = useParams();
  const [d, setD] = useState<SubDetail | null>(null);
  const [loadErr, setLoadErr] = useState<string | null>(null);
  const [notes, setNotes] = useState<EditNotes>({});
  const note = (k: keyof EditNotes, m: NoteMsg) => setNotes((n) => ({ ...n, [k]: m }));
  const [upload, setUpload] = useState<number | null>(null);
  const [bound,setBound] = useState<{content:string;asset:string}|null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [gate, setGate] = useState<GatedAction | null>(null);
  const [form, setForm] = useState<FanForm>({ title: "", body_text: "", ai: "undeclared", terms: false, media: null, douyin: "", eps: null, spoiler: null, tags: null });
  const [episodes, setEpisodes] = useState<number[]>([]);
  const seriesId = d?.series?.id;
  useEffect(() => {
    if (!seriesId) return;
    void api<Array<{ episode_no: number }>>("GET", `/series/${seriesId}/episodes`).then((r) => setEpisodes([...new Set(r.data.map((e) => e.episode_no))].sort((a, b) => a - b))).catch(() => setEpisodes([]));
  }, [seriesId]);
  // 当前草稿版本号：自动保存成功后递增，避免每次保存都重新载入整页（会打断输入）
  const verRef = useRef<{ revId: string; ver: number } | null>(null);
  const file = useRef<HTMLInputElement>(null);
  const editable = d?.revisions[0]?.review_status === "draft";
  const nav = useNavigate();

  const autosave = useAutosave(
    form,
    async (v) => {
      const r = verRef.current;
      if (!r) return;
      if (!v.title.trim()) throw new ApiError("VALIDATION_FAILED", "标题不能为空", 422);
      const res = await api<{ edit_version: number }>("PATCH", `/submissions/${id}/revisions/${r.revId}`, {
        title: v.title,
        body_text: v.body_text,
        external_url: v.douyin.trim() || null,
        source_episodes: v.eps,
        spoiler_upto: v.spoiler,
        warning_tags: v.tags,
        ...(v.media ? { media_version_id: v.media } : {}),
        ...(v.ai !== "undeclared" ? { ai_declaration: v.ai } : {}),
        ...(v.terms ? { accept_terms: true } : {}),
        expected_version: r.ver,
      });
      verRef.current = { revId: r.revId, ver: res.data.edit_version };
    },
    { enabled: editable },
  );
  const { isDirty, reset } = autosave;

  const load = useCallback(async () => {
    try {
      const r = await api<SubDetail>("GET", `/submissions/${id}`);
      setD(r.data);
      const rv = r.data.revisions[0];
      if (!rv) return;
      const readyNow = r.data.media.find((m) => m.processing_status === "ready")?.media_version_id ?? null;
      const cur = verRef.current;
      const newer = !cur || cur.revId !== rv.id || rv.edit_version >= cur.ver; // 忽略比本地更旧的响应
      if (newer && (!isDirty() || cur?.revId !== rv.id)) {
        const base: FanForm = { title: rv.title, body_text: rv.body_text, ai: rv.ai_declaration, terms: rv.terms_accepted, media: rv.media_version_id, douyin: rv.external_url ?? "", eps: rv.source_episodes ?? null, spoiler: rv.spoiler_upto ?? null, tags: rv.warning_tags ?? null };
        reset(base);
        verRef.current = { revId: rv.id, ver: rv.edit_version };
        // 影片处理完成后自动挂到草稿上（由自动保存写入）
        setForm(rv.review_status === "draft" && readyNow ? { ...base, media: readyNow } : base);
      } else if (rv.review_status === "draft" && readyNow) {
        setForm((f) => (f.media === readyNow ? f : { ...f, media: readyNow }));
      }
    } catch (e) { setLoadErr(errorText(e)); }
  }, [id, isDirty, reset]);
  useEffect(() => { void load(); }, [load]);
  useEffect(() => {
    if (!d?.media.some((m) => m.job_status && ["queued", "claimed", "uploading", "validating"].includes(m.job_status))) return;
    const t = setInterval(load, 5000);
    return () => clearInterval(t);
  }, [d, load]);
  if (!d) return <p className="muted">{loadErr ?? "正在加载…"}</p>;
  const rev = d.revisions[0]!;
  const assetId = bound && bound.content === id ? bound.asset : d.media[0]?.asset_id;

  async function doUpload(f: File) {
    note("media", null);
    try {
      setUpload(0);
      const uploaded = await uploadVideo(f, id!, (p) => setUpload(p));
      setBound({content:id!,asset:uploaded.asset_id});
      setUpload(null);
      note("media", { kind: "ok", text: "影片已绑定本作品。填好资料即可送出，切片由后台完成。" });
      await load();
    } catch (e) {
      setUpload(null);
      if (isEmailVerificationError(e)) return setGate("submission");
      note("media", { kind: "error", text: errorText(e) });
    }
  }

  /** 送审：先把尚未保存的改动保存，再直接提交，不需要另外按“保存” */
  async function submit() {
    note("submit", null);
    setSubmitting(true);
    try {
      if (!(await autosave.flush())) {
        note("submit", { kind: "error", text: "草稿还没保存成功，请先按提示修改后再送审" });
        return;
      }
      const r = await api<{ message: string }>("POST", `/submissions/${id}/submit`, { revision_id: verRef.current?.revId ?? rev.id, asset_id:assetId });
      note("submit", { kind: "ok", text: r.data.message });
      await load();
    } catch (e) {
      if (isEmailVerificationError(e)) { setGate("submission"); return; }
      note("submit", { kind: "error", text: detailText(e) });
      await load();
    } finally {
      setSubmitting(false);
    }
  }

  const titleErr = editable && !form.title.trim() ? "标题不能为空" : null;
  return (
    <div className="stack" style={{ maxWidth: 640 }}>
      <Link to="/me/submissions" className="muted">← 我的投稿</Link>
      <h1>{editable ? form.title || rev.title : rev.title}</h1>
      <div className="status-row">
        <span className="tag">{d.content.publication_status === "published" ? "已发布" : STATUS[rev.review_status]}</span>
        {d.series && <span className="tag">原作：{d.series.title}{rev.source_episodes?.length ? ` · ${episodeRangeText(rev.source_episodes)}` : rev.source_episodes && !editable ? " · 未使用正片画面" : ""}</span>}
        {!editable && rev.spoiler_upto && <span className="tag warn">剧透到第 {rev.spoiler_upto} 集</span>}
        {!editable && rev.warning_tags?.map((t) => <span key={t} className="tag">{FAN_WARNING_LABEL[t] ?? t}</span>)}
        {rev.processing_error && <p className="err">{rev.processing_error}</p>}{rev.pending_asset_id && <p>已送出，后台正在处理影片，可以离开。</p>}{!editable && <Note msg={notes.submit ?? null} />}
      </div>
      {loadErr && <div className="alert error" role="status">{loadErr}</div>}
      <SubmissionWeeklyEntry contentId={id!} />
      <CollabSection contentId={id!} collaborator={d.collaborator} editable={!d.content.published_at && ["draft", "changes_requested", "rejected"].includes(rev.review_status)} onChange={() => void load()} />
      {d.reviews[0] && rev.review_status !== "draft" && <div className="alert warn">审核意见：{d.reviews[0].reason}</div>}
      <section className="card stack">
        <h2 style={{ margin: 0 }}>影片</h2>
        {d.media.map((m) => (
          <div key={m.asset_id}>{m.original_name} · {m.processing_status === "ready" ? `处理完成（${m.width ?? "?"}×${m.height ?? "?"}，${Math.round((m.duration_ms ?? 0) / 1000)} 秒）` : m.job_status ? JOB[m.job_status] ?? m.job_status : "—"}{m.failure_reason && <small className="err"> {m.failure_reason}</small>}
            {m.processing_status === "ready" && Math.min(m.width ?? 0, m.height ?? 0) < FAN_MIN_SHORT_SIDE && <small className="err"> 清晰度低于 720p（短边不足 {FAN_MIN_SHORT_SIDE} 像素），送审不会通过，请重新导出后上传。</small>}
          </div>
        ))}
        {editable && (
          <>
            <input ref={file} type="file" accept={VIDEO_ACCEPT} style={{ display: "none" }} onChange={(e) => { const f = e.target.files?.[0]; if (f) void doUpload(f); e.target.value = ""; }} />
            <div className="row">
              <button className="btn" disabled={upload !== null} onClick={() => file.current?.click()}>{d.media.length ? "重新上传影片" : "上传影片"}</button>
              {upload !== null ? <span className="inline-note info" role="status">正在上传 {upload}%，请不要关闭页面</span> : <Note msg={notes.media ?? null} />}
            </div>
            {upload !== null && <div className="bar"><span style={{ width: `${upload}%` }} /></div>}
            {d.media.length === 0 && <small className="muted">{VIDEO_FORMATS_TEXT}。</small>}
          </>
        )}
      </section>
      {editable && (
        <section className="card form" style={{ maxWidth: "none" }}>
          <div className="field"><label htmlFor="st">标题</label><input id="st" maxLength={60} value={form.title} onChange={(e) => setForm({ ...form, title: e.target.value })} />{titleErr && <span className="err">{titleErr}</span>}</div>
          <div className="field"><label htmlFor="sb">简介</label><textarea id="sb" rows={3} maxLength={2000} value={form.body_text} onChange={(e) => setForm({ ...form, body_text: e.target.value })} /></div>
          <div className="field">
            <label htmlFor="sdy">同一支影片的抖音链接（选填）</label>
            <input id="sdy" value={form.douyin} placeholder="https://v.douyin.com/…" onChange={(e) => setForm({ ...form, douyin: e.target.value })} />
            <span className="hint">在抖音点「分享」→「复制链接」后整段粘贴；作品页会显示「在抖音观看」</span>
          </div>
          <div className="field"><label htmlFor="sa">AI 生成内容声明</label>
            <select id="sa" value={form.ai} onChange={(e) => setForm({ ...form, ai: e.target.value })}>
              <option value="undeclared" disabled>请选择</option><option value="none">未使用 AI 生成</option><option value="ai_assisted">AI 辅助制作</option><option value="ai_generated">主要由 AI 生成</option>
            </select>
          </div>
          <fieldset className="field">
            <legend>素材出处：用到原作的哪几集（必填）</legend>
            {episodes.length === 0 && <span className="hint">这部原作还没有已上架的正片，请勾选下面的「没有使用正片画面」。</span>}
            <div className="checks ep-checks">
              {episodes.map((n) => (
                <label key={n}><input type="checkbox" checked={!!form.eps?.includes(n)} onChange={(e) => {
                  const next = e.target.checked ? [...(form.eps ?? []), n].sort((a, b) => a - b) : (form.eps ?? []).filter((x) => x !== n);
                  setForm({ ...form, eps: next.length ? next : null });
                }} />第 {n} 集</label>
              ))}
              <label><input type="checkbox" checked={form.eps !== null && form.eps.length === 0} onChange={(e) => setForm({ ...form, eps: e.target.checked ? [] : null })} />没有使用正片画面（只用花絮或原创内容）</label>
            </div>
            <span className="hint">剪辑类作品：每段正片不超过 15 秒、合计不超过全片 30%；正片上架 3 天内不能使用该集画面或剧情。</span>
          </fieldset>
          <div className="field"><label htmlFor="ssp">剧透</label>
            <select id="ssp" value={form.spoiler ?? ""} onChange={(e) => setForm({ ...form, spoiler: e.target.value ? Number(e.target.value) : null })}>
              <option value="">不含剧透</option>
              {episodes.map((n) => <option key={n} value={n}>剧透到第 {n} 集</option>)}
            </select>
            <span className="hint">含剧透的作品，标题和封面不能直接写出关键剧情</span>
          </div>
          <fieldset className="field">
            <legend>警告标签（必填，都不涉及就勾「无需警告」）</legend>
            <div className="checks">
              {FAN_WARNING_TAGS.map((t) => (
                <label key={t.key}><input type="checkbox" checked={!!form.tags?.includes(t.key)} onChange={(e) => {
                  const next = e.target.checked ? [...(form.tags ?? []), t.key] : (form.tags ?? []).filter((x) => x !== t.key);
                  setForm({ ...form, tags: next.length ? next : null });
                }} />{t.label}</label>
              ))}
              <label><input type="checkbox" checked={form.tags !== null && form.tags.length === 0} onChange={(e) => setForm({ ...form, tags: e.target.checked ? [] : null })} />无需警告</label>
            </div>
            <span className="hint">OOC（性格与原作不符）、AU（换世界观）也请在标题或简介注明</span>
          </fieldset>
          <div className="card" style={{ background: "var(--bg)" }}>
            <b>投稿授权说明</b>
            <p className="muted" style={{ margin: "6px 0" }}>我确认本作品由我本人创作；使用的官方片段仅用于粉丝二创；不含他人肖像、音乐等未获授权的素材。我授权武凯凯武主群在本站展示、推荐本作品，并可在站内活动中使用。平台不会将作品用于站外商业用途。我可以随时申请下架。我已阅读并会遵守<Link to="/legal/fanwork" target="_blank">《二创专区投稿规范》</Link>。</p>
            <label className="checks"><label><input type="checkbox" checked={form.terms} disabled={rev.terms_accepted} onChange={(e) => setForm({ ...form, terms: e.target.checked })} />我已阅读并同意</label></label>
          </div>
          <div className="row">
            <button className="btn primary" disabled={!assetId || submitting || upload !== null} onClick={submit}>{submitting ? "正在送审…" : "送出"}</button>
            {notes.submit ? <Note msg={notes.submit} /> : <AutosaveNote status={autosave.status} dirty={autosave.dirty} />}
          </div>
        </section>
      )}
      {(rev.review_status === "changes_requested" || rev.review_status === "rejected") && (
        <div className="row">
          <button className="btn" onClick={async () => {
            note("resubmit", null);
            try { await api("POST", `/submissions/${id}/revisions`); note("submit", null); await load(); }
            catch (e) { if (isEmailVerificationError(e)) setGate("submission"); else note("resubmit", { kind: "error", text: errorText(e) }); }
          }}>修改后重新提交</button>
          <Note msg={notes.resubmit ?? null} />
        </div>
      )}
      <section className="card stack" style={{ borderColor: "var(--danger)" }}>
        <h2 style={{ margin: 0 }}>删除这件作品</h2>
        <p className="muted" style={{ margin: 0 }}>删除后作品会从“发现”、首页精选和“我的投稿”中移除，其他人再也看不到；已获得的积分不受影响。删除后无法自行恢复。</p>
        <div className="row">
          <button className="btn danger" onClick={async () => {
            if (!confirm(`确定删除《${rev.title}》？删除后其他人再也看不到，且无法自行恢复。`)) return;
            try { await api("DELETE", `/submissions/${id}`); nav("/me/submissions", { replace: true }); }
            catch (e) { note("resubmit", { kind: "error", text: errorText(e) }); }
          }}>删除作品</button>
        </div>
      </section>
      <EmailVerifyDialog action={gate} onClose={() => setGate(null)} />
    </div>
  );
}
