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

test("Studio inbox: ordinary notifications, read and unread finishes, and invalid panels", {
  skip: !playwright && "Set PLAYWRIGHT_MODULE to run the isolated Studio fixture"
},async t=>{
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
  async function check(args) {
    const result = await page.evaluate(async ({total=6,ab=0,mode="",tag="ytcp-inbox-item"})=>{
      const items = Array.from({length:total},(_,i)=>{
        const text = i < ab ? "A/B test performed well for all Example "+i+": Results with very similar performance" :
          "Creator Roundup: News "+i;
        const prefix = i < 2 ? "" : "New notification. ";
        return "<"+tag+"><a aria-label='"+prefix+text+". 3 weeks ago'>"+text+"<br>3 weeks ago</a></"+tag+">";
      });
      const main=document.querySelector("main");
      main.innerHTML='<ytcp-inbox><button aria-checked="true" id="chip-0">All</button><ytcp-inbox-content><div class="list">'+items.join("")+'</div></ytcp-inbox-content></ytcp-inbox>';
      if(mode==="filtered") main.querySelector("button").outerHTML='<button id="chip-2" aria-checked="true">Ideas</button>';
      if(mode==="hidden") main.style.display="none"; else main.style.display="";
      if(mode==="busy") main.querySelector(".list").setAttribute("aria-busy","true");
      const list = main.querySelector(".list");
      let maxScroll = 0;
      if (mode==="scroll") list.scrollTop = 22;
      list.addEventListener("scroll",()=>{maxScroll=Math.max(maxScroll,list.scrollTop);});
      const runtimeConfig={waitAfterOpenMs:300,waitForRowsMs:1000,scrollRounds:mode==="scroll"?2:0,scrollDelayMs:150,
        notificationSelectors:["ytcp-inbox-card-row","main","[role=alert]"]};
      return new Promise(resolve=>window.capture({type:"scrape-studio-notifications",runtimeConfig,collectWitness:true},{},response=>{
        resolve({...response,maxScroll,scrolled:list.scrollTop});
      }));
    },args);
    assert.equal(result.ok,true,result.error);
    const tabs=[{...result,captureVerified:true,expectedChannelId:id,accepted:result.events.length}];
    const receipts=channelReceipts(tabs,options);
    const witnesses=scanWitnesses(tabs,options);
    const [sample]=auditSamples({...options,receipts,witnesses});
    return {result,receipt:receipts[0],sample};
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
});
