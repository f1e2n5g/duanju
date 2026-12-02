import { useEffect, useState } from "react";
import { Link } from "react-router";
import { api, errorText } from "../../api";
import { useReauth } from "./Reauth";

type Badge = { id?:string; name:string; image:string; cap:number; issued:number };
const blank:Badge = {name:"", image:"", cap:1, issued:0};
import { memberLevels } from "../../../shared/member-levels";
const titles = memberLevels.map(rank => rank.title);

export function AdminBadges() {
  const reauth = useReauth();
  const [rows,setRows] = useState<Badge[]>([]);
  const [form,setForm] = useState<Badge|null>(null);
  const [message,setMessage] = useState("");
  const [busy,setBusy] = useState(false);
  async function refresh() {
    const r = await api<Badge[]>("GET","/admin/badges");
    setRows(r.data);
  }
  useEffect(()=>{void refresh().catch(e=>setMessage(errorText(e)));},[]);
  async function save() {
    if (!form) return;
    setBusy(true);
    try {
      const {id,name,image,cap}=form;
      await reauth(()=>api("POST","/admin/badges",{id,name,image,cap}));
      setForm(null);
      await refresh();
      setMessage("徽章已保存");
    } catch(e){setMessage(errorText(e));} finally {setBusy(false);}
  }
  return <div className="stack"><h1>徽章管理</h1>
    <section className="card stack"><h2>工作人员荣誉徽章</h2><div className="row"><img src="/icons/staff-curtain-star.webp" width="48" height="48" alt=""/><b>守幕之星</b><span>自动授予所有在职工作人员</span></div></section>
    <section className="card stack"><h2>限量与成就徽章</h2>
      <div className="row"><button className="btn primary" disabled={busy} onClick={()=>{setForm(blank);setMessage("");}}>创建徽章</button>
      <Link className="btn" to="/admin/members">选择会员授予或收回</Link></div>
      {rows.map(b=><div key={b.id} className="row"><img src={b.image} width={48} height={48} alt=""/><b>{b.name}</b><span>已发 {b.issued} / {b.cap}</span><button className="btn small" disabled={busy} onClick={()=>{setForm(b);setMessage("");}}>编辑</button></div>)}
      {form && <form key={form.id??"new"} className="stack" onSubmit={e=>{e.preventDefault();void save();}}>
        <label>名称 <input required maxLength={32} value={form.name} onChange={e=>setForm({...form,name:e.target.value})}/></label>
        <label>发放上限 <input type="number" required min={Math.max(1,form.issued)} max={100000} value={form.cap} onChange={e=>setForm({...form,cap:Number(e.target.value)})}/></label>
        {form.image && <img src={form.image} alt="徽章预览" width={96} height={96} style={{objectFit:"contain"}}/>}
        <label>图片（PNG / WebP，最多 100 KB）<input type="file" accept="image/png,image/webp" onChange={e=>{
          const file=e.target.files?.[0]; if(!file)return;
          if(file.size>102400||!["image/png","image/webp"].includes(file.type)){setMessage("请选择 100 KB 以内的 PNG 或 WebP 图片");return;}
          const reader=new FileReader();setBusy(true);reader.onload=()=>setForm(f=>f?{...f,image:String(reader.result)}:null);reader.onerror=()=>setMessage("读取图片失败");reader.onloadend=()=>setBusy(false);reader.readAsDataURL(file);
        }}/></label>
        <div className="row"><button className="btn primary" disabled={busy||!form.image||!form.name.trim()}>保存徽章</button><button className="btn" type="button" disabled={busy} onClick={()=>setForm(null)}>取消</button></div>
      </form>}<span role="status">{message}</span>
    </section><section className="card stack"><h2>等级徽章</h2><div className="row" style={{flexWrap:"wrap"}}>{titles.map((name,i)=><div key={name}><img src={`/icons/rank-${i+1}.webp`} alt="" width={64} height={64}/><div>Lv.{i+1} {name}</div></div>)}</div></section>
  </div>;
}
