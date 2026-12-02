import { useState } from "react";
import { api, errorText } from "../../api";
import { useReauth } from "./Reauth";
import "./owner-history.css";

type Row = { reports?:string; id?:string; label?:string; kind?:string; name?:string; seq?:number; body?:string; created_at:number; media_id?:string; recalled_at?:number };
type Queue = { cases:{id:string;room:string;seq:number;note:string}[]; mutes:{sender:string;login_name:string;until_ms:number}[] };
const kinds:Record<string,string> = {dm:"私信",group:"会员群",official:"官方群",voice:"语音",image:"图片",video:"视频",share:"分享卡片",sticker:"表情",system:"系统消息"};
const time = (ms:number) => new Date(ms).toLocaleString("zh-CN",{month:"2-digit",day:"2-digit",hour:"2-digit",minute:"2-digit",hour12:false});

export function OwnerHistory(){
  const auth=useReauth();
  const [tab,setTab]=useState<"history"|"patrol">("history");
  const [room,setRoom]=useState(""),[title,setTitle]=useState("所有会话"),[page,setPage]=useState(0),[listPage,setListPage]=useState(0);
  const [rows,setRows]=useState<Row[]|null>(null),[queue,setQueue]=useState<Queue|null>(null);
  const [error,setError]=useState(""),[notice,setNotice]=useState(""),[busy,setBusy]=useState(false);
  const [term,setTerm]=useState(""),[hours,setHours]=useState("24");
  async function run(fn:()=>Promise<void>){
    setBusy(true);setError("");setNotice("");
    try{await fn();}catch(e){setError(errorText(e));}finally{setBusy(false);}
  }
  async function history(id:string,label:string,offset=0){
    const r=await auth(()=>api<Row[]>("GET","/admin/chat/history?offset="+offset+(id?"&room="+encodeURIComponent(id):"")));
    setRows(r.data);setRoom(id);setTitle(label);setPage(offset);setTab("history");
    if(!id)setListPage(offset);
  }
  async function refresh(){setQueue((await auth(()=>api<Queue>("GET","/admin/chat/patrol"))).data);}
  async function update(data:Record<string,unknown>){await auth(()=>api("POST","/admin/chat/patrol",data));await refresh();}
  return <section className="card owner-review">
    <header><h2>站长查阅</h2><p className="muted">私信、群聊与成人房的查阅操作均会留痕。</p></header>
    <fieldset disabled={busy} aria-label="站长查阅操作">
      <nav aria-label="查阅视图">
        <button aria-pressed={tab==="history"} onClick={()=>void run(async()=>{setTab("history");if(!rows)await history("","所有会话");})}>会话记录</button>
        <button aria-pressed={tab==="patrol"} onClick={()=>void run(async()=>{setTab("patrol");await refresh();})}>巡查与处置</button>
      </nav>
      {tab==="history"?<>
        <div className="or-toolbar"><div>{room&&<button className="or-link" onClick={()=>void run(()=>history("","所有会话",listPage))}>← 返回会话列表</button>}<h3>{title}</h3></div>
          {room!=="cv_adult_verified"&&<button className="btn small" onClick={()=>void run(()=>history("cv_adult_verified","成人聊天室"))}>成人聊天室</button>}</div>
        {!rows?<button className="btn primary" onClick={()=>void run(()=>history("","所有会话"))}>加载会话列表</button>:rows.length===0?<p className="or-empty">{room?"这个会话暂无消息":"暂无会话"}</p>:
        <ul className="or-list">{rows.map(r=>r.id?<li key={r.id}><button className="or-room" onClick={()=>void run(()=>history(r.id!,r.label||"会话记录"))}><span className="tag">{kinds[r.kind??""]??"会话"}</span><b>{r.label}</b><span aria-hidden="true">›</span></button></li>:
          <li key={r.seq} className="or-message"><div className="or-content"><div className="or-meta"><b>{r.name}</b><time dateTime={new Date(r.created_at).toISOString()}>{time(r.created_at)}</time><small>#{r.seq}</small>{!!r.recalled_at&&<span className="tag">已撤回</span>}</div>
            <p>{r.body||kinds[r.kind??""]||"消息"}</p>{r.reports&&<p>举报原因：{r.reports}</p>}
            {r.media_id&&<a href={"/api/v1/chat/media/"+r.media_id+"?review=1"} target="_blank" rel="noreferrer">查看附件 ↗</a>}</div>
            <div className="or-actions"><button className="btn small" onClick={()=>{const note=prompt("记录疑点（最多300字）");if(note?.trim())void run(async()=>{await update({action:"flag",room,seq:r.seq,note});setNotice("已加入待处理巡查记录");});}}>标记巡查</button>
            {(room==="cv_adult_verified"||room==="adult")&&!r.recalled_at&&<button className="btn small danger" onClick={()=>{if(confirm("撤回这条成人房消息？"))void run(async()=>{await auth(()=>api("POST",(room==="adult"?"/admin/night/chat-recall/"+r.seq:"/admin/chat/adult-group/"+r.seq+"/recall"),{}));await history(room,title,page);});}}>撤回</button>}</div></li>)}</ul>}
        {rows&&(page>0||rows.length===50)&&<div className="or-pages"><button className="btn small" disabled={!page} onClick={()=>void run(()=>history(room,title,page-50))}>上一页</button><span>第 {page/50+1} 页</span><button className="btn small" disabled={rows.length<50} onClick={()=>void run(()=>history(room,title,page+50))}>下一页</button></div>}
      </>:<>
        <form className="or-scan" onSubmit={e=>{e.preventDefault();void run(async()=>{const r=await auth(()=>api<{added:number}>("POST","/admin/chat/patrol/scan",{term:term.trim(),hours:Number(hours)}));await refresh();setNotice("新增 "+r.data.added+" 条待处理记录");});}}>
          <label>巡查关键词<input required maxLength={80} placeholder="输入要查找的文字" value={term} onChange={e=>setTerm(e.target.value)}/></label>
          <label>最近几小时<input required type="number" min="1" max="168" value={hours} onChange={e=>setHours(e.target.value)}/></label>
          <button className="btn primary" disabled={!term.trim()}>扫描消息</button></form>
        <div className="or-toolbar"><h3>待处理巡查记录 {queue&&<small>({queue.cases.length})</small>}</h3><button className="btn small" onClick={()=>void run(refresh)}>刷新</button></div>
        {queue&&<>{!queue.cases.length&&<p className="or-empty">暂无待处理记录</p>}{queue.cases.map(x=><article className="or-case" key={x.id}><small>消息 #{x.seq}</small><p>{x.note}</p><div className="or-actions"><button className="btn small" onClick={()=>void run(()=>history(x.room,x.room==="adult"?"成人聊天室":"巡查关联会话"))}>查看会话</button><button className="btn small" onClick={()=>void run(()=>update({action:"close",id:x.id}))}>结案</button><button className="btn small danger" onClick={()=>{const d=prompt("禁言天数（1–365）","3");if(d)void run(async()=>{await auth(()=>api("POST","/admin/chat/patrol/"+x.id+"/mute",{days:Number(d)}));await refresh();});}}>禁言并结案</button></div></article>)}
        <h3>禁言中 <small>({queue.mutes.length})</small></h3>{!queue.mutes.length&&<p className="or-empty">当前无人被禁言</p>}{queue.mutes.map(x=><article className="or-toolbar" key={x.sender}><div><b>{x.login_name}</b><p className="muted">至 {time(x.until_ms)}</p></div><button className="btn small" onClick={()=>void run(()=>update({action:"unmute",id:x.sender}))}>解除禁言</button></article>)}</>}
      </>}
    </fieldset>
    {busy&&<p role="status">正在处理…</p>}{error&&<p className="alert error" role="alert">{error}</p>}{notice&&<p className="alert ok" role="status">{notice}</p>}
  </section>;
}
