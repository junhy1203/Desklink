// Exercise the production bundle with isolated HTTPS origins and two native Chromium peers.
import assert from "node:assert/strict";
import {createHash} from "node:crypto";
import {fileURLToPath} from "node:url";
import {chromium} from "../clients/web/node_modules/playwright-core/index.mjs";

const desk = "https://desk.junhyuk.site";
const word = "https://word.junhyuk.site";
const dist = new URL("../clients/web/dist/", import.meta.url);
const watchOnly = process.env.DESK_TEST_VIEW_ONLY === "1";
const iceFailure = process.env.DESK_TEST_ICE_FAILURE;
const nativeMouse = process.env.DESK_TEST_NATIVE_MOUSE;
const browser = await chromium.launch({executablePath:process.env.DESK_BROWSER || "C:/Program Files/Google/Chrome/Application/chrome.exe"});
try {
  const page = await browser.newPage();
  if (nativeMouse) await page.addInitScript(app => {
    Object.defineProperty(navigator, "userAgent", {value:`${navigator.userAgent} ${app}`});
    if (app.startsWith("DesklinkiPad/") && location.origin === "https://desk.junhyuk.site" &&
        !localStorage.getItem("desklink.quality")) {
      localStorage.setItem("desklink.quality", JSON.stringify({resolution:"native", fps:60, mbps:36, preset:3, adaptive:true}));
    }
  }, nativeMouse === "ipad" ? "DesklinkiPad/1.0" : "DesklinkAndroid/1.1");
  if (iceFailure === "timeout") await page.clock.install();
  const host = await browser.newPage();
  await host.route("https://host.test/", r => r.fulfill({body:"<title>RTC host</title>",contentType:"text/html"}));
  await host.goto("https://host.test/");
  await page.addInitScript(() => {
    // Reproduce a STUN probe that never announces completion.
    Object.defineProperty(RTCPeerConnection.prototype, "iceGatheringState", {get: () => "gathering"});
    const realStats = RTCPeerConnection.prototype.getStats;
    let samples = 0, frames = 0, received = 0, lost = 0, bytes = 0, previousTime;
    RTCPeerConnection.prototype.getStats = function (...args) {
      if (!window.lossFixture) return realStats.apply(this, args);
      const now = performance.now();
      const heavy = window.lossFixture === "heavy";
      const healthy = window.lossFixture === "healthy" || window.lossFixture === "healthy-busy";
      samples++;
      if (window.lossFixture !== "stalled") {
        frames += 60;
        if (!healthy) lost += heavy ? 10 : 6;
      }
      received += heavy ? 90 : 95;
      bytes += heavy || window.lossFixture === "healthy-busy"
        ? Math.round((now - (previousTime ?? now)) * 1000) : 100_000;
      previousTime = now;
      return Promise.resolve(new Map([["video", {
        type:"inbound-rtp", kind:"video", ssrc:7, timestamp:now,
        bytesReceived:bytes, framesDecoded:frames,
        packetsReceived:received, packetsLost:lost,
        jitter:0.005, jitterBufferDelay:samples, jitterBufferEmittedCount:samples * 60
      }]]));
    };
  });
  const digest = v => createHash("sha256").update(v).digest("base64url");
  const strip = sdp => sdp.replace(/^a=(?:candidate:[^\r\n]*|end-of-candidates)\r?\n/gm,"");
  let loggedIn = false, challenge, answer, exchanges = 0, trickled = 0, takeoverRequests = 0;
  let firstState = true;
  let answerSent = false;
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
          if (nativeMouse === "ipad") {
            const {width,height,fps,mbps,preset} = b.offer.quality;
            assert.deepEqual({width,height,fps,mbps,preset},{width:0,height:0,fps:60,mbps:12,preset:3});
          }
          assert.doesNotMatch(b.offer.SDP.sdp,/^a=(?:candidate:|end-of-candidates)/m);
          const offer = b.offer.SDP;
          answer = await host.evaluate(async offer => {
            const pc = window.hostPeer = new RTCPeerConnection();
            window.candidates = [];
            pc.onicecandidate = e => {if(e.candidate) window.candidates.push(e.candidate.toJSON());};
            window.ops=[];window.actions=[];
            window.clipboardText="Windows 한글";
            window.clipboardRevision=1;
            pc.ondatachannel = ({channel}) => {
              if(channel.label==="control"){
                window.control=channel;channel.binaryType="arraybuffer";
                channel.onmessage=e=>{const v=new DataView(e.data);window.ops.push([v.getUint8(1),v.getInt32(8,true),v.getUint8(2),v.getInt32(12,true)]);};
              } else if(channel.label==="quality"){
                window.qualityUpdates = [];
                channel.onmessage=e=>window.qualityUpdates.push(JSON.parse(e.data));
              } else if(channel.label==="session-tools"){
                channel.onmessage=e=>{
                  if(typeof e.data!=="string")return;
                  const msg=JSON.parse(e.data);window.actions.push(msg.action);
                  if (msg.action === "paste") {
                    window.clipboardText = msg.text;
                    window.clipboardRevision++;
                  }
                  const text = msg.action === "copy" ? window.clipboardText
                    : msg.action === "clipboard-version" ? String(window.clipboardRevision)
                    : msg.action === "permissions" ? JSON.stringify({clipboard:true,hostChanges:true}) : "";
                  channel.send(JSON.stringify({...msg,ok:true,text}));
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
          if (iceFailure) {
            if (answerSent && iceFailure === "host-ended") {
              return route.fulfill({status:404,json:{error:{code:"not-found",message:"세션이 종료됐습니다."}}});
            }
            answerSent = true;
            return ok({answer,candidates:[]});
          }
          trickled += b.candidates.length;
          const candidates = await host.evaluate(async list => {
            for(const c of list) await window.hostPeer.addIceCandidate(c);
            return window.candidates;
          },b.candidates);
          return ok({answer,candidates:[{candidate:"candidate:invalid"}, ...candidates]});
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
  const closedRequest = iceFailure && page.waitForRequest(req => req.url() === desk+"/api/desklink/close");
  await page.getByRole("button",{name:"연결",exact:true}).click();
  await conflict.getByRole("button",{name:watchOnly?"함께 보기":"기존 연결 종료 후 연결",exact:true}).click();
  if (iceFailure) {
    await page.locator(".connectStatus").getByText("호스트 응답 수신 · 네트워크 연결 중",{exact:true}).waitFor();
    if (iceFailure === "timeout") await page.clock.fastForward(26_000);
    await page.locator(".deskFeedback").getByText(/TURN 중계가 설정되어 있지 않습니다/).waitFor();
    await page.getByRole("button",{name:"연결",exact:true}).waitFor();
    assert.equal((await closedRequest).postDataJSON().session,"only-session");
    assert.equal(errors.length,0,errors[0]?.stack);
    console.log(`PASS failed ICE (${iceFailure}), relay guidance and session cleanup`);
  } else {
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
  if (nativeMouse === "ipad") {
    await drawer.getByRole("button",{name:"디스플레이",exact:true}).click();
    await drawer.getByText("화질 및 프레임 설정",{exact:true}).click();
    assert.equal(await drawer.getByRole("button",{name:"원본 화질 · 60 FPS",exact:true}).getAttribute("aria-pressed"),"true");
    const bitrate = drawer.getByRole("slider", {name:/비트레이트/});
    assert.equal(await bitrate.inputValue(),"500");
    assert.equal(await bitrate.getAttribute("max"),"500");
    await page.evaluate(()=>window.lossFixture="healthy");
    await page.waitForTimeout(9500);
    assert.equal(await host.evaluate(()=>window.qualityUpdates.some(q=>q.mbps>12)),false,
      "the maximum ceiling should not trigger a raise without video demand");
    await page.evaluate(()=>window.lossFixture="healthy-busy");
    await host.waitForFunction(()=>window.qualityUpdates.some(q=>q.mbps===15 && q.width===0 && q.height===0));
    await page.evaluate(()=>window.lossFixture=undefined);
    await drawer.getByRole("button",{name:"영상 · 9 Mbps / 60 FPS",exact:true}).click();
    await drawer.getByLabel("전송 해상도").selectOption("auto");
    const adaptive = drawer.getByRole("checkbox",{name:"회선 상태에 맞춰 비트레이트 자동 조절"});
    await adaptive.uncheck();
    for (let i=0;i<3;i++) await bitrate.press("ArrowRight");
    await host.waitForFunction(()=>window.qualityUpdates.at(-1)?.mbps===12);
    await adaptive.check();
    assert.equal(await bitrate.inputValue(),"12");
    await drawer.getByRole("button",{name:"조작",exact:true}).click();
    console.log("PASS iPad original resolution at 60 FPS, maximum ceiling and demand-based adaptive ramp");
  }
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
  await drawer.getByText("외부 장치 및 마우스",{exact:true}).click();
  await drawer.getByRole("button",{name:"게임 마우스 고정",exact:true}).click();
  if (nativeMouse) await page.evaluate(() => {
    window.dispatchEvent(new CustomEvent("desklink:mouse-lock",{detail:true}));
  });
  else await page.waitForFunction(() => document.pointerLockElement === document.querySelector("video"));
  await page.getByText(/^마우스 고정됨/).waitFor();
  assert.equal(await page.locator("video").evaluate(v => getComputedStyle(v).cursor), "none");
  const videoBounds = await page.locator("video").boundingBox();
  await page.mouse.click(videoBounds.x + videoBounds.width / 2, videoBounds.y + videoBounds.height / 2);
  if (nativeMouse) {
    const menuBounds = await menu.boundingBox();
    await page.mouse.click(menuBounds.x + menuBounds.width / 2, menuBounds.y + menuBounds.height / 2);
    assert.equal(await menu.getAttribute("aria-expanded"),"false");
  } else {
    await host.waitForFunction(() => window.ops.some(([op,,flags]) => op === 7 && flags === 1) &&
      window.ops.some(([op,,flags]) => op === 7 && flags === 0));
  }
  assert.equal(await page.locator(".stage.mouseCaptured").count(),1);
  await page.locator("video").evaluate(v => v.blur());
  assert.equal(await page.locator(".stage.mouseCaptured").count(),1);
  if (!nativeMouse) assert.equal(await page.evaluate(() => document.pointerLockElement === document.querySelector("video")),true);
  await page.locator("video").evaluate(v => v.focus());
  await host.evaluate(() => { window.ops = []; });
  await page.evaluate(native => {
    const video = document.querySelector("video");
    for (let i = 0; i < 3; i++) {
      if (native) window.dispatchEvent(new CustomEvent("desklink:mouse",{detail:[1200,2400,i === 2 ? 1 : 0,0]}));
      else (i === 0 ? document : video).dispatchEvent(new MouseEvent("mousemove",{movementX:1200,movementY:2400,bubbles:true}));
    }
    if (!native) video.dispatchEvent(new MouseEvent("mousedown",{buttons:1,bubbles:true}));
    if (native) window.dispatchEvent(new CustomEvent("desklink:mouse",{detail:[10,-20,3,0]}));
    else video.dispatchEvent(new MouseEvent("mousemove",{movementX:10,movementY:-20,buttons:3,bubbles:true}));
  }, nativeMouse);
  await host.waitForFunction(() => window.ops.some(([op,,flags]) => op === 7 && flags === 5));
  const { mouseReports, chordMotion } = await host.evaluate(() => {
    const left = window.ops.findIndex(([op,,flags]) => op === 7 && flags === 1);
    const right = window.ops.findIndex(([op,,flags]) => op === 7 && flags === 5);
    return {mouseReports:window.ops.slice(0,left).filter(([op]) => op === 6), chordMotion:window.ops.slice(left+1,right)};
  });
  assert.ok(mouseReports.every(([,x,,y]) => Math.abs(x) <= 2048 && Math.abs(y) <= 2048));
  assert.deepEqual(mouseReports.reduce(([sx,sy],[,x,,y]) => [sx+x,sy+y],[0,0]),[7200,-3600]);
  assert.deepEqual(chordMotion,[[6,-20,0,-10]]);
  await page.keyboard.down("w");
  await host.waitForFunction(() => window.ops.some(([op,x,flags]) => op === 3 && x === 17 && flags === 1));
  const escape = type => page.locator("video").evaluate((v, type) => {
    v.dispatchEvent(new KeyboardEvent(type,{code:"Escape",key:"Escape",bubbles:true,cancelable:true}));
  }, type);
  await escape("keydown");
  await escape("keyup");
  assert.equal(await page.locator(".stage.mouseCaptured").count(),1);
  await escape("keydown");
  await page.waitForTimeout(4500);
  assert.equal(await page.locator(".stage.mouseCaptured").count(),1);
  await page.locator(".stage.mouseCaptured").waitFor({state:"detached",timeout:2500});
  await escape("keyup");
  await host.waitForFunction(() => window.ops.at(-1)?.[0] === 5);
  await page.keyboard.up("w");
  await page.waitForFunction(() => !document.pointerLockElement);
  const sent = await host.evaluate(() => window.ops.length);
  await page.evaluate(() => {
    document.querySelector("video").dispatchEvent(new MouseEvent("mousemove",{movementX:16,bubbles:true}));
    window.dispatchEvent(new CustomEvent("desklink:mouse",{detail:[16,0,0,0]}));
  });
  assert.equal(await host.evaluate(() => window.ops.length),sent);
  for (const shortcut of ["keyboard", "mouse", "floating-click"]) {
    await menu.click();
    await drawer.waitFor();
    await drawer.getByRole("button",{name:"게임 마우스 고정",exact:true}).click();
    if (nativeMouse) await page.evaluate(() => window.dispatchEvent(new CustomEvent("desklink:mouse-lock",{detail:true})));
    await page.locator(".stage.mouseCaptured").waitFor();
    if (shortcut === "keyboard") await page.keyboard.press("F8");
    else if (shortcut === "floating-click") {
      await page.evaluate(native => {
        const stage = document.querySelector(".stage"), menu = stage.querySelector(".menuBall");
        const s = stage.getBoundingClientRect(), b = menu.getBoundingClientRect();
        const dx = Math.round(b.left + b.width / 2 - s.left - s.width / 2);
        const dy = Math.round(b.top + b.height / 2 - s.top - s.height / 2);
        if (native) window.dispatchEvent(new CustomEvent("desklink:mouse",{detail:[dx,dy,0,0]}));
        else document.dispatchEvent(new MouseEvent("mousemove",{bubbles:true,movementX:dx,movementY:dy}));
      }, nativeMouse);
      await menu.locator("xpath=self::*[@data-locked-hover]").waitFor();
      await page.evaluate(native => {
        if (native) window.dispatchEvent(new CustomEvent("desklink:mouse",{detail:[0,0,1,0]}));
        else document.querySelector("video").dispatchEvent(new MouseEvent("mousedown",{bubbles:true,buttons:1}));
      }, nativeMouse);
    }
    else if (nativeMouse) await page.evaluate(() => window.dispatchEvent(new CustomEvent("desklink:mouse",{detail:[0,0,6,0]})));
    else {
      await page.mouse.down({button:"right"});
      await page.mouse.down({button:"middle"});
      await page.mouse.up({button:"middle"});
      await page.mouse.up({button:"right"});
    }
    await drawer.waitFor();
    assert.equal(await page.locator(".stage.mouseCaptured").count(),0);
    await drawer.getByRole("button",{name:"닫기",exact:true}).click();
    await drawer.waitFor({state:"hidden"});
  }
  await page.locator("video").evaluate(v => {
    v.focus();
    v.dispatchEvent(new KeyboardEvent("keydown",{code:"Lang1",key:"HangulMode",bubbles:true}));
  });
  await host.waitForFunction(() => window.ops.some(([op]) => op === 14));
  await host.evaluate(() => window.control.send("ime-korean"));
  await page.getByRole("status").filter({hasText:"한글 입력"}).waitFor();
  await menu.click();
  await drawer.getByText("입력 설정",{exact:true}).click();
  assert.equal(await drawer.getByRole("combobox",{name:"포인터 모드",exact:true}).inputValue(),"direct");
  await drawer.getByText("입력 설정",{exact:true}).click();
  console.log(`PASS ${nativeMouse || "browser"} game mouse capture, rotated multi-report motion, click order and Escape release`);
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
  await page.evaluate(() => Object.defineProperty(navigator,"clipboard",{configurable:true,value:undefined}));
  await drawer.getByText("클립보드 직접 전송",{exact:true}).click();
  const clipText=drawer.getByRole("textbox",{name:"클립보드 텍스트"});
  await drawer.getByRole("button",{name:"Windows에서 가져오기"}).click();
  await page.waitForFunction(el=>el.value==="Windows 한글",await clipText.elementHandle());
  await clipText.fill("수신기 한글\n다음 줄");
  await drawer.getByRole("button",{name:"Windows로 보내기"}).click();
  await host.waitForFunction(()=>window.clipboardText === "수신기 한글\n다음 줄");
  const clipboardSync = drawer.getByRole("checkbox",{name:"텍스트 클립보드 동기화"});
  await clipboardSync.check();
  console.log("PASS clipboard transfer without browser clipboard access and Hangul input feedback");
  await drawer.getByRole("button",{name:"연결 품질",exact:true}).click();
  await drawer.getByText(/최근 패킷 손실률/).waitFor();
  await page.evaluate(()=>window.lossFixture=true);
  await host.waitForFunction(()=>window.qualityUpdates.some(q=>q.mbps < 12));
  assert.equal(await host.evaluate(()=>window.qualityUpdates.find(q=>q.mbps < 12).mbps),9,
    "low receive bitrate must not cause a larger cut after packet loss");
  await page.waitForTimeout(4000);
  assert.equal(await host.evaluate(()=>window.qualityUpdates.some(q=>q.mbps < 9)),false,
    "persistent loss on a lightly used path must not repeatedly lower the target");
  await page.evaluate(()=>window.lossFixture="stalled");
  await host.waitForFunction(()=>window.qualityUpdates.some((q,i,a)=>
    i > 0 && q.mbps < 12 && q.refresh === true &&
    JSON.stringify({...q,refresh:false}) === JSON.stringify(a[i-1])
  ),null,{timeout:22000});
  await page.evaluate(()=>window.lossFixture="healthy");
  await host.waitForFunction(()=>{
    const firstCut = window.qualityUpdates.findIndex(q=>q.mbps === 9);
    return firstCut >= 0 && window.qualityUpdates.slice(firstCut+1).some(q=>q.mbps === 12);
  },null,{timeout:20000});
  await page.evaluate(()=>window.lossFixture="heavy");
  await host.waitForFunction(()=>window.qualityUpdates.some(q=>q.mbps === 6));
  await page.evaluate(()=>window.lossFixture="healthy");
  await page.waitForTimeout(10500);
  assert.equal(await host.evaluate(()=>window.qualityUpdates.filter(q=>!q.refresh).at(-1).mbps),6,
    "after heavy loss, a healthy 10-second window alone must not restore the previous rate");
  await drawer.getByRole("button",{name:"조작",exact:true}).click();
  await drawer.getByRole("button",{name:"보기 전용",exact:true}).click();
  assert.equal(await drawer.getByRole("button",{name:"바탕 화면",exact:true}).isDisabled(),true);
  await drawer.getByRole("button",{name:"호스트",exact:true}).click();
  await drawer.getByText("클립보드 동기화 일시 중지",{exact:true}).waitFor();
  assert.equal(await clipboardSync.isChecked(),true);
  await drawer.getByRole("button",{name:"조작",exact:true}).click();
  await drawer.getByRole("button",{name:"커서",exact:true}).click();
  await drawer.getByRole("button",{name:"호스트",exact:true}).click();
  assert.equal(await clipboardSync.isChecked(),true);
  await drawer.getByRole("button",{name:"닫기",exact:true}).click();
  await drawer.waitFor({state:"hidden"});
  assert.equal(await page.locator(".stage button:visible").count(),1);
  assert.equal(errors.length,0,errors[0]?.stack);
  console.log("PASS PKCE, confirmed takeover, trickle WebRTC, rotation, Unicode input, game keys, host tools, explicit refresh and view-only mode");
  }
  }
} finally { await browser.close(); }
