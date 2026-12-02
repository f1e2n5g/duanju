import { useEffect, useState } from "react";
import type { GuangzhouStats } from "../../../shared/guangzhou-stats";
import { api, errorText } from "../../api";

const size = (bytes: number) => bytes >= 1073741824
  ? `${(bytes / 1073741824).toFixed(2)} GiB`
  : `${(bytes / 1048576).toFixed(1)} MiB`;
const hitRate = (hits: number, segments: number) => segments ? `${(100 * hits / segments).toFixed(1)}%` : "—";
const localTime = (value: string) => new Date(value).toLocaleString("zh-CN", { timeZone: "Asia/Shanghai", hour12: false });

export function AdminGuangzhou() {
  const [data, setData] = useState<GuangzhouStats | null>();
  const [error, setError] = useState("");
  useEffect(() => {
    let disposed = false;
    let timer: ReturnType<typeof setTimeout>;
    async function load() {
      try {
        const result = await api<GuangzhouStats | null>("GET", "/admin/guangzhou");
        if (!disposed) { setData(result.data); setError(""); }
      } catch (e) {
        if (!disposed) setError(errorText(e));
      } finally {
        if (!disposed) timer = setTimeout(load, 60_000);
      }
    }
    void load();
    return () => { disposed = true; clearTimeout(timer); };
  }, []);

  return <div className="stack">
    <h1>广州站数据</h1>
    <p className="muted">试用期限至 2026 年 12 月 24 日 17:40。以下时间均为北京时间。</p>
    {error && <div className="alert error">{error}</div>}
    {!data && !error && <p className="muted">{data === null ? "等待广州站上传首份统计。" : "正在加载…"}</p>}
    {data && <>
      {Date.now() - Date.parse(data.collected_at) > 7 * 60_000 && <div className="alert warn">已超过 7 分钟未收到更新，以下为最后一份记录。</div>}
      <p className="muted">最后采集 {localTime(data.collected_at)}{data.logging_since ? ` · 统计自 ${localTime(data.logging_since)} 开始` : ""} · 广州站每 5 分钟上报</p>
      <section className="card">
        <h2>最近 15 分钟</h2>
        <p>活跃会员 {data.live.members} 人 · 点播 {data.live.starts} 次 · 流量 {size(data.live.bytes)} · 分段缓存命中率 {hitRate(data.live.hits, data.live.segments)} · 服务器错误 {data.live.errors} 次</p>
        <p>影片缓存已用 {data.cache_bytes === null ? "—" : size(data.cache_bytes)} · 主机磁盘剩余 {size(data.free_bytes)}</p>
      </section>
      <section className="card">
        <h2>试用期累计</h2>
        <p>去重会员 {data.trial.members} 人 · 点播 {data.trial.starts} 次 · 流量 {size(data.trial.bytes)} · 分段缓存命中率 {hitRate(data.trial.hits, data.trial.segments)} · 服务器错误 {data.trial.errors} 次</p>
        <small className="muted">会员按有活动的账号去重。点播统计成功建立的播放会话。命中率按有缓存结果的影片分段请求计算。</small>
      </section>
      <section className="card">
        <h2>每日记录</h2>
        <div className="table-wrap"><table>
          <thead><tr><th>日期</th><th>去重会员</th><th>点播</th><th>流量</th><th>分段命中率</th><th>请求</th><th>服务器错误</th></tr></thead>
          <tbody>{data.days.map((d) => <tr key={d.date}><td>{d.date}</td><td>{d.members}</td><td>{d.starts}</td><td>{size(d.bytes)}</td><td>{hitRate(d.hits, d.segments)}</td><td>{d.requests}</td><td>{d.errors}</td></tr>)}</tbody>
        </table></div>
      </section>
      <section className="card">
        <h2>点播高峰</h2>
        {data.peaks.length === 0 ? <p className="muted">暂无点播记录</p> : <div className="table-wrap"><table>
          <thead><tr><th>时段</th><th>去重会员</th><th>点播</th><th>流量</th><th>分段命中率</th></tr></thead>
          <tbody>{data.peaks.map((h) => <tr key={h.hour}><td>{h.hour}</td><td>{h.members}</td><td>{h.starts}</td><td>{size(h.bytes)}</td><td>{hitRate(h.hits, h.segments)}</td></tr>)}</tbody>
        </table></div>}
      </section>
    </>}
  </div>;
}
