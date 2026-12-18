"use client";

import { useEffect, useState } from "react";
import { AlertTriangle, Check, CircleStop, Clock, Copy, RefreshCw, X } from "lucide-react";
import { DetectorDialog } from "./DetectorDialog.jsx";
import StudioAudit, { isStudioAudit } from "./StudioAudit.jsx";
import { CaseFacts } from "./FinishCase.jsx";
import { reviewChannel, reviewResultLabel } from "@/lib/review-session.mjs";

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
        ...event.facts,...event.issues.map(i=>[i.title, i.channels?.join(", "), i.fix].filter(Boolean).join(": "))].join("\n"));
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
        {issue.sources?.length > 0 && <details>
          <summary>{issue.kind === "yearless" ? "Example source rows" : "Affected tabs by row count"}</summary>
          {issue.sources.map((source,index) => <p key={index}>{source}</p>)}
        </details>}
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

export default function CheckActivity({onClose,busy,runs=[]}) {
  const [events,setEvents] = useState(null);
  const [error,setError] = useState("");
  const [view,setView] = useState("recent");
  const [audit,setAudit] = useState(null);
  const [caseStats,setCaseStats] = useState(null);
  const verifying = view==="audit";
  const problems = view==="issues";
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
      let delay=verifying?120000:busy?5000:30000;
      try{
        const res=await fetch(verifying?"/api/scan/audit":"/api/scan/activity",{cache:"no-store",signal:AbortSignal.any([controller.signal,AbortSignal.timeout(12000)])});
        const data=await res.json();
        if(!res.ok || !(verifying?isStudioAudit(data):Array.isArray(data?.events))) throw new Error();
        if(controller.signal.aborted)return;
        if(verifying) setAudit(data);
        else {
          setEvents(data.events);
          setCaseStats(data.cases || null);
          if(data.events.some(pending))delay=5000;
        }
        setError("");
      }catch{
        if(!controller.signal.aborted)setError((verifying?"Verification":"Activity")+" could not refresh. Check your connection and sign-in.");
      }finally{
        reading=false;
        if(!controller.signal.aborted){setLoading(false); timer=setTimeout(load,delay);}
      }
    }
    load();
    document.addEventListener("visibilitychange",load);
    return ()=>{controller.abort(); clearTimeout(timer); document.removeEventListener("visibilitychange",load);};
  },[busy,retry,verifying]);
  const shown=verifying?[]:(events || []).filter(e=>!problems || e.issues.length);
  const cases = runs.filter(run => run.caseId && (run.queueStatus === "possible_finish" ||
    (run.queueStatus === "confirmed_finished" && run.caseReason)));
  return <DetectorDialog panel label="Check activity" onClose={onClose}>
    <section className="scan-tools-sheet activity-sheet">
      <header>
        <h2>Check activity</h2>
        <button type="button" className="icon-button" title={verifying?"Refresh verification":"Refresh activity"} onClick={()=>setRetry(n=>n+1)} disabled={loading}>
          <RefreshCw size={16} className={loading?"is-syncing":""}/>
        </button>
        <button type="button" className="icon-button" title="Close activity" onClick={onClose}><X size={18}/></button>
      </header>
      <div className="activity-filters">
        <div className="activity-views" role="group" aria-label="Activity view">
          {[["recent","Recent checks"],["issues","Issues only"],["audit","21-day verification"]].map(([key,label])=>
            <button type="button" key={key} aria-pressed={view===key} onClick={()=>{
              if(verifying !== (key==="audit")) setError("");
              setView(key);
            }}>{label}</button>)}
        </div>
        <a href="/notifications">Scheduled checks</a>
      </div>
      {error && <p role="alert">{error}{(verifying?audit:events) && " Showing the last available data."}</p>}
      {verifying ? (
        audit ? <StudioAudit audit={audit}/> : !error && <p role="status">Loading verification...</p>
      ) : <>
        {caseStats?.attention > 0 && <p role="alert">{caseStats.attention} deliveries failed or could not be confirmed in the last 24 hours. Check the destination before resending.</p>}
        {!problems && <details className="fc-activity">
          <summary>Finish case activity ({cases.length} open)</summary>
          {caseStats && <p>Now: {caseStats.verifying} verifying, {caseStats.queued} notifications pending.
            Last 24 hours: {caseStats.verified} verified on test pages, {caseStats.dismissed} marked already handled or still running.</p>}
          {cases.map(run => <div key={run.caseId}>
            <strong>{reviewChannel(run)} · {run.queueStatus === "possible_finish" ? reviewResultLabel(run) : "Confirmed finish"}</strong>
            <p>{run.videoTitle || run.currentYoutubeTitle || run.videoId || "Unidentified Studio signal"}</p>
            <CaseFacts run={run}/>
          </div>)}
          <a href="/history">Resolved cases and reviewer decisions</a>
        </details>}
        {!events && !error && <p role="status">Loading activity...</p>}
        {events && !shown.length && <p role="status">{problems?"No issues in recent checks.":"No recent checks recorded."}</p>}
        <ol>{shown.map(e=><Entry key={e.kind+e.id+e.at} event={e}/>)}</ol>
      </>}
    </section>
  </DetectorDialog>;
}
