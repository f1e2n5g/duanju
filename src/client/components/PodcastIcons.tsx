/**
 * 后退 / 前进图标：开口圆弧 + 箭头，秒数写在中间（前进、后退各画一条路径，不用镜像翻转，文字不会反）。
 * 线宽 2.4、圆角端点，和站内线条图标同一风格。
 */
export function SkipIcon({ sec, back }: { sec: number; back?: boolean }) {
  return (
    <svg viewBox="0 0 48 48" width="100%" height="100%" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="2.6" strokeLinecap="round" strokeLinejoin="round">
      {back ? (
        <>
          <path d="M14.5 11.2A15.5 15.5 0 1 1 8.6 22" />
          <path d="M15.2 4.8l-0.7 6.4 6.3 1.1" />
        </>
      ) : (
        <>
          <path d="M33.5 11.2A15.5 15.5 0 1 0 39.4 22" />
          <path d="M32.8 4.8l0.7 6.4-6.3 1.1" />
        </>
      )}
      <text x="24" y="29.5" textAnchor="middle" fontSize="12.5" fontWeight="700" fill="currentColor" stroke="none" style={{ fontVariantNumeric: "tabular-nums" }}>{sec}</text>
    </svg>
  );
}
export function PlayIcon({ playing }: { playing: boolean }) {
  return (
    <svg viewBox="0 0 24 24" width="40%" height="40%" aria-hidden="true">
      {playing
        ? <><rect x="5.5" y="4.5" width="4.4" height="15" rx="1.6" fill="currentColor" /><rect x="14.1" y="4.5" width="4.4" height="15" rx="1.6" fill="currentColor" /></>
        : <path d="M8 5.2v13.6a1.1 1.1 0 0 0 1.66.95l11.1-6.8a1.1 1.1 0 0 0 0-1.9L9.66 4.25A1.1 1.1 0 0 0 8 5.2z" fill="currentColor" />}
    </svg>
  );
}
