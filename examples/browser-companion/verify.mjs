import {resolve} from "node:path";
import fs from "node:fs";
import assert from "node:assert/strict";
const {chromium}=require(process.env.USERPROFILE+"/.bun/install/global/node_modules/playwright-core");
let ws, messages=[];
const server=Bun.serve({hostname:"127.0.0.1",port:0,fetch(req,s){
 if(s.upgrade(req))return;
 return new Response(`<!DOCTYPE html><meta charset=utf-8><style>body{font:16px system-ui;padding:70px 12px;color-scheme:light dark;background:Canvas;color:CanvasText}button,input,select{font:inherit;padding:8px;margin:4px}li{padding:6px}</style>
 <h2>Commande de test</h2>
 <label><input type=checkbox> Retrait sur place</label><p><input aria-label="Ville"><input type=password placeholder=secret></p>
 <select aria-label="Mode"><option>Standard</option><option>Express</option></select>
 <button aria-expanded=false aria-haspopup=menu onclick="this.ariaExpanded='true'">Options</button>
 <div id=component></div><ul role=listbox style="height:105px;overflow:auto">${Array.from({length:14},(_,i)=>'<li role=option>Choix '+i+'</li>').join('')}</ul>
 <script>component.attachShadow({mode:"open"}).innerHTML='<button onclick="this.innerText=123">Tester</button>'</script>`,{headers:{"Content-Type":"text/html"}})},
 websocket:{open(s){ws=s},message(s,raw){let m=JSON.parse(raw);messages.push(m);if(m.type==='hello')s.send(JSON.stringify({type:'ready',id:'test'}))}}});
const dir=resolve("fixture");
fs.cpSync("extension",dir,{recursive:true});
const manifest=JSON.parse(fs.readFileSync(dir+"/manifest.json"));
manifest.host_permissions=["http://127.0.0.1/*"];
fs.writeFileSync(dir+"/manifest.json",JSON.stringify(manifest).replaceAll('18761',String(server.port)));
fs.writeFileSync(dir+"/worker.js",fs.readFileSync("extension/worker.js","utf8").replaceAll("18761",String(server.port)));
const ctx=await chromium.launchPersistentContext("",{headless:true,executablePath:process.env.LOCALAPPDATA+"/ms-playwright/chromium-1259/chrome-win64/chrome.exe",locale:"fr-FR",viewport:{width:390,height:800},args:["--disable-extensions-except="+dir,"--load-extension="+dir]});
try{
const worker=ctx.serviceWorkers()[0]||await ctx.waitForEvent("serviceworker",{timeout:5000});
const tab=ctx.pages()[0],popup=await ctx.newPage();
await popup.goto(new URL(worker.url()).origin.replace('null','chrome-extension://'+new URL(worker.url()).host)+'/popup.html');
const send=o=>popup.evaluate(x=>chrome.runtime.sendMessage(x),o);
await send({action:"connect"});
const wait=async f=>{for(let i=0;i<120;i++){let m=f();if(m)return m;await Bun.sleep(40)}throw Error('timeout '+JSON.stringify(messages.at(-1)).slice(0,180))};
await wait(()=>ws);
const label="T3 demo";
const push=o=>ws.send(JSON.stringify({label,...o}));
push({type:"request"});
await tab.goto("http://127.0.0.1:"+server.port);
await tab.bringToFront();
const id=await worker.evaluate(async()=> (await chrome.tabs.query({active:true,currentWindow:true}))[0].id);
const shared=await send({action:'share',tab:id,label,url:tab.url(),capture:false});
assert.ok(shared.origin,JSON.stringify(shared));
let seq=0;
async function step(action,args={}){const id=String(++seq);push({type:"run",steps:[{action,...args}],id});let m=await wait(()=>messages.find(m=>m.id===id));return m.error||m.results[0]}
await popup.bringToFront();
const snap=await step('snapshot');console.log(snap.items?.map(i=>i.label)||snap);
const ref=name=>({ref:snap.items.find(i=>i.label===name).ref});
assert(!snap.items.some(i=>i.label==='secret'));
assert.equal((await step('click',ref('Retrait sur place'))).checked,'true');
assert.match(await step('click',ref('Retrait sur place')),/Stale/);
assert.equal((await step('fill',{...ref('Ville'),text:'Douala'})).filled,true);
assert.equal((await step('fill',{...ref('Mode'),text:'Express'})).filled,true);
assert.equal((await step('click',ref('Options'))).expanded,true);
assert.equal((await step('click',ref('Tester'))).clicked,true);
assert.equal((await step('scroll',{direction:'down'})).container,true);
assert.match(await step('screenshot'),/not granted/);
assert.equal(await worker.evaluate(async id=>(await chrome.tabs.get(id)).active,id),false);
console.log("background checks passed");
await tab.bringToFront();
for(const theme of ['dark','light']){
await tab.emulateMedia({colorScheme:theme});await step('snapshot');await tab.waitForTimeout(100);
await tab.screenshot({path:theme+'.png'});
}
await tab.mouse.click(222,26);
await tab.waitForTimeout(1650);
await tab.evaluate(()=>document.body.style.background="#e5f1ff");
await tab.screenshot({path:"idle.png"});
await tab.mouse.click(266,773);
await wait(()=>messages.find(m=>m.type==='stop'));
assert.ok(!(await send({action:"state"})).origin);
push({type:"run",id:"expired",steps:[{action:"click",ref:(messages.filter(m=>m.results?.[0]?.items).at(-1)).results[0].items[0].ref}]});
await tab.waitForTimeout(300);
assert.equal(await tab.locator("input[type=checkbox]").isChecked(),true);
assert.equal(await worker.evaluate(async id=>(await chrome.tabs.get(id)).groupId,id),-1);
console.log("stop passed");
}finally{await ctx.close();server.stop(true)}

