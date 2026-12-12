// Exercise the production bundle with isolated HTTPS origins and two native Chromium peers.
import assert from "node:assert/strict";
import {createHash} from "node:crypto";
import {mkdir} from "node:fs/promises";
import {resolve} from "node:path";
import {fileURLToPath, pathToFileURL} from "node:url";
import {chromium} from "../clients/web/node_modules/playwright-core/index.mjs";

const desk = "https://desk.junhyuk.site";
const word = "https://word.junhyuk.site";
const remote = process.env.DESK_TEST_REMOTE === "1";
const entry = remote ? word + "/remote" : desk;
const dist = process.env.DESK_TEST_WEB_DIST
  ? pathToFileURL(resolve(process.env.DESK_TEST_WEB_DIST) + "/")
  : new URL("../clients/web/dist/", import.meta.url);
const watchOnly = process.env.DESK_TEST_VIEW_ONLY === "1";
const sharedInput = process.env.DESK_TEST_SHARED_INPUT === "1";
const iceFailure = process.env.DESK_TEST_ICE_FAILURE;
const accountOnly = process.env.DESK_TEST_ACCOUNT_ONLY === "1";
const approvalResult = process.env.DESK_TEST_APPROVAL_RESULT;
const nativeMouse = process.env.DESK_TEST_NATIVE_MOUSE;
const surfaceMouse = process.env.DESK_TEST_SURFACE_MOUSE === "1";
const autoPointer = process.env.DESK_TEST_AUTO_POINTER === "1";
const sessionUI = process.env.DESK_TEST_SESSION_UI === "1";
const powerFlow = process.env.DESK_TEST_POWER_FLOW;
const noWebGL = process.env.DESK_TEST_NO_WEBGL === "1";
const captureDirectory = process.env.DESK_TEST_CAPTURE_DIR;
const viewerPolicy = "default-src 'self'; connect-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data: blob:; media-src 'self' blob:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'";
const disclosure = (scope, title) => scope.locator(`summary[aria-label="${title}"]`).or(scope.locator("summary").filter({hasText:title}));
const segment = (scope, name) => scope.getByRole("group", {name:"세션 도구", exact:true}).getByRole("radio", {name, exact:true});
const slider = (scope, name) => scope.getByRole("slider", {name, exact:true});
async function adjustSlider(control, target, step = 1) {
  const current = Number(await control.inputValue());
  const key = target > current ? "ArrowRight" : "ArrowLeft";
  for (let count = Math.abs(target - current) / step; count >= 1; count--) await control.press(key);
  assert.equal(Number(await control.inputValue()), target);
}
async function checkCapsLock(page, host, nativeEdges, initiallyOn = false) {
  const video = page.getByLabel("원격 데스크톱", {exact:true});
  const edge = async (phase, repeat = false, modifierCapsLock = true) => {
    if (nativeEdges) await page.evaluate(detail => {
      if (window.dispatchEvent(new CustomEvent("desklink:caps-lock-key", {detail,cancelable:true})))
        throw Error("The viewer did not handle the native Caps Lock edge");
    }, phase);
    else await video.evaluate((element, {phase, repeat, modifierCapsLock}) => element.dispatchEvent(
      new KeyboardEvent("key"+phase, {code:"CapsLock",key:"CapsLock",bubbles:true,cancelable:true,repeat,modifierCapsLock})
    ), {phase, repeat, modifierCapsLock});
  };
  const reports = () => host.evaluate(() => window.ops.filter(([op,scan]) => op === 14 || (op === 3 && scan === 58)));
  const capsNotice = page.getByRole("status").filter({hasText:/^Caps Lock (켜짐|꺼짐)$/});
  const visibleSwitcher = page.locator(".sessionNotices [data-visible=true] .imeSwitcher");
  const checkNotice = async (enabled) => {
    await capsNotice.filter({hasText:enabled ? "켜짐" : "꺼짐"}).waitFor();
    assert.deepEqual(await visibleSwitcher.locator(".imeLanguage").allTextContents(), ["a","A"]);
    assert.equal(await visibleSwitcher.getAttribute("data-first"), String(!enabled));
    if (captureDirectory && enabled && !nativeEdges) {
      await mkdir(captureDirectory,{recursive:true});
      await page.screenshot({path:resolve(captureDirectory,"caps-lock-notice.png"),animations:"disabled"});
    }
  };
  await host.evaluate(() => { window.ops = []; });
  if (nativeEdges) {
    await edge("down");
    await edge("up");
    await host.waitForFunction(() => window.ops.some(([op]) => op === 14));
    assert.deepEqual(await reports(), [[14,0,0,0]]);
    assert.equal(await capsNotice.count(), 0);

    await edge("down");
    await edge("down", true);
    await host.waitForFunction(() => window.ops.some(([op,scan,flags]) => op === 3 && scan === 58 && flags === 0));
    await checkNotice(!initiallyOn);
    await edge("up");
    await edge("down");
    await edge("cancel");
    await page.evaluate(() => window.dispatchEvent(new CustomEvent("desklink:hangul", {detail:"hangul"})));
    await host.waitForFunction(() => window.ops.filter(([op]) => op === 14).length === 2);
    assert.deepEqual(await reports(), [[14,0,0,0],[3,58,1,0],[3,58,0,0],[14,0,0,0]]);
    await host.evaluate(() => { window.ops = []; });
    await page.evaluate(() => {
      for (const detail of ["hangul", "caps-lock"]) {
        if (window.dispatchEvent(new CustomEvent("desklink:language-key", {detail,cancelable:true})))
          throw Error("The viewer did not handle the native language-key action");
      }
    });
    await host.waitForFunction(() => window.ops.some(([op,scan,flags]) => op === 3 && scan === 58 && flags === 0));
    assert.deepEqual(await reports(), [[14,0,0,0],[3,58,1,0],[3,58,0,0]]);
    await checkNotice(initiallyOn);
    await capsNotice.waitFor({state:"detached"});
    await host.evaluate(() => { window.ops = []; });
    return;
  }
  await edge("down");
  await edge("down", true);
  await host.waitForFunction(() => window.ops.some(([op,scan,flags]) => op === 3 && scan === 58 && flags === 0));
  await checkNotice(true);
  await edge("up");
  // Safari can turn Caps Lock off with a keyup and no preceding keydown.
  await edge("up", false, false);
  await checkNotice(false);
  await video.evaluate(element => element.dispatchEvent(
    new KeyboardEvent("keydown", {code:"Lang1",key:"HangulMode",bubbles:true,cancelable:true})));
  await host.waitForFunction(() => window.ops.some(([op]) => op === 14));
  assert.deepEqual(await reports(), [[3,58,1,0],[3,58,0,0],[3,58,1,0],[3,58,0,0],[14,0,0,0]]);
  await host.evaluate(() => { window.ops = []; });
}
async function checkDesktopTransition(page, host) {
  const video = page.getByLabel("원격 데스크톱", {exact:true});
  const notice = page.getByText("호스트 PC에서 확인이 필요합니다", {exact:true});
  const bounds = await video.boundingBox();
  const send = (state) => host.evaluate(data => window.control.send(data), "input-desktop-" + state);
  await send("pending");
  await page.waitForFunction(() => document.querySelector("video")?.tabIndex === -1);
  assert.equal(await notice.count(), 0);
  assert.deepEqual(await video.boundingBox(), bounds);
  if (captureDirectory) await page.screenshot({path:resolve(captureDirectory, "uac-transition.png"), animations:"disabled"});
  await send("ready");
  await page.waitForFunction(() => document.querySelector("video")?.tabIndex === 0);
  await send("blocked");
  await notice.waitFor({state:"visible"});
  await send("ready");
  await notice.waitFor({state:"hidden"});
}
const browser = await chromium.launch({
  executablePath: process.env.DESK_BROWSER || "C:/Program Files/Google/Chrome/Application/chrome.exe",
  args: ["--disable-features=WebRtcHideLocalIpsWithMdns", ...(noWebGL ? ["--disable-webgl"] : [])],
});
try {
  const page = await browser.newPage(sharedInput ? {deviceScaleFactor:2} : undefined);
  page.setDefaultTimeout(15000);
  if (sharedInput) await page.addInitScript(() => {
    window.displayRTPTimestamp = 999;
    const request = HTMLVideoElement.prototype.requestVideoFrameCallback;
    HTMLVideoElement.prototype.requestVideoFrameCallback = function (callback) {
      return request.call(this, (now, metadata) => callback(now, {...metadata,rtpTimestamp:window.displayRTPTimestamp}));
    };
  });
  if (sessionUI) await page.addInitScript(isIPad => {
    window.remoteVideoCopies = 0;
    const drawImage = CanvasRenderingContext2D.prototype.drawImage;
    CanvasRenderingContext2D.prototype.drawImage = function (source, ...args) {
      if (source instanceof HTMLVideoElement && source.closest(".sessionVideoSurface")) window.remoteVideoCopies++;
      return drawImage.call(this, source, ...args);
    };
    const play = HTMLAudioElement.prototype.play;
    HTMLAudioElement.prototype.play = function () {
      if (this !== window.clientMedia) window.remoteAudio = this;
      return play.call(this);
    };
    if (isIPad && !navigator.audioSession)
      Object.defineProperty(navigator, "audioSession", {value: {type: "auto"}});
    const createSource = AudioContext.prototype.createMediaStreamSource;
    AudioContext.prototype.createMediaStreamSource = function (stream) {
      const source = createSource.call(this, stream);
      window.remoteAnalyser = this.createAnalyser();
      source.connect(window.remoteAnalyser);
      return source;
    };
    window.remoteSoundPlaying = () => {
      const analyser = window.remoteAnalyser;
      if (!isIPad) return window.remoteAudio?.currentTime > 0 && !window.remoteAudio.paused;
      if (!window.remoteAudio?.muted || window.remoteAudio.paused || analyser?.context.state !== "running") return false;
      const samples = new Float32Array(128);
      analyser.getFloatTimeDomainData(samples);
      return samples.some(sample => Math.abs(sample) > 0.01);
    };
  }, nativeMouse === "ipad");
  if (nativeMouse) await page.addInitScript(app => {
    Object.defineProperty(navigator, "userAgent", {value:`${navigator.userAgent} ${app} DesklinkOAuth/2`});
    if (app.startsWith("DesklinkiPad/") && location.origin === "https://desk.junhyuk.site" &&
        !localStorage.getItem("desklink.quality")) {
      localStorage.setItem("desklink.quality", JSON.stringify({resolution:"native", fps:60, mbps:36, preset:3, adaptive:true, hideCursor:true}));
    }
  }, nativeMouse === "ipad" ? "DesklinkiPad/1.0 DesklinkAudio/1" : "DesklinkAndroid/1.1");
  if (surfaceMouse) await page.addInitScript(() => {
    Object.defineProperty(HTMLElement.prototype, "requestPointerLock", {value:undefined});
  });
  if (autoPointer && nativeMouse) await page.addInitScript(() => {
    window.nativeControls = [];
    window.webkit = {messageHandlers:{desklinkControl:{postMessage: message => window.nativeControls.push(message)}}};
  });
  if (iceFailure === "timeout" || approvalResult === "no-response") await page.clock.install();
  const host = await browser.newPage();
  host.setDefaultTimeout(25000);
  await host.route("**/*", route => route.request().url() === "https://host.test/"
    ? route.fulfill({body:"<title>RTC host</title><button>Enable fixture audio</button>", contentType:"text/html"})
    : route.abort());
  await host.goto("https://host.test/");
  if (sessionUI) await host.getByRole("button", {name:"Enable fixture audio"}).click();
  const device = "device-test";
  await page.addInitScript(() => {
    window.escapePackets = [];
    window.testMouseMove = (target, movementX, movementY, buttons = 0) => {
      const type = "onpointerrawupdate" in window ? "pointerrawupdate" : "mousemove";
      target.dispatchEvent(new PointerEvent(type, {pointerType:"mouse", movementX, movementY, buttons, bubbles:true}));
    };
    const send = RTCDataChannel.prototype.send;
    RTCDataChannel.prototype.send = function (data) {
      if (this.label === "control" && data instanceof ArrayBuffer && data.byteLength === 16) {
        const packet = new DataView(data);
        if (packet.getUint8(1) === 3 && packet.getInt32(8, true) === 1) {
          window.escapePackets.push(packet.getUint8(2));
        }
      }
      return send.call(this, data);
    };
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
  let bootProbes = 0;
  const transientStates = iceFailure || approvalResult ? [503] : [503, 429, 500, 408];
  let retryAllowedAt = 0;
  let answerSent = false;
  const errors = [];
  await page.route("**/*",async route => {
    try {
      const req = route.request(), url = new URL(req.url());
      const ok = json => route.fulfill({json});
      if (!remote && url.origin === desk && url.pathname === "/api/desk-auth/start") {
        assert.equal(url.searchParams.get("mode"), "desk-bridge");
        challenge = url.searchParams.get("desk_challenge");
        assert.match(challenge,/^[\w-]{43}$/);
        return route.fulfill({contentType:"text/html",body:'<script>location.replace("https://desk.junhyuk.site/?code=one-use")</script>'});
      }
      assert.equal(url.origin,remote ? word : desk);
      if (remote) assert.ok(url.pathname.startsWith("/remote/"), url.pathname);
      const pathname = remote ? url.pathname.slice("/remote".length) : url.pathname;
      if (remote && pathname === "/api/auth/start") {
        assert.equal(url.searchParams.get("mode"),"desk-remote");
        loggedIn=true; exchanges++;
        return route.fulfill({contentType:"text/html",body:'<script>location.replace("/remote/?login=success")</script>'});
      }
      if (url.pathname === "/api/desk-auth/exchange") {
        const {code,verifier} = req.postDataJSON();
        assert.equal(code,"one-use");
        assert.equal(digest(verifier),challenge);
        loggedIn=true; exchanges++;
        return ok({});
      }
      if (pathname === (remote ? "/api/auth/session" : "/api/desk-auth/session"))
        return ok(loggedIn ? {user:{email:"viewer@example.invalid"},csrf:"test-csrf"} : {user:null});
      if (pathname === (remote ? "/api/auth/logout" : "/api/desk-auth/logout")) {
        assert.equal(req.method(), "POST");
        assert.equal(req.headers()["x-multiserver-csrf"], "test-csrf");
        loggedIn = false;
        return ok({ok:true});
      }
      if (pathname === "/desklink-downloads/Desklink.apk") return route.fulfill({status:404});
      if (!pathname.startsWith("/api/")) {
        const name = pathname === "/" ? "index.html" : pathname.slice(1);
        assert.match(name,/^(?:index\.html|assets\/[\w.-]+)$/);
        return route.fulfill({
          path:fileURLToPath(new URL(name,dist)),
          headers:name === "index.html" ? {"content-security-policy":viewerPolicy} : undefined,
        });
      }
      assert.equal(req.headers()["x-multiserver-csrf"],"test-csrf");
      const b = req.postDataJSON();
      switch (url.pathname.split("/").at(-1)) {
        case "list": return ok({devices:[
          {id:device,name:"ICE test PC",online:true,allowKeyless:true},
          {id:"legacy",name:"Legacy host",online:true,allowKeyless:false},
        ]});
        case "ice-config":
          if (powerFlow && takeoverRequests === 1) {
            bootProbes++;
            if (bootProbes === 1)
              return route.fulfill({status:404,json:{error:{code:"not-found",message:"PC가 시작 중입니다."}}});
            if (bootProbes === 2)
              return route.fulfill({status:500,json:{error:{code:"internal",message:"호스트에 연결할 수 없습니다."}}});
          }
          return ok({iceServers:[]});
        case "offer": {
          assert.equal(b.device, device);
          assert.equal(b.offer.SDP.type,"offer");
          assert.equal(b.offer.trickle,true);
          const {sdp: offerSdp} = b.offer.SDP;
          assert.match(offerSdp, /^v=0\r\n/);
          const afterRestart = powerFlow && takeoverRequests > 0;
          if (!afterRestart && !b.replace && !b.mode) {
            return route.fulfill({status:409,json:{error:{code:"already-exists",replaceSession:"active-session",canView:true,canJoin:sharedInput}}});
          }
          if (afterRestart) {
            assert.equal(b.replace, undefined);
            assert.equal(b.mode, undefined);
          } else if (watchOnly || sharedInput) {
            assert.equal(b.mode,sharedInput ? "join" : "view");
            assert.equal(b.replace,undefined);
          } else {
            assert.equal(b.replace,"active-session");
          }
          takeoverRequests++;
          if (approvalResult) return ok({session:"only-session"});
          if (nativeMouse === "ipad") {
            const {width,height,fps,mbps,preset} = b.offer.quality;
            assert.deepEqual({width,height,fps,mbps,preset},{width:0,height:0,fps:sessionUI ? 55 : 75,mbps:500,preset:3});
            assert.equal(b.offer.quality.hideCursor,true);
          }
          assert.doesNotMatch(offerSdp,/^a=(?:candidate:|end-of-candidates)/m);
          const sdp = await host.evaluate(async ({sdp, sessionUI, sharedInput}) => {
            clearInterval(window.paintTimer);
            window.hostPeer?.close();
            const pc = window.hostPeer = new RTCPeerConnection();
            window.candidates = [];
            pc.onicecandidate = e => {if(e.candidate) window.candidates.push(e.candidate.toJSON());};
            window.ops=[];window.actions=[];
            window.clipboardText="Windows 한글";
            window.clipboardRevision=1;
            pc.ondatachannel = ({channel}) => {
              if(channel.label==="control"){
                window.control=channel;channel.binaryType="arraybuffer";
                channel.onmessage=e=>{
                  if (e.data === "pointer-relative" || e.data === "pointer-absolute") window.pointerMode=e.data;
                  if (!(e.data instanceof ArrayBuffer)) return;
                  const v=new DataView(e.data);
                  window.ops.push([v.getUint8(1),v.getInt32(8,true),v.getUint8(2),v.getInt32(12,true)]);
                };
              } else if(channel.label==="motion"){
                window.motionChannel=channel;
                window.pointerMoves=[];channel.binaryType="arraybuffer";
                channel.onmessage=e=>{const v=new DataView(e.data);window.pointerMoves.push([v.getInt32(8,true),v.getInt32(12,true)]);};
              } else if(channel.label==="quality"){
                window.qualityUpdates = [];
                channel.onmessage=e=>window.qualityUpdates.push(JSON.parse(e.data));
                if (sessionUI) {
                  const sendRate = () => {
                    if (channel.readyState === "open") channel.send("network-send-mbps:12.3");
                  };
                  sendRate();
                  const timer = setInterval(sendRate, 1000);
                  channel.addEventListener("close", () => clearInterval(timer), {once:true});
                }
              } else if(channel.label==="sound"){
                window.soundChannel = channel;
                window.soundRequests = [];
                channel.onmessage = event => window.soundRequests.push(event.data);
              } else if(channel.label==="session-tools"){
                channel.onmessage=e=>{
                  if(typeof e.data!=="string")return;
                  const msg=JSON.parse(e.data);window.actions.push(msg.action);
                  if (msg.action === "add-output") window.addedOutput = JSON.parse(msg.text);
                  if (msg.action === "paste") {
                    window.clipboardText = msg.text;
                    window.clipboardRevision++;
                  }
                  const text = msg.action === "copy" ? window.clipboardText
                    : msg.action === "clipboard-version" ? String(window.clipboardRevision)
                    : msg.action === "permissions" ? JSON.stringify({clipboard:true,hostChanges:true})
                    : ["outputs","select-output","add-output"].includes(msg.action) ? JSON.stringify({
                      outputs:[{id:"primary",number:1,width:640,height:360,refresh:60,primary:true,virtual:false},
                        ...(window.addedOutput ? [{id:"secondary",number:2,primary:false,virtual:true}] : [])],
                      selected:window.addedOutput ? "secondary" : "primary",driver:sharedInput,capacity:1,
                      autoFit:sharedInput,...(msg.action === "add-output" && {rtpTimestamp:1000})
                    }) : "";
                  channel.send(JSON.stringify({...msg,ok:true,text}));
                };
              }
            };
            await pc.setRemoteDescription({type:"offer",sdp});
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
            if (sessionUI) {
              const audio = new AudioContext();
              const output = audio.createMediaStreamDestination();
              const tone = audio.createOscillator();
              tone.connect(output);
              tone.start();
              pc.addTrack(output.stream.getAudioTracks()[0]);
            }
            const answer = await pc.createAnswer();
            await pc.setLocalDescription(answer);
            return answer.sdp;
          },{sdp:offerSdp, sessionUI, sharedInput});
          answer = {type:"answer",sdp:strip(sdp)};
          return ok({session:afterRestart ? "restarted-session" : "only-session"});
        }
        case "state": {
          assert.equal(b.session,takeoverRequests > 1 && powerFlow ? "restarted-session" : "only-session");
          assert.ok(performance.now() >= retryAllowedAt, "state retried before Retry-After elapsed");
          if (transientStates.length) {
            const status = transientStates.shift();
            if (status === 429) retryAllowedAt = performance.now() + 1000;
            return route.fulfill({status, headers: status === 429 ? {"Retry-After": "1"} : {},
              body:"temporarily unavailable"});
          }
          if (approvalResult) return ok(approvalResult === "no-response" ? {pending:true} : {ended:approvalResult});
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
  if (!autoPointer) await page.addInitScript(mode => {
    if (!localStorage.getItem("desklink.input"))
      localStorage.setItem("desklink.input", JSON.stringify({mode}));
  }, "direct");
  if (accountOnly && !watchOnly) await page.addInitScript(() => {
    localStorage.setItem("desklink.input", JSON.stringify({mode:"direct",layout:"local"}));
  });
  if (sessionUI) await page.addInitScript(isIPad => {
    if (sessionStorage.getItem("desklink.test.sessionQuality")) return;
    sessionStorage.setItem("desklink.test.sessionQuality", "1");
    // The iPad fixture also seeds legacy 60 FPS settings. Init script order is
    // unspecified, so supply both rates for the session controls scenario.
    const quality = isIPad ? {resolution:"native", mbps:500, preset:3, hideCursor:true}
      : JSON.parse(localStorage.getItem("desklink.quality") || "{}");
    localStorage.setItem("desklink.quality", JSON.stringify({ ...quality, fps: 55 }));
  }, nativeMouse === "ipad");
  await page.goto(entry+"/#link=pair-fixture&name=Desktop");
  const loginButton = page.getByRole("button",{name:"Google로 로그인"});
  await loginButton.waitFor();
  assert.equal(await page.getByRole("navigation", {name:"작업 공간"}).count(), 0);
  assert.equal(await page.getByRole("button", {name:"기기 등록", exact:true}).count(), 0);
  await loginButton.click();
  await page.getByLabel("계정 프로필", {exact:true}).click();
  await page.getByRole("heading", {name:"viewer@example.invalid", exact:true}).waitFor();
  await page.keyboard.press("Escape");
  assert.equal(new URL(page.url()).hash,"#link=pair-fixture&name=Desktop");
  assert.equal(new URL(page.url()).search,"");
  assert.equal(exchanges,1);
  const deviceRow = name => page.getByRole("article", {name, exact:true});
  const connectButton = deviceRow("ICE test PC").getByRole("button", {name:"연결", exact:true});
  assert.equal(await connectButton.evaluate(button => getComputedStyle(button).position), "relative");
  const dashboardNavigation = page.getByRole("navigation", {name:"작업 공간", exact:true});
  if (autoPointer) {
    assert.equal(await page.evaluate(() => localStorage.getItem("desklink.input")), null);
  }
  if (sessionUI) {
    await page.setViewportSize({width:1120,height:720});
    assert.equal(await page.getByRole("searchbox", {name:"기기 검색", exact:true}).count(), 0);
    await page.getByRole("button", {name:"새로고침", exact:true}).click();
    const otherActions = deviceRow("ICE test PC").getByLabel("ICE test PC 더보기", {exact:true});
    const forget = page.getByRole("button", {name:"등록 해제", exact:true});
    await otherActions.click();
    await forget.waitFor();
    await page.keyboard.press("Escape");
    await forget.waitFor({state:"hidden"});
    await dashboardNavigation.getByRole("radio", {name:"설정", exact:true}).click();
    const preferences = page.locator(".viewerAppearance");
    await preferences.getByRole("radio", {name:"라이트", exact:true}).click();
    assert.equal(await page.evaluate(() => localStorage.getItem("desklink.theme")), "light");
    assert.equal(await page.getByRole("slider", {name:"프레임 상한", exact:true}).count(), 0);
    assert.equal(await page.getByRole("group", {name:"포인터 모드", exact:true}).count(), 0);
    await dashboardNavigation.getByRole("radio", {name:"내 컴퓨터", exact:true}).click();
    await page.evaluate(async () => {
      const audio = new AudioContext();
      const output = audio.createMediaStreamDestination();
      const tone = audio.createOscillator();
      tone.connect(output);
      tone.start();
      window.clientMedia = new Audio();
      window.clientMedia.volume = 0.01;
      window.clientMedia.srcObject = output.stream;
      await window.clientMedia.play();
      window.beforeConnectMediaTime = window.clientMedia.currentTime;
    });
  }
  const legacyDevice = deviceRow("Legacy host");
  await legacyDevice.waitFor();
  assert.equal(await legacyDevice.getByRole("button", {name:"연결", exact:true}).isDisabled(), true);
  assert.equal(await legacyDevice.getByText(/호스트 업데이트 필요/).isVisible(), true);
  assert.equal(await page.locator(".deviceArtwork").count(), 0);
  await connectButton.click();
  const conflict = page.getByRole("dialog",{name:"이미 연결된 PC입니다"});
  const connectionError = page.locator(".connectionResult");
  await conflict.getByRole("button",{name:sharedInput ? "함께 보기" : "보기 전용",exact:true}).waitFor();
  await conflict.getByRole("list",{name:"연결 단계"}).getByText("다른 기기가 이 PC에 연결 중입니다.").waitFor();
  await conflict.getByRole("button",{name:"연결 취소",exact:true}).click();
  await connectButton.waitFor();
  assert.equal(await connectionError.count(), 0);
  assert.equal(takeoverRequests,0);
  const closedRequest = (iceFailure || approvalResult) && page.waitForRequest(req => req.url() === entry+"/api/desklink/close");
  await connectButton.click();
  await conflict.getByRole("button",{name:sharedInput?"함께 보기":watchOnly?"보기 전용":"이 기기로 전환",exact:true}).click();
  if (approvalResult) {
    const messages = {
      "viewer-key": /호스트가 계정 연결을 확인하지 못했습니다/,
      "approval-timeout": /Windows에서 45초 안에 연결을 승인하지 않았습니다/,
      denied: /Windows에서 연결을 거절했습니다/,
      "no-response": /호스트가 응답하지 않았습니다/,
    };
    if (approvalResult === "no-response") {
      await page.locator(".connectStatus").getByText("호스트 응답 대기 중",{exact:true}).waitFor();
      await page.clock.fastForward(61_000);
    }
    await connectionError.getByText(messages[approvalResult]).waitFor();
    await connectionError.getByRole("button",{name:"닫기",exact:true}).click();
    assert.equal((await closedRequest).postDataJSON().session,"only-session");
    assert.equal(errors.length,0,errors[0]?.stack);
    console.log(`PASS approval wait outcome ${approvalResult} and session cleanup`);
  } else if (powerFlow) {
    const menu = page.getByRole("button",{name:"세션 설정",exact:true});
    const boot = page.getByRole("dialog",{name:"PC 다시 시작",exact:true});
    async function power(label, code) {
      await menu.click();
      await page.getByRole("button",{name:`PC ${label}`,exact:true}).click();
      const started = performance.now();
      await page.getByRole("slider",{name:`밀어서 ${label}`,exact:true}).press("End");
      await host.waitForFunction(command => window.ops.some(([op, value]) => op === 11 && value === command),code);
      assert.ok(performance.now() - started >= 3450);
    }
    await power("다시 시작",1);
    await page.locator('.connectionExit[data-kind="restart"]').getByText("PC 다시 시작 중").waitFor();
    await boot.getByText("Windows 부팅 및 Desklink 시작 대기 중",{exact:true}).waitFor();
    assert.equal(await host.evaluate(() => window.control.readyState), "open");
    assert.equal(await connectButton.isVisible(), false);
    if (powerFlow === "cancel") {
      await boot.getByRole("button",{name:"연결 취소",exact:true}).click();
      await connectButton.waitFor();
      assert.equal(takeoverRequests,1);
      assert.equal(bootProbes,0);
    } else {
      const failedProbe = page.waitForResponse(response =>
        response.url() === entry + "/api/desklink/ice-config" && response.status() === 500);
      await host.evaluate(() => window.control.close());
      await failedProbe;
      await boot.getByText("Windows 부팅 및 Desklink 시작 대기 중",{exact:true}).waitFor();
      assert.equal(await connectionError.count(), 0);
      await host.waitForFunction(() => window.control?.readyState === "open");
      await page.waitForFunction(() => document.querySelector("video")?.videoWidth > 0);
      assert.equal(bootProbes,3);
      assert.equal(takeoverRequests,2);
      await power("종료",2);
      await page.locator('.connectionExit[data-kind="shutdown"]').getByText("PC 종료 중").waitFor();
      await host.evaluate(() => window.control.close());
      await connectButton.waitFor();
    }
    assert.equal(await connectionError.count(), 0);
    assert.equal(errors.length,0,errors[0]?.stack);
    console.log(`PASS power transition and ${powerFlow === "cancel" ? "canceled boot wait" : "automatic reconnect after offline response and shutdown"}`);
  } else if (accountOnly) {
    await host.waitForFunction(()=>window.control?.readyState==="open",null,{timeout:15000});
    await page.waitForFunction(() => document.querySelector("video")?.videoWidth > 0);
    assert.ok(trickled>0);
    assert.equal(takeoverRequests,1);
    assert.equal(await page.getByLabel("뷰어 연결 키",{exact:true}).count(),0);
    if (!watchOnly) {
      await host.waitForFunction(() => window.motionChannel?.readyState === "open");
      await host.evaluate(() => {
        window.firstMotion = window.motionChannel;
        window.firstMotion.close();
      });
      await host.waitForFunction(() => window.motionChannel !== window.firstMotion && window.motionChannel.readyState === "open");
      assert.deepEqual(await host.evaluate(() => [window.motionChannel.ordered, window.motionChannel.maxRetransmits,
        window.control.readyState, window.hostPeer.connectionState]), [false, 0, "open", "connected"]);
      await page.locator("video").focus();
      await page.keyboard.down("Control");
      await page.keyboard.down("a");
      await page.keyboard.up("Control");
      await page.keyboard.down("a"); // repeat after releasing Ctrl
      await page.keyboard.up("a");
      await page.keyboard.press("b");
      await host.waitForFunction(() => window.ops.some(([op, code]) => op === 9 && code === 98));
      assert.deepEqual(await host.evaluate(() => window.ops.filter(([op]) => op === 3 || op === 9)
        .map(([op, code, down]) => [op, code, down])),
        [[3,29,1],[3,30,1],[3,29,0],[3,30,0],[9,98,0]]);
    }
    await page.getByRole("button", {name:"세션 설정", exact:true}).click();
    await page.getByRole("button", {name:"연결 종료", exact:true}).click();
    await page.locator('.connectionExit[data-kind="disconnect"]').getByText("연결이 종료되었습니다").waitFor();
    await page.getByLabel("계정 프로필", {exact:true}).click();
    await page.getByRole("button", {name:"로그아웃", exact:true}).click();
    await loginButton.waitFor();
    assert.equal(loggedIn,false);
    assert.equal(await dashboardNavigation.count(),0);
    assert.equal(errors.length,0,errors[0]?.stack);
    console.log(`PASS account-only ${watchOnly ? "view" : "control"} connection and trickle WebRTC`);
  } else if (iceFailure) {
    if (iceFailure === "timeout") {
      await page.locator(".connectStatus").getByText("호스트 응답 수신 · 네트워크 연결 중",{exact:true}).waitFor();
      await page.clock.fastForward(26_000);
    }
    await connectionError.getByText(/TURN 중계가 설정되어 있지 않습니다/).waitFor();
    await connectionError.getByRole("button",{name:"닫기",exact:true}).click();
    await connectButton.waitFor();
    assert.equal((await closedRequest).postDataJSON().session,"only-session");
    assert.equal(errors.length,0,errors[0]?.stack);
    console.log(`PASS failed ICE (${iceFailure}), relay guidance and session cleanup`);
  } else if (sharedInput) {
    await host.waitForFunction(() => window.control?.readyState === "open");
    const video = page.getByLabel("원격 데스크톱", {exact:true});
    await page.waitForFunction(() => document.querySelector("video")?.videoWidth > 0);
    await page.setViewportSize({width:392,height:740});
    await page.getByRole("button", {name:"세션 설정",exact:true}).click();
    const drawer = page.locator("#session-tools");
    // A fixed initial resolution can already have the fit segment selected.
    await drawer.getByRole("radio",{name:"실제 크기",exact:true}).click();
    await drawer.getByRole("radio",{name:"화면 맞춤",exact:true}).click();
    const expectedSize = await video.evaluate(v => ({width:v.clientWidth*devicePixelRatio,height:v.clientHeight*devicePixelRatio}));
    await drawer.getByRole("button",{name:"가상 모니터 추가",exact:true}).click();
    await drawer.getByRole("button",{name:"모니터 2",exact:true,pressed:true}).waitFor();
    const fit = await host.evaluate(() => window.addedOutput);
    assert.deepEqual({width:fit.width,height:fit.height},expectedSize);
    assert.ok(fit.fps > 0);
    await host.waitForFunction(({width,height}) => window.qualityUpdates.some(q=>q.width === width && q.height === height), expectedSize);
    if (captureDirectory) {
      await mkdir(captureDirectory,{recursive:true});
      await page.screenshot({path:resolve(captureDirectory,"added-monitor-portrait.png"),animations:"disabled"});
    }
    await segment(drawer,"입력").click();
    await drawer.getByRole("radio",{name:"터치",exact:true}).click();
    await drawer.getByRole("button",{name:"닫기",exact:true}).click();
    await drawer.waitFor({state:"detached"});
    const cdp = await page.context().newCDPSession(page);
    await cdp.send("Emulation.setTouchEmulationEnabled",{enabled:true,maxTouchPoints:2});
    const {left,top,contentWidth,contentHeight} = await video.evaluate(v => {
      const rect = v.getBoundingClientRect();
      const scale = Math.min(rect.width/v.videoWidth,rect.height/v.videoHeight);
      const contentWidth = v.videoWidth*scale, contentHeight = v.videoHeight*scale;
      return {left:rect.left + (rect.width-contentWidth)/2,top:rect.top + (rect.height-contentHeight)/2,contentWidth,contentHeight};
    });
    const tap = async (x,y) => {
      await cdp.send("Input.dispatchTouchEvent",{type:"touchStart",touchPoints:[{x,y}]});
      await cdp.send("Input.dispatchTouchEvent",{type:"touchEnd",touchPoints:[]});
    };
    const x = left + contentWidth * .25, y = top + contentHeight * .75;
    await tap(x,y);
    await page.evaluate(() => {window.displayRTPTimestamp = 1000;});
    await video.evaluate(v => new Promise(resolve => v.requestVideoFrameCallback(resolve)));
    assert.deepEqual(await host.evaluate(() => window.ops.filter(([op]) => op === 8)),[]);
    await tap(x,top-8);
    await tap(x,y);
    await host.waitForFunction(() => window.ops.some(([op,,phase]) => op === 8 && phase === 2));
    const contacts = await host.evaluate(() => window.ops.filter(([op,,phase]) => op === 8 && phase !== 1));
    assert.equal(contacts.length,2);
    for (const [op,nx,phase,ny] of contacts) {
      assert.equal(op,8);
      assert.ok(phase === 0 || phase === 2);
      assert.ok(Math.abs(nx-16384) < 220 && Math.abs(ny-49151) < 500,`touch mapped to ${nx},${ny}`);
    }
    await cdp.send("Emulation.setTouchEmulationEnabled",{enabled:false});
    await cdp.detach();
    await page.getByRole("button", {name:"세션 설정",exact:true}).click();
    await segment(drawer,"입력").click();
    await drawer.getByRole("radio",{name:"Auto",exact:true}).click();
    await drawer.getByRole("button",{name:"닫기",exact:true}).click();
    await drawer.waitFor({state:"detached"});
    await host.waitForFunction(() => window.qualityUpdates.some(q => q.hideCursor === false));
    assert.equal(await page.locator(".localCursor").count(), 0);
    await host.evaluate(() => {window.ops=[];window.pointerMoves=[];});
    await page.mouse.click(x,y);
    await host.waitForFunction(() => window.ops.some(([op,,flags]) => op === 7 && flags === 1));
    assert.deepEqual(await host.evaluate(() => window.ops.filter(([op]) => op === 2)),[]);
    assert.deepEqual(await host.evaluate(() => window.pointerMoves),[]);
    assert.equal(errors.length,0,errors[0]?.stack);
    console.log("PASS shared control, 2× device mode request, first-frame touch gate and current-position mouse click");
  } else if (autoPointer) {
    await host.waitForFunction(() => window.control?.readyState === "open");
    await host.evaluate(() => window.control.send("touch-independent"));
    const video = page.getByLabel("원격 데스크톱", {exact:true});
    const menu = page.getByRole("button", {name:"세션 설정", exact:true});
    const drawer = page.locator("#session-tools");
    const captured = page.locator(".stage.mouseCaptured");
    await page.setViewportSize({width:740,height:360});
    await page.waitForFunction(() => document.querySelector("video")?.videoWidth > 0);
    await menu.click();
    await segment(drawer, "입력").click();
    assert.equal(await drawer.getByRole("radio", {name:"Auto", exact:true}).isChecked(), true);
    const cursorSwitch = drawer.getByRole("switch", {name:"커서 표시", exact:true});
    if (await cursorSwitch.getAttribute("aria-checked") !== "true") await cursorSwitch.click();
    assert.equal(await cursorSwitch.getAttribute("aria-checked"), "true");
    if (captureDirectory) {
      await mkdir(captureDirectory, {recursive:true});
      await drawer.getByRole("radio", {name:"Auto", exact:true}).scrollIntoViewIfNeeded();
      await page.screenshot({path:resolve(captureDirectory, "pointer-auto.png"), animations:"disabled"});
    }
    await drawer.getByRole("button", {name:"닫기", exact:true}).click();
    await drawer.waitFor({state:"detached"});
    const cdp = await page.context().newCDPSession(page);
    await cdp.send("Emulation.setTouchEmulationEnabled", {enabled:true,maxTouchPoints:2});
    const {x,y,width,height} = await video.boundingBox();
    const fingers = [0.4, 0.6].map((position, id) => ({x:x+width*position,y:y+height/2,id}));
    const touch = (type, touchPoints = []) => cdp.send("Input.dispatchTouchEvent", {type,touchPoints});
    const bounds = await video.evaluate(v => {
      const rect = v.getBoundingClientRect();
      const scale = Math.min(rect.width / v.videoWidth, rect.height / v.videoHeight);
      const w = v.videoWidth * scale, h = v.videoHeight * scale;
      return {left:rect.left + (rect.width-w)/2, top:rect.top + (rect.height-h)/2, w, h};
    });
    const first = {x:bounds.left+bounds.w*.25, y:bounds.top+bounds.h*.2};
    const second = {x:bounds.left+bounds.w*.75, y:bounds.top+bounds.h*.55};
    await host.evaluate(() => { window.ops = []; window.pointerMoves = []; });
    await video.evaluate(v => {
      const rect = v.getBoundingClientRect();
      for (const type of ["pointerdown","pointerup"]) {
        const event = new PointerEvent(type, {bubbles:true, pointerType:"", button:0,
          clientX:rect.left+rect.width/2, clientY:rect.top+rect.height*.9});
        v.dispatchEvent(event);
      }
    });
    assert.notEqual(await video.evaluate(v => getComputedStyle(v).cursor), "none");
    await page.mouse.click(first.x, first.y);
    await video.evaluate(v => {
      v.play = () => Promise.resolve();
      v.pause();
    });
    await page.mouse.move(second.x, second.y, {steps:12});
    await host.waitForFunction(() => window.pointerMoves.some(([x,y]) => x > 48000 && y > 35000));
    assert.equal(await video.evaluate(v => v.paused), true);
    assert.notEqual(await video.evaluate(v => getComputedStyle(v).cursor), "none");
    await video.evaluate(v => {
      delete v.play;
      return v.play();
    });
    await page.mouse.click(second.x, second.y);
    await host.waitForFunction(() => window.ops.filter(([op]) => op === 2).length === 4);
    const clicks = await host.evaluate(() => window.ops.filter(([op]) => op === 2));
    assert.deepEqual(clicks.map(([,,flags]) => flags), [1,0,1,0]);
    for (const [i,[,x,,y]] of clicks.entries()) {
      const [nx,ny] = i < 2 ? [16384,13107] : [49151,36044];
      assert.ok(Math.abs(x-nx) < 350 && Math.abs(y-ny) < 350, `mouse click mapped to ${x},${y}`);
    }
    assert.deepEqual(await host.evaluate(() => window.ops.filter(([op]) => [6,7,8].includes(op))), []);
    assert.equal(await page.locator(".touchIndicators span").count(), 0);
    assert.equal(await captured.count(), 0);
    assert.equal(await page.evaluate(() => document.pointerLockElement), null);
    if (nativeMouse) assert.equal(await page.evaluate(() => window.nativeControls.some(action => action.action === "mouse")), false);

    await host.evaluate(() => { window.ops = []; window.pointerMoves = []; });
    await touch("touchStart", fingers);
    await host.waitForFunction(() => window.ops.filter(([op,,flags]) => op === 8 && (flags & 3) === 0).length === 2);
    assert.equal(await page.locator(".touchIndicators span").count(), 2);
    const cursor = page.locator(".localCursor");
    assert.equal(await cursor.isVisible(), true);
    const saved = await cursor.boundingBox();
    assert.ok(Math.abs(saved.x + 1 - second.x) < 2 && Math.abs(saved.y + 1 - second.y) < 2);
    // A capable host keeps contacts alive while the viewer is stationary.
    await host.evaluate(() => new Promise(resolve => setTimeout(resolve, 120)));
    assert.deepEqual(await host.evaluate(() => window.ops.filter(([op,,flags]) => op === 8 && (flags & 3) === 1)), []);
    await touch("touchMove", fingers.map(point => ({...point, y:point.y+22})));
    await host.waitForFunction(() => new Set(window.ops.filter(([op,,flags,y]) =>
      op === 8 && (flags & 3) === 1 && y > 32768).map(([,,flags]) => (flags & 0x7f) >> 2)).size === 2);
    const moves = await host.evaluate(() => [...new Map(window.ops.filter(([op,,flags,y]) =>
      op === 8 && (flags & 3) === 1 && y > 32768).map(packet => [(packet[2] & 0x7f) >> 2, packet])).values()]);
    assert.notEqual(moves[0][1], moves[1][1]);
    assert.ok(moves.every(([,x,,y]) => Math.abs(x - 32768) > 1000 && y > 32768));
    if (captureDirectory) await page.screenshot({path:resolve(captureDirectory, "pointer-auto-touch.png")});
    assert.equal(await host.evaluate(() => window.ops.every(([op,,flags]) => op === 8 && (flags & 0x80))), true);
    assert.deepEqual(await host.evaluate(() => window.pointerMoves), []);
    await page.mouse.click(first.x, first.y);
    await host.waitForFunction(() => window.ops.filter(([op]) => op === 2).length === 2);
    assert.equal(await cursor.isVisible(), false);
    assert.equal(await page.locator(".touchIndicators span").count(), 2);
    await touch("touchCancel");
    await host.waitForFunction(() => window.ops.filter(([op,,flags]) => op === 8 && (flags & 3) === 2).length === 2);
    assert.equal(await host.evaluate(() => window.ops.every(([op,,flags]) => op === 2 || (op === 8 && (flags & 0x80)))), true);
    await page.locator(".touchIndicators span").first().waitFor({state:"detached"});
    await page.mouse.click(first.x, first.y);
    await host.waitForFunction(() => window.ops.filter(([op]) => op === 2).length === 4);
    assert.equal(await captured.count(), 0);
    await touch("touchStart", fingers.slice(0,1));
    await touch("touchEnd");
    await host.waitForFunction(() => window.ops.filter(([op,,flags]) => op === 8 && (flags & 3) === 2).length === 3);
    assert.equal(await cursor.isVisible(), true);
    const restored = await cursor.boundingBox();
    assert.ok(Math.abs(restored.x + 1 - first.x) < 2 && Math.abs(restored.y + 1 - first.y) < 2);
    if (nativeMouse === "ipad") {
      await checkCapsLock(page, host, false);
      await checkDesktopTransition(page, host);
      const nativeInput = (type, detail) => page.evaluate(({type,detail}) =>
        window.dispatchEvent(new CustomEvent(type, {detail})), {type,detail});
      const nativePoint = async (type, point, ...values) => {
        const location = await page.evaluate(({x,y}) => [x / innerWidth, y / innerHeight], point);
        await nativeInput(type, [...location, ...values]);
      };
      const wheel = (target, point = {x:0,y:0}) => video.evaluate((v, {target,point}) =>
        (target === "video" ? v : document).dispatchEvent(new WheelEvent("wheel", {
          clientX:point.x,clientY:point.y,deltaY:100,bubbles:true,cancelable:true
        })), {target,point});
      const expectWheel = async (units, nx, ny) => {
        await host.waitForFunction(() => window.ops.some(([op]) => op === 4));
        const [report] = await host.evaluate(() => window.ops.filter(([op]) => op === 4));
        assert.equal(report[2],1);
        assert.equal(report[3],units);
        assert.ok(Math.abs((report[1]&65535)-nx)<350 && Math.abs((report[1]>>>16)-ny)<350);
      };
      await page.mouse.move(first.x, first.y);
      await wheel("document", first);
      await expectWheel(-120,16384,13107);
      await host.evaluate(() => {window.ops=[];});
      await wheel("video");
      await expectWheel(-120,16384,13107);
      await host.evaluate(() => {window.ops=[];});
      await video.evaluate((v, point) => {
        for (const type of ["mousedown","mouseup"]) v.dispatchEvent(new MouseEvent(type,{
          clientX:point.x,clientY:point.y,button:0,bubbles:true
        }));
      }, second);
      await host.waitForFunction(() => window.ops.filter(([op]) => op === 2).length === 2);
      assert.ok(await host.evaluate(() => window.ops.filter(([op]) => op === 2)
        .every(([,x,,y]) => Math.abs(x-49151)<350 && Math.abs(y-36044)<350)));
      await host.evaluate(() => {window.ops=[];});
      await nativeInput("desklink:indirect-ready", true);
      await nativePoint("desklink:indirect-pointer", first, 0, 0);
      await page.waitForTimeout(650);
      const third = {x:bounds.left+bounds.w*.55, y:bounds.top+bounds.h*.7};
      for (const position of [second, third]) {
        await nativePoint("desklink:indirect-pointer", position, 1, 1);
        await page.mouse.click(first.x,first.y); // WebKit repeats the old coordinate.
        await nativePoint("desklink:indirect-pointer", position, 2, 0);
      }
      await host.waitForFunction(() => window.ops.filter(([op]) => op === 2).length >= 4);
      const nativeClicks = await host.evaluate(() => window.ops.filter(([op]) => op === 2));
      assert.deepEqual(nativeClicks.map(([,,flags]) => flags), [1,0,1,0]);
      for (const [i,[,x,,y]] of nativeClicks.entries()) {
        const [nx,ny] = i < 2 ? [49151,36044] : [36044,45875];
        assert.ok(Math.abs(x-nx)<350 && Math.abs(y-ny)<350);
      }
      await host.evaluate(() => {window.ops=[];});
      await wheel("video", second);
      await nativePoint("desklink:indirect-scroll", second, -100);
      await expectWheel(-120,49151,36044);
      await menu.click();
      await segment(drawer,"입력").click();
      await drawer.getByRole("radio",{name:"터치",exact:true}).click();
      await drawer.getByRole("button",{name:"닫기",exact:true}).click();
      await drawer.waitFor({state:"detached"});
      await host.evaluate(() => {window.ops=[];});
      await nativePoint("desklink:indirect-scroll", first, -100);
      await expectWheel(-120,16384,13107);
      console.log("PASS iPad fresh click coordinates and native or WebKit scroll in Auto and Touch");
    }
    await host.waitForFunction(() => window.qualityUpdates.some(q => q.hideCursor === true));
    assert.equal(errors.length, 0, errors[0]?.stack);
    console.log(`PASS Auto native cursor during frozen video, retained touch cursor, and positioned mouse input (${nativeMouse || "browser"})`);
  } else if (sessionUI) {
    await host.waitForFunction(() => window.control?.readyState === "open", null, {timeout:15000});
    const video = page.getByLabel("원격 데스크톱", {exact:true});
    const menu = page.getByRole("button", {name:"세션 설정", exact:true});
    const drawer = page.locator("#session-tools");
    await menu.waitFor();
    const initialVideo = await video.elementHandle();
    const initialFrames = await video.evaluate(element => element.getVideoPlaybackQuality().totalVideoFrames);
    await host.waitForFunction(() => window.soundRequests.includes("on"));
    await page.waitForFunction(() => !window.clientMedia.paused &&
      window.clientMedia.currentTime > window.beforeConnectMediaTime + 0.2 && window.remoteSoundPlaying());
    if (nativeMouse === "ipad") assert.equal(await page.evaluate(() => navigator.audioSession.type), "ambient");
    console.log("PASS client media continues across connection with remote audio on by default");

    await video.evaluate(async element => {
      window.originalTrack = element.srcObject.getVideoTracks()[0];
      window.clientMedia.pause();
      window.videoPaused = false;
      element.addEventListener("pause", () => { window.videoPaused = true; }, {once:true});
      await window.clientMedia.play();
      window.resumeFrames = element.getVideoPlaybackQuality().totalVideoFrames;
      window.resumeMediaTime = window.clientMedia.currentTime;
    });
    await page.waitForFunction(() => {
      const video = document.querySelector("video");
      return !video.paused && video.srcObject.getVideoTracks()[0] === window.originalTrack &&
        video.getVideoPlaybackQuality().totalVideoFrames > window.resumeFrames + 5 &&
        window.clientMedia.currentTime > window.resumeMediaTime + 0.2 && window.remoteSoundPlaying();
    });
    assert.equal(await page.evaluate(() => window.videoPaused), false);
    await page.locator(".connectionOverlay").waitFor({state:"detached"});
    assert.equal(await page.evaluate(() => window.remoteVideoCopies), 0, "overlay controls must not copy live remote frames");
    if (captureDirectory) {
      await mkdir(captureDirectory, {recursive:true});
      await page.screenshot({path:resolve(captureDirectory, "session-playback.png")});
    }
    console.log("PASS starting client media leaves remote frames and remote audio playing together");
    await video.focus();
    await page.keyboard.down("w");
    await host.waitForFunction(() => window.ops.some(([op, key, flags]) => op === 3 && key === 17 && flags === 1));
    const beforeOpen = await host.evaluate(() => window.ops.length);
    // Observe the first layout in the page. A round trip through Playwright
    // after the click can outlast the entire 290 ms animation on a busy GPU.
    await page.evaluate(() => {
      window.drawerOpening = new Promise(resolve => {
        const observer = new MutationObserver(() => {
          const panel = document.getElementById("session-tools");
          if (!panel) return;
          observer.disconnect();
          resolve(inspect(panel));
        });
        observer.observe(document.body, {childList: true, subtree: true});
      });
      function inspect(panel) {
        const animations = panel.getAnimations();
        if (animations.length !== 1) return {animations: animations.length};
        const animation = animations[0];
        const duration = animation.effect.getComputedTiming().duration;
        animation.currentTime = duration;
        const collapsed = panel.getBoundingClientRect();
        const anchor = panel.closest(".stage").querySelector(".menuBall .sessionLens").getBoundingClientRect();
        const anchorOffset = Math.hypot(collapsed.left + collapsed.width / 2 - anchor.left - anchor.width / 2,
          collapsed.top + collapsed.height / 2 - anchor.top - anchor.height / 2);
        animation.currentTime = duration / 2;
        const nav = panel.querySelector(".dockNav");
        const {width, height} = nav.getBoundingClientRect();
        const style = getComputedStyle(panel);
        return {animations: 1, duration, anchorOffset, scalesContent: width < nav.offsetWidth && height < nav.offsetHeight,
          clipPath: style.clipPath, backdrop: style.backdropFilter};
      }
    });
    await menu.click();
    await drawer.waitFor();
    const opening = await page.evaluate(() => window.drawerOpening);
    assert.equal(opening.animations, 1);
    assert.ok(opening.duration <= 320 && opening.anchorOffset < 1 && opening.scalesContent, JSON.stringify(opening));
    assert.equal(opening.clipPath, "none");
    assert.equal(opening.backdrop, "none");
    await host.waitForFunction(index => window.ops.slice(index).some(([op]) => op === 5), beforeOpen);
    await page.keyboard.up("w");
    const beforeSettings = await host.evaluate(() => window.ops.length);

    const panelBounds = async () => {
      await page.waitForFunction(() => {
        const panel = document.getElementById("session-tools");
        return panel && !panel.getAnimations({subtree:true}).some(animation => {
          if (!animation.pending && animation.playState !== "running") return false;
          const target = animation.effect?.target;
          return target === panel || (target instanceof Element &&
            target.matches(".dockBody,.dockPage,.dockCustom,.dockDisclosureClip"));
        });
      });
      return drawer.evaluate(panel => {
        const {top, bottom} = panel.getBoundingClientRect();
        return {top, bottom};
      });
    };
    const initialBounds = await panelBounds();
    assert.ok(Math.abs(initialBounds.top - 4) <= 1, JSON.stringify(initialBounds));
    const header = drawer.locator(".drawerTitle");
    const close = header.getByRole("button", {name:"닫기", exact:true});
    await close.focus();
    assert.equal(await close.evaluate(button => getComputedStyle(button).outlineStyle), "none");
    assert.equal(await header.evaluate(element => getComputedStyle(element, "::before").animationName), "dock-aurora");
    assert.match(await header.evaluate(element => getComputedStyle(element, "::after").backgroundImage), /^linear-gradient/);
    assert.equal(await drawer.locator(".dockNav").evaluate(element => getComputedStyle(element).borderBottomWidth), "0px");
    const connectionDot = header.locator(".dockIdentity > .dockConnected");
    await connectionDot.waitFor();
    assert.equal(await header.getByText("연결됨", {exact:true}).count(), 0);
    assert.equal(await connectionDot.evaluate(dot => dot.getBoundingClientRect().left > dot.previousElementSibling.getBoundingClientRect().right), true);
    const liveStats = header.locator(".dockLiveMetrics > .dockMetric");
    assert.equal(await liveStats.count(), 4);
    await page.waitForFunction(() => [...document.querySelectorAll(".dockLiveMetrics > .dockMetric")]
      .slice(0,3).every(metric => !metric.textContent.includes("—")));
    for (const metric of await liveStats.locator("[data-value]").all()) {
      assert.match(await metric.getAttribute("data-value"), /^(\d+\.\d|—)$/);
    }
    const disconnect = header.getByRole("button", {name:"연결 종료", exact:true});
    await disconnect.waitFor();
    await header.evaluate(async element => {
      await Promise.allSettled(element.getAnimations({subtree:true})
        .filter(a => a.transitionProperty === "background-color").map(a => a.finished));
    });
    const buttons = await header.locator(".dockHeaderActions button").evaluateAll(elements => elements.map(button => {
      const style = getComputedStyle(button);
      const {width, height, borderRadius, backgroundColor} = style;
      const strength = style.getPropertyValue("--dock-button-strength").trim();
      const glass = button.hasAttribute("data-glass-ready") && !!button.querySelector("canvas");
      return {name: button.getAttribute("aria-label"), width, height, borderRadius, backgroundColor, strength, glass};
    }));
    assert.ok(buttons.every(({width, height, borderRadius}) => width === buttons[0].width &&
      height === width && borderRadius === "50%"), JSON.stringify(buttons));
    assert.deepEqual(buttons.map(button => button.name), ["화면 테마 전환", "전체 화면", "화면 회전", "원격 오디오", "PC 종료", "PC 다시 시작", "연결 종료", "닫기"]);
    assert.ok(await header.evaluate(element => element.offsetHeight <= 130 &&
      element.querySelector(".dockMediaActions").getBoundingClientRect().top >=
        element.querySelector(".dockHeaderIntro").getBoundingClientRect().bottom));
    for (const {backgroundColor, strength, glass} of buttons.slice(4, 7)) {
      assert.equal(strength,"88%");
      if (!glass) assert.match(backgroundColor, /0\.88\)?$/);
    }
    await disconnect.hover();
    assert.equal(await disconnect.evaluate(button => getComputedStyle(button).backgroundColor), buttons[6].backgroundColor);
    const themeButton = header.getByRole("button", {name:"화면 테마 전환", exact:true});
    const themeBackground = await themeButton.evaluate(button => getComputedStyle(button).backgroundColor);
    await themeButton.hover();
    assert.equal(await themeButton.evaluate(button => getComputedStyle(button).backgroundColor), themeBackground);
    const fullscreen = header.getByRole("button", {name:"전체 화면", exact:true});
    assert.equal(await drawer.getByRole("button", {name:"전체 화면", exact:true}).count(), 1);
    const themeFade = page.waitForFunction(() => document.querySelector(".dockBody").getAnimations().some(
      animation => animation.transitionProperty === "background-color"));
    await themeButton.click();
    await themeFade;
    await panelBounds();
    assert.equal(await page.evaluate(() => document.documentElement.dataset.appearance), "dark");
    await page.waitForFunction(() =>
      getComputedStyle(document.querySelector(".dockDisconnect")).getPropertyValue("--dock-button-bg").includes("60%"));
    await themeButton.click();
    await panelBounds();
    assert.equal(await page.evaluate(() => document.documentElement.dataset.appearance), "light");
    await fullscreen.click();
    await page.waitForFunction(() => document.fullscreenElement?.classList.contains("stage"));
    await fullscreen.click();
    await page.waitForFunction(() => !document.fullscreenElement);
    if (noWebGL) assert.equal(await drawer.locator(".dockNav canvas").count(), 0);
    else await drawer.locator(".dockNav canvas").waitFor({state:"attached"});
    const monitor = drawer.getByRole("button", {name:"모니터 1", exact:true});
    await monitor.waitFor();
    assert.equal(await monitor.getAttribute("aria-pressed"), "true");
    const highlightColor = await drawer.evaluate(element => {
      const hex = getComputedStyle(element).getPropertyValue("--desk-glass-highlight").trim();
      return `rgb(${Array.from(hex.slice(1).matchAll(/../g), ([channel]) => parseInt(channel, 16)).join(", ")})`;
    });
    const surface = await monitor.evaluate(element => {
      const style = getComputedStyle(element);
      if (!element.hasAttribute("data-glass-ready")) return style.backgroundColor;
      // The optical renderer takes over the CSS fill once its canvas is ready.
      const canvas = element.querySelector("canvas");
      if (!canvas?.width || !canvas.height) return "missing glass canvas";
      const probe = document.createElement("span");
      probe.style.color = style.getPropertyValue("--dock-button-bg");
      element.append(probe);
      const color = getComputedStyle(probe).color;
      probe.remove();
      return color;
    });
    assert.equal(surface, highlightColor);
    assert.equal(await drawer.locator(".dockNav :is([data-glass-highlight], .choiceIndicator)").evaluate(element => getComputedStyle(element).backgroundColor), highlightColor);
    assert.ok(await monitor.evaluate(element => Math.abs(element.offsetWidth / element.offsetHeight - 16/9) < .06));
    for (const name of ["출력할 모니터", "목록 새로고침", "호스트 화면 해상도", "모니터 1 제거"]) {
      assert.equal(await drawer.getByText(name, {exact:true}).count(), 0);
    }
    const groups = await drawer.locator(".dockSection").evaluateAll(sections => sections.map(section => {
      const heading = section.querySelector("h3");
      const card = section.querySelector(".dockSectionBody");
      const {fontSize, fontWeight} = getComputedStyle(heading);
      return {outside: heading.getBoundingClientRect().bottom < card.getBoundingClientRect().top,
        fontSize, fontWeight, radius: getComputedStyle(card).borderRadius};
    }));
    assert.ok(groups.length >= 2 && groups.every(group => group.outside && group.fontSize === "16px" &&
      Number(group.fontWeight) >= 700 && group.radius === "14px"), JSON.stringify(groups));

    await page.setViewportSize({width:1120,height:1760});
    const tallBounds = await panelBounds();
    assert.ok(Math.abs(tallBounds.top - 4) <= 1, JSON.stringify(tallBounds));
    await drawer.getByRole("heading", {name:"전송 품질", exact:true}).waitFor();
    await slider(drawer, "프레임 상한").waitFor();
    assert.equal(await drawer.getByRole("spinbutton").count(), 0);
    const fpsRow = drawer.locator(".rangeRow").filter({has:slider(page, "프레임 상한")});
    assert.deepEqual(await fpsRow.locator(".rangeLimits span").allTextContents(), ["15", "120"]);
    assert.equal(await fpsRow.locator(".rangeReadout small").textContent(), "FPS");
    assert.equal(await drawer.evaluate(element => getComputedStyle(element).getPropertyValue("--dock-accent").trim()), "#a9c3d3");
    assert.equal(await disclosure(drawer, "전송 품질").count(), 0);
    const qualityDetails = disclosure(drawer, "고급 영상 설정");
    assert.equal((await qualityDetails.textContent()).trim(), "");
    assert.ok(await qualityDetails.evaluate(summary => {
      const {left, width, height} = summary.getBoundingClientRect();
      const parent = summary.parentElement.getBoundingClientRect();
      return height >= 44 && width >= 80 && Math.abs(left + width / 2 - parent.left - parent.width / 2) < 1 &&
        getComputedStyle(summary.parentElement).borderTopWidth === "0px";
    }));
    await qualityDetails.hover();
    assert.equal(await qualityDetails.evaluate(summary => getComputedStyle(summary).backgroundColor), "rgba(0, 0, 0, 0)");
    await qualityDetails.click();
    assert.equal(await qualityDetails.evaluate(summary => getComputedStyle(summary).outlineStyle), "none");
    const expandedBounds = await panelBounds();
    assert.ok(Math.abs(tallBounds.top - expandedBounds.top) <= 1 && expandedBounds.bottom > tallBounds.bottom + 10,
      JSON.stringify({tallBounds, expandedBounds}));
    await qualityDetails.press("Space");
    const collapsedBounds = await panelBounds();
    assert.ok(Math.abs(collapsedBounds.bottom - tallBounds.bottom) <= 1, JSON.stringify({collapsedBounds, tallBounds}));
    await page.setViewportSize({width:1120,height:720});

    const direction = async tab => {
      await segment(drawer, tab).click();
      return drawer.locator(".dockPage[data-leaving]").evaluate(outgoing => {
        const incoming = outgoing.parentElement.querySelector(".dockPage:not([data-leaving])");
        const first = incoming.getAnimations()[0].effect.getKeyframes()[0];
        const last = outgoing.getAnimations()[0].effect.getKeyframes().at(-1);
        const sign = transform => Math.sign(parseFloat(transform.match(/-?[\d.]+%/)[0]));
        return [sign(first.transform), sign(last.transform), outgoing.inert];
      });
    };
    const forward = await direction("연결");
    assert.deepEqual(forward, [1, -1, true]);
    await header.getByRole("button", {name:"PC 종료", exact:true}).waitFor();
    await header.getByRole("button", {name:"PC 다시 시작", exact:true}).waitFor();
    const powerStack = await header.evaluate(element => {
      const boxes = [".dockShutdown", ".dockRestart", ".dockDisconnect", ".dockClose"].map(selector =>
        element.querySelector(selector).getBoundingClientRect());
      return boxes[0].left === boxes[2].left && boxes[1].left === boxes[3].left && boxes[0].bottom < boxes[2].top;
    });
    assert.ok(powerStack);
    await drawer.getByRole("switch", {name:"화면 가리기", exact:true}).waitFor();
    assert.equal(await drawer.getByRole("button", {name:"잠금", exact:true}).count(), 0);
    if (captureDirectory) {
      await mkdir(captureDirectory, {recursive:true});
      await panelBounds();
      await page.screenshot({path:resolve(captureDirectory, "session-network-1120x720.png"), animations:"disabled"});
    }
    const backward = await direction("출력");
    assert.deepEqual(backward, [-1, 1, true]);
    await panelBounds();
    console.log("PASS popup anchor, fixed top inset, animated disclosure and directional tabs, live stats and header actions");

    if (captureDirectory) {
      await mkdir(captureDirectory, {recursive:true});
      await page.screenshot({path:resolve(captureDirectory, "session-output-1120x720.png"), animations:"disabled"});
    }
    const sound = header.getByRole("button", {name:"원격 오디오", exact:true});
    await header.getByRole("button", {name:"원격 오디오", exact:true, pressed:true}).waitFor();
    await sound.press("Space");
    await host.waitForFunction(() => window.soundRequests.includes("off"));
    assert.deepEqual(await host.evaluate(() => window.soundRequests), ["on", "off"]);
    await header.getByRole("button", {name:"원격 오디오", exact:true, pressed:false}).waitFor();
    await page.waitForFunction(isIPad => isIPad ? window.remoteAnalyser.context.state === "suspended" :
      window.remoteAudio.paused && window.remoteAudio.srcObject === null, nativeMouse === "ipad");
    await sound.press("Space");
    await host.waitForFunction(() => window.soundRequests.length === 3);
    assert.deepEqual(await host.evaluate(() => window.soundRequests), ["on", "off", "on"]);
    await header.getByRole("button", {name:"원격 오디오", exact:true, pressed:true}).waitFor();
    await page.waitForFunction(() => window.remoteSoundPlaying() && !window.clientMedia.paused);
    console.log("PASS header audio button stops and restarts the output during client playback");
    if (nativeMouse === "ipad") {
      await sound.press("Space");
      await page.waitForFunction(() => window.remoteAudio.srcObject === null);
      await page.evaluate(() => {
        const context = window.remoteAnalyser.context;
        context.createMediaStreamSource = () => {
          delete context.createMediaStreamSource;
          throw new DOMException("Simulated Web Audio failure", "NotSupportedError");
        };
        window.beforeFallback = window.clientMedia.currentTime;
      });
      await sound.press("Space");
      await page.waitForFunction(() => !window.remoteAudio.muted && !window.remoteAudio.paused &&
        window.remoteAudio.currentTime > 0 && !window.clientMedia.paused &&
        window.clientMedia.currentTime > window.beforeFallback + 0.2);
      assert.equal(await page.evaluate(() => navigator.audioSession.type), "ambient");
      console.log("PASS iPad direct audio fallback keeps ambient mixing during client playback");
    }
    await page.setViewportSize({width:344,height:360});
    await panelBounds();
    const sections = await drawer.evaluate(panel => {
      const [header, tabs, body] = [".drawerTitle", ".dockNav", ".dockBody"]
        .map(selector => panel.querySelector(selector));
      const positions = elements => elements.map(element => {
        const {top,bottom,height} = element.getBoundingClientRect();
        return {top,bottom,height};
      });
      const fixed = [header,tabs];
      const before = positions(fixed);
      const panelWidth = panel.clientWidth;
      body.scrollTop = body.scrollHeight;
      const after = positions(fixed);
      const geometry = positions([header,tabs,body]);
      const bodyWidth=body.clientWidth;
      const horizontalOverflow=body.scrollWidth>bodyWidth+1;
      const overflow=horizontalOverflow ? Array.from(body.querySelectorAll("*")).filter(element =>
        element.clientWidth>0 && element.getBoundingClientRect().right>body.getBoundingClientRect().right+1)
        .slice(0,8).map(element=>({tag:element.tagName, class:element.className,
          parent:element.parentElement.getAttribute("class"), right:element.getBoundingClientRect().right})) : [];
      return {geometry,fixed:JSON.stringify(before) === JSON.stringify(after),bodyScroll:body.scrollTop,
        panelWidth,bodyWidth,bodyScrollWidth:body.scrollWidth,horizontalOverflow,panelScroll:panel.scrollTop,overflow};
    });
    if (captureDirectory) {
      await page.screenshot({path:resolve(captureDirectory,"session-output-344x360-scrolled.png"),animations:"disabled"});
    }
    for (const [index, rect] of sections.geometry.entries()) {
      assert.ok(rect.height>0 && rect.top>=-1 && rect.bottom<=361, JSON.stringify(sections));
      if(index>0) assert.ok(sections.geometry[index-1].bottom<=rect.top+1,JSON.stringify(sections));
    }
    assert.ok(sections.fixed && sections.bodyScroll>0 && sections.panelScroll===0 && !sections.horizontalOverflow,
      JSON.stringify(sections));
    assert.equal(await drawer.locator(".dockBody").evaluate(body => getComputedStyle(body).scrollbarWidth), "none");
    assert.ok(Math.abs(sections.geometry[0].top - 4) <= 1, JSON.stringify(sections));
    await page.setViewportSize({width:1120,height:720});
    await drawer.locator(".dockBody").evaluate(body => { body.scrollTop = 0; });
    console.log("PASS panel rows do not overlap and only the body scrolls at 344×360");

    const rotateButton = header.getByRole("button", {name:"화면 회전", exact:true});
    await rotateButton.click();
    await header.getByRole("button", {name:"화면 회전", exact:true, pressed:true}).waitFor();
    await page.locator(".stage.rotated").waitFor();
    await rotateButton.press("Space");
    await header.getByRole("button", {name:"화면 회전", exact:true, pressed:false}).waitFor({timeout:3000});
    await page.locator(".stage.rotated").waitFor({state:"detached"});

    const bitrate = slider(drawer, "목표 비트레이트");
    await adjustSlider(bitrate, 30, 10);
    const ones = drawer.locator('.rangeRow:has([aria-valuetext="30 Mbps"]) .rangeDigit:last-child');
    assert.equal(await ones.evaluate(element => element.style.getPropertyValue("--range-digit")), "10");
    const frameSlider = slider(drawer, "프레임 상한");
    assert.equal(await frameSlider.inputValue(), "55");
    const fpsOnes = drawer.locator('.rangeRow:has([aria-valuetext="55 FPS"]) .rangeDigit:last-child > span');
    assert.deepEqual([...new Set((await fpsOnes.textContent()).split("\n"))], ["0", "5"]);
    await adjustSlider(frameSlider, 45, 5);
    assert.equal(await frameSlider.getAttribute("aria-valuetext"), "45 FPS");
    assert.equal(await frameSlider.evaluate(element => element === document.activeElement), true);
    if (noWebGL) {
      assert.equal(await frameSlider.evaluate(element => Boolean(element.closest(".rangeTrack"))), true);
      assert.equal(await drawer.locator("[data-control=official] canvas").count(), 0);
    }
    await frameSlider.press("ArrowRight");
    assert.equal(await frameSlider.inputValue(), "50");
    await disclosure(drawer, "고급 영상 설정").click();
    assert.equal(await drawer.getByRole("switch", {name:"원격 커서 표시", exact:true}).count(), 0);
    const playout = slider(drawer, "재생 지연 상한");
    await playout.press("Home");
    await playout.press("ArrowRight");
    assert.equal(await playout.inputValue(), "10");
    const preset = drawer.getByRole("slider", {name:"인코더 프리셋", exact:true});
    await preset.press("End");
    assert.equal(await preset.inputValue(), "3");
    assert.match(await preset.getAttribute("aria-valuetext"), /^P3/);
    await host.waitForFunction(() => window.qualityUpdates.some(quality => quality.mbps === 30 && quality.fps === 50 && quality.preset === 3));
    await segment(drawer, "입력").click();
    assert.equal(await drawer.getByRole("radio", {name:"커서", exact:true}).count(), 0);
    const cursor = drawer.getByRole("switch", {name:"원격 커서 표시", exact:true});
    assert.equal(await cursor.isDisabled(), true);
    await drawer.getByRole("radio", {name:"게임", exact:true}).click();
    assert.equal(await cursor.isEnabled(), true);
    const sensitivity = slider(drawer, "터치 시점 감도");
    await adjustSlider(sensitivity, 150, 5);
    await drawer.getByRole("radio", {name:"터치", exact:true}).click();
    await page.keyboard.press("Escape");
    await drawer.waitFor({state:"detached"});
    assert.equal(await initialVideo.evaluate(element => element === document.activeElement), true);

    await menu.click();
    await drawer.waitFor();
    await drawer.getByRole("radio", {name:"게임", exact:true}).click();
    assert.equal(await sensitivity.inputValue(), "150");
    await drawer.getByRole("radio", {name:"터치", exact:true}).click();
    await segment(drawer, "출력").click();
    assert.equal(await bitrate.inputValue(), "30");
    assert.equal(await frameSlider.inputValue(), "50");
    await drawer.getByRole("button", {name:"닫기", exact:true}).click();
    assert.equal(await drawer.evaluate(panel => panel.inert && panel.getAnimations().length === 1), true);
    await drawer.waitFor({state:"detached"});
    assert.equal(await initialVideo.evaluate(element => element === document.querySelector("video")), true);
    await page.waitForFunction(frames => document.querySelector("video").getVideoPlaybackQuality().totalVideoFrames > frames, initialFrames);
    await page.keyboard.press("a");
    await host.waitForFunction(() => window.ops.some(([op, key, flags]) => op === 3 && key === 30 && flags === 0));
    const acceptedInput = await host.evaluate(index => window.ops.slice(index).filter(([op]) => op !== 5), beforeSettings);
    assert.deepEqual(acceptedInput, [[3,30,1,0], [3,30,0,0]], "only the key pressed after closing the panel reaches the host");
    assert.equal(takeoverRequests, 1);
    console.log("PASS panel input isolation, release, focus recovery, and uninterrupted video");

    await menu.click();
    const shutdown = header.getByRole("button", {name:"PC 종료", exact:true});
    const restart = header.getByRole("button", {name:"PC 다시 시작", exact:true});
    const powerDialog = header.getByRole("dialog");
    await header.evaluate(element => {
      window.powerRenderedTogether = undefined;
      const observer = new MutationObserver(() => {
        const dialog = element.querySelector(".dockPowerPrompt");
        if (!dialog) return;
        window.powerRenderedTogether = Boolean(dialog.querySelector("h2") && dialog.querySelector('[role="slider"]'));
        observer.disconnect();
      });
      observer.observe(element, {childList:true, subtree:true});
    });
    await shutdown.click();
    await powerDialog.getByText(/PC를 종료할까요/).waitFor();
    assert.equal(await page.evaluate(() => window.powerRenderedTogether), true);
    await segment(drawer, "입력").click();
    const inputDetails = disclosure(drawer, "고급 입력 설정");
    await inputDetails.click();
    const reverse = drawer.getByRole("switch", {name:"휠 방향 반전", exact:true});
    const checked = (await reverse.getAttribute("aria-checked")) === "true";
    await reverse.press("Space");
    await drawer.getByRole("switch", {name:"휠 방향 반전", exact:true, checked:!checked}).waitFor();
    await reverse.press("Space");
    await powerDialog.getByText(/PC를 종료할까요/).waitFor();
    await powerDialog.getByRole("button", {name:"전원 확인 닫기", exact:true}).click();
    await powerDialog.waitFor({state:"detached"});
    assert.equal(await host.evaluate(() => window.ops.some(([op]) => op === 11)), false);
    await restart.click();
    await page.keyboard.press("Escape");
    await powerDialog.waitFor({state:"detached"});
    assert.equal(await restart.evaluate(button => document.activeElement === button), true);
    await restart.click();
    const restartSlide = powerDialog.getByRole("slider", {name:"밀어서 다시 시작", exact:true});
    const countdown = powerDialog.getByRole("progressbar", {name:"전원 요청 대기", exact:true});
    await restartSlide.press("End");
    await countdown.waitFor();
    assert.equal(await countdown.textContent(), "");
    await page.waitForFunction(() => {
      const spinner = document.querySelector(".dockPowerSlide [data-glass-spin]");
      const angle = spinner && getComputedStyle(spinner).rotate;
      return angle && angle !== "none" && angle !== "0deg";
    });
    await powerDialog.getByRole("button", {name:"전원 확인 닫기", exact:true}).click();
    await powerDialog.waitFor({state:"detached"});
    await restart.click();
    const track = await restartSlide.boundingBox();
    const slideThumb = await restartSlide.locator('[data-glass-slide="thumb"]').boundingBox();
    const centerY = slideThumb.y + slideThumb.height / 2;
    await page.mouse.move(slideThumb.x + slideThumb.width / 2, centerY);
    await page.mouse.down();
    await page.mouse.move(track.x + track.width - 2, centerY, {steps:12});
    await page.waitForFunction(() => document.querySelector(".dockPowerSlide")?.getAttribute("aria-valuetext") === "손을 놓으세요");
    assert.equal(await countdown.count(), 0);
    await page.mouse.up();
    await countdown.waitFor();
    assert.equal(await countdown.locator("span").evaluate(element => getComputedStyle(element).animationDuration), "3.5s");
    await powerDialog.getByRole("button", {name:"전원 확인 닫기", exact:true}).click();
    await powerDialog.waitFor({state:"detached"});
    assert.equal(await host.evaluate(() => window.ops.some(([op]) => op === 11)), false);
    await header.getByRole("button", {name:"닫기", exact:true}).click();
    await drawer.waitFor({state:"detached"});
    console.log("PASS inline power countdown, cancellation, and focus restoration");

    await page.emulateMedia({reducedMotion:"reduce"});
    await menu.click();
    assert.equal(await drawer.evaluate(panel => panel.getAnimations().length), 0);
    assert.equal(await header.evaluate(element => getComputedStyle(element, "::before").animationName), "none");
    await segment(drawer, "입력").click();
    assert.equal(await drawer.locator("[data-leaving]").count(), 0);
    await drawer.getByRole("radio", {name:"터치", exact:true}).click();
    await host.evaluate(() => window.control.send("touch-error"));
    const touchWarning = drawer.getByText("Windows가 터치 입력을 거부했습니다.", {exact:true});
    await touchWarning.waitFor();
    await host.evaluate(() => window.control.send("touch-injected"));
    await touchWarning.waitFor({state:"detached"});
    assert.equal(await drawer.getByText(/Windows 네이티브 터치 수신 확인/).count(), 0);
    await disclosure(drawer, "클립보드 전송").click();
    const transfer = drawer.locator(".dockClipboardActions");
    const transferButtons = transfer.getByRole("button");
    const canReadClipboard = await page.evaluate(() => typeof navigator.clipboard?.readText === "function");
    assert.equal(await transferButtons.count(), canReadClipboard ? 3 : 2);
    for (const button of await transferButtons.all()) {
      assert.equal(await button.locator("svg[aria-hidden='true']").count(), 3);
      assert.equal((await button.textContent()).trim(), "");
      assert.ok(await button.getAttribute("aria-label"));
    }
    await transfer.getByRole("button", {name:"Windows에서 가져오기", exact:true}).focus();
    assert.equal(await transfer.getByRole("button", {name:"Windows에서 가져오기", exact:true})
      .evaluate(button => document.activeElement === button), true);
    await disclosure(drawer, "클립보드 전송").click();
    await disclosure(drawer, "고급 입력 설정").click();
    assert.equal(await drawer.getByRole("switch", {name:"키보드 입력 전달", exact:true}).count(), 0);
    assert.equal(await drawer.getByRole("heading", {name:"Windows 단축키", exact:true}).count(), 0);
    assert.equal(await drawer.locator("details[open] .dockDisclosureClip").evaluate(clip => clip.getAnimations().length), 0);
    await segment(drawer, "연결").click();
    const diagnosticsDetails = disclosure(drawer, "상세 연결 진단");
    assert.equal((await diagnosticsDetails.textContent()).trim(), "상세 연결 진단");
    await diagnosticsDetails.click();
    const diagnosticsSwitch = drawer.getByRole("switch", {name:"연결 진단 정보 화면에 표시", exact:true});
    await diagnosticsSwitch.click();
    const overlay = page.getByRole("complementary", { name:"실시간 연결 진단" });
    await overlay.waitFor();
    assert.equal(await overlay.evaluate(element => getComputedStyle(element).pointerEvents), "none");
    assert.deepEqual(await overlay.locator("dt").allTextContents(), ["지연", "패킷 손실률", "네트워크 전송 속도", "프레임"]);
    await overlay.getByText(/송출 12\.3 · 수신 \d+(?:\.\d+)? Mbps/).waitFor();
    await header.getByRole("button", {name:"닫기", exact:true}).click();
    await drawer.waitFor({state:"detached"});
    await overlay.waitFor();
    await menu.click();
    await diagnosticsDetails.click();
    await diagnosticsSwitch.click();
    await overlay.waitFor({state:"detached"});
    await disconnect.click();
    await drawer.waitFor({state:"detached"});
    await connectButton.waitFor();
    console.log("PASS reduced motion and disconnect from the popup header");

    await page.reload();
    await dashboardNavigation.getByRole("radio", {name:"설정", exact:true}).click();
    assert.equal(await page.locator(".viewerAppearance").getByRole("radio", {name:"라이트", exact:true}).isChecked(), true);
    const saved = await page.evaluate(() => ({
      quality: JSON.parse(localStorage.getItem("desklink.quality")),
      input: JSON.parse(localStorage.getItem("desklink.input")),
    }));
    assert.equal(saved.quality.mbps, 30);
    assert.equal(saved.quality.fps, 50);
    assert.equal(saved.quality.preset, 3);
    assert.equal(saved.input.mode, "direct");
    assert.equal(saved.input.sensitivity, 1.5);
    assert.equal(errors.length, 0, errors[0]?.stack);
    console.log("PASS theme and session settings reload persistence");
  } else {
  await host.waitForFunction(()=>window.control?.readyState==="open",null,{timeout:15000});
  assert.ok(trickled>0);
  assert.equal(takeoverRequests,1);
  await page.setViewportSize({width:740,height:360});
  const menu=page.getByRole("button",{name:"세션 설정",exact:true});
  await menu.waitFor();
  const keyboardLauncher = page.getByRole("button", {name:"가상 키보드", exact:true});
  if (watchOnly) {
    assert.equal(await keyboardLauncher.count(), 0, "a spectator cannot send virtual keys");
  } else {
  assert.equal(await keyboardLauncher.isVisible(), true);
  await keyboardLauncher.click();
  await page.getByRole("button", {name:"화면 하단", exact:true}).click();
  await page.waitForFunction(() => Math.abs(document.querySelector("video").clientHeight - 216) <= 1);
  await host.evaluate(() => {window.ops=[];});
  const virtualKeyboard = page.getByRole("region", {name:"가상 키보드", exact:true});
  const keyboardHeight = virtualKeyboard.getByRole("slider", {name:"키보드 높이",exact:true});
  await keyboardHeight.press("ArrowUp");
  assert.equal(await keyboardHeight.getAttribute("aria-valuenow"),"42");
  await page.waitForFunction(() => Math.abs(document.querySelector("video").clientHeight - 209) <= 1);
  await keyboardHeight.press("ArrowDown");
  await page.waitForFunction(() => Math.abs(document.querySelector("video").clientHeight - 216) <= 1);
  const resizeGrip = await keyboardHeight.boundingBox();
  const gripX = resizeGrip.x + resizeGrip.width / 2, gripY = resizeGrip.y + resizeGrip.height / 2;
  await page.mouse.move(gripX,gripY);
  await page.mouse.down();
  await page.mouse.move(gripX,gripY - 36,{steps:6});
  assert.equal(await keyboardHeight.getAttribute("aria-valuenow"),"50");
  await page.waitForFunction(() => Math.abs(document.querySelector("video").clientHeight - 180) <= 1);
  await page.mouse.move(gripX,gripY,{steps:6});
  await page.mouse.up();
  assert.equal(await keyboardHeight.getAttribute("aria-valuenow"),"40");
  const digitLegends = virtualKeyboard.locator('[data-key="Digit1"] .pairedKeyLegends');
  assert.deepEqual(await digitLegends.locator("span").allTextContents(), ["1", "!"]);
  assert.equal(await digitLegends.locator('[data-active="true"]').textContent(), "1");
  await virtualKeyboard.getByRole("button", {name:"Shift", exact:true}).click();
  assert.deepEqual(await digitLegends.locator("span").allTextContents(), ["1", "!"]);
  assert.equal(await digitLegends.locator('[data-active="true"]').textContent(), "!");
  await virtualKeyboard.getByRole("button", {name:"A", exact:true}).click();
  await host.waitForFunction(() => window.ops.filter(([op]) => op === 3).length === 4);
  assert.deepEqual(await host.evaluate(() => window.ops.filter(([op]) => op === 3).map(([,code,down]) => [code,down])),
    [[42,1],[30,1],[30,0],[42,0]]);
  const functionKeys = virtualKeyboard.getByRole("button", {name:"F1–F12 키", exact:true});
  const f1 = virtualKeyboard.getByRole("button", {name:"F1", exact:true});
  assert.equal(await f1.isVisible(), false);
  await functionKeys.click();
  await f1.waitFor({state:"visible"});
  await functionKeys.click();
  await f1.waitFor({state:"hidden"});
  const languageKey = virtualKeyboard.getByRole("button", {name:"한/영", exact:true});
  const aKey = virtualKeyboard.locator('[data-key="KeyA"]');
  const activeLetter = aKey.locator('[data-active="true"]');
  assert.equal(await activeLetter.textContent(), "a");
  await host.evaluate(() => {window.ops=[];});
  await languageKey.click();
  await host.waitForFunction(() => window.ops.some(([op]) => op === 14));
  await host.evaluate(() => window.control.send("ime-korean"));
  await virtualKeyboard.getByRole("button", {name:"ㅁ", exact:true}).waitFor();
  assert.equal(await aKey.textContent(), "ㅁ");
  await languageKey.click({delay:650});
  await host.waitForFunction(() => window.ops.filter(([op]) => op === 3).length === 2);
  await page.getByRole("status").filter({hasText:"Caps Lock 켜짐"}).waitFor();
  const capsBounds = await page.locator(".sessionNotices [data-visible=true] .imeSwitcher").boundingBox();
  const keyboardBounds = await virtualKeyboard.boundingBox();
  assert.ok(capsBounds.y + capsBounds.height <= keyboardBounds.y, "Caps Lock notice must clear the docked keyboard");
  assert.deepEqual(await host.evaluate(() => window.ops.filter(([op]) => op === 3 || op === 14).map(report => report.slice(0,3))),
    [[14,0,0],[3,58,1],[3,58,0]]);
  await host.evaluate(() => { window.control.send("ime-toggled"); window.ops=[]; });
  await virtualKeyboard.getByRole("button", {name:"A", exact:true}).waitFor();
  assert.equal(await activeLetter.textContent(), "A");
  assert.equal(await digitLegends.locator('[data-active="true"]').textContent(), "1");
  assert.equal(await virtualKeyboard.getByRole("button", {name:"기호 입력"}).count(), 0);
  await virtualKeyboard.getByRole("button", {name:"작업 관리자", exact:true}).click();
  await host.waitForFunction(() => window.ops.filter(([op]) => op === 3).length === 6);
  assert.deepEqual(await host.evaluate(() => window.ops.filter(([op]) => op === 3).map(report => report.slice(1,3))),
    [[29,1],[42,1],[1,1],[1,0],[42,0],[29,0]]);
  await page.evaluate(() => { window.escapePackets.length = 0; });
  await functionKeys.click();
  await f1.waitFor({state:"visible"});
  await virtualKeyboard.getByRole("button", {name:"키보드 닫기", exact:true}).click();
  await page.waitForFunction(() => document.querySelector("video").clientHeight === 360);
  await keyboardLauncher.click();
  await page.getByRole("button", {name:"화면 하단", exact:true}).click();
  assert.equal(await functionKeys.getAttribute("aria-expanded"), "false");
  assert.equal(await f1.isVisible(), false);
  await virtualKeyboard.getByRole("button", {name:"키보드 닫기", exact:true}).click();
  await page.waitForFunction(() => document.querySelector("video").clientHeight === 360);
  }
  await menu.click();
  const drawer=page.locator(".sessionDrawer");
  await page.waitForFunction(() => {
    const box = document.querySelector(".sessionDrawer")?.getBoundingClientRect();
    return box && box.width > 0 && box.x >= 0 && box.y >= 0 && box.right <= 740 && box.bottom <= 361;
  });
  await drawer.getByRole("button", {name:/모니터 1/}).click();
  await host.waitForFunction(() => window.actions.includes("select-output"));
  if (nativeMouse === "ipad") {
    assert.equal(await drawer.getByRole("radio", {name:"실제 크기", exact:true}).isChecked(), true);
    const bitrate = slider(drawer, "목표 비트레이트");
    assert.equal(await bitrate.inputValue(),"500");
    assert.equal(await bitrate.getAttribute("max"),"500");
    await host.waitForFunction(()=>window.qualityUpdates.some(q=>q.mbps === 500 && q.width === 0 && q.height === 0));
    await drawer.getByRole("radio", {name:"화면 맞춤", exact:true}).click();
    await bitrate.press("Home");
    await adjustSlider(bitrate, 20, 10);
    await host.waitForFunction(()=>window.qualityUpdates.some(q=>q.mbps===20));
    await disclosure(drawer, "고급 영상 설정").click();
    const delay = slider(drawer, "재생 지연 상한");
    assert.equal(await delay.inputValue(), "0");
    await adjustSlider(delay, 20, 10);
    await host.waitForFunction(() => window.qualityUpdates.at(-1)?.playoutDelayMs === 20);
    await delay.press("End");
    await delay.press("ArrowRight");
    assert.equal(await delay.inputValue(), "200");
    console.log("PASS iPad original resolution and manual bitrate");
  }
  await drawer.getByRole("radio", {name:"직접 설정", exact:true}).click();
  const customResolution = drawer.getByRole("combobox", {name:"전송 해상도", exact:true});
  await customResolution.waitFor();
  await drawer.getByRole("slider", {name:"확대", exact:true}).waitFor();
  await drawer.getByRole("radio", {name:"화면 맞춤", exact:true}).click();
  await customResolution.waitFor({state:"hidden"});
  await drawer.getByRole("button", {name:"화면 회전", exact:true}).click();
  assert.equal(await page.locator(".stage.rotated").count(),1);
  const surface = await page.locator("video").evaluate(v => [v.clientWidth, v.clientHeight].map(n => Math.round(n * devicePixelRatio)));
  await host.waitForFunction(([w,h])=>window.qualityUpdates?.some(q=>q.width===w && q.height===h),surface);
  if (watchOnly) {
    await drawer.getByText("보기 전용",{exact:true}).first().waitFor();
    await drawer.getByRole("button",{name:"닫기",exact:true}).click();
    await page.locator("video").click();
    await page.keyboard.press("a");
    assert.deepEqual(await host.evaluate(()=>window.ops.filter(([op]) => op !== 5)),[]);
    assert.equal(errors.length,0,errors[0]?.stack);
    console.log("PASS spectator video, independent quality update and blocked mouse/keyboard input");
  } else {
  const inputTab = segment(drawer, "입력");
  const closePanel = drawer.getByRole("button", {name:"닫기", exact:true});
  const video = page.getByLabel("원격 데스크톱", {exact:true});
  if (surfaceMouse) {
    await inputTab.click();
    assert.equal(await drawer.getByRole("radio", {name:"커서", exact:true}).count(), 0);
    await drawer.getByRole("radio", {name:"게임", exact:true}).click();
    await closePanel.click();
    await page.locator(".stage:not(.mouseCaptured)").waitFor();
    const bounds = await video.boundingBox();
    const x = Math.round(bounds.x + bounds.width / 2), y = Math.round(bounds.y + bounds.height / 2);
    assert.equal(await video.evaluate(element => typeof element.requestPointerLock), "undefined");
    await page.mouse.click(x, y);
    await page.locator(".stage.mouseCaptured").waitFor();
    assert.equal(await page.evaluate(() => document.pointerLockElement), null);
    await page.mouse.move(x + 18, y - 10);
    await host.waitForFunction(() => window.ops.some(([op]) => op === 6));
    const moved = await host.evaluate(() => window.ops.filter(([op]) => op === 6));
    assert.deepEqual(moved.reduce(([sx,sy],[,dx,,dy]) => [sx+dx,sy+dy],[0,0]),[-10,-18]);
    assert.deepEqual(await host.evaluate(() => window.pointerMoves ?? []), []);
    await page.keyboard.down("Escape");
    await host.waitForFunction(() => window.ops.some(([op,x,flags]) => op === 3 && x === 1 && flags === 1));
    assert.deepEqual(await page.evaluate(() => window.escapePackets), [1]);
    await page.keyboard.up("Escape");
    await host.waitForFunction(() => window.ops.some(([op,x,flags]) => op === 3 && x === 1 && flags === 0));
    assert.deepEqual(await page.evaluate(() => window.escapePackets), [1, 0]);
    assert.equal(await page.locator(".stage.mouseCaptured").count(), 1);
    await page.mouse.move(-1, -1);
    await page.locator(".stage.mouseCaptured").waitFor({state:"detached"});
    await host.waitForFunction(() => window.ops.at(-1)?.[0] === 5);
    assert.equal(errors.length,0,errors[0]?.stack);
    console.log("PASS game motion and Escape without Pointer Lock, with release on pointer exit");
  } else {
  async function captureMouse() {
    await closePanel.click();
    if (nativeMouse) await page.waitForFunction(() => {
      window.dispatchEvent(new CustomEvent("desklink:mouse-lock", {detail:true}));
      return document.querySelector(".stage.mouseCaptured");
    });
    else await page.waitForFunction(() => document.pointerLockElement === document.querySelector("video") &&
      document.fullscreenElement === document.querySelector(".stage"));
  }
  await inputTab.click();
  assert.equal(await drawer.getByRole("radio", {name:"커서", exact:true}).count(), 0);
  await drawer.getByRole("radio", {name:"게임", exact:true}).click();
  if(captureDirectory) {
    await mkdir(captureDirectory,{recursive:true});
    await page.screenshot({path:resolve(captureDirectory,"pointer-modes.png")});
  }
  await captureMouse();
  if (nativeMouse === "ipad") await checkCapsLock(page, host, true, true);
  await host.waitForFunction(() => window.qualityUpdates.some(q=>q.hideCursor===true));
  assert.equal(await page.locator(".localCursor").count(), 0);
  await host.evaluate(() => {window.ops=[];});
  await page.evaluate(native => {
    const video = document.querySelector("video");
    for(let i=0;i<8;i++){
      document.dispatchEvent(new WheelEvent("wheel",{deltaY:2.5,cancelable:true,bubbles:true}));
      if(native) window.dispatchEvent(new CustomEvent("desklink:mouse",{detail:[0,0,0,-3,0]}));
    }
  }, nativeMouse);
  await host.waitForFunction(() => window.ops.filter(([op])=>op===4).reduce((sum,packet)=>sum+packet[3],0)===-24);
  assert.ok(await host.evaluate(() => window.ops.filter(([op])=>op===4).every(([,,flags,dy])=>flags===0 && dy<0)));
  if (nativeMouse) {
    await page.waitForTimeout(70);
    await page.evaluate(() => document.dispatchEvent(new WheelEvent("wheel",{deltaY:100,cancelable:true,bubbles:true})));
    await host.waitForFunction(() => window.ops.filter(([op])=>op===4).reduce((sum,packet)=>sum+packet[3],0)===-144);
    if (nativeMouse === "ipad") {
      await page.evaluate(() => {
        window.dispatchEvent(new CustomEvent("desklink:indirect-ready",{detail:true}));
        window.dispatchEvent(new CustomEvent("desklink:indirect-scroll",{detail:[.5,.5,-100]}));
        window.dispatchEvent(new CustomEvent("desklink:mouse",{detail:[0,0,0,-120,0]}));
      });
      await host.waitForFunction(() => window.ops.filter(([op])=>op===4).reduce((sum,packet)=>sum+packet[3],0)===-264);
      await page.waitForTimeout(70);
      await page.evaluate(() => window.dispatchEvent(new CustomEvent("desklink:indirect-scroll",{detail:[.5,.5,-100]})));
      await host.waitForFunction(() => window.ops.filter(([op])=>op===4).reduce((sum,packet)=>sum+packet[3],0)===-384);
    }
  }
  await host.evaluate(() => { window.ops = []; });
  await page.evaluate(native => {
    const video = document.querySelector("video");
    const mouse = (type, buttons) => video.dispatchEvent(new MouseEvent(type,{button:0,buttons,bubbles:true}));
    const nativeReport = (buttons, buttonEdge) =>
      window.dispatchEvent(new CustomEvent("desklink:mouse",{detail:[0,0,buttons,0,buttonEdge]}));
    for (let i = 0; i < 2; i++) {
      if (native) {
        nativeReport(1, 1);
        nativeReport(0, 0);
        nativeReport(1, 0);
        nativeReport(0, 1);
      } else {
        mouse("mousedown", 1);
        window.testMouseMove(video, 1, 0, 0);
        window.testMouseMove(video, -1, 0, 1);
        mouse("mouseup", 0);
      }
    }
    for (const [type, buttons] of [["pointerdown",1],["pointerup",0]]) {
      video.dispatchEvent(new PointerEvent(type,{pointerType:"",pointerId:91,button:0,buttons,bubbles:true}));
    }
  }, nativeMouse);
  await host.waitForFunction(() => window.ops.filter(([op]) => op === 7).length >= 4);
  assert.deepEqual(await host.evaluate(() => window.ops.filter(([op]) => op === 7).map(([,,flags]) => flags)), [1,0,1,0]);
  if (!nativeMouse) {
    await host.evaluate(() => {window.ops=[];});
    const cdp = await page.context().newCDPSession(page);
    await cdp.send("Emulation.setTouchEmulationEnabled", {enabled:true,maxTouchPoints:2});
    const fingers = [{x:300,y:100,id:1},{x:310,y:155,id:2}];
    const touch = (type, touchPoints = []) => cdp.send("Input.dispatchTouchEvent", {type, touchPoints});
    await touch("touchStart", fingers.slice(0,1));
    await touch("touchEnd");
    await page.evaluate(() => {
      const video = document.querySelector("video");
      for (const [type, buttons] of [["mousedown", 1], ["mouseup", 0]]) {
        const event = new MouseEvent(type, {buttons, bubbles:true, cancelable:true});
        Object.defineProperty(event, "sourceCapabilities", {value:{firesTouchEvents:true}});
        video.dispatchEvent(event);
      }
    });
    // Starting a scroll quickly after a tap must not start a left-button drag.
    await touch("touchStart", fingers.slice(0,1));
    await touch("touchStart", fingers);
    for (const dy of [20,22,24,23,27,32,30]) {
      await touch("touchMove", fingers.map(p=>({...p,y:p.y+dy})));
      await page.evaluate(() => new Promise(requestAnimationFrame));
    }
    await touch("touchEnd");
    await cdp.send("Emulation.setTouchEmulationEnabled",{enabled:false});
    await cdp.detach();
    await host.waitForFunction(() => window.ops.some(([op,,,dy]) => op === 4 && dy > 0));
    const reports = await host.evaluate(() => window.ops);
    const scroll = reports.filter(([op]) => op === 4).map(([, , , dy]) => dy);
    assert.ok(Math.abs(scroll.reduce((sum, dy) => sum + dy, 0) - (-36)) <= 1);
    assert.ok(scroll.filter(dy => dy < 0 && dy >= -6).length >= 3, `precision wheel reports: ${scroll}`);
    assert.deepEqual(reports.filter(([op]) => op === 2 || op === 7), [[7,0,1,0], [7,0,0,0]]);
    assert.equal(await page.locator(".stage.mouseCaptured").count(),1);
  }
  console.log("PASS game mode without a local cursor and single-direction precision wheel");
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
  await host.waitForFunction(() => window.pointerMode === "pointer-relative");
  const lockedVideo = page.locator("video");
  const initialBounds = await lockedVideo.boundingBox();
  await lockedVideo.evaluate(v => {window.prePromptTrack=v.srcObject.getVideoTracks()[0];});
  for (const desktop of ["uac", "normal"]) {
    await host.evaluate(() => {window.ops=[];window.control.send("input-desktop-pending");});
    await page.waitForFunction(() => document.querySelector("video").tabIndex === -1);
    assert.equal(await page.locator(".stage.mouseCaptured").count(), 1);
    const timestamp = await lockedVideo.evaluate(v => new Promise(resolve =>
      v.requestVideoFrameCallback((_, frame) => resolve(frame.rtpTimestamp))));
    assert.ok(Number.isInteger(timestamp));
    await host.evaluate(({desktop, timestamp}) => {
      window.control.send("input-desktop-frame:" + desktop + ":" + timestamp);
      window.control.send("input-desktop-ready");
    }, {desktop, timestamp});
    await page.waitForFunction(() => document.querySelector("video").tabIndex === 0);
    assert.deepEqual(await lockedVideo.boundingBox(), initialBounds);
    assert.equal(await lockedVideo.evaluate(v => v.srcObject.getVideoTracks()[0] === window.prePromptTrack), true);
    if (!nativeMouse) assert.equal(await lockedVideo.evaluate(v => document.pointerLockElement === v), true);
    assert.equal(await page.locator(".stage.mouseCaptured").count(), 1);
    if (captureDirectory) await page.screenshot({path:resolve(captureDirectory, "locked-" + desktop + ".png")});
    if (nativeMouse) await page.evaluate(() => {
      for (const buttons of [1, 0]) window.dispatchEvent(new CustomEvent("desklink:mouse",{detail:[0,0,buttons,0,1]}));
    });
    else await page.mouse.click(videoBounds.x + videoBounds.width / 2, videoBounds.y + videoBounds.height / 2);
    await host.waitForFunction(() => window.ops.filter(([op]) => op === 7).length === 2);
    assert.deepEqual(await host.evaluate(() => window.ops.filter(([op]) => op === 2 || op === 7)),
      [[7,0,1,0],[7,0,0,0]]);
    if (nativeMouse && desktop === "uac") {
      await host.evaluate(() => {window.ops=[];});
      await page.evaluate(() => {
        window.dispatchEvent(new CustomEvent("desklink:mouse",{detail:[0,0,1,0,1]}));
        window.dispatchEvent(new CustomEvent("desklink:mouse",{detail:[0,0,0,0,2]}));
      });
      await host.waitForFunction(() => window.ops.at(-1)?.[0] === 5);
      assert.deepEqual(await host.evaluate(() => window.ops), [[7,0,1,0],[5,0,0,0]]);
    }
  }
  console.log("PASS locked relative input and same video track across simulated consent and desktop return");
  await host.evaluate(() => { window.ops = []; });
  await page.evaluate(native => {
    const video = document.querySelector("video");
    for (let i = 0; i < 3; i++) {
      if (native) window.dispatchEvent(new CustomEvent("desklink:mouse",{detail:[1200,2400,i === 2 ? 1 : 0,0]}));
      else window.testMouseMove(i === 0 ? document : video, 1200, 2400);
    }
    if (!native) video.dispatchEvent(new MouseEvent("mousedown",{buttons:1,bubbles:true}));
    if (native) window.dispatchEvent(new CustomEvent("desklink:mouse",{detail:[10,-20,3,0]}));
    else {
      if ("onpointerrawupdate" in window)
        video.dispatchEvent(new MouseEvent("mousemove",{movementX:10,movementY:-20,buttons:3,bubbles:true}));
      if ("onpointerrawupdate" in window)
        video.dispatchEvent(new PointerEvent("pointerrawupdate", {pointerType:"touch", movementX:10,movementY:-20,buttons:3,bubbles:true}));
      window.testMouseMove(video, 10, -20, 3);
      video.dispatchEvent(new MouseEvent("mousedown",{button:2,buttons:3,bubbles:true}));
    }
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
  assert.deepEqual(await host.evaluate(() => window.pointerMoves ?? []), []);
  await page.keyboard.down("w");
  await host.waitForFunction(() => window.ops.some(([op,x,flags]) => op === 3 && x === 17 && flags === 1));
  const nativeEscape = down => page.evaluate(down => {
    window.dispatchEvent(new CustomEvent("desklink:escape-key", {detail:down}));
    return window.escapePackets.slice();
  }, down);
  if (nativeMouse) await nativeEscape(true);
  else await page.keyboard.down("Escape");
  const escapeFlags = () => host.evaluate(() => window.ops.filter(([op,x]) => op === 3 && x === 1).map(([, ,flags]) => flags));
  await host.waitForFunction(() => window.ops.some(([op,x,flags]) => op === 3 && x === 1 && flags === 1));
  assert.deepEqual(await escapeFlags(), [1], "Escape down reaches the host before the key is released");
  if (nativeMouse) await nativeEscape(true);
  else await page.keyboard.down("Escape");
  const releasedInEvent = nativeMouse ? await nativeEscape(false) : await video.evaluate(element => {
    element.dispatchEvent(new KeyboardEvent("keyup", {key:"Escape", code:"Escape", bubbles:true, cancelable:true}));
    return window.escapePackets.slice();
  });
  if (!nativeMouse) await page.keyboard.up("Escape");
  await host.waitForFunction(() => window.ops.some(([op,x,flags]) => op === 3 && x === 1 && flags === 0));
  assert.deepEqual(await escapeFlags(), [1, 0]);
  assert.deepEqual(releasedInEvent, [1, 0], "Escape up sends from the event without a hold timer");
  assert.equal(await page.locator(".stage.mouseCaptured").count(),1);
  if (nativeMouse) {
    await page.evaluate(() => window.dispatchEvent(new Event("desklink:escape")));
    await host.waitForFunction(() => window.ops.filter(([op,x,flags]) => op === 3 && x === 1 && flags === 0).length === 2);
    assert.deepEqual(await escapeFlags(), [1, 0, 1, 0], "older apps still send one Escape tap");
  }
  await page.keyboard.press("F8");
  await drawer.waitFor();
  await page.locator(".stage.mouseCaptured").waitFor({state:"detached"});
  await host.waitForFunction(() => window.ops.at(-1)?.[0] === 5);
  await page.keyboard.up("w");
  await page.waitForFunction(() => !document.pointerLockElement);
  const sent = await host.evaluate(() => window.ops.length);
  await page.evaluate(() => {
    window.testMouseMove(document.querySelector("video"), 16, 0);
    window.dispatchEvent(new CustomEvent("desklink:mouse",{detail:[16,0,0,0]}));
  });
  assert.equal(await host.evaluate(() => window.ops.length),sent);
  for (const shortcut of ["keyboard", "mouse", "floating-click"]) {
    if (!await drawer.isVisible()) await menu.click();
    await drawer.waitFor();
    await drawer.getByRole("radio", {name:"게임", exact:true}).click();
    await captureMouse();
    await page.locator(".stage.mouseCaptured").waitFor();
    if (shortcut === "keyboard") await page.keyboard.press("F8");
    else if (shortcut === "floating-click") {
      await page.evaluate(native => {
        const stage = document.querySelector(".stage"), menu = stage.querySelector(".menuBall");
        const s = stage.getBoundingClientRect(), b = menu.getBoundingClientRect();
        const dx = Math.round(b.left + b.width / 2 - s.left - s.width / 2);
        const dy = Math.round(b.top + b.height / 2 - s.top - s.height / 2);
        if (native) window.dispatchEvent(new CustomEvent("desklink:mouse",{detail:[dx,dy,0,0]}));
        else window.testMouseMove(document, dx, dy);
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
    await drawer.getByRole("radio", {name:"터치", exact:true}).click();
    await closePanel.click();
    await drawer.waitFor({state:"hidden"});
  }
  await page.locator("video").evaluate(v => {
    v.focus();
    v.dispatchEvent(new KeyboardEvent("keydown",{code:"Lang1",key:"HangulMode",bubbles:true}));
  });
  await host.waitForFunction(() => window.ops.some(([op]) => op === 14));
  await host.evaluate(() => window.control.send("ime-layout-error"));
  await page.getByRole("status").filter({hasText:"Windows에서 한국어 입력기를 선택할 수 없습니다."}).waitFor();
  await host.evaluate(() => window.control.send("ime-korean"));
  await page.getByRole("status").filter({hasText:"한글 입력"}).waitFor();
  await menu.click();
  console.log(`PASS ${nativeMouse || "browser"} game mouse capture, relative report order, immediate Escape and F8 release`);
  const connectionTab = segment(drawer, "연결");
  await connectionTab.click();
  const mute=drawer.getByRole("switch", {name:"스피커 음소거", exact:true});
  await mute.click();
  await host.waitForFunction(()=>window.actions.includes("mute"));
  await page.waitForFunction(el=>el.getAttribute("aria-checked") === "true",await mute.elementHandle());
  await inputTab.click();
  await page.evaluate(() => Object.defineProperty(navigator,"clipboard",{configurable:true,value:undefined}));
  await disclosure(drawer, "클립보드 전송").click();
  const clipText=drawer.getByRole("textbox",{name:"클립보드 텍스트"});
  const videoSurface = page.getByLabel("원격 데스크톱", {exact:true});
  for (const surface of [videoSurface, drawer.locator(".dockIdentity h2")]) {
    assert.equal(await surface.evaluate(element => getComputedStyle(element).userSelect), "none");
    assert.equal(await surface.evaluate(element => element.dispatchEvent(new MouseEvent("contextmenu", {
      bubbles: true, cancelable: true,
    }))), false);
  }
  assert.equal(await clipText.evaluate(element => getComputedStyle(element).userSelect), "text");
  assert.equal(await clipText.evaluate(element => element.dispatchEvent(new MouseEvent("contextmenu", {
    bubbles: true, cancelable: true,
  }))), true);
  console.log("PASS session selection suppression preserves the clipboard text menu");
  await drawer.getByRole("button",{name:"Windows에서 가져오기"}).click();
  await page.waitForFunction(el=>el.value==="Windows 한글",await clipText.elementHandle());
  await clipText.fill("수신기 한글\n다음 줄");
  await drawer.getByRole("button",{name:"Windows로 보내기"}).click();
  await host.waitForFunction(()=>window.clipboardText === "수신기 한글\n다음 줄");
  const clipboardSync = drawer.getByRole("switch",{name:"텍스트 클립보드 동기화"});
  assert.equal(await clipboardSync.getAttribute("aria-checked"), "true");
  console.log("PASS clipboard transfer without browser clipboard access and Hangul input feedback");
  await connectionTab.click();
  await disclosure(drawer, "상세 연결 진단").click();
  await drawer.getByText(/최근 패킷 손실률/).waitFor();
  const beforeLoss = await host.evaluate(()=>window.qualityUpdates.filter(q=>q.mbps).at(-1));
  await page.evaluate(()=>window.lossFixture="heavy");
  await page.waitForTimeout(1500);
  await page.evaluate(()=>window.lossFixture="stalled");
  await host.waitForFunction(()=>window.qualityUpdates.some(q=>q.refresh),null,{timeout:22000});
  const lastQuality = await host.evaluate(()=>window.qualityUpdates.filter(q=>q.mbps).at(-1));
  for (const field of ["width","height","fps","preset","mbps"])
    assert.equal(lastQuality[field], beforeLoss[field], field);
  await page.evaluate(()=>window.lossFixture=undefined);
  console.log("PASS decoder recovery with the selected bitrate and display settings");
  await inputTab.click();
  await drawer.getByRole("radio",{name:"보기 전용",exact:true}).click();
  assert.equal(await drawer.getByRole("button",{name:"바탕 화면",exact:true}).count(),0);
  assert.equal(await disclosure(drawer, "클립보드 전송").count(), 0);
  assert.equal(await clipboardSync.getAttribute("aria-checked"), "true");
  await drawer.getByRole("radio",{name:"터치",exact:true}).click();
  assert.equal(await clipboardSync.getAttribute("aria-checked"), "true");
  await drawer.getByRole("button",{name:"닫기",exact:true}).click();
  await drawer.waitFor({state:"hidden"});
  assert.equal(await menu.isVisible(), true);
  assert.equal(await keyboardLauncher.isVisible(), true);
  await host.waitForFunction(() => window.qualityUpdates.filter(q => q.mbps).at(-1)?.hideCursor === true);
  assert.equal(await video.evaluate(v => getComputedStyle(v).cursor), "none");
  assert.equal(await page.locator(".localCursor").count(),0);
  await host.evaluate(() => {window.ops=[];});
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Emulation.setTouchEmulationEnabled", {enabled:true,maxTouchPoints:2});
  const stageBounds = await page.locator(".stage").boundingBox();
  const fingers = [-14,14].map((offset,i) => ({
    x:stageBounds.x+stageBounds.width/2+offset,y:stageBounds.y+stageBounds.height/2,id:i+1
  }));
  await cdp.send("Input.dispatchTouchEvent",{type:"touchStart",touchPoints:fingers});
  const indicators = page.locator(".touchIndicators span");
  await indicators.nth(1).waitFor();
  assert.equal(await indicators.count(),2);
  assert.notEqual(await indicators.nth(0).evaluate(el=>el.style.translate),await indicators.nth(1).evaluate(el=>el.style.translate));
  await host.waitForFunction(() => window.ops.filter(([op,,flags])=>op===8 && (flags & 3)===0).length===2);
  await cdp.send("Input.dispatchTouchEvent",{type:"touchEnd",touchPoints:[]});
  await host.waitForFunction(() => window.ops.filter(([op,,flags])=>op===8 && (flags & 3)===2).length===2);
  await indicators.first().waitFor({state:"detached"});
  await cdp.send("Emulation.setTouchEmulationEnabled",{enabled:false});
  await cdp.detach();
  assert.equal(await host.evaluate(() => window.ops.some(([op])=>op===1 || op===2 || op===7)),false);
  console.log("PASS direct touch contacts, independent contact indicators and hidden mouse arrow");
  assert.equal(errors.length,0,errors[0]?.stack);
  console.log("PASS PKCE, confirmed takeover, trickle WebRTC, rotation, host tools and view-only mode");
  }
  }
  }
} finally { await browser.close(); }
