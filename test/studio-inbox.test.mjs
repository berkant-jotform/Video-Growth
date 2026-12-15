import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { channelReceipts,scanWitnesses } from "../extension/reliability-core.js";
import { auditSamples } from "../lib/studio-audit.mjs";

const playwright = process.env.PLAYWRIGHT_MODULE;
const require = createRequire(import.meta.url);
const id = "UC1234567890123456789012";
const url = "https://studio.youtube.com/channel/"+id;
const options = {scope:{testType:"all",channels:["Apps"]},watcherTabs:[{label:"Apps",url}],scanId:"fixture"};

const fixtureOptions = {skip: !playwright && "Set PLAYWRIGHT_MODULE to run the isolated Studio fixture"};

async function studioFixture(t) {
  const browser = await require(playwright).chromium.launch({
    executablePath:process.env.CHROMIUM_EXECUTABLE, args:["--disable-background-networking"]
  });
  t.after(()=>browser.close());
  const page=await browser.newPage();
  await page.route("**/*",route=>route.request().url()===url ? route.fulfill({
    contentType:"text/html",body:'<style>ytcp-inbox,ytcp-inbox-content,ytcp-inbox-item,ytcp-inbox-card-row,a{display:block}a{height:78px}.list{height:200px;overflow:auto}</style><main></main>'
  }) : route.abort());
  await page.goto(url);
  await page.evaluate(()=>{
    window.chrome={runtime:{onMessage:{addListener(listener){window.capture=listener;}}}};
  });
  await page.addScriptTag({path:fileURLToPath(new URL("../extension/content.js",import.meta.url))});
  return page;
}

function audit(result) {
  assert.equal(result.ok,true,result.error);
  const tabs=[{...result,captureVerified:true,expectedChannelId:id,accepted:result.events.length}];
  const receipts=channelReceipts(tabs,options);
  const witnesses=scanWitnesses(tabs,options);
  const [sample]=auditSamples({...options,receipts,witnesses});
  return {result,receipt:receipts[0],sample};
}

test("Studio inbox: ordinary notifications, read and unread finishes, and invalid panels", fixtureOptions, async t=>{
  const page=await studioFixture(t);
  async function check(args) {
    const result = await page.evaluate(async ({total=6,ab=0,mode="",tag="ytcp-inbox-item",freshChannelId=""})=>{
      const items = Array.from({length:total},(_,i)=>{
        const text = i < ab ? "A/B test performed well for all Example "+i+": Results with very similar performance" :
          "Creator Roundup: News "+i;
        const prefix = i < 2 ? "" : "New notification. ";
        return "<"+tag+"><a aria-label='"+prefix+text+". 3 weeks ago'>"+text+"<br>3 weeks ago</a></"+tag+">";
      });
      const main=document.querySelector("main");
      main.innerHTML='<ytcp-inbox><button aria-checked="true" id="chip-0">All</button><ytcp-inbox-content><div class="list">'+items.join("")+'</div></ytcp-inbox-content></ytcp-inbox>';
      if (mode==="labels") {
        for (const link of main.querySelectorAll("a")) link.replaceChildren();
      }
      if(mode==="filtered") main.querySelector("button").outerHTML='<button id="chip-2" aria-checked="true">Ideas</button>';
      main.style.display = mode==="hidden" || freshChannelId || mode==="delayed" ? "none" : "";
      if (freshChannelId || mode==="delayed") main.querySelector("ytcp-inbox").setAttribute("aria-hidden","true");
      if (mode==="wrong") main.querySelector(tag).setAttribute("data-channel-id","UCdifferentChannel");
      if (mode==="broken") main.querySelector("a").removeAttribute("aria-label");
      if (mode==="delayed") {
        main.querySelector(".list").replaceChildren();
        const bell=document.createElement("button");
        bell.setAttribute("aria-label","Notifications");
        bell.textContent="Bell";
        bell.onclick=()=>setTimeout(()=>main.querySelector(".list").innerHTML=items.join(""),550);
        document.body.append(bell);
      }
      if(mode==="busy") main.querySelector(".list").setAttribute("aria-busy","true");
      const list = main.querySelector(".list");
      let maxScroll = 0;
      if (mode==="scroll") list.scrollTop = 22;
      list.addEventListener("scroll",()=>{maxScroll=Math.max(maxScroll,list.scrollTop);});
      const runtimeConfig={waitAfterOpenMs:300,waitForRowsMs:1000,scrollRounds:mode==="scroll" || mode==="labels"?2:0,scrollDelayMs:150,
        notificationSelectors:["ytcp-inbox-card-row","main","[role=alert]"]};
      return new Promise(resolve=>window.capture({type:"scrape-studio-notifications",runtimeConfig,collectWitness:true,freshChannelId},{},response=>{
        resolve({...response,maxScroll,scrolled:list.scrollTop});
      }));
    },args);
    return audit(result);
  }
  for (const [total,ab] of [[6,0],[7,0],[27,12],[5,2]]) {
    const {result,receipt,sample}=await check({total,ab,mode:"scroll"});
    assert.equal(receipt.committed,true);
    assert.equal(receipt.readMethod,"rows");
    assert.equal(result.diagnostics.visibleNotificationContainers,total);
    assert.ok(result.maxScroll>22);
    assert.equal(result.scrolled,22);
    assert.equal(result.events.length,ab);
    assert.equal(sample.verified,true);
    assert.equal(sample.items.length,ab);
    assert.doesNotMatch(JSON.stringify([result.events,sample]),/Creator Roundup/);
  }
  for(const mode of ["filtered","hidden","busy"]) {
    const {result,receipt,sample}=await check({mode,ab:4});
    assert.equal(receipt.committed,false,mode);
    assert.equal(sample.verified,false,mode);
    assert.equal(result.events.length,0,mode);
  }
  const future=await check({tag:"ytcp-inbox-card-row",ab:2});
  assert.equal(future.receipt.committed,true);
  assert.equal(future.result.events.length,2);
  // More than the step budget, but all labels are already in the DOM.
  const labels=await check({mode:"labels",total:220,ab:2});
  assert.equal(labels.receipt.committed,true);
  assert.equal(labels.sample.verified,true);
  assert.equal(labels.result.events.length,2);
  assert.equal(labels.result.maxScroll,0);
  const ordinary=await check({mode:"labels",total:7});
  assert.equal(ordinary.receipt.committed,true);
  assert.equal(ordinary.sample.verified,true);
  assert.deepEqual(ordinary.result.events,[]);
  for(const [total,ab] of [[27,12],[7,0],[6,0],[5,2]]) {
    const {result,receipt,sample}=await check({total,ab,freshChannelId:id});
    assert.equal(receipt.committed,true);
    assert.equal(receipt.readMethod,"accessibility");
    assert.equal(result.diagnostics.backgroundRows,total);
    assert.equal(result.events.length,ab);
    assert.equal(sample.verified,true);
    assert.equal(sample.items.length,ab);
    assert.doesNotMatch(JSON.stringify([result.events,sample]),/Creator Roundup/);
  }
  for(const mode of ["filtered","wrong","broken","busy"]) {
    const {result,receipt}=await check({mode,ab:3,freshChannelId:id});
    assert.equal(receipt.committed,false,mode);
    assert.equal(result.events.length,0,mode);
  }
  assert.equal((await check({ab:2,freshChannelId:"UCwrongChannel"})).receipt.committed,false);
  const delayed=await check({mode:"delayed",ab:1});
  assert.equal(delayed.receipt.committed,true);
  assert.equal(delayed.result.events.length,1);
  // Second scan: identical hidden markup is no longer fresh evidence.
  assert.equal((await check({mode:"hidden",ab:1})).receipt.committed,false);
});

async function virtualInbox(page, args={}) {
  return audit(await page.evaluate(async ({mode, height=5000, finish=1000, initial=0})=>{
    const main=document.querySelector("main");
    main.innerHTML='<ytcp-inbox><ytcp-inbox-content><div class="list" style="height:500px;overflow-anchor:none"><div style="position:relative"></div></div></ytcp-inbox-content></ytcp-inbox>';
    const list=main.querySelector(".list");
    const spacer=list.firstElementChild;
    spacer.style.height=height+"px";
    list.scrollTop=initial;
    const positions=[];
    function render(top) {
      const rows=[];
      for(let y=Math.floor(top/100)*100; y<Math.min(top+500,height); y+=100) {
        const text=y===finish ? "A/B test won Hidden finish: We updated your video to use the winner" : "Creator Roundup: News "+y;
        rows.push('<ytcp-inbox-item style="position:absolute;top:'+y+'px;height:100px;width:100%"><a aria-label="'+text+'">'+text+'</a></ytcp-inbox-item>');
      }
      spacer.innerHTML=rows.join("");
    }
    render(initial);
    let pending, grew=false;
    list.addEventListener("scroll",()=>{
      const top=list.scrollTop;
      if (positions.at(-1)===top) return;
      positions.push(top);
      if (mode==="interrupt" && top>0 && top!==137) list.scrollTop=137;
      if (mode==="wheel" && top>0) setTimeout(()=>list.dispatchEvent(new WheelEvent("wheel")),10);
      if (mode==="gap" && top>0 && top<500) list.scrollTop=900;
      if (mode==="stalled" && top===800) return;
      if (mode==="blank" && top>500 && top<1000) return spacer.replaceChildren();
      if (mode==="growth" && !grew && top+500===height) {
        grew=true;
        setTimeout(()=>{height+=1200; spacer.style.height=height+"px";},230);
      }
      clearTimeout(pending);
      if (mode==="late") pending=setTimeout(()=>render(top),270);
      else render(top);
    });
    const runtimeConfig={waitAfterOpenMs:300,waitForRowsMs:1000};
    if (mode==="disabled") runtimeConfig.scrollRounds=0;
    if (mode==="late") runtimeConfig.scrollDelayMs=150;
    return new Promise(resolve=>window.capture({type:"scrape-studio-notifications",runtimeConfig,collectWitness:true},{},response=>{
      resolve({...response,positions,restored:list.scrollTop});
    }));
  },args));
}

test("Studio inbox: default scroll coverage includes a virtual finish at 1000px", fixtureOptions, async t=>{
  const page=await studioFixture(t);
  const {result,receipt,sample}=await virtualInbox(page);
  assert.deepEqual(result.events.map(event=>event.videoTitle),["Hidden finish"]);
  assert.equal(receipt.committed,true);
  assert.equal(sample.verified,true);
  assert.equal(sample.items.length,1);
  assert.equal(result.restored,0);
  assert.equal(result.positions.at(-1),4500);
  let previous=0;
  for (const top of result.positions) {
    assert.ok(top-previous<500,JSON.stringify(result.positions));
    previous=top;
  }
});

test("Studio inbox: wait for delayed virtual rows and follow bottom growth", fixtureOptions, async t=>{
  const page=await studioFixture(t);
  for (const mode of ["late","growth"]) {
    const {result,receipt,sample}=await virtualInbox(page,{mode,height:mode==="growth"?900:1800,initial:67});
    assert.equal(receipt.committed,true,mode);
    assert.equal(sample.verified,true,mode);
    assert.equal(sample.items.length,1,mode);
    assert.equal(result.events.length,1,mode);
    assert.equal(result.restored,67,mode);
  }
});

test("Studio inbox: ordinary virtual rows verify zero from a deep initial position", fixtureOptions, async t=>{
  const page=await studioFixture(t);
  const {result,receipt,sample}=await virtualInbox(page,{initial:1100,height:2000,finish:-1});
  assert.equal(receipt.committed,true);
  assert.equal(sample.verified,true);
  assert.deepEqual(result.events,[]);
  assert.equal(result.restored,1100);
  assert.ok(result.positions.includes(0));
  assert.equal(result.positions.at(-1),1500);
  let previous=1100;
  for (const top of result.positions) {
    assert.ok(Math.abs(top-previous)<500,JSON.stringify(result.positions));
    previous=top;
  }
});

test("Studio inbox: interrupted, skipped, unrendered and exhausted scans cannot verify zero", fixtureOptions, async t=>{
  const page=await studioFixture(t);
  for (const mode of ["interrupt","wheel","gap","blank","stalled","disabled","exhausted"]) {
    const {result,receipt,sample}=await virtualInbox(page,{mode,height:mode==="exhausted"?500000:5000,finish:-1});
    assert.equal(result.diagnostics.truncated,true,mode);
    assert.equal(result.diagnostics.witness.truncated,true,mode);
    assert.equal(receipt.committed,false,mode);
    assert.equal(sample.verified,false,mode);
    if (mode==="interrupt") assert.equal(result.restored,137);
    if (mode==="wheel") assert.deepEqual(result.positions,[0,400]);
    if (mode==="exhausted") assert.ok(result.positions.length<150);
  }
});
