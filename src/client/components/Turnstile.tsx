import { forwardRef, useCallback, useEffect, useImperativeHandle, useRef, useState } from "react";
import { solvePow } from "../pow";

interface TurnstileWidgetApi {
  render(
    container: HTMLElement,
    options: {
      sitekey: string;
      action?: string;
      theme?: "light" | "dark" | "auto";
      language?: string;
      callback?: (token: string) => void;
      "expired-callback"?: () => void;
      "error-callback"?: (code?: string) => boolean | void;
      "before-interactive-callback"?: () => void;
      "timeout-callback"?: () => void;
      "unsupported-callback"?: () => void;
    }
  ): string;
  reset(widgetId?: string): void;
  remove(widgetId?: string): void;
}

declare global {
  interface Window {
    turnstile?: TurnstileWidgetApi;
  }
}

export interface TurnstileHandle {
  reset(): void;
}

const SCRIPT_SRC = "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit";
let scriptPromise: Promise<TurnstileWidgetApi> | null = null;

function loadTurnstileApi(): Promise<TurnstileWidgetApi> {
  if (typeof window === "undefined") return Promise.reject(new Error("no_window"));
  if (window.turnstile) return Promise.resolve(window.turnstile);
  if (scriptPromise) return scriptPromise;

  scriptPromise = new Promise<TurnstileWidgetApi>((resolve, reject) => {
    const existing = document.querySelector<HTMLScriptElement>(`script[src="${SCRIPT_SRC}"]`);
    const script = existing ?? document.createElement("script");

    const cleanup = () => {
      script.removeEventListener("load", onLoad);
      script.removeEventListener("error", onError);
    };
    const onLoad = () => {
      cleanup();
      if (window.turnstile) resolve(window.turnstile);
      else {
        scriptPromise = null;
        reject(new Error("turnstile_unavailable"));
      }
    };
    const onError = () => {
      cleanup();
      scriptPromise = null;
      if (!existing) script.remove();
      reject(new Error("turnstile_script_failed"));
    };

    script.addEventListener("load", onLoad);
    script.addEventListener("error", onError);
    if (!existing) {
      script.src = SCRIPT_SRC;
      script.async = true;
      script.defer = true;
      document.head.appendChild(script);
    } else if (window.turnstile) {
      cleanup();
      resolve(window.turnstile);
    }
  });

  return scriptPromise;
}

export interface TurnstileBoxProps {
  siteKey?: string | null;
  action: string;
  onToken(token: string): void;
}

type Mode = "turnstile" | "pow-working" | "pow-done" | "pow-failed";

/** 无交互验证多少毫秒内没结果就改用备用验证；出现“点击验证”时放宽 */
const AUTO_FALLBACK_MS = 10_000;
const INTERACTIVE_FALLBACK_MS = 45_000;

const report = (message: string) => (window as { __wkkwReport?: (k: string, m: string, s: string) => void }).__wkkwReport?.("turnstile_fallback", message, "");

/**
 * Cloudflare Turnstile 验证框。当站点未启用 siteKey 时不渲染。
 * Turnstile 加载失败、报错、超时或不支持当前浏览器时，自动改用本站的备用验证（工作量证明，几秒内自动完成），
 * 不再让用户卡在验证失败上。token 过期或出错时清空上层 token。
 */
export const TurnstileBox = forwardRef<TurnstileHandle, TurnstileBoxProps>(function TurnstileBox({ siteKey, action, onToken }, ref) {
  const containerRef = useRef<HTMLDivElement>(null);
  const widgetIdRef = useRef<string | null>(null);
  const onTokenRef = useRef(onToken);
  onTokenRef.current = onToken;

  const [mode, setMode] = useState<Mode>("turnstile");
  const modeRef = useRef<Mode>("turnstile");
  const [showManual, setShowManual] = useState(false);
  const [powNonce, setPowNonce] = useState(0);

  const switchToPow = useCallback((why: string) => {
    if (modeRef.current !== "turnstile") return;
    report(why);
    modeRef.current = "pow-working";
    setMode("pow-working");
    onTokenRef.current("");
    if (widgetIdRef.current !== null && window.turnstile) {
      try {
        window.turnstile.remove(widgetIdRef.current);
      } catch {
        /* 已移除 */
      }
      widgetIdRef.current = null;
    }
    setPowNonce((n) => n + 1);
  }, []);

  useImperativeHandle(
    ref,
    () => ({
      reset() {
        onTokenRef.current("");
        if (modeRef.current !== "turnstile") {
          // 备用验证的题目一题一用：重新出题
          modeRef.current = "pow-working";
          setMode("pow-working");
          setPowNonce((n) => n + 1);
          return;
        }
        if (widgetIdRef.current !== null && window.turnstile) {
          try {
            window.turnstile.reset(widgetIdRef.current);
          } catch {
            switchToPow("reset_failed");
          }
        }
      },
    }),
    [switchToPow],
  );

  // Turnstile
  useEffect(() => {
    const key = siteKey?.trim();
    if (!key) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const manualTimer = setTimeout(() => !cancelled && setShowManual(true), 5000);
    const arm = (ms: number, why: string) => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => !cancelled && switchToPow(why), ms);
    };
    onTokenRef.current("");
    arm(AUTO_FALLBACK_MS + 5000, "load_timeout");

    loadTurnstileApi()
      .then((api) => {
        if (cancelled || !containerRef.current || modeRef.current !== "turnstile") return;
        arm(AUTO_FALLBACK_MS, "solve_timeout");
        widgetIdRef.current = api.render(containerRef.current, {
          sitekey: key,
          action,
          theme: "dark",
          language: "zh-cn",
          callback: (token: string) => {
            if (cancelled) return;
            if (timer) clearTimeout(timer);
            clearTimeout(manualTimer);
            setShowManual(false);
            onTokenRef.current(token);
          },
          "expired-callback": () => {
            if (!cancelled) onTokenRef.current("");
          },
          "before-interactive-callback": () => {
            if (!cancelled) arm(INTERACTIVE_FALLBACK_MS, "interactive_timeout");
          },
          "timeout-callback": () => {
            if (!cancelled) switchToPow("turnstile_timeout");
          },
          "unsupported-callback": () => {
            if (!cancelled) switchToPow("unsupported");
          },
          "error-callback": (code?: string) => {
            if (!cancelled) switchToPow(`error_${code ?? "unknown"}`);
            return true;
          },
        });
      })
      .catch(() => {
        if (!cancelled) switchToPow("script_failed");
      });

    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
      clearTimeout(manualTimer);
      if (widgetIdRef.current !== null && window.turnstile) {
        try {
          window.turnstile.remove(widgetIdRef.current);
        } catch {
          /* 已移除 */
        }
        widgetIdRef.current = null;
      }
    };
  }, [siteKey, action, switchToPow]);

  // 备用验证
  useEffect(() => {
    if (powNonce === 0) return;
    const sig = { cancelled: false };
    solvePow(action, sig)
      .then((token) => {
        if (sig.cancelled) return;
        modeRef.current = "pow-done";
        setMode("pow-done");
        onTokenRef.current(token);
      })
      .catch(() => {
        if (sig.cancelled) return;
        modeRef.current = "pow-failed";
        setMode("pow-failed");
      });
    return () => {
      sig.cancelled = true;
    };
  }, [powNonce, action]);

  if (!siteKey?.trim()) return null;

  return (
    <div className="ts-box">
      {mode === "turnstile" && (
        <>
          <div ref={containerRef} />
          {showManual && (
            <button type="button" className="ts-alt" onClick={() => switchToPow("manual")}>
              验证一直不通过？点此改用备用验证
            </button>
          )}
        </>
      )}
      {mode === "pow-working" && <div className="ts-status">正在进行安全验证，请稍候…</div>}
      {mode === "pow-done" && <div className="ts-status ok">✓ 安全验证已完成</div>}
      {mode === "pow-failed" && (
        <div className="ts-status">
          安全验证失败{" "}
          <button
            type="button"
            className="btn ghost"
            onClick={() => {
              modeRef.current = "pow-working";
              setMode("pow-working");
              setPowNonce((n) => n + 1);
            }}
          >
            重试
          </button>
        </div>
      )}
    </div>
  );
});
