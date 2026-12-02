import { useCallback, useEffect, useRef, useState } from "react";
import { api, ApiError } from "../api";
import { attachRecovery, hlsConfig, loadHls, nativeHlsAvailable, nativeSrc, needsHlsJs } from "../hlsConfig";

export interface PlaybackSession {
  playback_session_id: string;
  delivery: { manifest_path: string; manifest_url_tokenized?: string; expires_at: string; refresh_after_ms: number };
  effective_protection: { mode: string; visible_watermark_enabled: boolean; watermark_label: string; watermark_interval_seconds: number; fallback_used: boolean };
}

const ERROR_TEXT: Record<string, string> = {
  AUTH_REQUIRED: "需要登录后观看",
  ENTITLEMENT_REQUIRED: "需要相应的观看权益",
  RESOURCE_NOT_FOUND: "内容未发布或已下架",
  REGION_UNAVAILABLE: "当前地区暂不支持播放",
  PROTECTION_UNAVAILABLE: "当前设备或浏览器不满足播放保护要求，请更换受支持的环境",
  MEDIA_NOT_READY: "视频处理尚未完成",
  NETWORK_ERROR: "网络超时，请检查网络后重试",
  INVALID_STATE_TRANSITION: "播放授权已失效，请重新播放",
};

interface Props {
  createSession: () => Promise<PlaybackSession>;
  onProgress?: (sessionId: string, seq: number, positionMs: number) => void;
  onEnded?: () => void;
  startAtMs?: number;
  vertical?: boolean;
}

/**
 * 受控 HLS 播放器：同源会话路径 + 60 秒播放 Cookie，每 20 秒续签（不改清单与分片 URL）。
 * 原生 HLS（Safari）直接播放；其他浏览器使用自托管 hls.js（不依赖外部 CDN）。
 * 水印是页面层叠的随机观看识别码，不含个人信息，可被裁切，不作为取证水印。
 */
export function Player({ createSession, onProgress, onEnded, startAtMs, vertical }: Props) {
  const video = useRef<HTMLVideoElement>(null);
  const [session, setSession] = useState<PlaybackSession | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [levels, setLevels] = useState<Array<{ index: number; label: string }>>([]);
  const [level, setLevel] = useState(-1);
  const [rate, setRate] = useState(1);
  const [needTap, setNeedTap] = useState(false);
  const [wmPos, setWmPos] = useState({ top: 12, left: 12 });
  const hlsRef = useRef<{ destroy: () => void; currentLevel: number } | null>(null);
  const seq = useRef(0);
  const [attempt, setAttempt] = useState(0);

  const start = useCallback(async () => {
    setError(null);
    if (needsHlsJs()) void loadHls().catch(() => undefined); // 与建立会话并行下载播放器
    try {
      setSession(await createSession());
    } catch (e) {
      setError(e instanceof ApiError ? ERROR_TEXT[e.code] ?? e.message : "暂时无法播放，请重试");
    }
  }, [createSession]);

  useEffect(() => {
    void start();
  }, [start, attempt]);

  // 绑定播放源
  useEffect(() => {
    const v = video.current;
    if (!session || !v) return;
    let cancelled = false;
    const src = session.delivery.manifest_path;
    const seek = () => {
      if (startAtMs && startAtMs > 3000) v.currentTime = startAtMs / 1000;
    };
    const play = () => v.play().catch(() => setNeedTap(true));
    if (!needsHlsJs()) {
      v.src = nativeSrc(session.delivery);
      v.addEventListener("loadedmetadata", seek, { once: true });
      play();
    } else {
      void loadHls().then((Hls) => {
        if (cancelled) return;
        if (!Hls.isSupported()) {
          if (nativeHlsAvailable()) {
            v.src = nativeSrc(session.delivery);
            v.addEventListener("loadedmetadata", seek, { once: true });
            play();
          } else setError("当前浏览器不支持 HLS 播放");
          return;
        }
        // 本站请求带 Cookie（播放会话）；CDN 分片是跨网域、已带签名，不带 Cookie（否则 CDN 需返回带凭证的 CORS 头）
        const hls = new Hls(hlsConfig({ xhrSetup: (xhr, url) => { xhr.withCredentials = new URL(url, location.href).origin === location.origin; } }));
        hlsRef.current = hls;
        hls.on(Hls.Events.MANIFEST_PARSED, (_e, data) => {
          setLevels(data.levels.map((l, i) => ({ index: i, label: `${Math.min(l.width, l.height)}p` })).reverse());
          seek();
          play();
        });
        attachRecovery(hls, Hls, (data) => {
          const status = data.response?.code;
          if (status === 401 || status === 403) setError("播放授权已失效，请重新播放");
          else if (data.type === Hls.ErrorTypes.NETWORK_ERROR) setError("网络超时，请检查网络后重试");
          else setError("暂时无法播放，请重试");
        });
        hls.loadSource(src);
        hls.attachMedia(v);
      });
    }
    return () => {
      cancelled = true;
      hlsRef.current?.destroy();
      hlsRef.current = null;
      v.removeAttribute("src");
      v.load();
    };
  }, [session, startAtMs]);

  // 续签：每 refresh_after_ms 更新同一路径的播放 Cookie；页面回到前台时立即续签
  useEffect(() => {
    if (!session) return;
    const refresh = async () => {
      try {
        await api("POST", `/playback/sessions/${session.playback_session_id}/refresh`);
      } catch (e) {
        setError(e instanceof ApiError ? ERROR_TEXT[e.code] ?? e.message : "播放授权续签失败");
        video.current?.pause();
      }
    };
    const t = setInterval(refresh, session.delivery.refresh_after_ms);
    const vis = () => document.visibilityState === "visible" && void refresh();
    document.addEventListener("visibilitychange", vis);
    return () => {
      clearInterval(t);
      document.removeEventListener("visibilitychange", vis);
      void api("DELETE", `/playback/sessions/${session.playback_session_id}`).catch(() => undefined);
    };
  }, [session]);

  // 进度：每 15 秒、暂停、离开页面时提交
  useEffect(() => {
    const v = video.current;
    if (!session || !v || !onProgress) return;
    const send = () => {
      if (v.currentTime > 0) onProgress(session.playback_session_id, ++seq.current, Math.floor(v.currentTime * 1000));
    };
    const t = setInterval(() => !v.paused && send(), 30_000); // 30 秒一次（人多时减少数据库写入）；暂停与离开时也会提交
    v.addEventListener("pause", send);
    window.addEventListener("pagehide", send);
    return () => {
      clearInterval(t);
      v.removeEventListener("pause", send);
      window.removeEventListener("pagehide", send);
      send();
    };
  }, [session, onProgress]);

  // 水印位置定时移动，避开底部字幕区域
  useEffect(() => {
    if (!session?.effective_protection.visible_watermark_enabled) return;
    const t = setInterval(() => setWmPos({ top: 8 + Math.random() * 55, left: 6 + Math.random() * 60 }), session.effective_protection.watermark_interval_seconds * 1000);
    return () => clearInterval(t);
  }, [session]);

  useEffect(() => {
    if (video.current) video.current.playbackRate = rate;
  }, [rate]);

  return (
    <div className={`player ${vertical ? "vertical" : ""}`}>
      <div className="player-stage">
        <video ref={video} controls playsInline controlsList="nodownload noremoteplayback" disablePictureInPicture onEnded={onEnded} onPlaying={() => setNeedTap(false)} />
        {session?.effective_protection.visible_watermark_enabled && (
          <span className="watermark" style={{ top: `${wmPos.top}%`, left: `${wmPos.left}%` }} aria-hidden="true">wkkw · {session.effective_protection.watermark_label}</span>
        )}
        {needTap && !error && (
          <button className="player-tap btn primary" onClick={() => { setNeedTap(false); void video.current?.play(); }}>点击播放</button>
        )}
        {error && (
          <div className="player-error" role="alert">
            <p>{error}</p>
            <button className="btn" onClick={() => setAttempt((a) => a + 1)}>重试</button>
          </div>
        )}
      </div>
      <div className="player-bar row">
        {levels.length > 1 && (
          <label className="row small-field">清晰度
            <select value={level} onChange={(e) => { const n = Number(e.target.value); setLevel(n); if (hlsRef.current) hlsRef.current.currentLevel = n; }}>
              <option value={-1}>自动</option>
              {levels.map((l) => <option key={l.index} value={l.index}>{l.label}</option>)}
            </select>
          </label>
        )}
        <label className="row small-field">倍速
          <select value={rate} onChange={(e) => setRate(Number(e.target.value))}>
            {[0.75, 1, 1.25, 1.5, 2].map((r) => <option key={r} value={r}>{r}×</option>)}
          </select>
        </label>
        {session && <span className="muted">{session.effective_protection.mode === "basic_access" ? "基本访问保护" : "增强保护"}</span>}
      </div>
    </div>
  );
}
