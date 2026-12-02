import {useEffect,useState} from "react";
import {api,errorText} from "../../api";
import {useReauth} from "./Reauth";
type Policy={hide:boolean;show_name:boolean;threshold:number;days:number};
export function ReportPolicy(){
  const auth=useReauth(),[p,set]=useState<Policy|null>(null),[note,msg]=useState("");
  useEffect(()=>{api<Policy>("GET","/admin/chat/report-policy").then(r=>set({...r.data,hide:!!r.data.hide,show_name:!!r.data.show_name})).catch(e=>msg(errorText(e)));},[]);
  return <section className="card"><h2>举报处理规则</h2>{p&&<form onSubmit={async e=>{e.preventDefault();try{await auth(()=>api("POST","/admin/chat/report-policy",p));msg("规则已保存");}catch(e){msg(errorText(e));}}}>
    <label><input type="checkbox" checked={p.hide} onChange={e=>set({...p,hide:e.target.checked})}/>举报后立即隐藏</label>
    <label><input type="checkbox" checked={p.show_name} onChange={e=>set({...p,show_name:e.target.checked})}/>移除提示显示举报人昵称</label>
    <label>每累计几条不同消息被举报后禁言（0 为关闭）<input required type="number" min="0" max="100" value={p.threshold} onChange={e=>set({...p,threshold:e.target.valueAsNumber})}/></label>
    <label>禁言天数<input required type="number" min="1" max="365" value={p.days} onChange={e=>set({...p,days:e.target.valueAsNumber})}/></label><button>保存</button></form>}{note&&<p role="status">{note}</p>}</section>;
}
