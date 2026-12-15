"use client";

import { useEffect, useState } from "react";
import { AlertTriangle, Check, CircleStop, Clock, Copy, RefreshCw, X } from "lucide-react";
import { DetectorDialog } from "./DetectorDialog.jsx";

const labels = {
  running:"Checking", claimed:"Starting", queued:"Waiting for browser", complete:"Complete",
  partial:"Needs attention", failed:"Failed", interrupted:"Interrupted", cancelled:"Stopped", cancel_requested:"Stopping"
};
const pending = e => ["running","claimed","queued","cancel_requested"].includes(e.state);
const when = at => new Date(at).toLocaleString(undefined,{month:"short",day:"numeric",hour:"numeric",minute:"2-digit"});
const scope = entry => entry.knownScope
  ? (entry.channels.join(", ") || "All configured channels")+" · "+entry.type+" tests"
  : "Scope not recorded";

function Entry({event}) {
  const [copy,setCopy] = useState("");
  const problem = event.issues.length > 0;
  const Icon = problem ? AlertTriangle : event.state==="complete" ? Check : pending(event) ? Clock : CircleStop;
  const duration = Math.max(0,Math.round((Date.parse(event.end)-Date.parse(event.at))/1000));
  const label = labels[event.state] || "Unverified";
  async function copyDetails() {
    try {
      await navigator.clipboard.writeText([event.kind+" · "+label, event.id, event.at, scope(event),
        ...event.facts,...event.issues.map(i=>i.title)].join("\n"));
      setCopy("Copied");
    } catch {setCopy("Select the reference to copy it manually.");}
  }
  return <li className={problem?"problem":event.state==="complete"?"complete":""}>
    <Icon size={17}/>
    <div>
      <header><strong>{event.kind}</strong><b>{label}</b></header>
      <div className="event-meta">{when(event.at)}{event.actor && " · "+event.actor}
        {event.end && event.at!==event.end && Number.isFinite(duration) ? " · "+duration+"s" : ""}
        {pending(event) && event.percent>0 ? " · "+event.percent+"%" : ""}</div>
      <p>{scope(event)}</p>
      {event.facts.length>0 && <p className="event-meta">{event.facts.join(" · ")}</p>}
      {event.issues.map(issue=><div className="event-issue" key={issue.title}>
        <strong>{issue.title}{issue.channels?.length ? ": "+issue.channels.join(", ") : ""}</strong>
        <p>{issue.fix}</p>
        {issue.href && <a href={issue.href}>Open {issue.href.slice(1)}</a>}
      </div>)}
      <details><summary>Check reference</summary>
        <code>{event.id}</code>
        <button type="button" onClick={copyDetails}><Copy size={13}/>Copy summary</button>
        <span role="status">{copy}</span>
      </details>
    </div>
  </li>;
}

export default function CheckActivity({onClose,busy}) {
  const [events,setEvents] = useState(null);
  const [error,setError] = useState("");
  const [problems,setProblems] = useState(false);
  const [retry,setRetry] = useState(0);
  const [loading,setLoading] = useState(false);
  useEffect(()=>{
    const controller = new AbortController();
    let timer,reading=false;
    async function load(){
      if(reading || controller.signal.aborted) return;
      clearTimeout(timer);
      if(document.hidden) return;
      reading=true;
      setLoading(true);
      let delay=busy?5000:30000;
      try{
        const res=await fetch("/api/scan/activity",{cache:"no-store",signal:AbortSignal.any([controller.signal,AbortSignal.timeout(12000)])});
        const data=await res.json();
        if(!res.ok || !Array.isArray(data.events)) throw new Error();
        if(controller.signal.aborted)return;
        setEvents(data.events);
        setError("");
        if(data.events.some(pending))delay=5000;
      }catch{
        if(!controller.signal.aborted)setError("Activity could not refresh. Check your connection and sign-in.");
      }finally{
        reading=false;
        if(!controller.signal.aborted){setLoading(false); timer=setTimeout(load,delay);}
      }
    }
    load();
    document.addEventListener("visibilitychange",load);
    return ()=>{controller.abort(); clearTimeout(timer); document.removeEventListener("visibilitychange",load);};
  },[busy,retry]);
  const shown=(events || []).filter(e=>!problems || e.issues.length);
  return <DetectorDialog panel label="Check activity" onClose={onClose}>
    <section className="scan-tools-sheet activity-sheet">
      <header>
        <h2>Check activity</h2>
        <button type="button" className="icon-button" title="Refresh activity" onClick={()=>setRetry(n=>n+1)} disabled={loading}>
          <RefreshCw size={16} className={loading?"is-syncing":""}/>
        </button>
        <button type="button" className="icon-button" title="Close activity" onClick={onClose}><X size={18}/></button>
      </header>
      <div className="activity-filters">
        <button aria-pressed={!problems} onClick={()=>setProblems(false)}>Recent checks</button>
        <button aria-pressed={problems} onClick={()=>setProblems(true)}>Issues only</button>
        <a href="/notifications">Scheduled checks</a>
      </div>
      {error && <p role="alert">{error}</p>}
      {!events && !error && <p role="status">Loading activity...</p>}
      {events && !shown.length && <p role="status">{problems?"No issues in recent checks.":"No recent checks recorded."}</p>}
      <ol>{shown.map(e=><Entry key={e.kind+e.id+e.at} event={e}/>)}</ol>
    </section>
  </DetectorDialog>;
}
