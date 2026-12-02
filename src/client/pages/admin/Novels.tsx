import { useCallback, useEffect, useState } from "react";
import { Link } from "react-router";
import { CSRF_HEADER, api, errorText } from "../../api";
import { can, useSession } from "../../session";
import { NovelTxtImporter } from "../../components/NovelTxtImporter";
import { AuthorPicker, emptyAuthor, ReleasePanel, type AuthorValue } from "./ReleaseTools";
import { prepareNovelCoverBytes } from "../../novelPrefs";
import {
  NOVEL_CATEGORIES,
  NOVEL_CHAPTER_STATUS,
  NOVEL_PUB_STATUS,
  NOVEL_UPDATE_STATUS,
  NOVEL_VISIBILITY,
  countWords,
  formatWordCount,
  type NovelCategoryKey,
  type NovelChapterStatus,
  type NovelUpdateStatus,
  type NovelVisibility,
} from "../../../shared/novels";
import { NovelCover, type ChapterMeta, type NovelSummary } from "../novels";

interface AdminNovel extends NovelSummary {
  pending_chapter_count: number;
}

interface AdminNovelComment {
  id: string;
  novel_id: string;
  novel_title: string;
  chapter_no: number | null;
  body_text: string;
  is_spoiler: number;
  status: string;
  is_pinned: number;
  created_at: string;
  display_name: string;
  login_name: string;
  user_id: string;
}

const fmt = (s: string | null) =>
  s ? new Date(s).toLocaleString("zh-CN", { timeZone: "Asia/Shanghai", hour12: false }) : "—";

export function AdminNovels() {
  const { me } = useSession();
  const isOwner = !!me?.staff?.roles.some((r) => r.role_key === "owner");
  const canDraft = can(me, "content.draft.write") || can(me, "novel.manage");
  const canModerate = can(me, "submission.review") || can(me, "content.publish") || can(me, "community.moderate") || can(me, "novel.manage");
  const canDelete = can(me, "content.delete");
  const canModerateComments = can(me, "community.moderate") || can(me, "novel.manage");

  const [section, setSection] = useState<"novels" | "detail" | "comments">("novels");
  const [statusFilter, setStatusFilter] = useState("all");
  const [originFilter, setOriginFilter] = useState("all");
  const [q, setQ] = useState("");
  const [list, setList] = useState<AdminNovel[] | null>(null);

  // 新建官方小说
  const [showCreate, setShowCreate] = useState(false);
  const [newForm, setNewForm] = useState({
    title: "",
    author_pen_name: "官方编剧组",
    category: "official_lore" as NovelCategoryKey,
    synopsis: "",
    publishNow: true,
    visibility: "public" as NovelVisibility,
  });

  // 选中书籍详情与章节管理
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [detail, setDetail] = useState<{ novel: NovelSummary; chapters: ChapterMeta[] } | null>(null);
  const [chForm, setChForm] = useState<{ id: string | null; no: string; title: string; body: string; note: string }>({
    id: null,
    no: "",
    title: "",
    body: "",
    note: "",
  });
  const [detailTab, setDetailTab] = useState<"chapters" | "write" | "txt" | "edit" | "release">("chapters");
  const [novelAuthor, setNovelAuthor] = useState<AuthorValue>({ ...emptyAuthor, mode: "member" });
  const [authorPen, setAuthorPen] = useState("");
  const [editForm, setEditForm] = useState({
    title: "",
    author_pen_name: "",
    category: "sweet",
    update_status: "ongoing" as NovelUpdateStatus,
    visibility: "public" as NovelVisibility,
    synopsis: "",
    author_link_url: "",
    author_link_note: "",
    origin: "fan" as "official" | "fan",
    is_adult: false,
    tagsText: "",
  });

  // 书评审核
  const [cmStatus, setCmStatus] = useState<"pending" | "published" | "hidden" | "rejected">("pending");
  const [comments, setComments] = useState<AdminNovelComment[] | null>(null);

  const [msg, setMsg] = useState<{ kind: "ok" | "error"; text: string } | null>(null);
  const [busy, setBusy] = useState(false);

  const loadList = useCallback(async () => {
    try {
      const qs = new URLSearchParams({ status: statusFilter, origin: originFilter });
      if (q.trim()) qs.set("q", q.trim());
      const r = await api<AdminNovel[]>("GET", `/admin/novels?${qs.toString()}`);
      setList(r.data);
    } catch (e) {
      setMsg({ kind: "error", text: errorText(e) });
    }
  }, [statusFilter, originFilter, q]);

  const loadDetail = useCallback(async (id: string) => {
    try {
      const r = await api<{ novel: NovelSummary; chapters: ChapterMeta[] }>("GET", `/admin/novels/${id}`);
      setDetail(r.data);
      setEditForm({
        title: r.data.novel.title,
        author_pen_name: r.data.novel.author.pen_name,
        category: r.data.novel.category,
        update_status: r.data.novel.update_status,
        visibility: r.data.novel.visibility,
        synopsis: r.data.novel.synopsis,
        author_link_url: r.data.novel.author.link_url ?? "",
        author_link_note: r.data.novel.author.link_note ?? "",
        origin: r.data.novel.origin,
        is_adult: !!r.data.novel.is_adult,
        tagsText: r.data.novel.tags.join(" "),
      });
    } catch (e) {
      setMsg({ kind: "error", text: errorText(e) });
    }
  }, []);

  const loadComments = useCallback(async () => {
    if (!canModerateComments) return;
    try {
      const r = await api<AdminNovelComment[]>("GET", `/admin/novel-comments?status=${cmStatus}`);
      setComments(r.data);
    } catch (e) {
      setMsg({ kind: "error", text: errorText(e) });
    }
  }, [cmStatus, canModerateComments]);

  useEffect(() => {
    if (section === "novels") void loadList();
    if (section === "detail" && selectedId) void loadDetail(selectedId);
    if (section === "comments") void loadComments();
  }, [section, selectedId, loadList, loadDetail, loadComments]);

  async function createOfficial(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setMsg(null);
    try {
      const r = await api<NovelSummary>("POST", "/admin/novels", {
        title: newForm.title,
        author_pen_name: newForm.author_pen_name,
        category: newForm.category,
        synopsis: newForm.synopsis,
        tags: [],
        series_id: null,
        update_status: "ongoing",
        submit: newForm.publishNow,
        ...(isOwner ? { visibility: newForm.visibility } : {}),
      });
      setShowCreate(false);
      setNewForm({ title: "", author_pen_name: "官方编剧组", category: "official_lore", synopsis: "", publishNow: true, visibility: "public" });
      setSelectedId(r.data.id);
      setSection("detail");
      setDetailTab("txt");
      setMsg({ kind: "ok", text: "官方小说已建立，可以直接导入 TXT / Word 或写章节" });
    } catch (e2) {
      setMsg({ kind: "error", text: errorText(e2) });
    } finally {
      setBusy(false);
    }
  }

  async function moderateNovel(id: string, action: string, label: string) {
    if (action === "set_public" && !confirm("确定将本书设为全站公开？公开后所有可访问小说区的访客和会员都将看到本书。")) return;
    const reason =
      action === "set_public"
        ? "站长设为全站公开"
        : action === "set_owner_only"
          ? "站长设为仅站长可见"
          : action === "approve" || action === "pin" || action === "unpin" || action === "feature" || action === "unfeature"
            ? label
            : prompt(`${label}原因：`);
    if (!reason) return;
    try {
      await api("POST", `/admin/novels/${id}/moderation`, { action, reason });
      setMsg({ kind: "ok", text: `已${label}` });
      await loadList();
      if (selectedId === id) await loadDetail(id);
    } catch (e) {
      setMsg({ kind: "error", text: errorText(e) });
    }
  }

  async function deleteNovel(n: NovelSummary) {
    if (!confirm(`确定彻底删除小说《${n.title}》及其全部章节、书评与封面？此操作不可撤销！`)) return;
    try {
      await api("DELETE", `/admin/novels/${n.id}`);
      setMsg({ kind: "ok", text: `已彻底删除《${n.title}》` });
      if (selectedId === n.id) {
        setSelectedId(null);
        setDetail(null);
        setSection("novels");
      }
      await loadList();
    } catch (e) {
      setMsg({ kind: "error", text: errorText(e) });
    }
  }

  async function uploadCover(id: string, file: File | undefined) {
    if (!file) return;
    setBusy(true);
    try {
      const bytes = await prepareNovelCoverBytes(file);
      const res = await fetch(`/api/v1/admin/novels/${id}/cover`, {
        method: "PUT",
        credentials: "same-origin",
        headers: { "Content-Type": "application/octet-stream", [CSRF_HEADER]: "1" },
        body: bytes as unknown as BodyInit,
      });
      const json = (await res.json().catch(() => null)) as { error?: { message?: string } } | null;
      if (!res.ok) throw new Error(json?.error?.message ?? "封面上传失败");
      setMsg({ kind: "ok", text: "封面已上传" });
      await loadDetail(id);
    } catch (e) {
      setMsg({ kind: "error", text: e instanceof Error ? e.message : errorText(e) });
    } finally {
      setBusy(false);
    }
  }

  async function saveChapter(submit: boolean) {
    if (!detail) return;
    setBusy(true);
    try {
      const payload: Record<string, unknown> = {
        title: chForm.title,
        body_text: chForm.body,
        author_note: chForm.note,
        submit,
      };
      if (chForm.no.trim()) payload.chapter_no = Number(chForm.no);
      if (chForm.id) await api("PATCH", `/admin/novels/${detail.novel.id}/chapters/${chForm.id}`, payload);
      else await api("POST", `/admin/novels/${detail.novel.id}/chapters`, payload);
      setChForm({ id: null, no: "", title: "", body: "", note: "" });
      setDetailTab("chapters");
      setMsg({ kind: "ok", text: submit ? "章节已发布" : "草稿已保存" });
      await loadDetail(detail.novel.id);
    } catch (e) {
      setMsg({ kind: "error", text: errorText(e) });
    } finally {
      setBusy(false);
    }
  }

  async function editChapter(ch: ChapterMeta) {
    if (!detail) return;
    try {
      const r = await api<{ id: string; chapter_no: number; title: string; body_text: string; author_note: string }>(
        "GET",
        `/admin/novels/${detail.novel.id}/chapters/${ch.id}`,
      );
      setChForm({ id: r.data.id, no: String(r.data.chapter_no), title: r.data.title, body: r.data.body_text, note: r.data.author_note });
      setDetailTab("write");
    } catch (e) {
      setMsg({ kind: "error", text: errorText(e) });
    }
  }

  async function moderateChapter(cid: string, action: string, label: string) {
    if (!detail) return;
    const reason = action === "approve" ? "审核通过" : prompt(`${label}原因：`);
    if (!reason) return;
    try {
      await api("POST", `/admin/novels/${detail.novel.id}/chapters/${cid}/moderation`, { action, reason });
      setMsg({ kind: "ok", text: `章节已${label}` });
      await loadDetail(detail.novel.id);
    } catch (e) {
      setMsg({ kind: "error", text: errorText(e) });
    }
  }

  async function moderateComment(cid: string, action: string, label: string) {
    const reason = action === "approve" || action === "pin" || action === "unpin" ? label : prompt(`${label}原因：`);
    if (!reason) return;
    try {
      await api("POST", `/admin/novel-comments/${cid}/moderation`, { action, reason });
      setMsg({ kind: "ok", text: `书评已${label}` });
      await loadComments();
    } catch (e) {
      setMsg({ kind: "error", text: errorText(e) });
    }
  }

  return (
    <div className="stack">
      <div className="row" style={{ justifyContent: "space-between" }}>
        <h1 style={{ margin: 0 }}>小说管理</h1>
        <div className="row" style={{ gap: 8 }}>
          <Link className="btn small ghost" to="/novels" target="_blank">打开前台小说区 ↗</Link>
          {canDraft && (
            <button className="btn small primary" onClick={() => { setSection("novels"); setShowCreate((v) => !v); }}>
              {showCreate ? "取消新建" : "+ 新建官方小说"}
            </button>
          )}
        </div>
      </div>

      <div className="row admin-tabs">
        <button className={`btn small ${section === "novels" ? "primary" : ""}`} onClick={() => setSection("novels")}>全部小说与审核</button>
        {selectedId && (
          <button className={`btn small ${section === "detail" ? "primary" : ""}`} onClick={() => setSection("detail")}>
            当前书籍：{detail?.novel.title ?? selectedId}
          </button>
        )}
        {canModerateComments && (
          <button className={`btn small ${section === "comments" ? "primary" : ""}`} onClick={() => setSection("comments")}>
            书评审核
          </button>
        )}
      </div>

      {msg && <div className={`alert ${msg.kind}`} role="status" onClick={() => setMsg(null)}>{msg.text}</div>}

      {showCreate && section === "novels" && canDraft && (
        <form className="card form" style={{ maxWidth: 640 }} onSubmit={(e) => void createOfficial(e)}>
          <h2 style={{ margin: 0 }}>新建官方小说</h2>
          <div className="field"><label>书名</label><input maxLength={60} value={newForm.title} onChange={(e) => setNewForm({ ...newForm, title: e.target.value })} required /></div>
          <div className="row">
            <div className="field" style={{ flex: 1 }}><label>署名</label><input maxLength={40} value={newForm.author_pen_name} onChange={(e) => setNewForm({ ...newForm, author_pen_name: e.target.value })} /></div>
            <div className="field" style={{ flex: 1 }}>
              <label>分类</label>
              <select value={newForm.category} onChange={(e) => setNewForm({ ...newForm, category: e.target.value as NovelCategoryKey })}>
                {NOVEL_CATEGORIES.map((c) => <option key={c.key} value={c.key}>{c.label}</option>)}
              </select>
            </div>
          </div>
          <div className="field"><label>简介</label><textarea rows={3} maxLength={2000} value={newForm.synopsis} onChange={(e) => setNewForm({ ...newForm, synopsis: e.target.value })} /></div>
          {isOwner && (
            <div className="field">
              <label>可见范围</label>
              <select value={newForm.visibility} onChange={(e) => setNewForm({ ...newForm, visibility: e.target.value as NovelVisibility })}>
                {Object.entries(NOVEL_VISIBILITY).map(([k, l]) => <option key={k} value={k}>{l}</option>)}
              </select>
            </div>
          )}
          <label className="checks"><label><input type="checkbox" checked={newForm.publishNow} onChange={(e) => setNewForm({ ...newForm, publishNow: e.target.checked })} />直接设为已发布（导入章节后立即可见）</label></label>
          <button className="btn primary" disabled={busy}>创建并进入章节管理</button>
        </form>
      )}

      {section === "novels" && (
        <div className="stack">
          <div className="row" style={{ justifyContent: "space-between", flexWrap: "wrap" }}>
            <div className="row" style={{ gap: 6 }}>
              {([
                ["all", "全部"],
                ["pending", "待审核"],
                ["published", "已发布"],
                ["draft", "草稿"],
                ["rejected", "未通过"],
                ["suspended", "已下架"],
              ] as const).map(([k, l]) => (
                <button key={k} className={`btn small ${statusFilter === k ? "" : "ghost"}`} onClick={() => setStatusFilter(k)}>{l}</button>
              ))}
            </div>
            <div className="row" style={{ gap: 6 }}>
              <select value={originFilter} onChange={(e) => setOriginFilter(e.target.value)} style={{ width: "auto", minHeight: 34 }}>
                <option value="all">全部来源</option>
                <option value="official">官方</option>
                <option value="fan">会员同人</option>
              </select>
              <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="搜书名/作者" style={{ width: 160, minHeight: 34 }} />
            </div>
          </div>

          {!list ? (
            <p className="muted">正在加载…</p>
          ) : list.length === 0 ? (
            <div className="empty">暂无符合条件的小说</div>
          ) : (
            <div className="stack">
              {list.map((n) => (
                <div className="card" key={n.id}>
                  <div className="row" style={{ justifyContent: "space-between", alignItems: "flex-start" }}>
                    <div style={{ minWidth: 0, flex: "1 1 260px" }}>
                      <div className="row" style={{ gap: 6, marginBottom: 4 }}>
                        <span className={`tag ${n.origin === "official" ? "accent" : ""}`}>{n.origin === "official" ? "官方" : "同人"}</span>
                        {n.is_adult && <span className="tag adult">18+ 限制级</span>}
                        <span className={`tag ${n.publication_status === "published" ? "accent" : n.publication_status === "pending" ? "warn" : ""}`}>
                          {NOVEL_PUB_STATUS[n.publication_status]}
                        </span>
                        {n.visibility === "owner_only" && <span className="tag warn">仅站长可见</span>}
                        {n.is_pinned && <span className="tag pin">置顶</span>}
                        {n.is_featured && <span className="tag featured">精选</span>}
                        {n.pending_chapter_count > 0 && <span className="tag warn">{n.pending_chapter_count} 章待审</span>}
                      </div>
                      <b style={{ fontSize: 17 }}>{n.title}</b>
                      <div className="muted" style={{ fontSize: 13 }}>
                        作者：{n.author.pen_name} · {n.chapter_count} 章 · {formatWordCount(n.total_words)} · {n.view_count} 阅读 · {n.shelf_count} 书架
                      </div>
                      {n.reject_reason && <small style={{ color: "var(--danger)" }}>退回原因：{n.reject_reason}</small>}
                    </div>
                    <div className="row" style={{ gap: 6 }}>
                      <button className="btn small primary" onClick={() => { setSelectedId(n.id); setDetailTab("chapters"); setSection("detail"); }}>
                        管理章节 / TXT / Word 导入
                      </button>
                      {isOwner && (
                        n.visibility === "owner_only" ? (
                          <button className="btn small primary" onClick={() => void moderateNovel(n.id, "set_public", "设为全站公开")}>
                            对外公开
                          </button>
                        ) : (
                          <button className="btn small ghost" onClick={() => void moderateNovel(n.id, "set_owner_only", "设为仅站长可见")}>
                            仅站长可见
                          </button>
                        )
                      )}
                      {(isOwner || canModerate || canDraft) && (
                        <button className={`btn small ${n.is_adult ? "" : "ghost"}`} title="限制级：读者打开本书前会先看到 18+ 提示" onClick={async () => {
                          if (!confirm(n.is_adult ? `取消《${n.title}》的限制级（18+）标记？` : `把《${n.title}》设为限制级（18+）？`)) return;
                          try { await api("PATCH", `/admin/novels/${n.id}`, { is_adult: !n.is_adult }); setMsg({ kind: "ok", text: n.is_adult ? "已取消限制级" : "已设为限制级（18+）" }); await loadList(); }
                          catch (e) { setMsg({ kind: "error", text: errorText(e) }); }
                        }}>{n.is_adult ? "取消 18+" : "设为 18+"}</button>
                      )}
                      {canModerate && (n.publication_status === "pending" || n.pending_chapter_count > 0) && (
                        <button className="btn small" onClick={() => void moderateNovel(n.id, "approve", "审核通过")}>一键通过</button>
                      )}
                      {canModerate && n.publication_status === "pending" && (
                        <button className="btn small" onClick={() => void moderateNovel(n.id, "reject", "退回")}>退回</button>
                      )}
                      {canModerate && n.publication_status === "published" && (
                        <>
                          <button className="btn small ghost" onClick={() => void moderateNovel(n.id, n.is_pinned ? "unpin" : "pin", n.is_pinned ? "取消置顶" : "置顶")}>{n.is_pinned ? "取消置顶" : "置顶"}</button>
                          <button className="btn small ghost" onClick={() => void moderateNovel(n.id, n.is_featured ? "unfeature" : "feature", n.is_featured ? "取消精选" : "设为精选")}>{n.is_featured ? "取消精选" : "精选"}</button>
                          <button className="btn small ghost" onClick={() => void moderateNovel(n.id, "suspend", "下架")}>下架</button>
                        </>
                      )}
                      {canModerate && (n.publication_status === "suspended" || n.publication_status === "rejected") && (
                        <button className="btn small" onClick={() => void moderateNovel(n.id, "restore", "恢复公开")}>恢复公开</button>
                      )}
                      {canDelete && (
                        <button className="btn small ghost danger" onClick={() => void deleteNovel(n)}>删除</button>
                      )}
                    </div>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {section === "detail" && detail && (
        <div className="stack">
          <section className="card row" style={{ justifyContent: "space-between" }}>
            <div className="row" style={{ gap: 14 }}>
              <div className="novel-cover-upload-preview"><NovelCover novel={detail.novel} /></div>
              <div className="stack" style={{ gap: 6 }}>
                <h2 style={{ margin: 0 }}>{detail.novel.title}</h2>
                <div className="row" style={{ gap: 6 }}>
                  <span className="tag">{detail.novel.origin === "official" ? "官方" : "同人"}</span>
                  {detail.novel.is_adult && <span className="tag adult">18+ 限制级</span>}
                  <span className="tag accent">{NOVEL_PUB_STATUS[detail.novel.publication_status]}</span>
                  {detail.novel.visibility === "owner_only" && <span className="tag warn">仅站长可见</span>}
                  <span className="tag">{detail.chapters.length} 章 · {formatWordCount(detail.novel.total_words)}</span>
                </div>
                <div className="row" style={{ gap: 8 }}>
                  {canDraft && (
                    <label className="btn small">
                      上传封面
                      <input type="file" accept="image/*" style={{ display: "none" }} onChange={(e) => { void uploadCover(detail.novel.id, e.target.files?.[0]); e.target.value = ""; }} />
                    </label>
                  )}
                  <Link className="btn small ghost" to={`/novels/${detail.novel.id}`} target="_blank">前台查看 ↗</Link>
                  {isOwner && (
                    detail.novel.visibility === "owner_only" ? (
                      <button className="btn small primary" onClick={() => void moderateNovel(detail.novel.id, "set_public", "设为全站公开")}>
                        对外公开
                      </button>
                    ) : (
                      <button className="btn small ghost" onClick={() => void moderateNovel(detail.novel.id, "set_owner_only", "设为仅站长可见")}>
                        仅站长可见
                      </button>
                    )
                  )}
                </div>
              </div>
            </div>
          </section>

          <div className="row admin-tabs">
            <button className={`btn small ${detailTab === "chapters" ? "primary" : ""}`} onClick={() => setDetailTab("chapters")}>章节列表</button>
            {canDraft && <button className={`btn small ${detailTab === "write" ? "primary" : ""}`} onClick={() => setDetailTab("write")}>{chForm.id ? "编辑章节" : "+ 写新章"}</button>}
            {canDraft && <button className={`btn small ${detailTab === "txt" ? "primary" : ""}`} onClick={() => setDetailTab("txt")}>TXT / Word 批量导入</button>}
            {canDraft && <button className={`btn small ${detailTab === "edit" ? "primary" : ""}`} onClick={() => setDetailTab("edit")}>修改信息</button>}
            {canDraft && <button className={`btn small ${detailTab === "release" ? "primary" : ""}`} onClick={() => setDetailTab("release")}>作者 · 发布 / 排程</button>}
          </div>

          {detailTab === "release" && canDraft && (
            <>
              <section className="card stack">
                <h2 style={{ margin: 0 }}>发布 / 排程</h2>
                <ReleasePanel type="novel" id={detail.novel.id} live={detail.novel.publication_status === "published" && detail.novel.visibility === "public"} onDone={() => void loadDetail(detail.novel.id)} />
                <small className="muted">发布时，还没发布的章节会一起发布。</small>
              </section>
              <section className="card stack">
                <h2 style={{ margin: 0 }}>作者</h2>
                <AuthorPicker value={novelAuthor} onChange={setNovelAuthor} selfLabel="（不改会员，只改笔名）" />
                <div className="field"><label>显示的笔名（选填；代会员发布时留空 = 显示会员昵称）</label><input maxLength={40} value={authorPen} onChange={(e) => setAuthorPen(e.target.value)} /></div>
                <div><button className="btn small" onClick={() => void (async () => {
                  try {
                    const body = novelAuthor.mode === "member" ? { member: novelAuthor.member.trim(), pen_name: authorPen.trim() } : { pen_name: (novelAuthor.mode === "name" ? novelAuthor.name : authorPen).trim() };
                    await api("PATCH", `/admin/novels/${detail.novel.id}/author`, body);
                    setMsg({ kind: "ok", text: "已修改作者" }); await loadDetail(detail.novel.id);
                  } catch (e) { setMsg({ kind: "error", text: errorText(e) }); }
                })()}>保存作者</button></div>
              </section>
            </>
          )}

          {detailTab === "chapters" && (
            <section className="card">
              {detail.chapters.length === 0 ? <p className="muted">暂无章节</p> : (
                <ul className="list">
                  {detail.chapters.map((c) => (
                    <li key={c.id} style={{ flexWrap: "wrap" }}>
                      <div>
                        <b>第 {c.chapter_no} 章 · {c.title}</b>
                        <div className="row" style={{ gap: 6, marginTop: 4 }}>
                          <span className={`tag ${c.status === "published" ? "accent" : "warn"}`}>{NOVEL_CHAPTER_STATUS[c.status as NovelChapterStatus] ?? c.status}</span>
                          <small className="muted">{formatWordCount(c.word_count)}</small>
                        </div>
                      </div>
                      <div className="row" style={{ gap: 6 }}>
                        <Link className="btn small ghost" to={`/novels/${detail.novel.id}/read/${c.chapter_no}`} target="_blank">阅读</Link>
                        {canDraft && <button className="btn small" onClick={() => void editChapter(c)}>编辑</button>}
                        {canModerate && c.status === "pending" && (
                          <>
                            <button className="btn small primary" onClick={() => void moderateChapter(c.id, "approve", "通过")}>通过</button>
                            <button className="btn small" onClick={() => void moderateChapter(c.id, "reject", "退回")}>退回</button>
                          </>
                        )}
                        {canModerate && c.status === "published" && (
                          <button className="btn small ghost" onClick={() => void moderateChapter(c.id, "hide", "隐藏")}>隐藏</button>
                        )}
                        {canModerate && (c.status === "hidden" || c.status === "rejected") && (
                          <button className="btn small" onClick={() => void moderateChapter(c.id, "restore", "恢复")}>恢复</button>
                        )}
                        {canDraft && (
                          <button
                            className="btn small ghost danger"
                            onClick={async () => {
                              if (!confirm("删除这一章？")) return;
                              await api("DELETE", `/admin/novels/${detail.novel.id}/chapters/${c.id}`);
                              await loadDetail(detail.novel.id);
                            }}
                          >
                            删除
                          </button>
                        )}
                      </div>
                    </li>
                  ))}
                </ul>
              )}
            </section>
          )}

          {detailTab === "write" && canDraft && (
            <section className="card stack">
              <div className="row" style={{ justifyContent: "space-between" }}>
                <h2 style={{ margin: 0 }}>{chForm.id ? "编辑章节" : "新增章节"}</h2>
                <small className="muted">字数：{formatWordCount(countWords(chForm.body))}</small>
              </div>
              <div className="row">
                <div className="field" style={{ width: 120 }}><label>章号</label><input type="number" min={1} placeholder="自动" value={chForm.no} onChange={(e) => setChForm({ ...chForm, no: e.target.value })} /></div>
                <div className="field" style={{ flex: 1 }}><label>标题</label><input maxLength={80} value={chForm.title} onChange={(e) => setChForm({ ...chForm, title: e.target.value })} /></div>
              </div>
              <div className="field"><label>正文</label><textarea rows={14} maxLength={80000} value={chForm.body} onChange={(e) => setChForm({ ...chForm, body: e.target.value })} /></div>
              <div className="field"><label>作者的话</label><textarea rows={2} maxLength={500} value={chForm.note} onChange={(e) => setChForm({ ...chForm, note: e.target.value })} /></div>
              <div className="row">
                <button className="btn primary" disabled={busy || !chForm.title.trim() || !chForm.body.trim()} onClick={() => void saveChapter(true)}>发布章节</button>
                <button className="btn" disabled={busy || !chForm.title.trim() || !chForm.body.trim()} onClick={() => void saveChapter(false)}>保存草稿</button>
                {chForm.id && <button className="btn ghost" onClick={() => { setChForm({ id: null, no: "", title: "", body: "", note: "" }); setDetailTab("chapters"); }}>取消</button>}
              </div>
            </section>
          )}

          {detailTab === "txt" && canDraft && (
            <section className="card stack">
              <h2 style={{ margin: 0 }}>TXT / Word 自动分章导入</h2>
              <NovelTxtImporter
                endpoint={`/admin/novels/${detail.novel.id}/chapters/batch`}
                submitLabel="导入后直接发布"
                onDone={() => {
                  setDetailTab("chapters");
                  void loadDetail(detail.novel.id);
                }}
              />
            </section>
          )}

          {detailTab === "edit" && canDraft && (
            <section className="card stack">
              <div className="field"><label>书名</label><input maxLength={60} value={editForm.title} onChange={(e) => setEditForm({ ...editForm, title: e.target.value })} /></div>
              <div className="row">
                <div className="field" style={{ flex: 1 }}><label>署名</label><input maxLength={40} value={editForm.author_pen_name} onChange={(e) => setEditForm({ ...editForm, author_pen_name: e.target.value })} /></div>
                <div className="field" style={{ flex: 1 }}>
                  <label>分类</label>
                  <select value={editForm.category} onChange={(e) => setEditForm({ ...editForm, category: e.target.value })}>
                    {NOVEL_CATEGORIES.map((c) => <option key={c.key} value={c.key}>{c.label}</option>)}
                  </select>
                </div>
                <div className="field" style={{ flex: 1 }}>
                  <label>状态</label>
                  <select value={editForm.update_status} onChange={(e) => setEditForm({ ...editForm, update_status: e.target.value as NovelUpdateStatus })}>
                    {Object.entries(NOVEL_UPDATE_STATUS).map(([k, l]) => <option key={k} value={k}>{l}</option>)}
                  </select>
                </div>
                {(isOwner || canModerate) && (
                  <div className="field" style={{ flex: 1 }}>
                    <label>类型</label>
                    <select value={editForm.origin} onChange={(e) => setEditForm({ ...editForm, origin: e.target.value as "official" | "fan" })}>
                      <option value="official">官方</option>
                      <option value="fan">同人</option>
                    </select>
                  </div>
                )}
                {isOwner && (
                  <div className="field" style={{ flex: 1 }}>
                    <label>可见范围</label>
                    <select value={editForm.visibility} onChange={(e) => setEditForm({ ...editForm, visibility: e.target.value as NovelVisibility })}>
                      {Object.entries(NOVEL_VISIBILITY).map(([k, l]) => <option key={k} value={k}>{l}</option>)}
                    </select>
                  </div>
                )}
              </div>
              {isOwner && (
                <div className="row">
                  <div className="field" style={{ flex: 2 }}><label>作者外部链接（点作者名跳转，仅 https，留空则不显示）</label><input maxLength={300} placeholder="https://" value={editForm.author_link_url} onChange={(e) => setEditForm({ ...editForm, author_link_url: e.target.value })} /></div>
                  <div className="field" style={{ flex: 1 }}><label>引导文字</label><input maxLength={60} placeholder="例：记得去作者主页关注哟～" value={editForm.author_link_note} onChange={(e) => setEditForm({ ...editForm, author_link_note: e.target.value })} /></div>
                </div>
              )}
              <div className="field"><label>简介</label><textarea rows={4} maxLength={2000} value={editForm.synopsis} onChange={(e) => setEditForm({ ...editForm, synopsis: e.target.value })} /></div>
              <div className="field"><label>标签（空格或逗号分隔，最多 10 个，不用加 #）</label><input value={editForm.tagsText} onChange={(e) => setEditForm({ ...editForm, tagsText: e.target.value })} /></div>
              <label className="row" style={{ gap: 8, cursor: "pointer" }}>
                <input type="checkbox" style={{ width: 18, height: 18 }} checked={editForm.is_adult} onChange={(e) => setEditForm({ ...editForm, is_adult: e.target.checked })} />
                <span><b>限制级（成人文学）</b><small className="muted"> · 勾选后读者打开本书会先看到 18+ 提示</small></span>
              </label>
              <button
                className="btn primary"
                style={{ alignSelf: "flex-start" }}
                onClick={async () => {
                  const { tagsText, origin, ...rest } = editForm;
                  const tags = tagsText.split(/[,，\s]+/).map((s) => s.trim().replace(/^#/, "")).filter(Boolean).slice(0, 10);
                  const common = { tags, is_adult: editForm.is_adult, ...(isOwner || canModerate ? { origin } : {}) };
                  const payload = isOwner
                    ? { ...rest, ...common }
                    : {
                        title: editForm.title,
                        author_pen_name: editForm.author_pen_name,
                        category: editForm.category,
                        update_status: editForm.update_status,
                        synopsis: editForm.synopsis,
                        ...common,
                      };
                  await api("PATCH", `/admin/novels/${detail.novel.id}`, payload);
                  setMsg({ kind: "ok", text: "书籍信息已更新" });
                  await loadDetail(detail.novel.id);
                }}
              >
                保存书籍信息
              </button>
            </section>
          )}
        </div>
      )}

      {section === "comments" && (
        <div className="stack">
          <div className="row">
            {(["pending", "published", "hidden", "rejected"] as const).map((s) => (
              <button key={s} className={`btn small ${cmStatus === s ? "" : "ghost"}`} onClick={() => setCmStatus(s)}>
                {{ pending: "待审核", published: "已公开", hidden: "已隐藏", rejected: "未通过" }[s]}
              </button>
            ))}
          </div>
          {!comments ? (
            <p className="muted">正在加载…</p>
          ) : comments.length === 0 ? (
            <div className="empty">暂无书评</div>
          ) : (
            <div className="stack">
              {comments.map((c) => (
                <div className="card" key={c.id}>
                  <div className="row" style={{ justifyContent: "space-between" }}>
                    <div>
                      <b>{c.display_name}</b> <small>@{c.login_name}</small>
                      {c.is_pinned ? <span className="tag accent">置顶</span> : null}
                      {c.chapter_no ? <span className="tag">第 {c.chapter_no} 章</span> : null}
                    </div>
                    <small><Link to={`/novels/${c.novel_id}`}>《{c.novel_title}》</Link> · {fmt(c.created_at)}</small>
                  </div>
                  <p style={{ margin: "8px 0", whiteSpace: "pre-wrap" }}>{c.body_text}</p>
                  <div className="row">
                    {c.status === "pending" && (
                      <>
                        <button className="btn small primary" onClick={() => void moderateComment(c.id, "approve", "通过")}>通过</button>
                        <button className="btn small" onClick={() => void moderateComment(c.id, "reject", "拒绝")}>拒绝</button>
                      </>
                    )}
                    {c.status === "published" && (
                      <>
                        <button className="btn small" onClick={() => void moderateComment(c.id, "hide", "隐藏")}>隐藏</button>
                        <button className="btn small ghost" onClick={() => void moderateComment(c.id, c.is_pinned ? "unpin" : "pin", c.is_pinned ? "取消置顶" : "置顶")}>
                          {c.is_pinned ? "取消置顶" : "置顶"}
                        </button>
                      </>
                    )}
                    {(c.status === "hidden" || c.status === "rejected") && (
                      <button className="btn small" onClick={() => void moderateComment(c.id, "restore", "恢复公开")}>恢复公开</button>
                    )}
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
