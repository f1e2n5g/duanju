import { useCallback, useEffect, useRef, useState } from "react";
import { Link, useParams } from "react-router";
import { api, ApiError, errorText } from "../../api";
import { Player, type PlaybackSession } from "../../components/Player";
import { AutosaveNote, Note, detailText, useAutosave, type NoteMsg } from "../../components/Autosave";
import { useReauth } from "./Reauth";
import { PUB_LABEL, REVIEW_LABEL } from "./SeriesDetail";
import { VIDEO_ACCEPT, uploadVideo } from "../../videoUpload";

interface Revision { processing_error?:string; pending_asset_id?:string; id: string; revision_no: number; title: string; synopsis: string; media_version_id: string | null; access_mode: string; rights_source: string; ai_declaration: string; review_status: string; edit_version: number; submitted_at: string | null; updated_at: string }
interface Media { asset_id: string; original_name: string; size_bytes: number; job_id: string | null; job_status: string | null; progress_stage: string | null; progress_percent: number | null; error_code: string | null; error_message: string | null; media_version_id: string | null; processing_status: string | null; duration_ms: number | null; width: number | null; height: number | null; qualities: Array<{ label: string }>; failure_reason: string | null; created_at: string }
interface Detail {
  content: { id: string; kind: string; publication_status: string; published_revision_id: string | null; published_at: string | null; version: number };
  series: { id: string; title: string; slug: string } | null;
  episode: { id: string; episode_no: number } | null;
  revisions: Revision[];
  reviews: Array<{ id: string; revision_id: string; decision: string; reason: string; review_mode: string; reviewer: string; created_at: string }>;
  publication_jobs: Array<{ id: string; revision_id: string; publish_at: string; status: string; failure_code: string | null }>;
  media: Media[];
  single_operator_mode: boolean;
  permissions: Record<string, boolean>;
}

/** 草稿表单（自动保存的内容） */
type DraftForm = { title: string; synopsis: string; media_version_id: string | null; access_mode: string; rights_source: string; ai_declaration: string };
const toForm = (r: Revision): DraftForm => ({ title: r.title, synopsis: r.synopsis, media_version_id: r.media_version_id, access_mode: r.access_mode, rights_source: r.rights_source, ai_declaration: r.ai_declaration });
const EMPTY_FORM: DraftForm = { title: "", synopsis: "", media_version_id: null, access_mode: "login", rights_source: "undeclared", ai_declaration: "undeclared" };
/** 提示放在对应区块的按钮旁边 */
type Area = "media" | "edit" | "review" | "publish" | "schedule" | "versions";

const JOB_LABEL: Record<string, string> = { queued: "等待处理工具", claimed: "处理中", uploading: "上传输出中", validating: "服务端核验中", succeeded: "处理完成", failed: "处理失败", cancelled: "已取消" };
const STAGE_LABEL: Record<string, string> = { downloading: "下载源文件", probing: "探测", transcoding: "转码", uploading: "上传输出" };
const fmt = (s: string | null) => (s ? new Date(s).toLocaleString("zh-CN", { timeZone: "Asia/Shanghai" }) : "—");
const mb = (n: number) => `${(n / 1048576).toFixed(1)} MiB`;

export function AdminContentDetail() {
  const { id } = useParams();
  const reauth = useReauth();
  const [d, setD] = useState<Detail | null>(null);
  const [loadErr, setLoadErr] = useState<string | null>(null);
  const [notes, setNotes] = useState<Partial<Record<Area, NoteMsg>>>({});
  const note = (k: Area, m: NoteMsg) => setNotes((n) => ({ ...n, [k]: m }));
  const [draft, setDraft] = useState<DraftForm>(EMPTY_FORM);
  const [attached,setAttached] = useState<{content:string;asset:string;name:string}|null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [upload, setUpload] = useState<{ name: string; percent: number; status: string } | null>(null);
  const [preview, setPreview] = useState<{ kind: "revision" | "media"; id: string } | null>(null);
  const [reviewReason, setReviewReason] = useState("");
  const [publishAt, setPublishAt] = useState("");
  const fileRef = useRef<HTMLInputElement>(null);
  // 当前草稿与版本号：自动保存成功后递增，不必重新载入整页
  const verRef = useRef<{ revId: string; ver: number } | null>(null);
  const openDraft = d?.revisions.find((x) => x.review_status === "draft");

  const autosave = useAutosave(
    draft,
    async (v) => {
      const r = verRef.current;
      if (!r || !d) return;
      if (!v.title.trim()) throw new ApiError("VALIDATION_FAILED", "标题不能为空", 422);
      const res = await reauth(() =>
        api<{ edit_version: number }>("PATCH", `/admin/contents/${d.content.id}/revisions/${r.revId}`, {
          title: v.title,
          synopsis: v.synopsis,
          media_version_id: v.media_version_id ?? null,
          access_mode: v.access_mode,
          ...(v.rights_source !== "undeclared" ? { rights_source: v.rights_source } : {}),
          ...(v.ai_declaration !== "undeclared" ? { ai_declaration: v.ai_declaration } : {}),
          expected_version: r.ver,
        }),
      );
      verRef.current = { revId: r.revId, ver: res.data.edit_version };
    },
    { enabled: !!openDraft && !!d?.permissions.can_edit },
  );
  const { isDirty, reset } = autosave;

  const load = useCallback(async () => {
    try {
      const r = await api<Detail>("GET", `/admin/contents/${id}`);
      setD(r.data);
      setLoadErr(null);
      const open = r.data.revisions.find((x) => x.review_status === "draft");
      if (!open) { verRef.current = null; return; }
      const cur = verRef.current;
      const newer = !cur || cur.revId !== open.id || open.edit_version >= cur.ver; // 忽略比本地更旧的响应
      // 本地有未保存的改动时不覆盖表单（处理中每 5 秒轮询一次）
      if (newer && (!isDirty() || cur?.revId !== open.id)) {
        const f = toForm(open);
        reset(f);
        verRef.current = { revId: open.id, ver: open.edit_version };
        setDraft(f);
      }
    } catch (e) { setLoadErr(errorText(e)); }
  }, [id, isDirty, reset]);
  useEffect(() => { void load(); }, [load]);
  // 处理中时轮询真实任务状态（进度来自处理工具心跳，不是前端模拟）
  useEffect(() => {
    if (!d?.media.some((m) => m.job_status && ["queued", "claimed", "uploading", "validating"].includes(m.job_status))) return;
    const t = setInterval(load, 5000);
    return () => clearInterval(t);
  }, [d, load]);

  const act = async (area: Area, fn: () => Promise<unknown>, ok: string) => {
    note(area, null);
    try { await reauth(fn); note(area, { kind: "ok", text: ok }); await load(); }
    catch (e) { note(area, { kind: "error", text: detailText(e) }); }
  };

  /** 送审：先保存尚未保存的改动，再直接送审 */
  async function submitDraft(contentId: string, revId: string) {
    note("edit", null);
    setSubmitting(true);
    try {
      if (!(await autosave.flush())) {
        note("edit", { kind: "error", text: "草稿还没保存成功，请先按提示修改后再送审" });
        return;
      }
      await reauth(() => api("POST", `/admin/contents/${contentId}/submit`, { revision_id: verRef.current?.revId ?? revId, asset_id:attached?.content === contentId ? attached.asset : undefined }, { idempotent: true }));
      note("edit", null);
      setAttached(null);
      note("review", { kind: "ok", text: "已送出，可以离开本页。" });
      await load();
    } catch (e) {
      note("edit", { kind: "error", text: detailText(e) });
    } finally {
      setSubmitting(false);
    }
  }

  async function doUpload(file: File) {
    note("media", null);
    try {
      setUpload({ name:file.name, percent:0, status:"准备上传…" });
      const result = await uploadVideo(file, id!, (percent, n, count) =>
        setUpload({ name: file.name, percent, status: percent >= 100 ? "服务端验证文件…" : `上传分片 ${n}/${count}` }),
      );
      setAttached({content:id!,asset:result.asset_id,name:file.name});
      setUpload(null);
      note("media", { kind: "ok", text: "上传完成并通过文件验证，已进入处理队列。上传完成不代表审核通过。" });
      await load();
    } catch (e) {
      setUpload(null);
      note("media", { kind: "error", text: errorText(e) });
    }
  }

  const previewSession = useCallback(async () => {
    if (!preview) throw new Error("no preview");
    const path = preview.kind === "revision" ? `/admin/revisions/${preview.id}/preview-sessions` : `/admin/media-versions/${preview.id}/preview-sessions`;
    return (await api<PlaybackSession>("POST", path)).data;
  }, [preview]);

  if (!d) return loadErr ? <div className="alert error">{loadErr}</div> : <p className="muted">正在加载…</p>;
  const p = d.permissions;
  const latest = d.revisions[0];
  const open = openDraft;
  const pending = d.revisions.find((r) => ["submitted", "in_review"].includes(r.review_status));
  // 只提供“比线上更新”的已批准版本：revisions 按版本号倒序，取最新的已批准版本；
  // 若它就是线上版本（或比线上旧），就不显示发布区块，避免误按把旧版本发布出去
  const onlineRevNo = d.revisions.find((r) => r.id === d.content.published_revision_id)?.revision_no ?? null;
  const newestApproved = d.revisions.find((r) => r.review_status === "approved");
  const approved = newestApproved && newestApproved.id !== d.content.published_revision_id && (onlineRevNo == null || newestApproved.revision_no > onlineRevNo) ? newestApproved : undefined;
  const readyMedia = d.media.filter((m) => m.processing_status === "ready" && m.media_version_id);
  // 媒体列表按上传时间倒序：第一个就绪的就是最新影片
  const newestMedia = readyMedia[0];
  const onlineMediaId = d.revisions.find((r) => r.id === d.content.published_revision_id)?.media_version_id ?? null;
  const mediaName = (mvId: string | null) => {
    if (!mvId) return "未选择影片";
    const m = d.media.find((x) => x.media_version_id === mvId);
    return m ? `${m.original_name}（${fmt(m.created_at)} 上传）` : "较早的影片";
  };
  const notNewest = (mvId: string | null) => !!newestMedia && mvId !== newestMedia.media_version_id;
  const title = d.episode ? `第 ${d.episode.episode_no} 集` : "幕后 / 花絮";
  const set = (patch: Partial<DraftForm>) => setDraft((f) => ({ ...f, ...patch }));

  return (
    <div className="stack">
      <div>
        {d.series && <Link to={`/admin/series/${d.series.id}`} className="muted">← {d.series.title}</Link>}
        <h1 style={{ marginTop: 8 }}>{title} · {latest?.title}</h1>
        <div className="status-row">
          <span className="tag">{PUB_LABEL[d.content.publication_status]}</span>
          {latest && <span className="tag">版本 {latest.revision_no}：{REVIEW_LABEL[latest.review_status]}</span>}
          {d.content.published_at && <span className="tag accent">线上版本发布于 {fmt(d.content.published_at)}</span>}
        </div>
      </div>
      {loadErr && <div className="alert error" role="status">{loadErr}</div>}

      {/* 影片上传与处理 */}
      <section className="card stack">
        <h2 style={{ margin: 0 }}>影片</h2>
        {p.can_upload && (
          <div className="row">
            <input ref={fileRef} type="file" accept={VIDEO_ACCEPT} style={{ display: "none" }} onChange={(e) => { const f = e.target.files?.[0]; if (f) void doUpload(f); e.target.value = ""; }} />
            <button className="btn" disabled={!!upload} onClick={() => fileRef.current?.click()}>上传影片（MP4/MOV/WebM，≤2 GiB）</button>
            {!upload && <Note msg={notes.media ?? null} />}
          </div>
        )}
        {!p.can_upload && <Note msg={notes.media ?? null} />}
        {upload && <div className="stack"><div className="row"><span>{upload.name}</span><small>{upload.status}</small></div><div className="bar"><span style={{ width: `${upload.percent}%` }} /></div></div>}
        {d.media.length === 0 ? <p className="muted">尚未上传影片。</p> : (
          <div className="table-wrap">
            <table>
              <thead><tr><th>文件</th><th>处理状态</th><th>结果</th><th /></tr></thead>
              <tbody>
                {d.media.map((m) => (
                  <tr key={m.asset_id}>
                    <td>{m.original_name}<br /><small>{mb(m.size_bytes)} · {fmt(m.created_at)}</small></td>
                    <td>
                      {m.job_status ? JOB_LABEL[m.job_status] : "—"}
                      {m.job_status === "claimed" || m.job_status === "uploading" ? <small><br />{STAGE_LABEL[m.progress_stage ?? ""] ?? ""} {m.progress_percent ?? 0}%（处理工具上报）</small> : null}
                      {m.error_code && <small className="err"><br />{m.error_code} {m.error_message}</small>}
                    </td>
                    <td>{m.processing_status === "ready" ? <span>{m.width}×{m.height} · {Math.round((m.duration_ms ?? 0) / 1000)} 秒 · {m.qualities.map((q) => q.label).join("/")}</span> : m.failure_reason ? <small className="err">{m.failure_reason}</small> : "—"}</td>
                    <td>
                      {p.is_owner && <a className="btn small" href={`/api/v1/admin/media/${m.asset_id}/original`} download>下载上传原文件</a>}
                      {m.processing_status === "ready" && p.can_preview && <button className="btn small" onClick={() => setPreview({ kind: "media", id: m.media_version_id! })}>预览</button>}
                      {m.job_status === "failed" && p.can_upload && <button className="btn small" onClick={() => act("media", () => api("POST", `/admin/media/${m.asset_id}/jobs`, { recipe_key: "hls_h264_v1" }, { idempotent: true }), "已重新排入处理队列")}>重新处理</button>}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        {d.media.some((m) => m.job_status === "queued") && <p className="muted">等待离线处理工具领取任务。运行方式见“媒体处理”页面。</p>}
      </section>

      {preview && (
        <section className="card stack">
          <div className="row" style={{ justifyContent: "space-between" }}><h2 style={{ margin: 0 }}>审核预览</h2><button className="btn small ghost" onClick={() => setPreview(null)}>关闭</button></div>
          <Player key={preview.id} createSession={previewSession} />
        </section>
      )}

      {/* 草稿编辑：编辑时自动保存，送审会先保存再提交 */}
      {open && p.can_edit && (
        <form className="card form" style={{ maxWidth: "none" }} onSubmit={(e) => { e.preventDefault(); void autosave.flush(); }}>
          <h2>编辑草稿（版本 {open.revision_no}）</h2>
          <div className="field"><label htmlFor="rt">标题</label><input id="rt" maxLength={60} value={draft.title} onChange={(e) => set({ title: e.target.value })} />{!draft.title.trim() && <span className="err">标题不能为空</span>}</div>
          <div className="field"><label htmlFor="rs">简介</label><textarea id="rs" rows={3} maxLength={500} value={draft.synopsis} onChange={(e) => set({ synopsis: e.target.value })} /><span className="hint">不要透露尚未播出的关键情节</span></div>
          {open.processing_error && <p className="err">{open.processing_error}</p>}{attached?.content === id && attached ? <p>本次送出绑定影片：{attached.name}</p> : <div className="field"><label htmlFor="rm">影片版本</label>
            <select id="rm" value={draft.media_version_id ?? ""} onChange={(e) => set({ media_version_id: e.target.value || null })}>
              <option value="">（未选择）</option>
              {readyMedia.map((m) => <option key={m.media_version_id} value={m.media_version_id!}>{m.original_name} · {m.width}×{m.height} · {fmt(m.created_at)}{m === newestMedia ? " · 最新上传" : ""}{m.media_version_id === onlineMediaId ? " · 线上使用中" : ""}</option>)}
            </select>
            <span className="hint">建立新草稿时会沿用上一版的影片，换了影片要在这里改选。只能选择已处理完成的影片。</span>
            {notNewest(draft.media_version_id) && (
              <div className="alert warn row" style={{ justifyContent: "space-between" }}>
                <span>此草稿用的不是最新上传的影片「{newestMedia!.original_name}」，送审、发布出去的会是：{mediaName(draft.media_version_id)}</span>
                <button type="button" className="btn small" onClick={() => set({ media_version_id: newestMedia!.media_version_id })}>改用最新影片</button>
              </div>
            )}
            {d.media.some((m) => m.job_status && ["queued", "claimed", "uploading", "validating"].includes(m.job_status)) && <span className="hint">有影片还在处理，处理完成后才会出现在这个列表里。</span>}
          </div>}
          <div className="field"><label htmlFor="ra">观看范围</label>
            <select id="ra" value={draft.access_mode} onChange={(e) => set({ access_mode: e.target.value })}>
              <option value="public">公开（开启“公开观看”后未登录也能看）</option><option value="login">仅登录用户</option><option value="member">会员（会员功能上线前无人可看）</option>
            </select>
          </div>
          <div className="field"><label htmlFor="rr">权利来源</label>
            <select id="rr" value={draft.rights_source} onChange={(e) => set({ rights_source: e.target.value })}>
              <option value="undeclared" disabled>请选择</option><option value="own_work">自有作品</option><option value="licensed">已取得授权</option>
            </select>
          </div>
          <div className="field"><label htmlFor="rai">AI 生成内容声明</label>
            <select id="rai" value={draft.ai_declaration} onChange={(e) => set({ ai_declaration: e.target.value })}>
              <option value="undeclared" disabled>请选择</option><option value="none">未使用 AI 生成</option><option value="ai_assisted">AI 辅助制作</option><option value="ai_generated">主要由 AI 生成</option>
            </select>
          </div>
          <div className="row">
            {p.can_submit && <button type="button" className="btn primary" disabled={submitting || upload !== null} onClick={() => void submitDraft(d.content.id, open.id)}>{submitting ? "正在送出…" : "送出"}</button>}
            {notes.edit ? <Note msg={notes.edit} /> : <AutosaveNote status={autosave.status} dirty={autosave.dirty} />}
          </div>
        </form>
      )}

      {/* 审核 */}
      {pending && (
        <section className="card stack">
          <div className="row"><h2 style={{ margin: 0 }}>待审核：版本 {pending.revision_no}</h2><Note msg={notes.review ?? null} /></div>
          <p className="muted">{pending.pending_asset_id ? "已送出，影片处理中。" : "送审于"} {fmt(pending.submitted_at)}。审核绑定此版本内容摘要；送审后内容不可修改。</p>
          <p style={{ margin: 0 }}>影片：{mediaName(pending.media_version_id)}{pending.media_version_id && pending.media_version_id === onlineMediaId ? "（与线上版本相同）" : ""}</p>
          {notNewest(pending.media_version_id) && <div className="alert warn">此版本用的不是最新上传的影片「{newestMedia!.original_name}」。要换影片，请“要求修改”后在新草稿里改选。</div>}
          {pending.media_version_id && p.can_preview && <div><button className="btn small" onClick={() => setPreview({ kind: "revision", id: pending.id })}>预览送审影片</button></div>}
          {p.can_review && !pending.pending_asset_id ? (
            <>
              {((d.single_operator_mode && p.is_owner) || p.can_review_own) && <div className="alert warn">若你参与了此版本的编辑或送审，审核将以“单人运营模式”如实记录。</div>}
              <div className="field"><label htmlFor="rv">审核意见</label><textarea id="rv" rows={2} maxLength={500} value={reviewReason} onChange={(e) => setReviewReason(e.target.value)} /></div>
              <div className="row">
                <button className="btn primary" onClick={() => act("review", () => api("POST", `/admin/revisions/${pending.id}/reviews`, { decision: "approved", reason: reviewReason || "审核通过", expected_version: pending.edit_version }), "已批准")}>批准</button>
                <button className="btn" onClick={() => act("review", () => api("POST", `/admin/revisions/${pending.id}/reviews`, { decision: "changes_requested", reason: reviewReason || "需要修改", expected_version: pending.edit_version }), "已要求修改")}>要求修改</button>
                <button className="btn danger" onClick={() => act("review", () => api("POST", `/admin/revisions/${pending.id}/reviews`, { decision: "rejected", reason: reviewReason || "驳回", expected_version: pending.edit_version }), "已驳回")}>驳回</button>
              </div>
            </>
          ) : <p className="muted">你没有此作品的审核权限。</p>}
        </section>
      )}
      {!pending && notes.review && <div className="row"><Note msg={notes.review} /></div>}

      {/* 发布 */}
      {approved && p.can_publish && (
        <section className="card stack">
          <h2 style={{ margin: 0 }}>发布版本 {approved.revision_no}</h2>
          <p className="muted">发布时会再次核验审核结论、内容摘要与影片状态。排程以北京时间填写。</p>
          <p style={{ margin: 0 }}>将发布的影片：<strong>{mediaName(approved.media_version_id)}</strong>{approved.media_version_id && approved.media_version_id === onlineMediaId ? "（与线上版本相同）" : ""}</p>
          {notNewest(approved.media_version_id) && <div className="alert warn">此版本用的不是最新上传的影片「{newestMedia!.original_name}」。要发布新影片，请先“基于最新版本建立新草稿”，在草稿里改选影片后再送审。</div>}
          <div className="row">
            <button className="btn primary" onClick={() => act("publish", () => api("POST", `/admin/contents/${d.content.id}/publications`, { revision_id: approved.id, publish_at: null, reason: "立即发布" }, { idempotent: true }), "已发布")}>立即发布</button>
            <input type="datetime-local" aria-label="排程发布时间（北京时间）" value={publishAt} onChange={(e) => setPublishAt(e.target.value)} style={{ maxWidth: 240 }} />
            <button className="btn" disabled={!publishAt} onClick={() => act("publish", () => api("POST", `/admin/contents/${d.content.id}/publications`, { revision_id: approved.id, publish_at: new Date(`${publishAt}:00+08:00`).toISOString(), reason: "排程发布" }, { idempotent: true }), "已排程")}>排程发布</button>
            <Note msg={notes.publish ?? null} />
          </div>
        </section>
      )}
      {!(approved && p.can_publish) && notes.publish && <div className="row"><Note msg={notes.publish} /></div>}

      {d.publication_jobs.some((j) => j.status === "pending") && (
        <section className="card">
          <h2>排程中</h2>
          {d.publication_jobs.filter((j) => j.status === "pending").map((j) => (
            <div key={j.id} className="row"><span>{fmt(j.publish_at)}（北京时间）发布</span>{p.can_publish && <button className="btn small ghost" onClick={() => act("schedule", () => api("DELETE", `/admin/publication-jobs/${j.id}`), "已取消排程")}>取消</button>}</div>
          ))}
          <Note msg={notes.schedule ?? null} />
        </section>
      )}
      {!d.publication_jobs.some((j) => j.status === "pending") && notes.schedule && <div className="row"><Note msg={notes.schedule} /></div>}

      <section className="card stack">
        <h2 style={{ margin: 0 }}>版本与操作</h2>
        <div className="row">
          {!open && !pending && latest && p.can_edit && <button className="btn" onClick={() => act("versions", () => api("POST", `/admin/contents/${d.content.id}/revisions`, { from_revision_id: latest.id }), "已基于最新版本建立新草稿")}>基于最新版本建立新草稿</button>}
          {["published", "scheduled"].includes(d.content.publication_status) && p.can_suspend && (
            <button className="btn danger" onClick={() => { const r = prompt("下架原因（写入审计）："); if (r) void act("versions", () => api("POST", `/admin/contents/${d.content.id}/suspensions`, { reason: r, expected_version: d.content.version }), "已下架，新的播放与续签将被拒绝"); }}>下架</button>
          )}
          <Note msg={notes.versions ?? null} />
        </div>
        <div className="table-wrap">
          <table>
            <thead><tr><th>版本</th><th>标题</th><th>影片</th><th>审核</th><th>更新</th></tr></thead>
            <tbody>{d.revisions.map((r) => <tr key={r.id}><td>{r.revision_no}{r.id === d.content.published_revision_id && <span className="tag accent">线上</span>}</td><td>{r.title}</td><td><small>{mediaName(r.media_version_id)}</small></td><td>{REVIEW_LABEL[r.review_status]}</td><td>{fmt(r.updated_at)}</td></tr>)}</tbody>
          </table>
        </div>
        {d.reviews.length > 0 && (
          <div className="table-wrap">
            <table>
              <thead><tr><th>审核记录</th><th>审核人</th><th>意见</th><th>时间</th></tr></thead>
              <tbody>{d.reviews.map((r) => <tr key={r.id}><td>{REVIEW_LABEL[r.decision]}{r.review_mode === "single_operator" && <span className="tag warn">单人运营</span>}</td><td>{r.reviewer}</td><td>{r.reason}</td><td>{fmt(r.created_at)}</td></tr>)}</tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
}
