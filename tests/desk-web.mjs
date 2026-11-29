// Exercise the production bundle with isolated HTTPS origins and two native Chromium peers.
import assert from "node:assert/strict";
import {createHash} from "node:crypto";
import {fileURLToPath} from "node:url";
import {chromium} from "../clients/web/node_modules/playwright-core/index.mjs";

const desk = "https://desk.junhyuk.site";
const word = "https://word.junhyuk.site";
const dist = new URL("../clients/web/dist/", import.meta.url);
const watchOnly = process.env.DESK_TEST_VIEW_ONLY === "1";
const browser = await chromium.launch({executablePath:process.env.DESK_BROWSER || "C:/Program Files/Google/Chrome/Application/chrome.exe"});
try {
  const page = await browser.newPage();
  const host = await browser.newPage();
  await host.route("https://host.test/", r => r.fulfill({body:"<title>RTC host</title>",contentType:"text/html"}));
  await host.goto("https://host.test/");
  await page.addInitScript(() => {
    // Reproduce a STUN probe that never announces completion.
    Object.defineProperty(RTCPeerConnection.prototype, "iceGatheringState", {get: () => "gathering"});
    const realStats = RTCPeerConnection.prototype.getStats;
    let samples = 0, frames = 0, received = 0, lost = 0;
    RTCPeerConnection.prototype.getStats = function (...args) {
      if (!window.lossFixture) return realStats.apply(this, args);
      samples++;
      if (window.lossFixture !== "stalled") {
        frames += 60;
        lost += 50;
      }
      received += 950;
      return Promise.resolve(new Map([["video", {
        type:"inbound-rtp", kind:"video", ssrc:7, timestamp:performance.now(),
        bytesReceived:samples * 1_000_000, framesDecoded:frames,
        packetsReceived:received, packetsLost:lost,
        jitter:0.005, jitterBufferDelay:samples, jitterBufferEmittedCount:samples * 60
      }]]));
    };
  });
  const digest = v => createHash("sha256").update(v).digest("base64url");
  const strip = sdp => sdp.replace(/^a=(?:candidate:[^\r\n]*|end-of-candidates)\r?\n/gm,"");
  let loggedIn = false, challenge, answer, exchanges = 0, trickled = 0, takeoverRequests = 0;
  let firstState = true;
  const errors = [];
  await page.route("**/*",async route => {
    try {
      const req = route.request(), url = new URL(req.url());
      const ok = json => route.fulfill({json});
      if (url.origin === word && url.pathname === "/desklink-auth/") {
        challenge = url.searchParams.get("challenge");
        assert.match(challenge,/^[\w-]{43}$/);
        return route.fulfill({contentType:"text/html",body:'<script>location.replace("https://desk.junhyuk.site/?code=one-use")</script>'});
      }
      assert.equal(url.origin,desk);
      if (url.pathname === "/api/desk-auth/exchange") {
        const {code,verifier} = req.postDataJSON();
        assert.equal(code,"one-use");
        assert.equal(digest(verifier),challenge);
        loggedIn=true; exchanges++;
        return ok({});
      }
      if (url.pathname === "/api/desk-auth/session")
        return ok(loggedIn ? {user:{email:"viewer@example.invalid"},csrf:"test-csrf"} : {user:null});
      if (url.pathname === "/desklink-downloads/Desklink.apk") return route.fulfill({status:404});
      if (!url.pathname.startsWith("/api/")) {
        const name = url.pathname === "/" ? "index.html" : url.pathname.slice(1);
        assert.match(name,/^(?:index\.html|assets\/[\w.-]+)$/);
        return route.fulfill({path:fileURLToPath(new URL(name,dist))});
      }
      assert.equal(req.headers()["x-multiserver-csrf"],"test-csrf");
      const b = req.postDataJSON();
      switch (url.pathname.split("/").at(-1)) {
        case "list": return ok({devices:[{id:"device-test",name:"ICE test PC",online:true}]});
        case "ice-config": return ok({iceServers:[]});
        case "offer": {
          if (!b.replace && !b.mode) {
            return route.fulfill({status:409,json:{error:{code:"already-exists",replaceSession:"active-session",canView:true}}});
          }
          if (watchOnly) {
            assert.equal(b.mode,"view");
            assert.equal(b.replace,undefined);
          } else {
            assert.equal(b.replace,"active-session");
          }
          takeoverRequests++;
          assert.equal(b.offer.trickle,true);
          const offer = {...b.offer.SDP,sdp:strip(b.offer.SDP.sdp)};
          answer = await host.evaluate(async offer => {
            const pc = window.hostPeer = new RTCPeerConnection();
            window.candidates = [];
            pc.onicecandidate = e => {if(e.candidate) window.candidates.push(e.candidate.toJSON());};
            window.ops=[];window.actions=[];
            pc.ondatachannel = ({channel}) => {
              if(channel.label==="control"){
                window.control=channel;channel.binaryType="arraybuffer";
                channel.onmessage=e=>{const v=new DataView(e.data);window.ops.push([v.getUint8(1),v.getInt32(8,true),v.getUint8(2)]);};
              } else if(channel.label==="quality"){
                window.qualityUpdates = [];
                channel.onmessage=e=>window.qualityUpdates.push(JSON.parse(e.data));
              } else if(channel.label==="session-tools"){
                channel.onmessage=e=>{
                  if(typeof e.data!=="string")return;
                  const msg=JSON.parse(e.data);window.actions.push(msg.action);
                  channel.send(JSON.stringify({...msg,ok:true,text:""}));
                };
              }
            };
            await pc.setRemoteDescription(offer);
            const picture = document.createElement("canvas");
            picture.width = 640; picture.height = 360;
            const paint = picture.getContext("2d");
            window.paintTimer = setInterval(() => {
              paint.fillStyle = "#174e95";
              paint.fillRect(0, 0, 640, 360);
              paint.fillStyle = "#82b9fa";
              paint.fillRect((performance.now() / 8) % 600, 160, 40, 40);
            }, 40);
            pc.addTrack(picture.captureStream(25).getVideoTracks()[0]);
            const answer = await pc.createAnswer();
            await pc.setLocalDescription(answer);
            return answer;
          },offer);
          answer.sdp = strip(answer.sdp);
          return ok({session:"only-session"});
        }
        case "state": {
          assert.equal(b.session,"only-session");
          if (firstState) {
            firstState = false;
            return route.fulfill({status:503, body:"temporarily unavailable"});
          }
          trickled += b.candidates.length;
          const candidates = await host.evaluate(async list => {
            for(const c of list) await window.hostPeer.addIceCandidate(c);
            return window.candidates;
          },b.candidates);
          return ok({answer,candidates});
        }
        case "close": return ok({});
        default: throw Error("Unexpected API "+url.pathname);
      }
    } catch (e) {
      errors.push(e); console.error(e.message); await route.abort().catch(()=>{});
    }
  });
  await page.goto(desk+"/#link=pair-fixture&name=Desktop");
  await page.getByRole("button",{name:"Google로 로그인"}).click();
  await page.locator(".deskEmail").waitFor();
  assert.equal(await page.locator(".deskEmail").textContent(),"viewer@example.invalid");
  assert.equal(new URL(page.url()).hash,"#link=pair-fixture&name=Desktop");
  assert.equal(new URL(page.url()).search,"");
  assert.equal(exchanges,1);
  await page.getByRole("button",{name:"연결",exact:true}).click();
  const conflict = page.getByRole("dialog",{name:"기존 연결"});
  await conflict.getByRole("button",{name:"함께 보기",exact:true}).waitFor();
  await conflict.getByRole("button",{name:"취소",exact:true}).click();
  await page.locator(".deskFeedback").getByText("이 PC에서 다른 연결을 사용 중입니다.",{exact:true}).waitFor();
  assert.equal(takeoverRequests,0);
  await page.getByRole("button",{name:"연결",exact:true}).click();
  await conflict.getByRole("button",{name:watchOnly?"함께 보기":"기존 연결 종료 후 연결",exact:true}).click();
  await host.waitForFunction(()=>window.control?.readyState==="open",null,{timeout:15000});
  assert.ok(trickled>0);
  assert.equal(takeoverRequests,1);
  await page.setViewportSize({width:740,height:360});
  const menu=page.getByRole("button",{name:"세션 설정",exact:true});
  await menu.waitFor();
  assert.equal(await page.locator(".stage button:visible").count(),1);
  await menu.click();
  const drawer=page.locator(".sessionDrawer");
  const box=await drawer.boundingBox();
  assert.ok(box.x>=0 && box.y>=0 && box.x+box.width<=740 && box.y+box.height<=361);
  await drawer.getByRole("button",{name:"회전",exact:true}).click();
  assert.equal(await page.locator(".stage.rotated").count(),1);
  const surface = await page.locator("video").evaluate(v => [v.clientWidth, v.clientHeight].map(n => Math.round(n * devicePixelRatio)));
  await host.waitForFunction(([w,h])=>window.qualityUpdates?.some(q=>q.width===w && q.height===h),surface);
  if (watchOnly) {
    await drawer.getByText("보기 전용",{exact:true}).first().waitFor();
    await drawer.getByRole("button",{name:"닫기",exact:true}).click();
    await page.locator("video").click();
    await page.keyboard.press("a");
    assert.deepEqual(await host.evaluate(()=>window.ops),[]);
    assert.equal(errors.length,0,errors[0]?.stack);
    console.log("PASS spectator video, independent quality update and blocked mouse/keyboard input");
  } else {
  await drawer.getByRole("button",{name:"키보드",exact:true}).click();
  await drawer.getByRole("textbox",{name:"원격 PC에 입력할 텍스트"}).fill("한글");
  await drawer.getByRole("button",{name:"입력",exact:true}).click();
  await host.waitForFunction(()=>window.ops.some(([op,x])=>op===9 && x==="글".charCodeAt(0)));
  await drawer.getByRole("button",{name:"게임 키",exact:true}).click();
  await drawer.getByLabel(/^키 매핑/).selectOption("KeyF");
  const overlay=drawer.getByRole("button",{name:"F",exact:true});
  await overlay.click();
  await host.waitForFunction(()=>window.ops.some(([op,x,f])=>op===3 && x===33 && f===1) && window.ops.some(([op,x,f])=>op===3 && x===33 && f===0));
  await drawer.getByRole("button",{name:"닫기",exact:true}).click();
  await drawer.waitFor({state:"hidden"});
  assert.equal(await page.locator(".stage button:visible").count(),1);
  await menu.click();
  await drawer.getByRole("button",{name:"호스트",exact:true}).click();
  const mute=drawer.getByLabel("호스트 스피커 음소거",{exact:true});
  await mute.click();
  await host.waitForFunction(()=>window.actions.includes("mute"));
  await page.waitForFunction(el=>el.checked,await mute.elementHandle());
  await drawer.getByRole("button",{name:"연결 품질",exact:true}).click();
  await drawer.getByText(/최근 패킷 손실률/).waitFor();
  await page.evaluate(()=>window.lossFixture=true);
  await host.waitForFunction(()=>window.qualityUpdates.some(q=>q.mbps < 12));
  await page.evaluate(()=>window.lossFixture="stalled");
  await host.waitForFunction(()=>window.qualityUpdates.some((q,i,a)=>
    i > 0 && q.mbps < 12 && q.refresh === true &&
    JSON.stringify({...q,refresh:false}) === JSON.stringify(a[i-1])
  ),null,{timeout:22000});
  await drawer.getByRole("button",{name:"조작",exact:true}).click();
  await drawer.getByRole("button",{name:"보기 전용",exact:true}).click();
  assert.equal(await drawer.getByRole("button",{name:"바탕 화면",exact:true}).isDisabled(),true);
  await drawer.getByRole("button",{name:"닫기",exact:true}).click();
  await drawer.waitFor({state:"hidden"});
  assert.equal(await page.locator(".stage button:visible").count(),1);
  assert.equal(errors.length,0,errors[0]?.stack);
  console.log("PASS PKCE, confirmed takeover, trickle WebRTC, rotation, Unicode input, game keys, host tools, explicit refresh and view-only mode");
  }
} finally { await browser.close(); }
