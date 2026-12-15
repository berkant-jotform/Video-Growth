"use client";

import { useEffect, useRef, useState } from "react";
import { Activity, ArrowRight, CheckCircle2, ChevronDown, CircleAlert, Clock3, History, Inbox, Radio, ScanEye } from "lucide-react";
import { canonicalChannelName } from "@/lib/channels.mjs";
import { channelProof, coverageReceipts } from "@/lib/channel-receipts.mjs";
import { HISTORICAL_MANUAL_DAYS } from "@/lib/manual-checks.mjs";
import { reviewChannel, reviewHref, reviewType } from "@/lib/review-session.mjs";

function Count({value}) {
  const last = useRef(0);
  const span = useRef(null);
  useEffect(() => {
    const node = span.current;
    const start = performance.now();
    const from = last.current;
    let frame;
    function draw(t) {
      const progress = Math.min(1, Math.max(0, (t-start)/520));
      last.current = Math.round(from + (value-from)*(1-(1-progress)**3));
      node.textContent = String(last.current);
      if (progress < 1) frame = requestAnimationFrame(draw);
    }
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
      node.textContent = String(value);
      last.current = value;
    } else draw(start);
    return () => cancelAnimationFrame(frame);
  }, [value]);
  return <strong ref={span} aria-hidden="true">{value}</strong>;
}

export function ReviewMetrics({channel, testType, runs, today, matchesView, selected, select, loading}) {
  const metrics = [
    ["actionable", "Ready to review", CheckCircle2, "green"],
    ["studio_inbox", "Studio only", Inbox, "blue"],
    ["observed", "Observed changes", ScanEye, "muted"],
    ["past_due_check", "Manual checks", Clock3, "amber"],
    ["monitoring", "Monitoring", Radio, "muted"],
    ["historical_manual", `Manual ${HISTORICAL_MANUAL_DAYS}d+`, History, "muted",
      `Historical manual checks started at least ${HISTORICAL_MANUAL_DAYS} days ago (Istanbul)`]
  ];
  const counts = Object.fromEntries(metrics.map(([id]) => [id, runs.filter(run => matchesView(run, id, today)).length]));
  const possible = runs.filter(run => run.queueStatus === "possible_finish").length;
  return <div className="pulse-metrics" aria-label="Queue views">
    {metrics.map(([id, name, Icon, tone, title]) => (
      <button key={id} title={title} aria-pressed={selected === id}
        style={{"--tone":"var(--"+tone+")", paddingBlock:8, gap:"4px 8px", minHeight:44}}
        disabled={loading} aria-label={name + ": " + counts[id]} onClick={() => select(id)}>
        <span><Icon size={16} />{name}</span>
        {loading ? <span className="count-wait"/> : <Count value={counts[id]} />}
      </button>
    ))}
    {possible > 0 && !loading && <button type="button" className="fc-possible" aria-pressed={selected === "possible_finish"}
      onClick={() => select("possible_finish")}><CircleAlert size={15}/>{possible} possible</button>}
    <a href={reviewHref(channel, testType)} className="pulse-review">Review session{loading ? "" : " (" + counts.actionable + ")"} <ArrowRight size={16} /></a>
  </div>;
}

function time(value) {
  return new Date(value).toLocaleTimeString([], {hour:"2-digit",minute:"2-digit"});
}

export function StudioPulse({devices, channels, watchers, loading, type = "all", runs = []}) {
  const [open, setOpen] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const interval = setInterval(() => setNow(Date.now()), 60000);
    return () => clearInterval(interval);
  }, []);
  const latest = coverageReceipts(devices, now);
  const rows = channels.map(channel => {
    const watcher = watchers.find(w => canonicalChannelName(w.label) === canonicalChannelName(channel));
    const id = watcher?.channelId || watcher?.url?.match(/channel\/([^/?#]+)/)?.[1];
    const receipt = channelProof(latest, channel, id, type);
    // Bucket actual hours, not the last N requests. Missing periods stay blank.
    const history = Array(24).fill(null);
    for (const device of devices) {
      for (const r of device.scanHistory || []) {
        if (id ? r.expectedChannelId !== id : r.channel !== channel) continue;
        if (r.scope?.testType && r.scope.testType !== "all" && r.scope.testType !== type) continue;
        const date = Date.parse(r.checkedAt);
        const index = 23 - Math.floor((now - date)/3600000);
        if (!Number.isFinite(date) || index < 0 || index > 23) continue;
        if (!history[index] || Date.parse(history[index].checkedAt) < date) history[index] = r;
      }
    }
    const label = receipt?.committed ? receipt.readMethod === "empty" ? "Verified empty" : "Verified"
      : receipt?.deferred ? "Delivery pending" : receipt?.error || "No recent read";
    const scoped = runs.filter(run => reviewChannel(run) === canonicalChannelName(channel) && (type === "all" || reviewType(run) === type));
    return {channel,receipt,history,label,
      possible: scoped.filter(run => run.queueStatus === "possible_finish").length,
      confirmed: scoped.filter(run => run.queueStatus === "confirmed_finished").length};
  });
  const verified = rows.filter(r => r.receipt?.committed).length;
  return <section className="studio-pulse">
    <button aria-expanded={open} onClick={() => setOpen(v=>!v)} className="pulse-toggle">
      <span><Activity size={17}/>Studio coverage</span>
      <b>{loading ? "Checking" : rows.length ? verified + " of " + rows.length + " verified" : "Setup needed"}</b>
      <span className="receipt-tags">{rows.map(({channel,receipt,label}) =>
        <span key={channel} className={receipt?.committed ? "verified" : ""} title={label}>
          {receipt?.committed ? <CheckCircle2 size={14}/> : <CircleAlert size={14}/>}
          {channel}{receipt?.checkedAt && <small>{time(receipt.checkedAt)}</small>}
        </span>)}</span>
      <ChevronDown size={16}/>
    </button>
    {open && <div className="pulse-detail">
      <table><thead><tr><th>Channel</th><th>Last 24 hours</th><th>Latest read</th><th>New signals</th><th>Seen</th><th>Pending</th><th>Possible in queue</th><th>Confirmed in queue</th></tr></thead>
      <tbody>{rows.map(({channel,receipt:r,history,label,possible,confirmed}) => <tr key={channel}>
        <th>{channel}</th>
        <td><div className="read-history" aria-label={history.filter(h=>h?.committed).length+" hours with verified reads"}>
          {history.map((h,i) => <i key={i} className={!h ? "idle" : h.committed ? "verified" : "incomplete"}
            style={{"--slot":i}} title={h ? time(h.checkedAt)+" · "+(h.error || h.status) : "No recorded read"}/>)}
        </div></td>
        <td>{label}{r && " · "+time(r.checkedAt)}</td>
        <td>{r?.accepted ?? "-"}</td><td>{r?.duplicate ?? "-"}</td><td>{r?.deferred ?? "-"}</td>
        <td>{possible}</td><td>{confirmed}</td>
      </tr>)}</tbody></table>
      <a href="/extension">Manage Studio channels <ArrowRight size={14}/></a>
    </div>}
  </section>;
}
