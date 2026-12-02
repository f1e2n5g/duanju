import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import { Link, useNavigate, useParams, useSearchParams } from "react-router";
import { api, ApiError, errorText } from "../api";
import { useSession } from "../session";
import { LoginSheet } from "../components/ReportSheet";
import { AiContinueSheet } from "../components/AiContinue";
import {
  READER_THEMES,
  formatWordCount,
  isDarkReaderTheme,
  type ReaderAlignKey,
  type ReaderFontKey,
  type ReaderWidthKey,
} from "../../shared/novels";
import { saveLocalReadProgress, useReaderPrefs } from "../novelPrefs";
import { NovelComments, type ChapterMeta, type NovelSummary } from "./novels";
import { ListenPlayer, type ListenSeg } from "../components/ListenPlayer";

import { ParagraphTools } from "../components/ParagraphTools";
import { AdultNotice } from "../components/AdultNotice";

interface ChapterDetail {
  id: string;
  chapter_no: number;
  title: string;
  body_text: string;
  author_note: string;
  word_count: number;
  status: string;
  published_at: string | null;
}

interface ChapterRes {
  novel: NovelSummary;
  chapter: ChapterDetail;
  prev_chapter_no: number | null;
  next_chapter_no: number | null;
  total_chapters: number;
}

const FONT_OPTIONS: Array<{ key: ReaderFontKey; label: string }> = [
  { key: "sans", label: "黑体" },
  { key: "serif", label: "宋体" },
  { key: "kai", label: "楷体" },
  { key: "round", label: "圆体" },
];

const LINE_HEIGHT_OPTIONS = [
  { val: 1.55, label: "紧凑" },
  { val: 1.85, label: "适中" },
  { val: 2.1, label: "宽松" },
  { val: 2.35, label: "超宽" },
];

const PARA_GAP_OPTIONS = [
  { val: 0.55, label: "紧凑" },
  { val: 0.9, label: "标准" },
  { val: 1.35, label: "疏朗" },
];

export function NovelReaderPage() {
  const { id, chapterNo } = useParams();
  const [searchParams] = useSearchParams();
  const nav = useNavigate();
  const { me, loading, site } = useSession();
  const { prefs, updatePrefs, toggleDayNight } = useReaderPrefs(!!me);

  const [data, setData] = useState<ChapterRes | null>(null);
  const [toc, setToc] = useState<ChapterMeta[]>([]);
  const [err, setErr] = useState<string | null>(null);
  const [toast, setToast] = useState<string | null>(null);
  const [hudOpen, setHudOpen] = useState(false);
  const [panel, setPanel] = useState<"none" | "toc" | "settings" | "comments" | "ai">(() => (searchParams.get("ai") ? "ai" : "none"));
  const [tocDesc, setTocDesc] = useState(false);
  const [autoScroll, setAutoScroll] = useState(false);
  const [paragraphComment, setParagraphComment] = useState<{ chapterId: string; index: number; quote: string } | null>(null);
  const [loginAsk, setLoginAsk] = useState<string | null>(null);
  const [clockText, setClockText] = useState(() =>
    new Date().toLocaleTimeString("zh-CN", { timeZone: "Asia/Shanghai", hour: "2-digit", minute: "2-digit", hour12: false }),
  );

  // 滚动比例 & 翻页态
  const [scrollRatio, setScrollRatio] = useState(0);
  const [pageIdx, setPageIdx] = useState(0);
  const [pageTotal, setPageTotal] = useState(1);
  const [colWidth, setColWidth] = useState(640);
  const [dragDx, setDragDx] = useState(0);
  const pagerViewportRef = useRef<HTMLDivElement>(null);
  const pagerTrackRef = useRef<HTMLDivElement>(null);
  const swipeRef = useRef<{ x: number; y: number; active: boolean } | null>(null);
  const lastSavedRatioRef = useRef(-1);
  const saveTimerRef = useRef<number | null>(null);
  const appliedEndRef = useRef(false);

  // 听书文字同步：当前朗读的句子；用户手动滚动后 6 秒内不抢滚动
  const [listenSeg, setListenSeg] = useState<ListenSeg | null>(null);
  const listenFollowRef = useRef(false);
  const userMovedAtRef = useRef(0);
  const onListenSeg = useCallback((seg: ListenSeg | null, follow: boolean) => {
    listenFollowRef.current = follow;
    setListenSeg(seg);
  }, []);
  useEffect(() => {
    const mark = () => { userMovedAtRef.current = Date.now(); };
    window.addEventListener("wheel", mark, { passive: true });
    window.addEventListener("touchmove", mark, { passive: true });
    window.addEventListener("keydown", mark);
    return () => { window.removeEventListener("wheel", mark); window.removeEventListener("touchmove", mark); window.removeEventListener("keydown", mark); };
  }, []);

  const chNoNum = Math.max(1, Number(chapterNo) || 1);
  const startAtEnd = searchParams.get("end") === "1";

  useEffect(() => {
    const t = setInterval(() => {
      setClockText(new Date().toLocaleTimeString("zh-CN", { timeZone: "Asia/Shanghai", hour: "2-digit", minute: "2-digit", hour12: false }));
    }, 30_000);
    return () => clearInterval(t);
  }, []);

  // 加载章节正文与目录
  useEffect(() => {
    if (loading || !id) return;
    appliedEndRef.current = false;
    setData(null);
    setAutoScroll(false);
    setPageIdx(0);
    setScrollRatio(0);
    lastSavedRatioRef.current = -1;
    api<ChapterRes>("GET", `/novels/${id}/chapters/${chNoNum}`)
      .then((r) => {
        setData(r.data);
        setErr(null);
        window.scrollTo(0, 0);
      })
      .catch((e) => setErr(e instanceof ApiError && e.code === "AUTH_REQUIRED" ? "login" : errorText(e)));
  }, [id, chNoNum, loading, me]);

  useEffect(() => {
    if (loading || !id) return;
    api<{ chapters: ChapterMeta[] }>("GET", `/novels/${id}`)
      .then((r) => setToc(r.data.chapters))
      .catch(() => undefined);
  }, [id, loading, me]);

  const showToast = useCallback((t: string) => {
    setToast(t);
    window.setTimeout(() => setToast((cur) => (cur === t ? null : cur)), 2000);
  }, []);

  // 同步阅读进度到本机 + 服务端
  const persistProgress = useCallback(
    (ratio: number, immediate = false) => {
      if (!data) return;
      const clamped = Math.max(0, Math.min(1, Number(ratio.toFixed(3))));
      saveLocalReadProgress({
        novel_id: data.novel.id,
        novel_title: data.novel.title,
        chapter_no: data.chapter.chapter_no,
        chapter_title: data.chapter.title,
        scroll_ratio: clamped,
        updated_at: Date.now(),
      });
      if (!me) return;
      const send = () => {
        if (Math.abs(clamped - lastSavedRatioRef.current) < 0.02 && !immediate) return;
        lastSavedRatioRef.current = clamped;
        void api<{ read_reward?: number }>("PUT", `/me/novels/${data.novel.id}/progress`, {
          chapter_no: data.chapter.chapter_no,
          scroll_ratio: clamped,
        })
          .then((r) => { if (r.data.read_reward) showToast(`今日阅读任务完成 +${r.data.read_reward} 积分`); })
          .catch(() => undefined);
      };
      if (immediate) {
        if (saveTimerRef.current) window.clearTimeout(saveTimerRef.current);
        send();
      } else {
        if (saveTimerRef.current) window.clearTimeout(saveTimerRef.current);
        saveTimerRef.current = window.setTimeout(send, 1800);
      }
    },
    [data, me],
  );

  // 打开章节立即记录一次进度
  useEffect(() => {
    if (data) persistProgress(startAtEnd ? 1 : 0, true);
  }, [data, startAtEnd, persistProgress]);

  useEffect(() => {
    const onHide = () => {
      if (document.visibilityState === "hidden") persistProgress(scrollRatio, true);
    };
    document.addEventListener("visibilitychange", onHide);
    return () => document.removeEventListener("visibilitychange", onHide);
  }, [persistProgress, scrollRatio]);

  // 滚动模式进度监测
  useEffect(() => {
    if (!data || prefs.readMode !== "scroll") return;
    const onScroll = () => {
      const doc = document.documentElement;
      const max = Math.max(1, doc.scrollHeight - window.innerHeight);
      const r = Math.max(0, Math.min(1, window.scrollY / max));
      setScrollRatio(r);
      persistProgress(r, false);
    };
    window.addEventListener("scroll", onScroll, { passive: true });
    return () => window.removeEventListener("scroll", onScroll);
  }, [data, prefs.readMode, persistProgress]);

  // 自动滚动模式
  useEffect(() => {
    if (!autoScroll || prefs.readMode !== "scroll" || panel !== "none") return;
    let raf = 0;
    const speedPx = [0, 0.35, 0.65, 1.0, 1.45, 2.0][prefs.autoScrollSpeed] ?? 0.65;
    const step = () => {
      window.scrollBy(0, speedPx);
      const doc = document.documentElement;
      if (window.scrollY + window.innerHeight >= doc.scrollHeight - 4) {
        setAutoScroll(false);
        return;
      }
      raf = requestAnimationFrame(step);
    };
    raf = requestAnimationFrame(step);
    return () => cancelAnimationFrame(raf);
  }, [autoScroll, prefs.readMode, prefs.autoScrollSpeed, panel]);

  // 左右翻页模式：计算精确列宽与总页数
  const measurePages = useCallback(() => {
    const vp = pagerViewportRef.current;
    const track = pagerTrackRef.current;
    if (!vp || !track) return;
    const cs = getComputedStyle(vp);
    const padL = parseFloat(cs.paddingLeft) || 0;
    const padR = parseFloat(cs.paddingRight) || 0;
    const innerW = Math.max(240, vp.clientWidth - padL - padR);
    setColWidth(innerW);
    requestAnimationFrame(() => {
      if (!pagerTrackRef.current) return;
      const sw = pagerTrackRef.current.scrollWidth;
      const step = innerW + 48;
      const total = Math.max(1, Math.round((sw + 48) / step));
      setPageTotal(total);
      setPageIdx((cur) => {
        if (startAtEnd && !appliedEndRef.current) {
          appliedEndRef.current = true;
          return total - 1;
        }
        return Math.min(cur, total - 1);
      });
    });
  }, [startAtEnd]);

  useLayoutEffect(() => {
    if (!data || prefs.readMode !== "page") return;
    measurePages();
    const vp = pagerViewportRef.current;
    if (!vp || typeof ResizeObserver === "undefined") {
      window.addEventListener("resize", measurePages);
      return () => window.removeEventListener("resize", measurePages);
    }
    const ro = new ResizeObserver(measurePages);
    ro.observe(vp);
    return () => ro.disconnect();
  }, [data, prefs.readMode, prefs.fontSize, prefs.lineHeight, prefs.paraGap, prefs.fontFamily, prefs.pageWidth, prefs.indent, prefs.textAlign, measurePages]);

  // 文字跟读：滚动模式把当前句保持在屏幕上方 1/3；翻页模式翻到当前句所在页
  useEffect(() => {
    if (!listenSeg || !listenFollowRef.current) return;
    const el = (document.querySelector(".tts-sent") as HTMLElement | null) ?? (document.querySelector(`[data-para="${listenSeg.p}"]`) as HTMLElement | null);
    if (!el) return;
    if (prefs.readMode === "scroll") {
      if (Date.now() - userMovedAtRef.current < 6000 || panel !== "none") return;
      const r = el.getBoundingClientRect();
      const h = window.innerHeight;
      if (r.top < h * 0.18 || r.bottom > h * 0.72) window.scrollTo({ top: window.scrollY + r.top - h * 0.32, behavior: "smooth" });
    } else {
      const page = Math.max(0, Math.floor((el.offsetLeft + 2) / (colWidth + 48)));
      if (page !== pageIdx && page < pageTotal) setPageIdx(page);
    }
  }, [listenSeg, prefs.readMode, colWidth, pageIdx, pageTotal, panel]);

  const visibleParagraph = useCallback((): number | null => {
    const els = [...document.querySelectorAll<HTMLElement>("[data-para]")];
    if (prefs.readMode === "scroll") {
      const hit = els.find((e) => e.getBoundingClientRect().bottom > window.innerHeight * 0.15);
      return hit ? Number(hit.dataset.para) : null;
    }
    const vp = pagerViewportRef.current?.getBoundingClientRect();
    if (!vp) return null;
    const hit = els.find((e) => { const r = e.getBoundingClientRect(); return r.right > vp.left + 4 && r.left < vp.right; });
    return hit ? Number(hit.dataset.para) : null;
  }, [prefs.readMode]);

  const renderPara = (p: string, idx: number) =>
    listenSeg && listenSeg.p === idx ? (
      <p key={idx} data-para={idx} className="tts-on">
        {p.slice(0, listenSeg.s)}<mark className="tts-sent">{p.slice(listenSeg.s, listenSeg.e)}</mark>{p.slice(listenSeg.e)}
      </p>
    ) : (
      <p key={idx} data-para={idx}>{p}</p>
    );

  const goChapter = useCallback(
    (no: number, atEnd = false) => {
      if (!data) return;
      setPanel("none");
      setHudOpen(false);
      nav(`/novels/${data.novel.id}/read/${no}${atEnd ? "?end=1" : ""}`);
    },
    [data, nav],
  );

  const flipPage = useCallback(
    (dir: -1 | 1) => {
      if (!data) return;
      if (dir === 1) {
        if (pageIdx < pageTotal - 1) {
          const nextIdx = pageIdx + 1;
          setPageIdx(nextIdx);
          const r = pageTotal > 1 ? nextIdx / (pageTotal - 1) : 1;
          setScrollRatio(r);
          persistProgress(r, false);
        } else if (data.next_chapter_no) {
          goChapter(data.next_chapter_no);
        } else {
          showToast("已经是最后一章了");
          setHudOpen(true);
        }
      } else {
        if (pageIdx > 0) {
          const prevIdx = pageIdx - 1;
          setPageIdx(prevIdx);
          const r = pageTotal > 1 ? prevIdx / (pageTotal - 1) : 0;
          setScrollRatio(r);
          persistProgress(r, false);
        } else if (data.prev_chapter_no) {
          goChapter(data.prev_chapter_no, true);
        } else {
          showToast("已经是第一章了");
        }
      }
    },
    [data, pageIdx, pageTotal, goChapter, persistProgress, showToast],
  );

  // 桌面快捷键：左右翻页、上下滚动、Esc 收起面板
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const tag = (e.target as HTMLElement | null)?.tagName;
      if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return;
      if (e.key === "Escape") {
        if (panel !== "none") setPanel("none");
        else if (hudOpen) setHudOpen(false);
        return;
      }
      if (prefs.readMode === "page") {
        if (e.key === "ArrowRight" || e.key === "PageDown" || e.key === " ") {
          e.preventDefault();
          flipPage(1);
        } else if (e.key === "ArrowLeft" || e.key === "PageUp") {
          e.preventDefault();
          flipPage(-1);
        }
      } else {
        if (e.key === "ArrowRight" && data?.next_chapter_no) goChapter(data.next_chapter_no);
        if (e.key === "ArrowLeft" && data?.prev_chapter_no) goChapter(data.prev_chapter_no);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [panel, hudOpen, prefs.readMode, flipPage, data, goChapter]);

  const paragraphs = useMemo(() => {
    if (!data) return [];
    return data.chapter.body_text
      .split(/\n+/)
      .map((s) => s.trim())
      .filter(Boolean);
  }, [data]);

  const readerVars = useMemo(
    () =>
      ({
        "--rd-font-size": `${prefs.fontSize}px`,
        "--rd-line-height": String(prefs.lineHeight),
        "--rd-para-gap": `${prefs.paraGap}em`,
        "--rd-indent": prefs.indent ? "2em" : "0",
        "--rd-align": prefs.textAlign,
      }) as CSSProperties,
    [prefs],
  );

  async function toggleShelf() {
    if (!data) return;
    if (!me) return setLoginAsk("登录后可将小说加入书架");
    try {
      const r = await api<{ in_shelf: boolean; shelf_count: number }>(
        data.novel.in_shelf ? "DELETE" : "PUT",
        `/novels/${data.novel.id}/shelf`,
      );
      setData({ ...data, novel: { ...data.novel, in_shelf: r.data.in_shelf, shelf_count: r.data.shelf_count } });
      showToast(r.data.in_shelf ? "已加入书架" : "已从书架移除");
    } catch (e) {
      showToast(errorText(e));
    }
  }

  async function toggleLike() {
    if (!data) return;
    if (!me) return setLoginAsk("登录后可点赞支持");
    try {
      const r = await api<{ liked: boolean; like_count: number }>(
        data.novel.liked ? "DELETE" : "PUT",
        `/novels/${data.novel.id}/like`,
      );
      setData({ ...data, novel: { ...data.novel, liked: r.data.liked, like_count: r.data.like_count } });
    } catch (e) {
      showToast(errorText(e));
    }
  }

  function handleReadingAreaClick(e: React.MouseEvent<HTMLDivElement>) {
    if (window.getSelection()?.toString()) return;
    if ((e.target as HTMLElement).closest("a, button, input, label, select, textarea")) return;
    if (autoScroll) {
      setAutoScroll(false);
      showToast("已暂停自动阅读");
      return;
    }
    if (prefs.readMode === "page") {
      const x = e.clientX / Math.max(1, window.innerWidth);
      if (hudOpen) {
        setHudOpen(false);
        return;
      }
      if (x < 0.28) flipPage(-1);
      else if (x > 0.72) flipPage(1);
      else setHudOpen(true);
    } else {
      setHudOpen((o) => !o);
    }
  }

  function toggleFullscreen() {
    if (!document.fullscreenElement) {
      void document.documentElement.requestFullscreen?.().catch(() => undefined);
    } else {
      void document.exitFullscreen?.().catch(() => undefined);
    }
  }

  const darkActive = isDarkReaderTheme(prefs.theme);

  if (loading) {
    return (
      <div className="reader-root" data-reader-theme={prefs.theme} style={{ display: "grid", placeItems: "center" }}>
        <p style={{ color: "var(--rd-muted)" }}>正在打开章节…</p>
      </div>
    );
  }
  if (err === "login") {
    return (
      <div className="reader-root" data-reader-theme={prefs.theme} style={{ display: "grid", placeItems: "center", padding: 24 }}>
        <div className="card stack" style={{ maxWidth: 380, textAlign: "center" }}>
          <h2>登录后阅读</h2>
          <p className="muted">当前为邀请制预览，请先登录。</p>
          <Link className="btn primary" to="/login" state={{ from: `/novels/${id}/read/${chNoNum}` }}>登录</Link>
        </div>
      </div>
    );
  }
  if (err) {
    return (
      <div className="reader-root" data-reader-theme={prefs.theme} style={{ display: "grid", placeItems: "center", padding: 24 }}>
        <div className="card stack" style={{ maxWidth: 400, textAlign: "center" }}>
          <h2>{err}</h2>
          <Link className="btn" to={id ? `/novels/${id}` : "/novels"}>返回书籍目录</Link>
        </div>
      </div>
    );
  }
  if (!data) {
    return (
      <div className="reader-root" data-reader-theme={prefs.theme} style={{ display: "grid", placeItems: "center" }}>
        <p style={{ color: "var(--rd-muted)" }}>正在加载章节内容…</p>
      </div>
    );
  }

  const { novel, chapter } = data;
  const aiOn = site?.features.ai_continue === "available" && novel.ai_continue_enabled !== false && novel.publication_status === "published" && novel.visibility !== "owner_only" && chapter.status === "published";
  const tocItems = tocDesc ? [...toc].reverse() : toc;
  const percentText =
    prefs.readMode === "page"
      ? `${pageIdx + 1}/${pageTotal} 页`
      : `${Math.round(scrollRatio * 100)}%`;

  return (
    <>
    <AdultNotice key={data.novel.id} novelId={data.novel.id} isAdult={!!data.novel.is_adult} onLeave={() => nav("/novels")} />
    <div
      className="reader-root"
      data-reader-theme={prefs.theme}
      data-reader-font={prefs.fontFamily}
      data-reader-width={prefs.pageWidth}
      style={readerVars}
    >
      {/* 护眼暖色温滤镜 & 亮度调光层 */}
      {prefs.warmth > 0 && <div className="reader-warmth" style={{ opacity: prefs.warmth / 100 }} aria-hidden="true" />}
      {prefs.brightness < 100 && (
        <div className="reader-dimmer" style={{ opacity: ((100 - prefs.brightness) / 100) * 0.72 }} aria-hidden="true" />
      )}

      {/* 常驻极简阅读状态栏 */}
      <div className="reader-mini-top" aria-hidden="true">
        <span className="ellipsis">《{novel.title}》 · 第 {chapter.chapter_no} 章 {chapter.title}</span>
        <span style={{ flex: "none", marginLeft: 12 }}>轻点屏幕调出菜单</span>
      </div>
      <div className="reader-mini-bottom" aria-hidden="true">
        <span>{formatWordCount(chapter.word_count)} · {percentText}</span>
        <span>{clockText}</span>
      </div>
      <ParagraphTools key={chapter.id} chapterId={chapter.id} onComment={(index, quote) => setParagraphComment({ chapterId: chapter.id, index, quote })} />
      {paragraphComment?.chapterId === chapter.id && (
        <NovelComments key={chapter.id + ":" + paragraphComment.index} novelId={novel.id} chapterNo={chapter.chapter_no}
          paragraph={paragraphComment} onNeedLogin={setLoginAsk} onClose={() => setParagraphComment(null)} />
      )}
      <ListenPlayer
        novelId={novel.id}
        novelTitle={novel.title}
        chapterNo={chapter.chapter_no}
        chapterTitle={chapter.title}
        prevChapterNo={data.prev_chapter_no}
        nextChapterNo={data.next_chapter_no}
        onGoChapter={(no) => goChapter(no)}
        onSeg={onListenSeg}
        getVisibleParagraph={visibleParagraph}
        coverUrl={novel.cover_url}
      />

      {/* 正文阅读区：上下滚动 vs 左右翻页 */}
      {prefs.readMode === "scroll" ? (
        <article className="reader-scroll-stage" onClick={handleReadingAreaClick}>
          <header className="reader-ch-heading">
            <small>《{novel.title}》 · 第 {chapter.chapter_no} 章</small>
            <h1>{chapter.title}</h1>
          </header>
          <div className="reader-prose">
            {paragraphs.map(renderPara)}
          </div>
          {chapter.author_note && (
            <aside className="reader-author-note">
              <b>作者的话</b>
              <div style={{ whiteSpace: "pre-wrap" }}>{chapter.author_note}</div>
            </aside>
          )}
          <footer className="reader-end-card">
            <div className="row" style={{ justifyContent: "space-between" }}>
              <button className={`reader-btn ${novel.liked ? "primary" : ""}`} onClick={() => void toggleLike()}>
                ♥ 点赞支持 ({novel.like_count})
              </button>
              <button className="reader-btn" onClick={() => setPanel("comments")}>
                💬 本章书评
              </button>
            </div>
            {aiOn && (
              <button className="reader-btn ai-cont-entry" onClick={() => setPanel("ai")}>
                ✨ 意犹未尽？让 AI 接着这一章往下写{data.next_chapter_no ? "" : "（追更神器）"}
              </button>
            )}
            <div className="reader-end-nav">
              <button
                className="reader-btn"
                disabled={!data.prev_chapter_no}
                onClick={() => data.prev_chapter_no && goChapter(data.prev_chapter_no)}
              >
                ‹ 上一章
              </button>
              {data.next_chapter_no ? (
                <button className="reader-btn primary" onClick={() => goChapter(data.next_chapter_no!)}>
                  下一章 ›
                </button>
              ) : (
                <Link className="reader-btn primary" to={`/novels/${novel.id}`}>
                  已读完 · 回目录
                </Link>
              )}
            </div>
          </footer>
        </article>
      ) : (
        <div
          className="reader-pager-stage"
          onClick={handleReadingAreaClick}
          onTouchStart={(e) => {
            if (e.touches.length !== 1) return;
            swipeRef.current = { x: e.touches[0]!.clientX, y: e.touches[0]!.clientY, active: true };
          }}
          onTouchMove={(e) => {
            const s = swipeRef.current;
            if (!s || !s.active || e.touches.length !== 1) return;
            const dx = e.touches[0]!.clientX - s.x;
            const dy = e.touches[0]!.clientY - s.y;
            if (Math.abs(dx) > Math.abs(dy)) setDragDx(dx);
          }}
          onTouchEnd={() => {
            const s = swipeRef.current;
            swipeRef.current = null;
            if (!s) return;
            if (dragDx < -48) flipPage(1);
            else if (dragDx > 48) flipPage(-1);
            setDragDx(0);
          }}
        >
          <div className="reader-pager-viewport" ref={pagerViewportRef}>
            <div
              ref={pagerTrackRef}
              className={`reader-pager-track reader-prose ${dragDx ? "dragging" : ""}`}
              style={{
                columnWidth: `${colWidth}px`,
                transform: `translate3d(${-(pageIdx * (colWidth + 48)) + dragDx}px, 0, 0)`,
              }}
            >
              <header className="reader-pager-head">
                <small>第 {chapter.chapter_no} 章</small>
                <h1>{chapter.title}</h1>
              </header>
              {paragraphs.map(renderPara)}
              {chapter.author_note && (
                <aside className="reader-author-note">
                  <b>作者的话</b>
                  <div style={{ whiteSpace: "pre-wrap" }}>{chapter.author_note}</div>
                </aside>
              )}
            </div>
          </div>
        </div>
      )}

      {/* 自动滚动状态胶囊 */}
      {autoScroll && prefs.readMode === "scroll" && (
        <button className="reader-autoscroll-pill" onClick={() => setAutoScroll(false)}>
          ▶ 自动阅读（{prefs.autoScrollSpeed}x） · 点击暂停
        </button>
      )}

      {/* Toast 提示 */}
      {toast && (
        <div className="toast" style={{ position: "fixed", zIndex: 50, top: "45%" }}>
          {toast}
        </div>
      )}

      {/* 顶部浮动工具栏 */}
      <header className={`reader-hud-top ${hudOpen ? "open" : ""}`} aria-hidden={!hudOpen}>
        <Link to={`/novels/${novel.id}`} className="reader-btn" style={{ minHeight: 38, padding: "0 12px" }}>
          ‹ 返回
        </Link>
        <div className="reader-hud-title">
          <b>{novel.title}</b>
          <small>第 {chapter.chapter_no} 章 · {chapter.title}</small>
        </div>
        {novel.publication_status === "published" && (
          <button
            className={`reader-btn ${novel.in_shelf ? "primary" : ""}`}
            style={{ minHeight: 38, padding: "0 12px" }}
            onClick={() => void toggleShelf()}
          >
            {novel.in_shelf ? "已在书架" : "+ 书架"}
          </button>
        )}
        <button className="reader-btn" style={{ minHeight: 38, padding: "0 10px" }} onClick={toggleFullscreen} title="全屏切换">
          ⛶
        </button>
      </header>

      {/* 底部浮动工具栏（番茄 / 红果同款 4 大入口） */}
      <footer className={`reader-hud-bottom ${hudOpen ? "open" : ""}`} aria-hidden={!hudOpen}>
        <div className="reader-hud-inner">
          <div className="reader-ch-slider-row">
            <button
              className="reader-btn"
              style={{ minHeight: 36, padding: "0 10px" }}
              disabled={!data.prev_chapter_no}
              onClick={() => data.prev_chapter_no && goChapter(data.prev_chapter_no)}
            >
              上一章
            </button>
            <input
              type="range"
              aria-label="章节进度"
              min={1}
              max={Math.max(1, data.total_chapters)}
              value={Math.min(Math.max(1, data.total_chapters), chapter.chapter_no)}
              onChange={(e) => {
                const target = Number(e.target.value);
                if (target !== chapter.chapter_no) goChapter(target);
              }}
            />
            <button
              className="reader-btn"
              style={{ minHeight: 36, padding: "0 10px" }}
              disabled={!data.next_chapter_no}
              onClick={() => data.next_chapter_no && goChapter(data.next_chapter_no)}
            >
              下一章
            </button>
          </div>

          <div className="reader-hud-actions">
            <button className={`reader-hud-btn ${panel === "toc" ? "active" : ""}`} onClick={() => setPanel("toc")}>
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><path d="M4 6h16M4 12h16M4 18h10" /></svg>
              <span>目录</span>
            </button>
            <button className="reader-hud-btn" onClick={toggleDayNight}>
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                {darkActive ? (
                  <circle cx="12" cy="12" r="4" />
                ) : (
                  <path d="M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8z" />
                )}
              </svg>
              <span>{darkActive ? "日间" : "夜间"}</span>
            </button>
            <button className={`reader-hud-btn ${panel === "settings" ? "active" : ""}`} onClick={() => setPanel("settings")}>
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                <path d="M4 7h10M18 7h2M4 17h4M12 17h8" /><circle cx="16" cy="7" r="2" /><circle cx="10" cy="17" r="2" />
              </svg>
              <span>设置</span>
            </button>
            <button className={`reader-hud-btn ${panel === "comments" ? "active" : ""}`} onClick={() => setPanel("comments")}>
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                <path d="M21 11.5a8.38 8.38 0 0 1-.9 3.8 8.5 8.5 0 0 1-7.6 4.7 8.38 8.38 0 0 1-3.8-.9L3 21l1.9-5.7a8.38 8.38 0 0 1-.9-3.8 8.5 8.5 0 0 1 4.7-7.6 8.38 8.38 0 0 1 3.8-.9h.5a8.48 8.48 0 0 1 8 8v.5z" />
              </svg>
              <span>书评</span>
            </button>
            {aiOn && (
              <button className={`reader-hud-btn ${panel === "ai" ? "active" : ""}`} onClick={() => setPanel("ai")}>
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><path d="M12 3l1.8 4.7L18.5 9.5l-4.7 1.8L12 16l-1.8-4.7L5.5 9.5l4.7-1.8z" /><path d="M19 15l.9 2.1L22 18l-2.1.9L19 21l-.9-2.1L16 18l2.1-.9z" /></svg>
                <span>续写</span>
              </button>
            )}
          </div>
        </div>
      </footer>

      {/* 目录抽屉 */}
      {panel === "toc" && (
        <div className="reader-drawer-backdrop side" onClick={() => setPanel("none")}>
          <div className="reader-drawer side-toc" role="dialog" aria-label="章节目录" onClick={(e) => e.stopPropagation()}>
            <div className="row" style={{ justifyContent: "space-between" }}>
              <div>
                <b style={{ fontSize: 16 }}>{novel.title}</b>
                <div style={{ fontSize: 12, color: "var(--rd-muted)" }}>共 {toc.length} 章</div>
              </div>
              <div className="row" style={{ gap: 6 }}>
                <button className="reader-btn" style={{ minHeight: 34, padding: "0 10px" }} onClick={() => setTocDesc(!tocDesc)}>
                  {tocDesc ? "正序" : "倒序"}
                </button>
                <button className="reader-btn" style={{ minHeight: 34, padding: "0 10px" }} onClick={() => setPanel("none")}>
                  ✕
                </button>
              </div>
            </div>
            <div className="reader-toc-list">
              {tocItems.map((c) => (
                <Link
                  key={c.id}
                  to={`/novels/${novel.id}/read/${c.chapter_no}`}
                  className={`reader-toc-item ${c.chapter_no === chapter.chapter_no ? "on" : ""}`}
                  onClick={() => setPanel("none")}
                >
                  <span className="ellipsis">第 {c.chapter_no} 章 · {c.title}</span>
                  <small style={{ color: "var(--rd-muted)", fontSize: 12 }}>{formatWordCount(c.word_count)}</small>
                </Link>
              ))}
            </div>
          </div>
        </div>
      )}

      {/* 阅读器设置面板（色调、护眼微调、字体字号行距、翻页与自动滚动） */}
      {panel === "settings" && (
        <div className="reader-drawer-backdrop settings-pop" onClick={() => setPanel("none")}>
          <div className="reader-drawer settings-card" role="dialog" aria-label="阅读设置" onClick={(e) => e.stopPropagation()}>
            <div className="row" style={{ justifyContent: "space-between" }}>
              <b style={{ fontSize: 16 }}>阅读设置</b>
              <button className="reader-btn" style={{ minHeight: 34, padding: "0 10px" }} onClick={() => setPanel("none")}>
                完成
              </button>
            </div>

            {/* 6 种主题色调 */}
            <div className="reader-set-group">
              <div className="reader-set-label"><span>背景色调</span><span>{READER_THEMES.find((t) => t.key === prefs.theme)?.label}</span></div>
              <div className="reader-theme-swatches">
                {READER_THEMES.map((t) => (
                  <button
                    key={t.key}
                    type="button"
                    className={`reader-swatch ${prefs.theme === t.key ? "on" : ""}`}
                    onClick={() => updatePrefs({ theme: t.key })}
                  >
                    <span className="reader-swatch-dot" style={{ background: t.bg }} />
                    <span>{t.label}</span>
                  </button>
                ))}
              </div>
            </div>

            {/* 亮度与护眼暖色温 */}
            <div className="reader-set-group">
              <div className="reader-set-label"><span>屏幕亮度</span><span>{prefs.brightness}%</span></div>
              <div className="reader-set-row">
                <span style={{ fontSize: 12 }}>暗</span>
                <input
                  type="range"
                  aria-label="屏幕亮度"
                  min={35}
                  max={100}
                  value={prefs.brightness}
                  onChange={(e) => updatePrefs({ brightness: Number(e.target.value) })}
                />
                <span style={{ fontSize: 12 }}>亮</span>
              </div>
              <div className="reader-set-label"><span>护眼暖色调</span><span>{prefs.warmth}%</span></div>
              <div className="reader-set-row">
                <span style={{ fontSize: 12 }}>冷</span>
                <input
                  type="range"
                  aria-label="护眼暖色调"
                  min={0}
                  max={50}
                  value={prefs.warmth}
                  onChange={(e) => updatePrefs({ warmth: Number(e.target.value) })}
                />
                <span style={{ fontSize: 12 }}>暖</span>
              </div>
            </div>

            {/* 字号 & 字体 */}
            <div className="reader-set-group">
              <div className="reader-set-label"><span>字号</span><span>{prefs.fontSize} px</span></div>
              <div className="reader-set-row">
                <button
                  type="button"
                  className="reader-pill"
                  style={{ flex: 1 }}
                  disabled={prefs.fontSize <= 14}
                  onClick={() => updatePrefs({ fontSize: Math.max(14, prefs.fontSize - 1) })}
                >
                  A-
                </button>
                <span style={{ minWidth: 50, textAlign: "center", fontWeight: 600 }}>{prefs.fontSize}</span>
                <button
                  type="button"
                  className="reader-pill"
                  style={{ flex: 1 }}
                  disabled={prefs.fontSize >= 28}
                  onClick={() => updatePrefs({ fontSize: Math.min(28, prefs.fontSize + 1) })}
                >
                  A+
                </button>
              </div>
              <div className="reader-set-label"><span>字体风格</span></div>
              <div className="reader-pill-group">
                {FONT_OPTIONS.map((f) => (
                  <button
                    key={f.key}
                    type="button"
                    className={`reader-pill ${prefs.fontFamily === f.key ? "on" : ""}`}
                    onClick={() => updatePrefs({ fontFamily: f.key })}
                  >
                    {f.label}
                  </button>
                ))}
              </div>
            </div>

            {/* 行距、段距、对齐、缩进、版心 */}
            <div className="reader-set-group">
              <div className="reader-set-label"><span>行间距</span><span>{prefs.lineHeight}x</span></div>
              <div className="reader-pill-group">
                {LINE_HEIGHT_OPTIONS.map((lh) => (
                  <button
                    key={lh.val}
                    type="button"
                    className={`reader-pill ${Math.abs(prefs.lineHeight - lh.val) < 0.08 ? "on" : ""}`}
                    onClick={() => updatePrefs({ lineHeight: lh.val })}
                  >
                    {lh.label}
                  </button>
                ))}
              </div>
              <div className="reader-set-label"><span>段落间距</span></div>
              <div className="reader-pill-group">
                {PARA_GAP_OPTIONS.map((pg) => (
                  <button
                    key={pg.val}
                    type="button"
                    className={`reader-pill ${Math.abs(prefs.paraGap - pg.val) < 0.1 ? "on" : ""}`}
                    onClick={() => updatePrefs({ paraGap: pg.val })}
                  >
                    {pg.label}
                  </button>
                ))}
              </div>
              <div className="reader-set-row" style={{ marginTop: 4 }}>
                <button
                  type="button"
                  className={`reader-pill ${prefs.indent ? "on" : ""}`}
                  style={{ flex: 1 }}
                  onClick={() => updatePrefs({ indent: !prefs.indent })}
                >
                  首行缩进：{prefs.indent ? "开" : "关"}
                </button>
                <button
                  type="button"
                  className={`reader-pill ${prefs.textAlign === "justify" ? "on" : ""}`}
                  style={{ flex: 1 }}
                  onClick={() =>
                    updatePrefs({ textAlign: (prefs.textAlign === "justify" ? "left" : "justify") as ReaderAlignKey })
                  }
                >
                  对齐：{prefs.textAlign === "justify" ? "两端" : "左对齐"}
                </button>
              </div>
              <div className="reader-set-label" style={{ marginTop: 4 }}><span>版心宽度（宽屏）</span></div>
              <div className="reader-pill-group">
                {([
                  ["narrow", "窄栏"],
                  ["medium", "标准"],
                  ["wide", "宽栏"],
                ] as Array<[ReaderWidthKey, string]>).map(([k, label]) => (
                  <button
                    key={k}
                    type="button"
                    className={`reader-pill ${prefs.pageWidth === k ? "on" : ""}`}
                    onClick={() => updatePrefs({ pageWidth: k })}
                  >
                    {label}
                  </button>
                ))}
              </div>
            </div>

            {/* 翻页模式与自动阅读 */}
            <div className="reader-set-group">
              <div className="reader-set-label"><span>翻页模式</span></div>
              <div className="reader-pill-group">
                <button
                  type="button"
                  className={`reader-pill ${prefs.readMode === "scroll" ? "on" : ""}`}
                  onClick={() => updatePrefs({ readMode: "scroll" })}
                >
                  上下滚动
                </button>
                <button
                  type="button"
                  className={`reader-pill ${prefs.readMode === "page" ? "on" : ""}`}
                  onClick={() => {
                    setAutoScroll(false);
                    updatePrefs({ readMode: "page" });
                  }}
                >
                  左右翻页
                </button>
              </div>
              {prefs.readMode === "scroll" && (
                <div className="reader-set-row" style={{ marginTop: 6 }}>
                  <button
                    type="button"
                    className={`reader-pill ${autoScroll ? "on" : ""}`}
                    onClick={() => {
                      setAutoScroll((a) => !a);
                      setPanel("none");
                      setHudOpen(false);
                    }}
                  >
                    {autoScroll ? "停止自动阅读" : "开启自动阅读"}
                  </button>
                  <div className="reader-pill-group" style={{ flex: 1 }}>
                    {[1, 2, 3, 4, 5].map((sp) => (
                      <button
                        key={sp}
                        type="button"
                        className={`reader-pill ${prefs.autoScrollSpeed === sp ? "on" : ""}`}
                        onClick={() => updatePrefs({ autoScrollSpeed: sp })}
                      >
                        {sp}x
                      </button>
                    ))}
                  </div>
                </div>
              )}
            </div>
          </div>
        </div>
      )}

      {/* AI 续写 */}
      {panel === "ai" && (
        <AiContinueSheet novelId={novel.id} novelTitle={novel.title} chapterNo={chapter.chapter_no} initialThreadId={searchParams.get("ai")} onNeedLogin={(m) => setLoginAsk(m)} onClose={() => setPanel("none")} />
      )}

      {/* 书评抽屉 */}
      {panel === "comments" && (
        <NovelComments
          novelId={novel.id}
          chapterNo={chapter.chapter_no}
          onNeedLogin={(m) => setLoginAsk(m)}
          onClose={() => setPanel("none")}
        />
      )}

      <LoginSheet text={loginAsk} next={`/novels/${novel.id}/read/${chapter.chapter_no}`} onClose={() => setLoginAsk(null)} />
    </div>
    </>
  );
}
