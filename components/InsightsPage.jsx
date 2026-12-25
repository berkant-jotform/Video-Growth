"use client";

import { useEffect, useMemo, useState } from "react";
import { ArrowRight, BarChart3, CircleDashed, RefreshCw, TrendingDown, TrendingUp } from "lucide-react";
import AppShell from "@/components/AppShell.jsx";
import { buildInsights, guessPairs, MIN_TESTS } from "@/lib/insights.mjs";
import { titlePrompt } from "@/lib/title-ideas.mjs";

const PERIODS = [["0", "All time"], ["365", "Last 12 months"], ["180", "Last 6 months"]];
const FEW = `Fewer than ${MIN_TESTS} tests`;
const NO_ANSWER = { above: "Mostly no answer", below: "Mostly an answer", unclear: "Could go either way", few: FEW };
const CHALLENGER = { above: "B usually does better", below: "A usually does better", unclear: "Too close to call", few: FEW };
const PATTERN = { above: "Did better", below: "Did worse", unclear: "No clear effect", few: FEW };
const WORTH = { above: "Worth testing", below: "Low chance of an answer", unclear: "Could go either way", few: FEW };
const lower = text => text[0].toLowerCase() + text.slice(1);
const percent = value => `${Math.round(value * 100)}%`;

export default function InsightsPage({ session }) {
  const [tests, setTests] = useState(null);
  const [days, setDays] = useState("0");
  const [error, setError] = useState("");

  async function load(signal) {
    setError("");
    try {
      const response = await fetch("/api/insights", { cache: "no-store", signal });
      const payload = await response.json().catch(() => ({}));
      if (!response.ok || !Array.isArray(payload.tests)) throw new Error(payload.error || "Insights unavailable.");
      setTests(payload.tests);
    } catch (loadError) {
      if (!signal?.aborted) setError(loadError.message || "Could not load insights.");
    }
  }

  useEffect(() => {
    const controller = new AbortController();
    load(controller.signal);
    return () => controller.abort();
  }, []);

  const scoped = useMemo(() => {
    if (!tests || days === "0") return tests || [];
    const since = new Date(Date.now() - Number(days) * 86400000).toISOString().slice(0, 10);
    return tests.filter(item => item.finished >= since);
  }, [tests, days]);
  const insights = useMemo(() => buildInsights(scoped), [scoped]);
  const pairs = useMemo(() => guessPairs(scoped), [scoped]);
  const rows = key => insights.channels.filter(item => item[key]).map(item => ({ name: item.name, rate: item[key] }));

  return (
    <AppShell session={session} active="insights">
      <main className="workspace insights" aria-busy={!tests && !error}>
        <header className="insights-head">
          <div>
            <h1><BarChart3 size={24} /> Insights</h1>
            <p>{insights.total} finished tests. Dot: what happened. Line: where the true rate likely sits. If the line crosses 50%, the tests cannot tell yet.</p>
          </div>
          <label>Period
            <select value={days} onChange={event => setDays(event.target.value)}>
              {PERIODS.map(([value, label]) => <option key={value} value={value}>{label}</option>)}
            </select>
          </label>
        </header>
        {error ? <div className="error-banner" role="alert">{error}
          <button type="button" className="secondary-button compact-button" onClick={() => load()}><RefreshCw size={15} /> Retry</button>
        </div> : null}
        <WorthTesting />
        {!tests && !error ? <div className="empty-state" role="status">Loading finished tests...</div> : null}
        {tests && !insights.total ? <div className="empty-state">No finished tests in this period.</div> : null}
        {insights.total ? <>
          <Section title="Tests that ended without an answer"
            note="YouTube found too few views or impressions, or no difference it could trust.">
            <RateTable label="Channel" rows={[{ name: "All channels", rate: insights.noAnswer }, ...rows("noAnswer")]} words={NO_ANSWER} />
          </Section>
          {insights.challenger ? <Section title="How often B beats A"
            note="Two-option tests with complete watch-time shares. A higher share is not a YouTube win, only the option that did better.">
            <RateTable label="Channel" rows={[{ name: "All channels", rate: insights.challenger }, ...rows("challenger")]} words={CHALLENGER} />
          </Section> : null}
          {insights.patterns.length ? <Section title="What better titles have in common"
            note={`From ${insights.titled} title tests. Options are compared only inside the same test. The line is a stricter 99% range because many patterns are checked.`}>
            <RateTable label="A title that" rows={insights.patterns.map(item => ({ name: item.label, rate: item.rate }))} words={PATTERN} />
          </Section> : null}
          {pairs.length ? <GuessGame pairs={pairs} /> : null}
        </> : null}
      </main>
    </AppShell>
  );
}

function WorthTesting() {
  const [link, setLink] = useState("");
  const [state, setState] = useState({});

  async function check(event) {
    event.preventDefault();
    setState({ busy: true });
    try {
      const response = await fetch("/api/worth-testing?video=" + encodeURIComponent(link), { cache: "no-store" });
      const payload = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(payload.error || "The check is unavailable.");
      setState({ result: payload });
    } catch (checkError) {
      setState({ error: checkError.message });
    }
  }
  const { busy, error, result } = state;
  return (
    <Section title="Worth testing?" note="Looks at your 30 past tests on videos with the most similar daily views, and how many gave an answer.">
      <form className="insight-check" onSubmit={check}>
        <input type="text" value={link} onChange={event => setLink(event.target.value)} aria-label="YouTube video link" placeholder="Paste a YouTube video link" required />
        <button type="submit" className="primary-button" disabled={busy}>{busy ? "Checking..." : "Check"}</button>
      </form>
      <div role="status">
        {error ? <p>{error}</p> : null}
        {result ? <>
          <p><strong>{result.title}</strong>: about {result.perDay.toLocaleString("en-US")} views a day since it was published.</p>
          {result.rate ? <RateTable label="Similar past tests" rows={[{ name: "Gave an answer", rate: result.rate }]} words={WORTH} />
            : <p>No past tests to compare with yet.</p>}
          <TitleIdeas title={result.title} ideas={result.ideas} />
        </> : null}
      </div>
    </Section>
  );
}

function TitleIdeas({ title, ideas }) {
  const [copied, setCopied] = useState("");
  const { similar, add, drop } = ideas;
  return (
    <div className="insight-ideas">
      <h3>Ideas for title B</h3>
      {similar.length ? <ul>{similar.map(item => <li key={item.id}><strong>{item.better}</strong> got {percent(item.share)} of the watch time against “{item.other}”</li>)}</ul>
        : <p>No past title test shares a topic word with this one.</p>}
      {add.map(item => <p key={item.label}>Try one that: {lower(item.label)}. It did better in {item.rate.hits} of {item.rate.total} tests.</p>)}
      {drop.map(item => <p key={item.label}>Try one without this: {lower(item.label)}. It did better in only {item.rate.hits} of {item.rate.total} tests.</p>)}
      {!add.length && !drop.length ? <p>No title pattern is proven yet for this one.</p> : null}
      <button type="button" className="secondary-button compact-button" onClick={() => navigator.clipboard.writeText(titlePrompt(title, ideas))
        .then(() => setCopied("Copied. Paste it into Claude or ChatGPT."), () => setCopied("Could not copy. Try again."))}>Copy a prompt for 5 titles</button>
      <span role="status">{copied}</span>
    </div>
  );
}

function Section({ title, note, children }) {
  return <section className="insight-section"><h2>{title}</h2><p>{note}</p>{children}</section>;
}

function RateTable({ label, rows, words }) {
  return (
    <table className="insight-table">
      <thead>
        <tr>
          <th scope="col">{label}</th>
          <th aria-hidden="true"><span className="insight-axis"><i>0%</i><i>50%</i><i>100%</i></span></th>
          <th scope="col">Tests</th>
          <th scope="col">Reading</th>
        </tr>
      </thead>
      <tbody>
        {rows.map(({ name, rate }) => {
          const Icon = rate.verdict === "above" ? TrendingUp : rate.verdict === "below" ? TrendingDown : CircleDashed;
          return (
            <tr key={name} className={rate.verdict}>
              <th scope="row">{name}</th>
              <td aria-hidden="true"><span className="insight-plot"
                style={{ "--rate": rate.rate * 100, "--low": rate.low * 100, "--high": rate.high * 100 }} /></td>
              <td><strong>{percent(rate.rate)}</strong> <span>{rate.hits} of {rate.total}</span>
                <small>likely {percent(rate.low)} to {percent(rate.high)}</small></td>
              <td><Icon size={15} /> {words[rate.verdict]}</td>
            </tr>
          );
        })}
      </tbody>
    </table>
  );
}

function GuessGame({ pairs }) {
  const [round, setRound] = useState(null);
  const [guess, setGuess] = useState("");
  const [score, setScore] = useState({ right: 0, total: 0 });

  function next() {
    const pair = pairs[Math.floor(Math.random() * pairs.length)];
    setRound({ ...pair, options: Math.random() < 0.5 ? pair.options : [...pair.options].reverse() });
    setGuess("");
  }
  useEffect(next, [pairs]);
  if (!round) return null;

  const best = round.options[0].share > round.options[1].share ? round.options[0].slot : round.options[1].slot;
  function pick(slot) {
    setGuess(slot);
    setScore(({ right, total }) => ({ right: right + (slot === best ? 1 : 0), total: total + 1 }));
  }
  return (
    <Section title="Guess the better title" note={`A real past test from ${round.channel}. Which title got more watch time?`}>
      <div className="insight-guess">
        {round.options.map(option => (
          <button type="button" key={option.slot} aria-pressed={guess === option.slot} disabled={Boolean(guess)}
            className={guess && option.slot === best ? "best" : ""} onClick={() => pick(option.slot)}>
            <span>{option.title}</span>
            {guess ? <strong>{(option.share * 100).toFixed(1)}%</strong> : null}
          </button>
        ))}
      </div>
      <div className="insight-score" role="status">
        <span>{guess ? guess === best ? "Right." : "The other one did better." : ""} {score.total
          ? `${score.right} of ${score.total} right. A coin flip gets half.` : ""}</span>
        {guess ? <button type="button" className="secondary-button compact-button" onClick={next}>Next pair <ArrowRight size={15} /></button> : null}
      </div>
    </Section>
  );
}
