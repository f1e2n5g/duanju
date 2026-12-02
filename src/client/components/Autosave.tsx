import { useCallback, useEffect, useRef, useState } from "react";
import { ApiError, errorText } from "../api";

/** 就地提示：放在触发它的按钮或选项旁边，不再集中显示在页面顶部 */
export type NoteMsg = { kind: "ok" | "error" | "warn" | "info"; text: string } | null;

export function Note({ msg, onClose }: { msg: NoteMsg; onClose?: () => void }) {
  if (!msg) return null;
  return (
    <span className={`inline-note ${msg.kind}`} role={msg.kind === "error" ? "alert" : "status"} onClick={onClose}>
      {msg.text}
    </span>
  );
}

/** 错误文字 + 服务端逐条说明（例如送审检查未通过的各项原因） */
export function detailText(e: unknown): string {
  const details = e instanceof ApiError && Array.isArray(e.details) ? (e.details as Array<{ message?: string }>).map((x) => x.message).filter(Boolean).join("；") : "";
  if (!details) return errorText(e);
  return e instanceof ApiError && e.code === "VALIDATION_FAILED" ? details : `${errorText(e)}：${details}`;
}

export type AutosaveStatus = { state: "idle" | "saving" | "saved" | "error"; at?: number; error?: string };

/**
 * 编辑时自动保存草稿：内容停止变动 delay 毫秒后保存；保存按顺序执行，不会并发。
 * - reset(v)：用服务器数据重新设定“已保存”的基准（载入或重新载入时调用）。
 * - flush()：立即保存尚未保存的改动，返回是否成功（送审前调用）。
 * - 切到后台或关闭页面前也会尝试保存；有未保存改动时离开页面会提示。
 */
export function useAutosave<T>(value: T, save: (v: T) => Promise<void>, opts: { enabled: boolean; delay?: number }) {
  const delay = opts.delay ?? 1200;
  const savedRef = useRef<string | null>(null);
  const valueRef = useRef(value);
  valueRef.current = value;
  const saveRef = useRef(save);
  saveRef.current = save;
  const chain = useRef<Promise<boolean>>(Promise.resolve(true));
  const [status, setStatus] = useState<AutosaveStatus>({ state: "idle" });
  const json = JSON.stringify(value);
  const dirty = savedRef.current !== null && json !== savedRef.current;

  const flush = useCallback((): Promise<boolean> => {
    const run = async () => {
      const snap = valueRef.current;
      const sj = JSON.stringify(snap);
      if (savedRef.current === null || sj === savedRef.current) return true;
      setStatus({ state: "saving" });
      try {
        await saveRef.current(snap);
        savedRef.current = sj;
        setStatus({ state: "saved", at: Date.now() });
        return true;
      } catch (e) {
        setStatus({ state: "error", error: detailText(e) });
        return false;
      }
    };
    const next = chain.current.then(run, run);
    chain.current = next;
    return next;
  }, []);

  const reset = useCallback((v: T) => {
    savedRef.current = JSON.stringify(v);
  }, []);

  /** 本地是否有尚未保存的改动（载入服务器数据时据此决定是否覆盖表单） */
  const isDirty = useCallback(() => savedRef.current !== null && JSON.stringify(valueRef.current) !== savedRef.current, []);

  useEffect(() => {
    if (!opts.enabled || !dirty) return;
    const t = setTimeout(() => void flush(), delay);
    return () => clearTimeout(t);
  }, [json, opts.enabled, dirty, delay, flush]);

  useEffect(() => {
    if (!opts.enabled) return;
    const onHide = () => { if (document.visibilityState === "hidden" && isDirty()) void flush(); };
    const onBeforeUnload = (e: BeforeUnloadEvent) => { if (isDirty()) { void flush(); e.preventDefault(); } };
    document.addEventListener("visibilitychange", onHide);
    window.addEventListener("beforeunload", onBeforeUnload);
    return () => {
      document.removeEventListener("visibilitychange", onHide);
      window.removeEventListener("beforeunload", onBeforeUnload);
      if (isDirty()) void flush(); // 离开页面（站内跳转）时保存
    };
  }, [opts.enabled, flush, isDirty]);

  return { status, dirty, flush, reset, isDirty };
}

/** 自动保存状态文字，放在送审按钮旁边 */
export function AutosaveNote({ status, dirty }: { status: AutosaveStatus; dirty: boolean }) {
  if (status.state === "saving") return <span className="inline-note info" role="status">正在自动保存…</span>;
  if (status.state === "error") return <span className="inline-note error" role="alert">自动保存失败：{status.error}</span>;
  if (dirty) return <span className="inline-note info" role="status">有改动，稍后自动保存</span>;
  if (status.state === "saved") return <span className="inline-note ok" role="status">草稿已自动保存 {new Date(status.at!).toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit", second: "2-digit" })}</span>;
  return <span className="inline-note info" role="status">编辑内容会自动保存为草稿</span>;
}
