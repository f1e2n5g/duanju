import {useState} from "react";

export function PostSearch({scope,onSearch}:{scope:string;onSearch:(q:string)=>void}){
  const [draft,setDraft]=useState("");
  return <form role="search" className="post-search" onSubmit={e=>{e.preventDefault();onSearch(draft.trim());}}>
    <input type="search" aria-label={scope+"帖子搜索"} placeholder={"搜索"+scope+"帖子标题"} maxLength={100} value={draft} onChange={e=>{setDraft(e.target.value);if(!e.target.value)onSearch("");}}/>
    <button className="btn" type="submit">搜索</button>
  </form>;
}
