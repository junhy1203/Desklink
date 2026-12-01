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
 const link=page.getByRole('link',{name:/Windows 호스트 다운로드/});
 const href=await link.getAttribute('href');
 assert.ok(href?.endsWith('Desklink-Windows.msi'));
 const response=await page.request.head(new URL(href,site).href);
 assert.equal(response.status(),200);
 assert.match(response.headers()['content-type'] ?? '',/^application\/octet-stream(?:;|$)/i);
 assert.equal(response.headers()['content-disposition'],'attachment; filename="Desklink-Windows.msi"');
 const saved=page.waitForEvent('download');
 await link.click();
 const download=await saved;
 assert.equal(download.suggestedFilename(),'Desklink-Windows.msi');
 const installer=await readFile(await download.path());
 assert.equal(installer.subarray(0,8).toString('hex'),'d0cf11e0a1b11ae1');
 if(process.env.DESK_PACKAGE){
   assert.equal(createHash('sha256').update(installer).digest('hex'),
     createHash('sha256').update(await readFile(process.env.DESK_PACKAGE)).digest('hex'));
 }
 if(desk){
   await page.getByRole('button',{name:'Google로 로그인'}).click();
   await page.waitForURL(url=>url.origin==='https://word.junhyuk.site' && url.pathname==='/desklink-auth/' && /^[\w-]{43}$/.test(url.searchParams.get('challenge')||''));
 }
 const popup=page.waitForEvent('popup');
 if(desk) await page.locator('#login').click();else await page.getByRole('button',{name:'Google로 로그인'}).click();
 const google=await popup;await google.waitForURL(u=>u.hostname==='accounts.google.com',{timeout:20000,waitUntil:'commit'});
 console.log('PASS public UI, anonymous directory rejection, Windows installer, Google authorization navigation');
}finally{await browser.close()}

