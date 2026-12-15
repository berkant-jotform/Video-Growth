import assert from "node:assert/strict";
import test from "node:test";
import { planHistoricalBellReplays } from "../lib/historical-bell-replay.mjs";

const original = "How to Add a Date Picker to Your Form";
const birthTitle = "How to Add a Birth Date Picker Widget to Your Form";
const channel = "UCfixtureChannel12345678";
const reviewed = "UqmjcMjaH08";
const bad = "dLqYabkbM6U";
const page = id => "https://studio.youtube.com/video/" + id + "/edit";
const common = { channel_id:channel, verified_channel_id:channel, youtube_channel_id:channel,
  event_count:"1", manual:false, historical_title:original };

const target = Object.freeze({ ...common, source_kind:"title", test_id:"picker", test_run_id:"reviewed-run",
  test_type:"title", event_id:"legacy", source:"studio_page_status", processing_status:"ignored",
  matched_confidence:"filtered_noise", raw_text:"A/B Testing titles Results ready", notification_url:page(reviewed),
  video_id:reviewed, event_video_id:reviewed, first_seen:"2026-11-20T11:00:58Z", observed_at:"2026-11-25T10:36:00Z",
  has_decision:true, action_id:"decision-b", action_at:"2026-11-25T12:12:00Z", action:"B",
  current_youtube_title:"The new title" });
const source = Object.freeze({ ...common, source_kind:"app_registry", test_id:"search", test_run_id:"replay-run",
  test_type:"unknown", event_id:"bell", source:"studio_accessibility_label", processing_status:"matched",
  video_id:bad, event_video_id:bad, search_origin:"youtube_search", search_title:birthTitle, evidence_video_id:"",
  raw_text:"A/B test performed well for all " + original + ": Results with very similar performance.",
  observed_at:"2026-12-15T09:00:00Z", notification_age:{label:"3 weeks ago",days:21}, has_decision:false });
const birth = Object.freeze({ ...target, test_id:"birth", test_run_id:"birth-run", event_id:"birth-page",
  video_id:bad, event_video_id:bad, notification_url:page(bad), historical_title:birthTitle,
  first_seen:"2026-11-01T11:00:00Z", observed_at:"2026-11-09T08:00:00Z",
  action_id:"decision-a", action_at:"2026-11-09T10:00:00Z", action:"A" });

test("only the exact original title qualifies, never the Birth Date Picker search ID", () => {
  for (const rows of [[birth,source,target], [target,birth,source], [source,target]]) {
    const plans = planHistoricalBellReplays(Object.freeze(rows));
    assert.equal(plans.length, 1);
    assert.equal(plans[0].source, source);
    assert.equal(plans[0].target, target);
    assert.equal(source.video_id, bad);
    assert.equal(target.processing_status, "ignored");
  }
  assert.deepEqual(planHistoricalBellReplays([birth,source]), []);
  const unlinked = {...source, historical_title:null, notification_age:JSON.stringify(source.notification_age)};
  assert.deepEqual(planHistoricalBellReplays([unlinked,target]), [{source:unlinked,target}]);
});

test("a replay requires one undecided search-only bell without direct or conflicting evidence", () => {
  for (const change of [
    {source_kind:"title"}, {source:"studio_page_status"}, {processing_status:"ignored"}, {event_count:2},
    {has_decision:true}, {action_id:"other"}, {manual:true}, {matched_confidence:"manual_link"},
    {reviewed_at:target.action_at}, {search_origin:null}, {search_title:original}, {possible_retest:true},
    {evidence_video_id:reviewed}, {evidence_video_id:bad}, {event_video_id:reviewed}, {notification_url:page(bad)},
    {video_id:"",event_video_id:""}, {channel_id:channel.toLowerCase()}, {youtube_channel_id:"UCother"},
    {test_type:"thumbnail"}, {explicit_type:"thumbnail"}, {raw_text:"Thumbnail " + source.raw_text},
    {raw_text:source.raw_text.replace(original,birthTitle)}, {raw_text:source.raw_text.replace("Your","your")},
    {raw_text:source.raw_text.split(":")[0]}, {raw_text:source.raw_text.repeat(2)}
  ]) assert.deepEqual(planHistoricalBellReplays([{...source,...change},target]), [], JSON.stringify(change));
  const {evidence_video_id, ...missingProvenance} = source;
  assert.deepEqual(planHistoricalBellReplays([missingProvenance,target]), []);
});

test("only independent reviewed title evidence with the exact filtered-noise edit page can anchor", () => {
  for (const change of [
    {source:"studio_bell"}, {processing_status:"matched"}, {matched_confidence:"manual_ignore"},
    {matched_confidence:null}, {manual:true}, {manual:undefined}, {manually_ignored:true}, {event_count:2},
    {raw_text:"A/B Testing thumbnails Results ready"}, {raw_text:target.raw_text + " tomorrow"},
    {notification_url:page(bad)}, {notification_url:page(reviewed) + "?other=1"},
    {notification_url:page(reviewed).replace("studio.youtube.com","studio.youtube.com.invalid")},
    {notification_url:""}, {event_video_id:bad}, {evidence_video_id:bad}, {search_origin:"youtube_search"},
    {verified_channel_id:""}, {verified_channel_id:channel.toLowerCase()}, {channel_id:"UCother"},
    {test_type:"thumbnail"}, {explicit_type:"thumbnail"}, {has_decision:false}, {action_id:""},
    {historical_title:birthTitle}, {historical_title:null}, {historical_title:original + "!"},
    {test_id:source.test_id}, {test_run_id:source.test_run_id}, {event_id:source.event_id}
  ]) assert.deepEqual(planHistoricalBellReplays([source,{...target,...change}]), [], JSON.stringify(change));
});

test("the age bucket overlaps the reviewed run and ends before its decision", () => {
  for (const change of [
    {notification_age:null}, {notification_age:"invalid"}, {notification_age:"2 weeks ago"},
    {notification_age:"4 weeks ago"}, {observed_at:"invalid"}, {observed_at:target.action_at},
    {precision_hint:"exact",occurred_at:"2026-11-18T12:00:00Z"}
  ]) assert.deepEqual(planHistoricalBellReplays([{...source,...change},target]), [], JSON.stringify(change));
  for (const change of [
    {first_seen:null}, {first_seen:"2026-11-24T09:00:00.001Z"}, {action_at:null},
    {observed_at:target.action_at}, {action_at:source.observed_at}, {reviewed_at:"2026-11-24T00:00:00Z"}
  ]) assert.deepEqual(planHistoricalBellReplays([source,{...target,...change}]), [], JSON.stringify(change));
  const boundary = {...target, first_seen:"2026-11-24T09:00:00Z"};
  assert.equal(planHistoricalBellReplays([boundary,source]).length, 1);
});

test("ambiguity and later real tests veto projection, including after a rename", () => {
  const retest = { test_id:"later", test_run_id:"later-run", event_id:"later-event",
    video_id:reviewed, historical_title:target.current_youtube_title, first_seen:"2026-12-03T00:00:00Z" };
  for (const conflict of [retest, {...birth,historical_title:original}, {...target,event_id:"copy"},
    {...source,event_id:"other"}, {...retest,video_id:"",event_video_id:reviewed}]) {
    assert.deepEqual(planHistoricalBellReplays([target,conflict,source]), []);
  }
  const other = {...birth,historical_title:original,channel_id:"UCother",verified_channel_id:"UCother",youtube_channel_id:"UCother"};
  assert.deepEqual(planHistoricalBellReplays([target,other,source]), [{source,target}]);
});
