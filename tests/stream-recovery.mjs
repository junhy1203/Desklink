import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import vm from "node:vm";
import ts from "../clients/web/node_modules/typescript/lib/typescript.js";

const source = await readFile(new URL("../clients/web/src/session.ts", import.meta.url), "utf8");
const { outputText } = ts.transpileModule(source.replace(/^import [^\n]+\n/gm, ""), {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
});
const options = { mbps: 36, fps: 60, preset: 1 };
let now = 0;
const timers = new Map();
let nextTimer = 0;
const document = { hidden: false };
class Peer {
  createDataChannel() {
    return { readyState: "open", bufferedAmount: 0, send() {} };
  }
}
class TestMediaStream {
  constructor(tracks) { this.tracks = tracks; }
  getVideoTracks() { return this.tracks; }
}
const Session = vm.runInNewContext(`${outputText.replace(/^export /gm, "")}\nSession`, {
  performance: { now: () => now }, document,
  onlineApp: false, iPadViewer: false, RTCPeerConnection: Peer, MediaStream: TestMediaStream, Audio: class {},
  window: { setTimeout: fn => { timers.set(++nextTimer, fn); return nextTimer; } },
  clearTimeout: id => timers.delete(id),
  defaults: { mbps: 12 }, settings: value => ({ width: 0, height: 0, fps: value.fps, mbps: value.mbps, preset: value.preset }),
});

{
  const track = { readyState: "live" };
  const original = new TestMediaStream([track]);
  let plays = 0;
  const video = { srcObject: original, paused: false, requestVideoFrameCallback() {},
    async play() { plays++; } };
  const session = new Session(video);
  session.pc.connectionState = "connected";
  now = 6000;
  session.videoPresented();
  session.checkPlayback(60, 0);
  assert.equal(video.srcObject, original, "a live frame callback overrides a stale playback counter");
  now += 3500;
  session.checkPlayback(60, 0);
  assert.notEqual(video.srcObject, original);
  assert.equal(video.srcObject.getVideoTracks()[0], track, "repair must reuse the existing receiver");
  now += 1000;
  session.checkPlayback(60, 0);
  assert.equal(plays, 1, "allow time for the new renderer to produce a frame");
  now = 0;
}

{
  const stream = new TestMediaStream([{ readyState: "live" }]);
  let attempts = 0;
  const video = { srcObject: stream, paused: true, async play() {
    if (++attempts === 1) throw new DOMException("interrupted", "AbortError");
    this.paused = false;
  } };
  const session = new Session(video);
  session.pc.connectionState = "connected";
  session.close = reason => assert.fail(reason);
  session.playVideo();
  await Promise.resolve();
  assert.equal(video.paused, true);

  document.hidden = true;
  session.resumeVideo();
  assert.equal(attempts, 1, "a hidden client must not try to take over media playback");
  document.hidden = false;
  session.resumeVideo();
  assert.equal(video.paused, false);
  assert.equal(video.srcObject, stream, "resuming paused video keeps the attached stream");

  now = 3500;
  session.checkPlayback(60, 0);
  assert.notEqual(video.srcObject, stream, "rebuild the renderer if resumed playback still presents no frames");
  now = 0;
}

{
  const stream = new TestMediaStream([{ readyState: "live" }]);
  const video = { srcObject: stream, paused: false, requestVideoFrameCallback() {}, async play() {} };
  const session = new Session(video);
  session.pc.connectionState = "connected";
  session.options = options;
  document.hidden = true;
  session.resetPlaybackEvidence();
  now = 20000;
  assert.equal(session.recoverVideo(), false);
  document.hidden = false;
  session.resetPlaybackEvidence();
  session.checkPlayback(600, 0);
  assert.equal(video.srcObject, stream, "unpaused foreground return must not detach the live renderer");
  assert.equal(session.recoverVideo(), false);
  now += 3500;
  session.checkPlayback(NaN, 0);
  assert.equal(video.srcObject, stream, "missing decode stats cannot establish a frozen renderer");
  session.desktopBlocked = true;
  session.resetPlaybackEvidence();
  now += 5000;
  assert.equal(session.recoverVideo(), false);
  session.desktopBlocked = false;
  session.resetPlaybackEvidence();
  now += 3100;
  session.checkPlayback(60, 0);
  assert.notEqual(video.srcObject, stream, "a genuine foreground stall still reattaches the renderer");
  now = 0;
}

{
  const session = new Session({ paused: false });
  session.pc.connectionState = "connected";
  const states = [], sent = [];
  session.desktopStatus = (blocked, local) => states.push([blocked, local]);
  session.control.send = b => sent.push(typeof b === "string" ? b : new DataView(b).getUint8(1));
  session.setRelativePointer(true);
  session.videoPresented(undefined, 0xfffffff0);
  session.handleDesktopStatus("input-desktop-pending");
  session.handleDesktopStatus("input-desktop-frame:uac:32");
  session.handleDesktopStatus("input-desktop-ready");
  session.videoPresented(undefined, 31);
  session.moveGameMouse(1, 1);
  session.send(7, 0, 0, 1);
  assert.deepEqual(sent, ["pointer-relative"], "old desktop input must not reach a prompt before its first picture");
  session.videoPresented(undefined, 32);
  assert.equal(session.securePrompt, true);
  session.handleDesktopStatus("input-desktop-frame:uac:32");
  session.handleDesktopStatus("input-desktop-ready");
  assert.equal(session.securePrompt, true, "duplicate channel-open status cannot end a secure prompt");
  session.moveGameMouse(-2, 3);
  session.send(7, 0, 0, 1);
  session.send(7);
  assert.deepEqual(sent, ["pointer-relative", 6, 7, 7], "game control must stay relative");
  session.handleDesktopStatus("input-desktop-pending");
  session.videoPresented(undefined, 200);
  session.handleDesktopStatus("input-desktop-frame:normal:199");
  session.handleDesktopStatus("input-desktop-ready");
  assert.equal(session.securePrompt, false);
  assert.deepEqual(states, [[true,false],[false,false],[true,false],[false,false]]);
  session.handleDesktopStatus("input-desktop-pending");
  session.handleDesktopStatus("input-desktop-frame:uac:300");
  session.handleDesktopStatus("input-desktop-ready");
  session.handleDesktopStatus("input-desktop-blocked");
  session.videoPresented(undefined, 301);
  assert.equal(session.desktopBlocked, true, "late media cannot reopen a blocked prompt");
  session.handleDesktopStatus("input-desktop-ready");
  assert.equal(session.desktopBlocked, false, "legacy host without an RTP marker");
}

function testGameMouseBackpressure() {
  const session = new Session();
  const control = session.control;
  const sent = [];
  control.send = data => {
    const packet = new DataView(data);
    sent.push([packet.getUint8(1), packet.getInt32(8, true), packet.getInt32(12, true)]);
    control.bufferedAmount += data.byteLength;
  };
  const drain = () => { control.bufferedAmount = 0; control.onbufferedamountlow(); };
  const congested = control.bufferedAmountLowThreshold + 1;
  session.moveGameMouse(4, 1);
  now += 1;
  session.moveGameMouse(5, 2);
  assert.deepEqual(sent.splice(0), [[6, 4, 1], [6, 5, 2]], "ready motion must never wait for a batching timer");
  session.send(3, 30, 0, 1);
  session.send(7, 0, 0, 1);
  session.send(3, 30);
  session.send(7);
  assert.deepEqual(sent.splice(0), [[3, 30, 0], [7, 0, 0], [3, 30, 0], [7, 0, 0]]);
  control.bufferedAmount = congested;
  session.moveGameMouse(10, 5);
  now += 12;
  session.moveGameMouse(15, -8);
  drain();
  assert.deepEqual(sent.splice(0), [[6, 25, -3]]);
  control.bufferedAmount = congested;
  session.moveGameMouse(20, 0);
  now += 33;
  drain();
  assert.deepEqual(sent, []);
  control.bufferedAmount = congested;
  session.moveGameMouse(20, 0);
  now += 33;
  session.moveGameMouse(-5, 0);
  drain();
  assert.deepEqual(sent.splice(0), [[6, -5, 0]]);
  control.bufferedAmount = congested;
  session.moveGameMouse(70, 5);
  session.send(7, 0, 0, 1);
  drain();
  assert.deepEqual(sent.splice(0), [[7, 0, 0]]);
  control.bufferedAmount = 128;
  session.send(7, 0, 0, 1);
  session.moveGameMouse(-20, -10);
  session.send(7, 0, 0, 5);
  assert.deepEqual(sent.splice(0), [[7, 0, 0], [6, -20, -10], [7, 0, 0]], "retain movement within a button chord");
  session.send(5);
  sent.length = 0;
  now += 10;
  control.bufferedAmount = control.bufferedAmountLowThreshold;
  session.moveGameMouse(6000, -3000);
  drain();
  assert.deepEqual(sent.splice(0), [[6, 2000, -1000], [6, 2000, -1000], [6, 2000, -1000]]);
  control.bufferedAmount = congested;
  session.moveGameMouse(22, 4);
  session.send(5);
  drain();
  assert.deepEqual(sent, [[5, 0, 0]]);
  assert.equal(timers.size, 0);
  sent.length = 0;
  control.bufferedAmount = congested;
  session.scroll(-120);
  assert.deepEqual(sent, [[4, 0, -120]], "wheel input survives the motion backpressure threshold");
  sent.length = 0;
  control.bufferedAmount = 513;
  for (let i = 0; i < 80; i++) session.scroll(3, [12, 0]);
  session.send(3, 30, 0, 1);
  drain();
  assert.deepEqual(sent.splice(0), [[4, 12, 240], [3, 30, 0]], "wheel backlog precedes the key in one report");
  control.bufferedAmount = 513;
  session.scroll(120, [10, 0]);
  session.scroll(-120, [10, 0]);
  session.scroll(-60, [20, 0]);
  drain();
  assert.deepEqual(sent.splice(0), [[4, 10, 120], [4, 10, -120], [4, 20, -60]]);
  control.bufferedAmount = 513;
  session.scroll(120);
  now += 101;
  drain();
  assert.deepEqual(sent, [], "do not replay stale scroll after the queue recovers");
  control.bufferedAmount = 65537;
  let warnings = 0;
  session.inputWarning = () => warnings++;
  session.moveGameMouse(100, -10);
  session.send(3, 30);
  session.send(7);
  drain();
  drain();
  session.send(3, 31, 0, 1);
  assert.equal(warnings, 1);
  assert.deepEqual(sent, [[5, 0, 0], [3, 31, 0]], "one release resets a backed up channel before new input");
}
testGameMouseBackpressure();

{
  const session = new Session();
  session.pc.connectionState = "connected";
  const sent = [];
  const old = session.motion;
  old.bufferedAmount = 128;
  session.send(1, 10, 10);
  old.readyState = "closed";
  old.onclose();
  assert.equal(timers.size, 1);
  const [id, retry] = timers.entries().next().value;
  timers.delete(id);
  session.pc.createDataChannel = () => ({ readyState: "connecting", bufferedAmount: 0,
    send(data) { sent.push(new DataView(data).getInt32(8, true)); } });
  retry();
  session.send(1, 20, 20);
  session.send(2, 25, 25);
  session.motion.readyState = "open";
  session.motion.onopen();
  assert.deepEqual(sent, [], "neither closed-channel motion nor pre-click motion may replay on reopening");
  session.send(1, 30, 30);
  assert.deepEqual(sent, [30]);
  session.closed = true;
  session.motion.onclose();
  assert.equal(timers.size, 0, "disconnect must not reopen a channel");
}

{
  const video = {
    srcObject: new TestMediaStream([{ readyState: "live" }]), paused: false, currentTime: 0,
    getVideoPlaybackQuality: () => ({ totalVideoFrames: 45, droppedVideoFrames: 5 }),
    async play() {},
  };
  const original = video.srcObject;
  const session = new Session(video);
  session.options = options;
  session.pc.connectionState = "connected";
  session.stats = () => {};
  session.pc.getStats = async () => new Map([["video", { type: "inbound-rtp", kind: "video",
    ssrc: 1, timestamp: now, bytesReceived: now * 100, framesDecoded: decoded,
    packetsReceived: now, packetsLost: 0 }]]);
  let decoded;
  for (decoded of [undefined, NaN, 60, 2]) {
    now += 1000;
    video.currentTime++;
    await session.measure();
    assert.equal(video.srcObject, original, "unknown or regressed decoder counters cannot prove a presentation stall");
  }
  decoded = 62;
  now += 1000;
  video.currentTime++;
  await session.measure();
  assert.notEqual(video.srcObject, original, "a running playback clock cannot conceal a frozen frame counter");
  now = 0;
}

{
  const session = new Session();
  const control = session.control;
  const sent = [];
  control.send = data => {
    const packet = new DataView(data);
    sent.push([packet.getUint8(2), packet.getInt32(8, true)]);
  };
  const drain = () => { control.bufferedAmount = 0; control.onbufferedamountlow(); };
  session.send(8, 100, 0, 0);
  session.send(8, 200, 0, 4);
  control.bufferedAmount = 513;
  session.send(8, 110, 0, 1);
  session.send(8, 210, 0, 5);
  session.send(8, 120, 0, 1);
  session.send(8, 130, 0, 2);
  assert.deepEqual(sent.splice(0), [[0, 100], [4, 200], [2, 130]]);
  drain();
  assert.deepEqual(sent.splice(0), [[5, 210]]);
  control.bufferedAmount = 513;
  session.send(8, 220, 0, 5);
  session.send(8, 230, 0, 5);
  drain();
  assert.deepEqual(sent.splice(0), [[5, 230]]);
  control.bufferedAmount = 513;
  session.send(8, 240, 0, 5);
  session.send(5);
  drain();
  assert.deepEqual(sent, [[0, 0]]);
}

{
  const session = new Session();
  const sent = [];
  session.tuning.send = wire => sent.push(JSON.parse(wire));
  session.configure({ ...options, playoutDelayMs: 60 });
  const run = "testsession_1234";
  const command = (seconds, more) => session.handleDeviceTest({ data: JSON.stringify({ desklinkTest: run, seconds, ...more }) });
  command(30, { fps: 75, mbps: 67, playoutDelayMs: 0 });
  assert.equal(sent.at(-1).deviceTestAck, run);
  assert.equal(sent.at(-2).fps, 75);
  assert.equal(sent.at(-2).mbps, 67);
  assert.equal(sent.at(-2).playoutDelayMs, 0);
  assert.equal(session.options.mbps, options.mbps);
  command(0);
  assert.equal(sent.at(-1).playoutDelayMs, 60);
  assert.equal(sent.at(-1).fps, options.fps);
  assert.equal(timers.size, 0);
  command(121, { mbps: 5 });
  assert.equal(session.deviceTest, undefined);
}

{
  const session = new Session();
  const sent = [];
  session.tuning.send = message => sent.push(JSON.parse(message));
  session.configure({ ...options, fps: 75, mbps: 200 });
  assert.equal(sent.length, 1);
  assert.equal(sent[0].mbps, 200, "the selected bitrate must be requested directly");
  assert.equal(sent[0].fps, 75);
}

async function sample({ ceiling = options.mbps, buffer, rtt, received, decoded, presented,
    size, delivered = 11.2, seconds = 12, fps = options.fps, packetsPerSecond = 800, lost, videoCallbacks, extended = false }) {
  const session = Object.create(Session.prototype);
  const updates = [];
  let bufferDelay = 0, bytes = 0, frames = 0, decodedFrames = 0, presentedFrames = 0, droppedPackets = 0, report;
  Object.assign(session, {
    options: { ...options, fps, mbps: ceiling },
    lastRefresh: -Infinity, refreshAttempts: 0, resumedSamples: 0,
    videoDiagnostics: !!videoCallbacks || extended, extendedVideoDiagnostics: extended, presentationDelays: [], displayGaps: 0,
    video: presented ? { getVideoPlaybackQuality: () => ({ totalVideoFrames: decodedFrames,
      droppedVideoFrames: decodedFrames - presentedFrames }) } : {}, stats() {},
    pc: { connectionState: "connected", getStats: async () => report },
    tuning: { readyState: "open", bufferedAmount: 0, send: msg => updates.push([now, JSON.parse(msg)]) },
  });
  for (let i = 1; i <= seconds; i++) {
    now = i * 1000;
    const jitterBufferMs = buffer?.(i) ?? 26;
    const currentFrames = received?.(i) ?? fps;
    frames += currentFrames;
    decodedFrames += decoded?.(i) ?? currentFrames;
    presentedFrames += presented?.(i) ?? currentFrames;
    bufferDelay += currentFrames * jitterBufferMs / 1000;
    bytes += 125000 * (typeof delivered === "function" ? delivered(i) : delivered);
    droppedPackets += lost?.(i) ?? 0;
    report = new Map([
      ["transport", { type: "transport", selectedCandidatePairId: "pair" }],
      ["pair", { currentRoundTripTime: (rtt?.(i) ?? 10) / 1000 }],
      ["video", { type: "inbound-rtp", kind: "video", ssrc: 1, timestamp: now,
        bytesReceived: bytes, framesDecoded: decodedFrames, framesReceived: frames,
        frameWidth: size?.[0], frameHeight: size?.[1],
        packetsReceived: i * packetsPerSecond, packetsLost: droppedPackets, jitter: .003,
        packetsDiscarded: i * 3, nackCount: i * 4, pliCount: i * 2, keyFramesDecoded: i,
        lastPacketReceivedTimestamp: now - 17,
        jitterBufferDelay: bufferDelay, jitterBufferEmittedCount: frames }],
    ]);
    for (const [expectedDisplayTime, presentedFrames] of videoCallbacks?.(i) ?? [])
      session.videoPresented(undefined, undefined, { expectedDisplayTime, presentedFrames });
    await session.measure();
  }
  return updates;
}

const cadence = await sample({ seconds: 3, videoCallbacks: i => i === 2 ? [
  [1910, 1], [1927, 2], [1960, 3], [1993, 5],
] : i === 3 ? [[2010, 6], [2027, 7]] : [] });
assert.deepEqual(cadence.map(([, { videoStats: s }]) => [s.displayGapMs, s.displayGaps]), [[33, 1], [17, 0]],
  "report brief display gaps while ignoring callbacks skipped for already presented frames");
assert.equal(cadence[0][1].videoStats.packetsDiscarded, undefined, "older hosts receive the legacy sample");
const [[, { videoStats: extended }]] = await sample({ seconds: 2, extended: true });
assert.deepEqual([extended.packetsDiscarded, extended.packetAgeMs, extended.jitterMs, extended.nacks,
  extended.plis, extended.keyframesDecoded, extended.bufferFrames], [3, 17, 3, 4, 2, 1, 60]);

const slowVideo = i => i <= 2 ? 10 : 97.5;
assert.deepEqual(await sample({ buffer: slowVideo, seconds: 45 }), []);
assert.deepEqual(await sample({ ceiling: 500, size: [2360, 1640],
  buffer: slowVideo, delivered: 80, seconds: 45 }), []);
const stuck = await sample({ buffer: slowVideo, decoded: i => i <= 2 ? 60 : 0, seconds: 45 });
assert.deepEqual(stuck.filter(([, update]) => update.refresh).map(([time]) => time), [4000, 12000, 28000]);
assert.deepEqual(stuck.map(([, update]) => Boolean(update.restart)), [false, true, true]);
const recurring = await sample({ decoded: i => (i >= 3 && i <= 7) || i >= 14 ? 0 : 60, seconds: 18 });
assert.deepEqual(recurring.filter(([, update]) => update.refresh).map(([time]) => time), [4000, 15000]);
const congested = { fps: 75, ceiling: 200, size: [2360, 1640],
  rtt: i => i < 3 ? 10 : 100, delivered: i => i < 3 ? 190 : 5,
  received: i => i < 3 ? 75 : 14, lost: i => i < 3 ? 0 : 160,
  buffer: i => i < 3 ? 15 : 90, seconds: 45 };
assert.deepEqual(await sample(congested), []);
assert.deepEqual(await sample({ ...congested, presented: () => 4 }), []);
const duringStall = await sample({ ...congested, decoded: i => i < 3 ? 75 : 0 });
assert.ok(duringStall.length > 0);
assert.ok(duringStall.every(([, q]) => q.refresh && q.mbps === 200 && q.fps === 75 && q.width === 0 && q.height === 0));
console.log("PASS video interruption recovery, mouse backpressure, configured bitrate under loss and keyframe-to-restart recovery");
