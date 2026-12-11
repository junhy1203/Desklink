// Launches only loopback signaling. No saved desktop frames, credentials or browser profile.
import { spawn, execFileSync } from "node:child_process";
import { createInterface } from "node:readline";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "../clients/web/node_modules/playwright-core/index.mjs";
async function adjustSlider(control, target, step = 1) {
  const current = Number(await control.inputValue());
  const key = target > current ? "ArrowRight" : "ArrowLeft";
  for (let count = Math.abs(target - current) / step; count >= 1; count--) await control.press(key);
}
const root = fileURLToPath(new URL("../", import.meta.url));
const host = spawn(
  process.env.DESK_HOST || path.join(root, "build/desklink.exe"),
  [
    "-listen",
    "127.0.0.1:0",
    ...(process.env.DESK_CAPTURE_BACKEND ? ["-capture-backend", process.env.DESK_CAPTURE_BACKEND] : []),
    ...(process.env.DESK_INPUT ? ["-input", process.env.DESK_INPUT] : []),
    ...(process.env.DESK_FFMPEG ? ["-ffmpeg", process.env.DESK_FFMPEG] : []),
    ...(process.env.DESK_VIDEO_DIAGNOSTICS ? ["-video-diagnostics", process.env.DESK_VIDEO_DIAGNOSTICS] : []),
  ],
  { cwd: root, windowsHide: true },
);
function messages(child) {
  const lines = [];
  const rl = createInterface({ input: child.stdout });
  rl.on("line", (s) => lines.push(s));
  return async (pattern) => {
    const end = Date.now() + 20000;
    while (Date.now() < end) {
      const i = lines.findIndex((s) => pattern.test(s));
      if (i !== -1) return lines.splice(i, 1)[0];
      if (child.exitCode != null) break;
      await new Promise((r) => setTimeout(r, 50));
    }
    throw Error("Missing process event " + pattern);
  };
}
host.stderr.pipe(process.stderr);
let captureRefreshes = 0;
host.stderr.on("data", chunk => {
  captureRefreshes += (String(chunk).match(/receiver requested video refresh/g) ?? []).length;
});
const encoderStall = new Promise(resolve => {
  host.stderr.on("data", chunk => {
    if (chunk.includes("no complete video frame published before deadline")) resolve();
  });
});
const next = messages(host);
let browser, target, silentAudio;
try {
  const addr = (await next(/^LISTEN /)).slice(7);
  const code = (await next(/^PAIR /)).slice(5);
  browser = await chromium.launch({
    executablePath:
      process.env.DESK_BROWSER ||
      "C:/Program Files/Google/Chrome/Application/chrome.exe",
    headless: true,
  });
  const page = await browser.newPage({ hasTouch: true });
  // The Windows touch fixture also sends mouse presses through touch mode.
  await page.addInitScript(() => {
    if (!localStorage.getItem("desklink.input"))
      localStorage.setItem("desklink.input", JSON.stringify({mode: "direct"}));
  });
  if (process.env.DESK_SIGNAL_RESET) await page.addInitScript(() => {
    window.WebSocket = class extends WebSocket {
      constructor(...args) {
        super(...args);
        window.deskSignal = this;
      }
    };
  });
  if (process.env.DESK_AV1_BENCH) await page.addInitScript(() => {
    localStorage.setItem("desklink.quality", JSON.stringify({
      version: 1, resolution: "native", fps: 90, mbps: 200, adaptive: false,
      preset: 1, preferAV1: true, playoutDelayMs: 150
    }));
  });
  if (process.env.DESK_KEYFRAME_BENCH) await page.addInitScript(() => {
    const create = RTCPeerConnection.prototype.createDataChannel;
    RTCPeerConnection.prototype.createDataChannel = function (label, options) {
      const channel = create.call(this, label, options);
      if (label === "quality") window.benchQuality = channel;
      return channel;
    };
  });
  if(process.env.DESK_AUDIO_TEST) await page.addInitScript(()=>{
    const Peer=window.RTCPeerConnection;
    window.RTCPeerConnection=class extends Peer {constructor(...args){super(...args);window.testPeer=this;}};
  });
  page.setDefaultTimeout(20000);
  await page.goto("http://" + addr);
  await page.getByRole("button", { name: "설정", exact: true }).click();
  if (process.env.DESK_STALL || process.env.DESK_MOTION_BENCH) {
  }
  if (process.env.DESK_TEST_MBPS) {
    const bitrate = page.getByRole("slider", { name: /비트레이트 상한|목표 비트레이트/ }).filter({ visible: true });
    await adjustSlider(bitrate, Math.max(10, Math.round(Number(process.env.DESK_TEST_MBPS) / 10) * 10), 10);
  }
  await page
    .getByLabel("전송 해상도")
    .filter({ visible: true })
    .selectOption(process.env.DESK_BENCH ? "auto" : "native");
  const connect = async (value) => {
    await page.getByRole("button", { name: "내 컴퓨터", exact: true }).click();
    await page.getByLabel("호스트 초대 코드").fill(value);
    const requestStarted = performance.now();
    await page.getByRole("button", { name: "연결 요청" }).click();
    return requestStarted;
  };
  const invalidInvite = page.getByRole("status").filter({ hasText: "보안 초대 코드가 일치하지 않습니다" });
  await connect("invalid");
  await invalidInvite.waitFor();
  await connect(code);
  let id = (await next(/^REQUEST /)).split(" ")[1];
  host.stdin.write("deny " + id + "\n");
  await page.getByRole("status").filter({ hasText: "거절" }).waitFor();
  await connect(code);
  await invalidInvite.waitFor();
  let event, nx, ny, sw, sh;
  async function centerMouseOnTarget() {
    target.stdin.write("center\n");
    if (await event(/^MOUSE_(?:CENTERED|TARGET_OBSCURED)$/) !== "MOUSE_CENTERED")
      throw Error("Native input target is obscured");
  }
  if (!process.env.DESK_VIDEO_ONLY && !process.env.DESK_MONITOR_TEST) {
    target = spawn(path.join(root, "build/input-target.exe"), [], {
      cwd: root,
      windowsHide: false,
    });
    target.stderr.pipe(process.stderr);
    event = messages(target);
    [, nx, ny, sw, sh] = (await event(/^READY /)).split(" ").map(Number);
  }
  host.stdin.write("pair\n");
  const requestStarted = await connect((await next(/^PAIR /)).slice(5));
  id = (await next(/^REQUEST /)).split(" ")[1];
  host.stdin.write("allow " + id + "\n");
  await page.waitForFunction(
    () => document.querySelector("video").videoWidth > 0,
  );
  const firstVideoMs = Math.round(performance.now() - requestStarted);
  await page.getByRole("status").filter({ hasText: "연결됨" }).waitFor();
  const video = page.locator("video");
  if (process.env.DESK_VIDEO_DIAGNOSTICS) {
    let sample;
    for (let tries = 0; tries < 12 && !sample; tries++) {
      await page.waitForTimeout(500);
      const lines = (await readFile(process.env.DESK_VIDEO_DIAGNOSTICS, "utf8")).trim().split("\n");
      for (const line of lines.slice(0, -1)) {
        const event = JSON.parse(line);
        const values = event.values;
        if (event.kind === "host" && values?.Generated > 0 && values.Sent > 0 &&
            values.Viewer?.decoded > 0 && values.Viewer.packets > 0) {
          sample = values;
          break;
        }
      }
    }
    if (!sample) throw Error("Missing paired host and viewer video diagnostic counters");
    console.log("PASS correlated video diagnostics", JSON.stringify(sample));
  }
  async function lockGameMouse() {
    const drawer = page.locator("#session-tools");
    await drawer.getByRole("radio", {name:"입력", exact:true}).click();
    await drawer.getByRole("radio", {name:"게임", exact:true}).click();
    await drawer.getByRole("button", {name:"닫기", exact:true}).click();
    await page.waitForFunction(() => document.pointerLockElement === document.querySelector("video"));
  }
  if (process.env.DESK_SIGNAL_RESET) {
    const before = await video.evaluate(v => {
      window.deskSignal.close(4001, "test signaling interruption");
      return v.getVideoPlaybackQuality().totalVideoFrames;
    });
    await page.waitForFunction(n =>
      window.deskSignal.readyState === WebSocket.CLOSED &&
      document.querySelector("video")?.getVideoPlaybackQuality().totalVideoFrames >= n + 60, before);
    await page.getByRole("status").filter({ hasText: "연결됨" }).waitFor();
    await page.close();
    // Peer teardown must also release the admission slot with signaling gone.
    const deadline = performance.now() + 5000;
    while (true) {
      host.stdin.write("pair\n");
      const reply = await next(/^(PAIR |Session already pending or active)/);
      if (reply.startsWith("PAIR ")) break;
      if (performance.now() >= deadline) throw Error("Host kept disconnected peer after signaling reset");
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    console.log("PASS signaling interruption preserved video and peer shutdown released the host");
  } else if(process.env.DESK_MONITOR_TEST){
    const menu=page.getByRole("button",{name:"세션 설정",exact:true});
    const drawer=page.locator(".sessionDrawer");
    await menu.click();
    await drawer.getByRole("button",{name:"디스플레이",exact:true}).click();
    await drawer.locator("summary").filter({hasText:/^모니터$/}).click();
    const outputs=drawer.getByLabel(/^출력할 모니터/);
    const count=drawer.getByLabel(/^가상 모니터 수/);
    await count.waitFor();
    const original=await outputs.inputValue();
    const previous=await count.inputValue();
    async function change(n){
      await count.selectOption(n);
      const apply=drawer.getByRole("button",{name:"가상 화면 수 적용"});
      if(await apply.isEnabled())await apply.click();
      await page.waitForFunction(n=>Array.from(document.querySelectorAll(".sessionDrawer option")).filter(o=>o.textContent.trim().startsWith("가상 모니터 ")).length===Number(n),n,{timeout:22000});
    }
    try{
      await change("2");
      const screens=await outputs.locator("option").evaluateAll(items=>items.filter(o=>o.textContent.trim().startsWith("가상 모니터 ")).map(o=>({id:o.value,n:o.textContent.match(/모니터\s+(\d+)/)[1]})));
      for(const screen of screens){
        await outputs.selectOption(screen.id);
        await page.waitForFunction(id=>{
          const select=Array.from(document.querySelectorAll(".sessionDrawer select")).find(s=>Array.from(s.options).some(o=>o.value===id));
          return select && !select.disabled && select.value===id && !document.querySelector(".sessionDrawer .settings [role=alert]");
        },screen.id);
        if(process.env.DESK_MONITOR_VIDEO_ONLY){
          const frame=await video.evaluate(v=>v.getVideoPlaybackQuality().totalVideoFrames);
          await page.waitForFunction(n=>document.querySelector("video").getVideoPlaybackQuality().totalVideoFrames>=n+10,frame);
          console.log("PASS acknowledged host capture and browser playback on virtual output",screen.n);
          continue;
        }
        await drawer.getByRole("button",{name:"닫기",exact:true}).click();
        target=spawn(path.join(root,"build/input-target.exe"),["--display",screen.n],{cwd:root,windowsHide:true});
        target.stderr.pipe(process.stderr);
        const received=messages(target);
        const [,x,y,,height]=(await received(/^READY /)).split(" ").map(Number);
        // The green marker belongs to the target on this output, above its centre.
        await page.waitForFunction(([x,y,h])=>{
          const v=document.querySelector("video"),c=document.createElement("canvas");c.width=c.height=1;
          const g=c.getContext("2d");g.drawImage(v,x*v.videoWidth,(y-40/h)*v.videoHeight,1,1,0,0,1,1);
          const [r,green,b]=g.getImageData(0,0,1,1).data;return green>155&&r<100&&b<100;
        },[x,y,height]);
        const pos=await video.evaluate((v,[x,y])=>{
          const scale=Math.min(v.clientWidth/v.videoWidth,v.clientHeight/v.videoHeight);
          return {x:v.clientWidth/2+(x-.5)*scale*v.videoWidth,y:v.clientHeight/2+(y-.5)*scale*v.videoHeight};
        },[x,y]);
        await video.click({position:pos});
        await received(/^TOUCH_DOWN$/);await received(/^TOUCH_UP$/);
        target.kill();target=undefined;
        await menu.click();
        console.log("PASS native capture and input on virtual output",screen.n);
      }
    }finally{
      if(!await drawer.isVisible())await menu.click();
      if(await outputs.locator("option").evaluateAll((options,id)=>options.some(o=>o.value===id),original))await outputs.selectOption(original);
      await change(previous);
    }
  }else if (process.env.DESK_PLAYBACK_RECOVERY) {
    await video.evaluate(v => {
      window.originalVideoTrack = v.srcObject.getVideoTracks()[0];
      v.pause();
    });
    await page.waitForFunction(() => !document.querySelector("video").paused, null, {timeout:15000});
    const before = await video.evaluate(v => v.getVideoPlaybackQuality().totalVideoFrames);
    await page.waitForFunction(n => {
      const v = document.querySelector("video");
      return v.srcObject.getVideoTracks()[0] === window.originalVideoTrack &&
        v.getVideoPlaybackQuality().totalVideoFrames > n + 5;
    }, before, {timeout:5000});
    console.log("PASS playback resumed on the original WebRTC video track");
    if (process.env.DESK_TEST_TOUCH_LOG) {
      const touchLog = process.env.DESK_TEST_TOUCH_LOG;
      const beforeTap = (await readFile(touchLog, "utf8")).length;
      await video.tap();
      const deadline = Date.now() + 3000;
      while (!(await readFile(touchLog, "utf8")).slice(beforeTap).includes("TOUCH_UP")) {
        if (Date.now() >= deadline) throw Error("Remote tap did not reach the test input helper after playback recovery");
        await page.waitForTimeout(50);
      }
      console.log("PASS remote touch reached the host input helper after playback recovery");
    }
  }else if (process.env.DESK_INPUT_DESKTOP_BENCH) {
    const notice = page.getByRole("status").filter({hasText:"호스트 PC에서 확인이 필요합니다"});
    await notice.waitFor({state:"visible"});
    const coversVideo = await notice.evaluate(element => {
      const stage = element.parentElement.getBoundingClientRect();
      return element.contains(document.elementFromPoint(stage.x + stage.width / 2, stage.y + stage.height / 2));
    });
    if (!coversVideo) throw Error("Stale desktop remained interactive during a Windows desktop switch");
    const before = await video.evaluate(v => v.getVideoPlaybackQuality().totalVideoFrames);
    await page.waitForFunction(n => document.querySelector("video").getVideoPlaybackQuality().totalVideoFrames >= n + 25,
      before, {timeout:2000});
    if (!(await notice.isVisible())) throw Error("Video did not advance while Windows input was blocked");
    await notice.waitFor({state:"hidden"});
    if (!(await page.getByRole("status").filter({hasText:"연결됨"}).count())) throw Error("Session did not remain connected");
    console.log("PASS video advanced while Windows input was blocked and the same session stayed connected");
  }else if (process.env.DESK_MOTION_BENCH) {
    await page.getByRole("button",{name:"세션 설정",exact:true}).click();
    await page.getByRole("button",{name:"연결 품질",exact:true}).click();
    const rates=[];
    const frames=await video.evaluate(async (v, requestKeyframes)=>{
      const gaps=[], delay=[];let prev=0, requests=0;
      const started=performance.now();
      return new Promise(resolve=>{
        const refresh=requestKeyframes && setInterval(()=>{
          if (window.benchQuality?.readyState !== "open") return;
          window.benchQuality.send(JSON.stringify({width:0,height:0,fps:90,mbps:200,preset:1,
            hideCursor:false,playoutDelayMs:150,refresh:true}));
          requests++;
        },1500);
        const id=setTimeout(()=>{
          clearInterval(refresh);
          resolve({frames:gaps.length,stalled:true,requests});
        },25000);
        function frame(now, metadata){
          if(prev) gaps.push(now-prev);
          prev=now;
          if (metadata.receiveTime !== undefined && metadata.expectedDisplayTime >= metadata.receiveTime)
            delay.push(metadata.expectedDisplayTime - metadata.receiveTime);
          if(now-started<20000){v.requestVideoFrameCallback(frame);return;}
          clearTimeout(id);
          clearInterval(refresh);
          gaps.sort((a,b)=>a-b);
          delay.sort((a,b)=>a-b);
          resolve({frames:gaps.length,p95:gaps[Math.floor(gaps.length*.95)],max:gaps.at(-1),
            displayDelayP95:delay[Math.floor(delay.length*.95)],requests});
        }
        v.requestVideoFrameCallback(frame);
      });
    }, Boolean(process.env.DESK_KEYFRAME_BENCH));
    if (process.env.DESK_AV1_BENCH && process.env.DESK_EXPECT_CODEC) {
      await page.waitForFunction(codec => document.querySelector(".controls")?.textContent.includes(codec), process.env.DESK_EXPECT_CODEC);
    }
    for(let i=0;i<3;i++){rates.push(await page.locator(".controls").innerText());await page.waitForTimeout(1000);}
    console.log("High motion",JSON.stringify({firstVideoMs,frames,rates,captureRefreshes,loss:await page.locator(".diagnostics p").first().innerText()}));
    if (process.env.DESK_KEYFRAME_BENCH && (frames.requests < 5 ||
        Boolean(process.env.DESK_EXPECT_CAPTURE_REFRESH) !== (captureRefreshes > 0)))
      throw Error("Periodic keyframe requests caused unexpected capture behavior");
    const throughput=rates.map(s=>Number(s.match(/^(\d+(?:\.\d+)?) Mbps$/m)?.[1]||0));
    if (frames.stalled || frames.frames < 900 || frames.p95 > 75 || frames.max > 300)
      throw Error("Playback below target");
    if (process.env.DESK_FIXED_FPS_BENCH) {
      const expected = Number(process.env.DESK_FIXED_FPS_BENCH);
      const received = rates.map(s => Number(s.match(/^(\d+) FPS$/m)?.[1] || 0));
      if (received.some(fps => Math.abs(fps - expected) > 2))
        throw Error("Decoded FPS drifted from the configured cadence: " + received.join(", "));
    } else if (Math.max(...throughput) < Number(process.env.DESK_TEST_MBPS) * 0.5) {
      throw Error("High-motion playback below target bitrate");
    }
  } else if (process.env.DESK_BENCH) {
    const result = await video.evaluate(
      async (v, { nx, ny, sw, sh }) => {
        const canvas = document.createElement("canvas");
        canvas.width = 320;
        canvas.height = 1;
        const ctx = canvas.getContext("2d", { willReadFrequently: true });
        const gaps = [],
          ages = [];
        let last = 0,
          frames = 0;
        const started = performance.now(),
          changes = [];
        let lastChange = started,
          lastStamp = null,
          churn = 0;
        const observed = new Set();
        return await new Promise((resolve) => {
          function frame(now) {
            if (last) gaps.push(now - last);
            last = now;
            frames++;
            if (sw) {
              ctx.drawImage(
                v,
                (nx - 160 / sw) * v.videoWidth,
                (ny + 32 / sh) * v.videoHeight,
                (320 / sw) * v.videoWidth,
                1,
                0,
                0,
                320,
                1,
              );
              const pixels = ctx.getImageData(0, 0, 320, 1).data;
              let ms = 0;
              for (let i = 0; i < 32; i++)
                if (pixels[(10 * i + 5) * 4] > 128) ms += 2 ** i;
              const age = ((Date.now() >>> 0) - ms) >>> 0;
              observed.add(ms);
              if (age < 1000) {
                ages.push(age);
                if (
                  lastStamp === null ||
                  (ms !== lastStamp && (ms - lastStamp) >>> 0 < 10000)
                ) {
                  churn++;
                  changes.push(now - lastChange);
                  lastChange = now;
                  lastStamp = ms;
                }
              }
            }
            v.requestVideoFrameCallback(frame);
          }
          v.requestVideoFrameCallback(frame);
          setTimeout(() => {
            changes.push(performance.now() - lastChange);
            const p = (a, k) =>
              a.length
                ? a.sort((x, y) => x - y)[
                    Math.min(a.length - 1, Math.floor(a.length * k))
                  ]
                : null;
            resolve({
              frames,
              valid: ages.length,
              changedContents: churn,
              distinctPatterns: observed.size,
              maxContentGap: p(changes, 1),
              age50: p(ages, 0.5),
              age95: p(ages, 0.95),
              gap95: p(gaps, 0.95),
              maxGap: p(gaps, 1),
              width: v.videoWidth,
              height: v.videoHeight,
            });
          }, 20000);
        });
      },
      { nx, ny, sw, sh },
    );
    console.log("presentation", JSON.stringify(result));
    if (result.changedContents < 140 || result.maxContentGap > 750)
      throw Error("Desktop clock stopped changing on the received video");
    await page.close();
  } else {
    if (process.env.DESK_STALL && !event) {
      const before = await video.evaluate(v => v.getVideoPlaybackQuality().totalVideoFrames);
      await page.waitForFunction(n => document.querySelector("video").getVideoPlaybackQuality().totalVideoFrames >= n + 8, before);
      const start = Date.now();
      execFileSync("python", ["-c",
        "import psutil,sys; children=[p for p in psutil.Process(int(sys.argv[1])).children() if p.name().lower()=='ffmpeg.exe']; assert len(children)==1; children[0].suspend()",
        String(host.pid)], { windowsHide: true });
      let timer;
      try {
        await Promise.race([encoderStall, new Promise((_, reject) => {
          timer = setTimeout(() => reject(Error("Host did not detect the stalled encoder")), 3000);
        })]);
      } finally {
        clearTimeout(timer);
      }
      const frozen = await video.evaluate(v => v.getVideoPlaybackQuality().totalVideoFrames);
      await page.waitForFunction(n => document.querySelector("video").getVideoPlaybackQuality().totalVideoFrames >= n + 8, frozen, { timeout: 4000 });
      console.log("PASS watchdog resumed video after live encoder suspension in", Date.now() - start, "ms");
    }
    if (process.env.DESK_RECOVERY) {
      // Select only the encoder belonging to this freshly spawned test host.
      const script = `$p=@(Get-CimInstance Win32_Process -Filter "ParentProcessId=${host.pid} AND Name='ffmpeg.exe'"); if($p.Count -ne 1){exit 2}; Stop-Process -Id $p[0].ProcessId`;
      execFileSync("powershell.exe", ["-NoProfile", "-Command", script], {
        windowsHide: true,
      });
      const before = await video.evaluate(
        (v) => v.getVideoPlaybackQuality().totalVideoFrames,
      );
      await page.waitForFunction(
        (n) =>
          document.querySelector("video").getVideoPlaybackQuality()
            .totalVideoFrames >
          n + 90,
        before,
      );
    }
    let targetPosition;
    if (event) {
      const position = await video.evaluate(
        (v, [nx, ny]) => {
          const scale = Math.min(
            v.clientWidth / v.videoWidth,
            v.clientHeight / v.videoHeight,
          );
          const w = scale * v.videoWidth,
            h = scale * v.videoHeight;
          return {
            x: (v.clientWidth - w) / 2 + nx * w,
            y: (v.clientHeight - h) / 2 + ny * h,
          };
        },
        [nx, ny],
      );
      await video.evaluate(
        (v, [nx, ny]) => {
          const canvas = document.createElement("canvas");
          canvas.width = canvas.height = 1;
          const ctx = canvas.getContext("2d", { willReadFrequently: true });
          let start = 0;
          v.addEventListener(
            "pointerdown",
            () => {
              start = performance.now();
            },
            { capture: true },
          );
          function frame() {
            ctx.drawImage(
              v,
              Math.round(nx * v.videoWidth),
              Math.round(ny * v.videoHeight) - 40,
              1,
              1,
              0,
              0,
              1,
              1,
            );
            const [, g, b] = ctx.getImageData(0, 0, 1, 1).data;
            if (g > 150 && b < 110) {
              v.dataset.targetReady = "1";
              v.dataset.patch = "green";
            }
            if (b > 150 && g < 110) v.dataset.patch = "blue";
            if (
              start &&
              v.dataset.patch !== v.dataset.previous &&
              (b > 150 || g > 150)
            ) {
              v.dataset.responseMs = (performance.now() - start).toFixed(1);
              start = 0;
            }
            v.dataset.previous = v.dataset.patch;
            v.requestVideoFrameCallback(frame);
          }
          v.requestVideoFrameCallback(frame);
        },
        [nx, ny],
      );
      await page.waitForFunction(
        () => document.querySelector("video").dataset.targetReady,
      );
      targetPosition = position;
      await video.click({ position });
      await event(/^TOUCH_DOWN$/);
      await event(/^TOUCH_UP$/);
      console.log("PASS mouse-origin press delivered to Windows as PT_TOUCH");
      await page.waitForFunction(
        () => document.querySelector("video").dataset.responseMs,
      );
      console.log(
        "Pointer event to received color change (ms)",
        await video.getAttribute("data-response-ms"),
      );
      const times = [];
      for (const color of ["green", "blue", "green", "blue"]) {
        await video.tap({ position });
        await event(/^TOUCH_DOWN$/);
        await event(/^TOUCH_UP$/);
        await page.waitForFunction(
          (c) => document.querySelector("video").dataset.patch === c,
          color,
        );
        times.push(await video.getAttribute("data-response-ms"));
      }
      console.log("Touch to changed host pixels (ms)", times.join(", "));
      const cdp=await page.context().newCDPSession(page);
      await cdp.send("Emulation.setTouchEmulationEnabled",{enabled:true,maxTouchPoints:10});
      const bounds=await video.boundingBox();
      const fingers=[-12,12].map((dx,i)=>({id:i+1,x:bounds.x+position.x+dx,y:bounds.y+position.y}));
      await cdp.send("Input.dispatchTouchEvent",{type:"touchStart",touchPoints:fingers.slice(0,1)});
      await event(/^TOUCH_DOWN$/);
      await cdp.send("Input.dispatchTouchEvent",{type:"touchStart",touchPoints:fingers});
      await event(/^TOUCH_DOWN$/);
      await cdp.send("Input.dispatchTouchEvent",{type:"touchMove",touchPoints:fingers.map(p=>({...p,x:p.x+4}))});
      await cdp.send("Input.dispatchTouchEvent",{type:"touchEnd",touchPoints:[]});
      await event(/^TOUCH_UP$/);await event(/^TOUCH_UP$/);
      await cdp.detach();
      console.log("PASS two simultaneous Windows PT_TOUCH contacts and releases");
      if(process.env.DESK_STALL){
        // Suspend only this test host's encoder, leaving real SendInput and WebRTC active.
        execFileSync("python",["-c","import psutil,sys; children=[p for p in psutil.Process(int(sys.argv[1])).children() if p.name().lower()=='ffmpeg.exe']; assert len(children)==1; children[0].suspend()",String(host.pid)],{windowsHide:true});
        const start=Date.now();
        const nextColor = await video.evaluate(v => v.dataset.patch === "green" ? "blue" : "green");
        await video.tap({position});await event(/^TOUCH_DOWN$/);await event(/^TOUCH_UP$/);
        await page.waitForFunction(color => document.querySelector("video").dataset.patch === color, nextColor, {timeout:4000});
        console.log("Frozen encoder: touch reached Windows and changed pixels returned in",Date.now()-start,"ms");
      }
      await page.keyboard.down("a");
      await event(/^KEY_DOWN$/);
      await page.keyboard.up("a");
      await event(/^KEY_UP$/);
    }
    await page.waitForTimeout(3200);
    if(await page.locator(".stage button:visible").count()!==1)throw Error("Unexpected connected toolbar");
    await page.getByRole("button", { name: "세션 설정", exact: true }).click();
    if(event) await page.getByText("Windows 네이티브 터치 수신 확인",{exact:true}).waitFor();
    if(process.env.DESK_AUDIO_TEST){
      silentAudio=spawn("python",["-c",[
        "import winsound, wave, io",
        "b=io.BytesIO()",
        "with wave.open(b,'wb') as w: w.setparams((2,2,48000,0,'NONE','')); w.writeframes(bytes(48000*4*15))",
        "winsound.PlaySound(b.getvalue(), winsound.SND_MEMORY)"
      ].join("\n")],{windowsHide:true});
      const sound=page.getByRole("button",{name:"원격 오디오",exact:true,pressed:true});
      await sound.waitFor();
      await page.waitForFunction(async()=>[...(await window.testPeer.getStats()).values()].some(r=>r.type==="inbound-rtp" && r.kind==="audio" && r.packetsReceived>15));
      await sound.click();
      console.log("PASS WASAPI loopback to browser Opus RTP");
    }
    const drawer = page.locator("#session-tools");
    await drawer.getByRole("radio", {name:"입력", exact:true}).click();
    const mode = name => drawer.getByRole("radio", {name, exact:true});
    if (await mode("커서").count()) throw Error("Removed cursor mode is still available");
    await mode("보기 전용").click();
    const inputSettings = drawer.locator('summary[aria-label="고급 입력 설정"]');
    await inputSettings.click();
    if (await drawer.getByRole("radio", {name:"물리 키", exact:true}).count())
      throw Error("view-only keyboard settings active");
    await mode("게임").click();
    const sensitivity = drawer.getByRole("slider", {name:"터치 시점 감도", exact:true});
    await adjustSlider(sensitivity, 200, 5);
    if (event && process.env.DESK_GAME_INPUT) {
      await mode("터치").click();
      await page.getByRole("button", {name:"닫기",exact:true}).click();
      const box = await video.boundingBox();
      const x = box.x + targetPosition.x, y = box.y + targetPosition.y;
      const cdp = await page.context().newCDPSession(page);
      await cdp.send("Input.dispatchMouseEvent", {type:"mousePressed",pointerType:"pen",button:"left",buttons:1,force:0.7,x,y,clickCount:1});
      await event(/^PEN_DOWN$/);
      await cdp.send("Input.dispatchMouseEvent", {type:"mouseReleased",pointerType:"pen",button:"left",buttons:0,x,y,clickCount:1});
      await event(/^PEN_UP$/);
      await cdp.detach();
      await page.getByRole("button", {name:"세션 설정",exact:true}).click();
      // The browser and remote host share a Windows cursor in this loopback test.
      // Chromium can warp that cursor when acquiring lock, before the game click.
      await lockGameMouse();
      await centerMouseOnTarget();
      await page.mouse.down({button:"left"});
      await event(/^CLICK_DOWN$/);
      await page.waitForFunction(() => document.pointerLockElement === document.querySelector("video"));
      await page.mouse.down({button:"right"});
      await event(/^RIGHT_DOWN$/);
      await page.mouse.move(x+2,y+1);
      await event(/^RELATIVE /);
      await page.mouse.up({button:"left"});
      await event(/^CLICK_UP$/);
      await page.mouse.up({button:"right"});
      await event(/^RIGHT_UP$/);
      await page.evaluate(() => document.exitPointerLock());
      await page.getByRole("button", {name:"세션 설정",exact:true}).click();
      console.log("PASS PT_PEN, locked relative WM_INPUT and chorded left/right buttons");
    }
    await mode("터치").click();
    const tune = page.locator(".stage .settings:not(.inputSettings)");
    await page.getByRole("button", { name: "디스플레이", exact: true }).click();
    const quality = tune.filter({hasText:"화질 및 프레임 설정"});
    await quality.locator("summary").click();
    await tune.getByLabel("프레임 제한").selectOption("30");
    await tune.getByLabel("전송 해상도").selectOption("1280x720");
    await page.waitForFunction(() => {
      const v = document.querySelector("video");
      return v.videoHeight > 0 && v.videoHeight <= 720 && v.videoWidth <= 1280;
    });
    await page.waitForFunction(() =>
      Array.from(document.querySelectorAll(".controls span")).some((e) =>
        /^([23]\d) FPS$/.test(e.textContent),
      ),
    );
    await tune.getByLabel("전송 해상도").selectOption("native");
    await quality.locator("summary").click();
    await page.getByRole("button", { name: "연결 품질", exact: true }).click();
    await page.getByText(/평균 디코딩/).waitFor();
    const measurement = await page.locator(".controls").innerText();
    const preRefresh = await video.evaluate(
      (v) => v.getVideoPlaybackQuality().totalVideoFrames,
    );
    await page.getByRole("button", { name: "영상 다시 받기" }).click();
    await page.getByRole("button", { name: "닫기", exact: true }).click();
    await page.waitForFunction(
      (before) =>
        document.querySelector("video").getVideoPlaybackQuality()
          .totalVideoFrames >
        before + 45,
      preRefresh,
    );
    const frames = await video.evaluate(
      (v) => v.getVideoPlaybackQuality().totalVideoFrames,
    );
    if (frames < 2) throw Error("Too few decoded frames");
    await page.getByRole("button", { name: "세션 설정", exact: true }).click();
    await page.getByRole("button", { name: "조작", exact: true }).click();
    if (await page.getByRole("button", { name: "전체 화면" }).count()) {
      await page.getByRole("button", { name: "전체 화면" }).click();
      await page.waitForFunction(() => !!document.fullscreenElement);
      await page.getByRole("button", { name: "전체 화면" }).click();
      await page.waitForFunction(() => !document.fullscreenElement);
    }
    // A held key must be released even when the viewing tab vanishes.
    if (event) {
      await lockGameMouse();
      await centerMouseOnTarget();
      await page.mouse.down();
      await page.mouse.up();
      await event(/^CLICK_DOWN$/);
      await event(/^CLICK_UP$/);
      await page.keyboard.down("a");
      await event(/^KEY_DOWN$/);
      await page.close();
      await event(/^KEY_UP$/);
    } else {
      await page.getByRole("button", { name: "연결 종료" }).click();
      await page.getByRole("status").filter({ hasText: "연결 종료" }).waitFor();
    }
    console.log(
      "PASS",
      event ? "decoding and native input" : "video only",
      frames,
      "frames;",
      measurement.replace(/\n/g, " "),
    );
  }
} finally {
  await browser?.close();
  silentAudio?.kill();
  target?.kill();
  host.stdin.end("quit\n");
  const timeout = setTimeout(() => host.kill(), 3000);
  timeout.unref();
}
