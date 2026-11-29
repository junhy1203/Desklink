// Read-only deployment checks. Stops at the Google account chooser.
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {isIPv4} from 'node:net';
import {chromium} from '../clients/web/node_modules/playwright-core/index.mjs';
const site=process.env.DESK_SITE || 'https://word.junhyuk.site/desklink/';
const desk=new URL(site).origin==='https://desk.junhyuk.site';
const edge=process.env.DESK_EDGE_IPV4;
if(edge) assert.ok(desk && isIPv4(edge),'Expected a public DNS result for the Desk origin');
const browser=await chromium.launch({executablePath:process.env.DESK_BROWSER||'C:/Program Files/Google/Chrome/Application/chrome.exe',headless:true,args:edge?['--host-resolver-rules=MAP desk.junhyuk.site '+edge]:[]});
try{
 const page=await browser.newPage();await page.goto(site);
 await page.getByRole('heading',{name:'내 컴퓨터'}).waitFor();
 const status=await page.evaluate(async()=> (await fetch('/api/desklink/list',{method:'POST',headers:{'Content-Type':'application/json'},body:'{}'})).status);
 assert.ok([401,403].includes(status));
 const download=await page.getByRole('link',{name:'Windows 호스트 앱 다운로드'}).getAttribute('href');
 assert.ok(download?.endsWith('Desklink-Windows.zip?v=displays-r1'));
 const digest=await page.evaluate(async path=>{
   const res=await fetch(path);
   if(res.status!==200)throw Error('Windows ZIP HTTP '+res.status);
   const hash=await crypto.subtle.digest('SHA-256',await res.arrayBuffer());
   return Array.from(new Uint8Array(hash),x=>x.toString(16).padStart(2,'0')).join('');
 },download);
 if(process.env.DESK_PACKAGE)assert.equal(digest,createHash('sha256').update(await readFile(process.env.DESK_PACKAGE)).digest('hex'));
 if(desk){
   await page.getByRole('button',{name:'Google로 로그인'}).click();
   await page.waitForURL(url=>url.origin==='https://word.junhyuk.site' && url.pathname==='/desklink-auth/' && /^[\w-]{43}$/.test(url.searchParams.get('challenge')||''));
 }
 const popup=page.waitForEvent('popup');
 if(desk) await page.locator('#login').click();else await page.getByRole('button',{name:'Google로 로그인'}).click();
 const google=await popup;await google.waitForURL(u=>u.hostname==='accounts.google.com',{timeout:20000,waitUntil:'commit'});
 console.log('PASS public UI, anonymous directory rejection, Windows ZIP, Google authorization navigation');
}finally{await browser.close()}

