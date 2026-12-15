import { CalendarDays, ChevronDown, Clock, RefreshCw } from "lucide-react";

const phases = {
  waiting: ["Waiting to start", Clock],
  running: ["Running", CalendarDays],
  settling: ["Settling", RefreshCw],
  complete: ["Window complete", CalendarDays]
};
const outcomes = [
  ["linked", "Linked", "Matched to a test"],
  ["unlinked", "Unlinked", "Stored without a test"],
  ["excluded", "Excluded", "Ignored or superseded"],
  ["uncertain", "Uncertain", "Unclear timing or match"],
  ["pending", "Pending", "Within 2-hour retry window"],
  ["missing", "Missing", "Not found after 2 hours"]
];
const hasCounts = row => Number.isFinite(row?.seen) && outcomes.every(([key])=>Number.isFinite(row[key]));

export function isStudioAudit(data) {
  return Object.hasOwn(phases,data?.state) && hasCounts(data.totals) &&
    Array.isArray(data.channels) && data.channels.every(row=>hasCounts(row) && typeof row.channel==="string" &&
      [row.verifiedHours,row.expectedHours,row.partial].every(Number.isFinite)) &&
    Array.isArray(data.examples) && data.examples.every(item=>typeof item?.issue==="string" &&
      typeof item.channel==="string" && typeof item.title==="string");
}

function timestamp(value) {
  return value && <time dateTime={value}>{new Date(value).toLocaleString(undefined,{
    month:"short",day:"numeric",year:"numeric",hour:"numeric",minute:"2-digit",timeZone:"Europe/Istanbul"
  })}</time>;
}

function Outcomes({counts,compact=false}) {
  return <dl className={"audit-counts"+(compact?" compact":"")}>
    {outcomes.map(([key,label,description])=><div key={key}>
      <dt>{label}</dt>
      <dd className={counts[key]>0 ? "audit-"+key : ""}>{counts[key].toLocaleString()}</dd>
      {!compact && <dd>{description}</dd>}
    </div>)}
  </dl>;
}

function Channel({row}) {
  return <details className="audit-channel">
    <summary>
      <strong>{row.channel}</strong>
      <b>{row.verifiedHours} / {row.expectedHours} hours verified</b>
      <ChevronDown aria-hidden="true" size={15}/>
      <small>
        {row.lastVerifiedAt ? <>Last verified {timestamp(row.lastVerifiedAt)}</> : "Not yet verified"}
        {row.stale && <em>Stale</em>}
        {row.partial>0 && <em>{row.partial} partial {row.partial===1?"read":"reads"}</em>}
      </small>
      <small>{row.seen} seen{row.missing>0 && <em>{row.missing} missing</em>}</small>
    </summary>
    <Outcomes counts={row} compact/>
  </details>;
}

export default function StudioAudit({audit}) {
  const {state,day,totalDays,startedAt,endsAt,channels,totals,examples} = audit;
  const [phase,Icon] = phases[state];
  if(state==="waiting") return <section className="studio-audit" role="status">
    <h3><Icon size={16}/>{phase}</h3>
    <p>The 21 days begin when the extension first reads the Studio notification bell during a scan of all test types.</p>
  </section>;

  return <section className="studio-audit" aria-label="21-day verification">
    <h3><Icon size={16}/>{phase}
      {state==="running" && <strong>Day {day} of {totalDays}</strong>}
    </h3>
    {(startedAt || endsAt) && <p className="audit-dates">
      {startedAt && <>Started {timestamp(startedAt)}</>}
      {startedAt && endsAt && " · "}
      {endsAt && <>{state==="running"?"Ends":"Ended"} {timestamp(endsAt)}</>}
    </p>}
    {state==="settling" && <p>The observation window has ended. Final retries are still pending.</p>}

    <h3>Visible A/B notifications <strong>{totals.seen.toLocaleString()} seen</strong></h3>
    <p>{totals.seen ? "Distinct notifications seen in the Studio bell, not all YouTube tests." :
      "No A/B notifications observed in the Studio bell during this window."}</p>
    {totals.seen>0 && <Outcomes counts={totals}/>}
    {totals.linked>0 && <p>{totals.newlyLinked} linked records arrived during verification, {totals.previouslyLinked} were already stored. {totals.lateArrivals>0 && <strong>{totals.lateArrivals} arrived after the retry window.</strong>}</p>}

    <h3>Hourly verification</h3>
    <p>Each hour needs a complete bell read and delivery confirmation. Gaps are unknown, not zero finishes.</p>
    {channels.some(row=>row.stale) && <p role="status">A channel has no recent verified check. Keep Chrome running and check the account in <a href="/extension">Extension</a>.</p>}
    {channels.length ? channels.map(row=><Channel key={row.channel} row={row}/>) :
      <p role="status">No channel readings yet.</p>}

    {examples.length>0 && <>
      <h3>Notifications to check</h3>
      {examples.map(({channel,title,issue,firstSeenAt},index)=>
        <div className="audit-example" key={[channel,firstSeenAt,index].join(":")}>
          <strong>{title || "Untitled notification"}</strong>
          <p><em>{issue.replaceAll("_"," ")}</em> · {channel}
            {firstSeenAt && <> · First seen {timestamp(firstSeenAt)}</>}</p>
          <p>{issue === "uncertain" ? "The notification was seen, but its date or test match is unclear. Check History before recording another result." :
            issue === "unlinked" ? "Saved without a matching test. Check Possible finishes and History for this title." :
            "No matching delivery after two hours. Check the channel in Studio and retry the bell check."}</p>
        </div>)}
    </>}
  </section>;
}
