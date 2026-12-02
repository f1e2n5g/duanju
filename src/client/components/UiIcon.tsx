/**
 * 介面图标（站主 2026-11-28：不要用 emoji）。
 * 插图师交付的图放在 public/icons/ui/ic-<名字>.png，登记进 DESIGNED 后自动改用设计图；没交付的先用统一的线条图标。
 */
const DESIGNED = new Set<string>(["at", "back", "chart", "clock", "close", "dm", "export", "eye", "gift", "group", "image", "keyboard", "lock", "medal-1", "medal-2", "medal-3", "mic", "more", "mute", "nominate", "notice", "official", "play", "plus", "send", "share", "shield", "smile", "sticker", "trophy", "video", "vote"]);

const S = { fill: "none", stroke: "currentColor", strokeWidth: 2, strokeLinecap: "round" as const, strokeLinejoin: "round" as const };
const shield = "M12 2l8 4v6c0 5-3.5 9-8 10-4.5-1-8-5-8-10V6z";

const ICONS = {
  mic: <><rect x="9" y="3" width="6" height="11" rx="3" {...S} /><path d="M5 11a7 7 0 0 0 14 0M12 18v3M8 21h8" {...S} /></>,
  keyboard: <><rect x="2" y="6" width="20" height="12" rx="2" {...S} /><path d="M6 10h.01M10 10h.01M14 10h.01M18 10h.01M7 14h10" {...S} /></>,
  smile: <><circle cx="12" cy="12" r="9" {...S} /><path d="M8 14s1.5 2 4 2 4-2 4-2M9 9h.01M15 9h.01" {...S} /></>,
  image: <><rect x="3" y="4" width="18" height="16" rx="2" {...S} /><circle cx="9" cy="10" r="2" {...S} /><path d="M21 16l-5-5L5 20" {...S} /></>,
  sticker: <><path d="M20 12V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h6z" {...S} /><path d="M12 20v-4a4 4 0 0 1 4-4h4M8.5 9.5h.01M13.5 9.5h.01" {...S} /></>,
  video: <><rect x="2" y="6" width="14" height="12" rx="2" {...S} /><path d="M16 10l6-3v10l-6-3z" {...S} /></>,
  send: <path d="M22 2L11 13M22 2l-7 20-4-9-9-4z" {...S} />,
  plus: <path d="M12 5v14M5 12h14" {...S} />,
  more: <path d="M5 12h.01M12 12h.01M19 12h.01" {...S} strokeWidth={3.2} />,
  back: <path d="M15 18l-6-6 6-6" {...S} />,
  dm: <path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z" {...S} />,
  group: <><circle cx="9" cy="8" r="4" {...S} /><path d="M2 21v-1a6 6 0 0 1 12 0v1M16 4a4 4 0 0 1 0 8M22 21v-1a6 6 0 0 0-4-5.6" {...S} /></>,
  official: <><path d={shield} {...S} /><path d="M9 12l2 2 4-4" {...S} /></>,
  mute: <path d="M13.7 21a2 2 0 0 1-3.4 0M18 8a6 6 0 0 0-9.3-5M6 8c0 7-3 9-3 9h14M3 3l18 18" {...S} />,
  notice: <path d="M3 11v2a1 1 0 0 0 1 1h3l5 4V6L7 10H4a1 1 0 0 0-1 1zM16 8a5 5 0 0 1 0 8" {...S} />,
  share: <path d="M10 13a5 5 0 0 0 7 0l3-3a5 5 0 0 0-7-7l-1 1M14 11a5 5 0 0 0-7 0l-3 3a5 5 0 0 0 7 7l1-1" {...S} />,
  lock: <><rect x="5" y="11" width="14" height="10" rx="2" {...S} /><path d="M8 11V7a4 4 0 0 1 8 0v4" {...S} /></>,
  at: <><circle cx="12" cy="12" r="4" {...S} /><path d="M16 12v1.5a2.5 2.5 0 0 0 5 0V12a9 9 0 1 0-3.5 7.1" {...S} /></>,
  close: <path d="M18 6L6 18M6 6l12 12" {...S} />,
  check: <path d="M5 12l5 5L20 7" {...S} />,
  copy: <><rect x="9" y="9" width="12" height="12" rx="2" {...S} /><path d="M5 15V5a2 2 0 0 1 2-2h10" {...S} /></>,
  vote: <path d="M4 13h16v8H4zM8 13V4h8v9M10 8l1.5 1.5L14 7" {...S} />,
  trophy: <path d="M8 21h8M12 17v4M7 4h10v5a5 5 0 0 1-10 0zM17 5h3v2a3 3 0 0 1-3 3M7 5H4v2a3 3 0 0 0 3 3" {...S} />,
  gift: <><rect x="3" y="8" width="18" height="4" rx="1" {...S} /><path d="M5 12v9h14v-9M12 8v13M12 8C10 5 7 4 7 6s3 2 5 2zm0 0c2-3 5-4 5-2s-3 2-5 2z" {...S} /></>,
  medal: <><path d="M8 3l2.5 6M16 3l-2.5 6" {...S} /><circle cx="12" cy="15" r="6" {...S} /></>,
  nominate: <path d="M12 2l3 6.5 7 1-5 5 1.2 7L12 18l-6.2 3.5L7 14.5l-5-5 7-1z" {...S} />,
  clock: <><circle cx="12" cy="12" r="9" {...S} /><path d="M12 7v5l3 2" {...S} /></>,
  chart: <path d="M4 20V10M10 20V4M16 20v-7M22 20H2" {...S} />,
  shield: <><path d={shield} {...S} /><path d="M12 8v4M12 16h.01" {...S} /></>,
  export: <path d="M12 3v12M7 10l5 5 5-5M5 21h14" {...S} />,
  eye: <><path d="M2 12s4-7 10-7 10 7 10 7-4 7-10 7S2 12 2 12z" {...S} /><circle cx="12" cy="12" r="3" {...S} /></>,
  play: <path d="M7 4l13 8-13 8z" fill="currentColor" />,
  hash: <path d="M4 9h16M4 15h16M10 3L8 21M16 3l-2 18" {...S} />,
  reply: <path d="M9 14L4 9l5-5M4 9h11a5 5 0 0 1 5 5v6" {...S} />,
  forward: <path d="M15 14l5-5-5-5M20 9H9a5 5 0 0 0-5 5v6" {...S} />,
  pin: <path d="M12 17v5M9 3h6l-1 6 4 4H6l4-4z" {...S} />,
  star: <path d="M12 2l3 6.5 7 1-5 5 1.2 7L12 18l-6.2 3.5L7 14.5l-5-5 7-1z" {...S} />,
  search: <><circle cx="11" cy="11" r="7" {...S} /><path d="M21 21l-4.3-4.3" {...S} /></>,
  trash: <path d="M3 6h18M8 6V4h8v2M6 6l1 15h10l1-15" {...S} />,
  redpacket: <><rect x="5" y="2" width="14" height="20" rx="2" {...S} /><path d="M5 8c3 2.5 11 2.5 14 0" {...S} /><circle cx="12" cy="11" r="2" {...S} /></>,
  hand: <path d="M8 13V5a1.5 1.5 0 0 1 3 0v6M11 10V4a1.5 1.5 0 0 1 3 0v6M14 10V5a1.5 1.5 0 0 1 3 0v8a7 7 0 0 1-7 7h-.5A6.5 6.5 0 0 1 4 15.5V12a1.5 1.5 0 0 1 3 0v2" {...S} />,
  photo: <><rect x="3" y="3" width="8" height="8" rx="1" {...S} /><rect x="13" y="3" width="8" height="8" rx="1" {...S} /><rect x="3" y="13" width="8" height="8" rx="1" {...S} /><rect x="13" y="13" width="8" height="8" rx="1" {...S} /></>,
} as const;

export type UiIconName = keyof typeof ICONS;

export function UiIcon({ name, size = 20, className = "", label }: { name: UiIconName; size?: number; className?: string; label?: string }) {
  const a11y = label ? { role: "img", "aria-label": label } : { "aria-hidden": true as const };
  if (DESIGNED.has(name)) return <img className={`ui-ico ${className}`} src={`/icons/ui/ic-${name}.png`} width={size} height={size} alt={label ?? ""} {...(label ? {} : { "aria-hidden": true })} />;
  return <svg className={`ui-ico ${className}`} viewBox="0 0 24 24" width={size} height={size} {...a11y}>{ICONS[name]}</svg>;
}

/** 名次奖牌：金 / 银 / 铜 */
export function Medal({ rank, size = 22 }: { rank: number; size?: number }) {
  const color = rank === 1 ? "#f7c948" : rank === 2 ? "#c9d1db" : "#d39a6a";
  if (DESIGNED.has(`medal-${rank}`)) return <img className="ui-ico" src={`/icons/ui/ic-medal-${rank}.png`} width={size} height={size} alt={`第 ${rank} 名`} />;
  return (
    <svg className="ui-ico" viewBox="0 0 24 24" width={size} height={size} role="img" aria-label={`第 ${rank} 名`}>
      <path d="M8 2l2.5 6.5M16 2l-2.5 6.5" {...S} stroke={color} />
      <circle cx="12" cy="15" r="7" fill={color} />
      <text x="12" y="18.6" textAnchor="middle" fontSize="10" fontWeight="700" fill="#1c1028">{rank}</text>
    </svg>
  );
}
