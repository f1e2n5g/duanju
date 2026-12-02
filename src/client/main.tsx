import { Component, StrictMode, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { BrowserRouter } from "react-router";
import { SessionProvider } from "./session";
import { App } from "./App";
import { installZoomLock } from "./zoomLock";
import { AnalyticsTracker } from "./analytics";
import "./styles.css";
import "./theme-cp.css";
import "./watch-layout.css";
import "./avatar.css";
import "./novel.css";

declare global {
  interface Window {
    __wkkwBooted?: boolean;
    __wkkwReport?: (kind: string, message: string, source: string) => void;
  }
}

const report = (kind: string, message: string, source = "") => window.__wkkwReport?.(kind, message, source);

installZoomLock();

/** 带时间参数重新打开当前页，绕过浏览器缓存的旧页面 */
function hardReload() {
  const sep = location.search ? "&" : "?";
  location.replace(`${location.pathname}${location.search}${sep}_r=${Date.now()}`);
}

// 部署新版后，旧页面按需加载的分包（如播放器）可能已不存在：自动刷新一次换到新版
window.addEventListener("vite:preloadError", (ev) => {
  report("preload_error", String((ev as Event & { payload?: unknown }).payload ?? ""));
  try {
    if (sessionStorage.getItem("wkkw_reloaded") !== "1") {
      sessionStorage.setItem("wkkw_reloaded", "1");
      ev.preventDefault();
      hardReload();
    }
  } catch {
    /* 隐私模式下可能不可用：交给页面自身的错误提示 */
  }
});

/** 渲染出错时显示提示，而不是整页空白 */
class RootBoundary extends Component<{ children: ReactNode }, { failed: boolean; msg: string }> {
  state = { failed: false, msg: "" };
  static getDerivedStateFromError(error: unknown) {
    const e = error as Error;
    return { failed: true, msg: `${e?.name ?? ""}: ${e?.message ?? String(error)}`.slice(0, 160) };
  }
  componentDidCatch(error: unknown) {
    const e = error as Error;
    report("render_error", `${e?.name ?? ""}: ${e?.message ?? String(error)}`, (e?.stack ?? "").split("\n").slice(0, 3).join(" | "));
  }
  render() {
    if (!this.state.failed) return this.props.children;
    return (
      <div className="boot-fallback">
        <p>页面出错了</p>
        <p className="boot-fallback-hint">请点下面按钮重新加载。若一直这样，请告诉站长你用的手机和浏览器。</p>
        <button type="button" onClick={hardReload}>
          重新加载
        </button>
        {/* 换一页可能就好了；出错原因给用户截图回报 */}
        <p className="boot-fallback-hint">
          <a href="/">回首页</a>
        </p>
        <p className="boot-fallback-hint" style={{ fontSize: 11, opacity: 0.6, wordBreak: "break-all" }}>{this.state.msg}</p>
      </div>
    );
  }
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <RootBoundary>
      <BrowserRouter>
        <AnalyticsTracker />
        <SessionProvider>
          <App />
        </SessionProvider>
      </BrowserRouter>
    </RootBoundary>
  </StrictMode>,
);
window.__wkkwBooted = true;
// 正常运行一段时间后才清除“已自动刷新”标记，避免分包一直取不到时反复刷新
setTimeout(() => {
  try {
    sessionStorage.removeItem("wkkw_reloaded");
  } catch {
    /* 隐私模式下可能不可用 */
  }
}, 60_000);
