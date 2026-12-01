import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import vm from "node:vm";
import ts from "../clients/web/node_modules/typescript/lib/typescript.js";

const source = await readFile(new URL("../clients/web/src/session.ts", import.meta.url), "utf8");
const { outputText } = ts.transpileModule(source.replace(/^import [^\n]+\n/, ""), {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
});
const options = { mbps: 36, fps: 60, preset: 1, adaptive: true };
let now = 0;
const Session = vm.runInNewContext(`${outputText.replace(/^export /gm, "")}\nSession`, {
  performance: { now: () => now }, document: { hidden: false },
  defaults: { mbps: 12 }, settings: () => ({}),
});

async function sample({ adaptive = true, initialRate = 12, ceiling = options.mbps, buffer, rtt, received, delivered = 11.2, seconds = 12 }) {
  const session = Object.create(Session.prototype);
  const updates = [];
  let bufferDelay = 0, bytes = 0, frames = 0, report;
  Object.assign(session, {
    options: { ...options, adaptive, mbps: ceiling }, target: initialRate, lastAdapt: 0,
    lastRefresh: -Infinity, lastCongestion: -Infinity, badIntervals: 0, queueSamples: 0,
    slowFrameSamples: 0,
    video: {}, stats() {},
    pc: { connectionState: "connected", getStats: async () => report },
    tuning: { readyState: "open", send: msg => updates.push([now, JSON.parse(msg)]) },
  });
  for (let i = 1; i <= seconds; i++) {
    now = i * 1000;
    const jitterBufferMs = buffer?.(i) ?? 26;
    const currentFrames = received?.(i) ?? 60;
    frames += currentFrames;
    bufferDelay += currentFrames * jitterBufferMs / 1000;
    bytes += 125000 * (typeof delivered === "function" ? delivered(i) : delivered);
    report = new Map([
      ["transport", { type: "transport", selectedCandidatePairId: "pair" }],
      ["pair", { currentRoundTripTime: (rtt?.(i) ?? 10) / 1000 }],
      ["video", { type: "inbound-rtp", kind: "video", ssrc: 1, timestamp: now,
        bytesReceived: bytes, framesDecoded: frames, framesReceived: frames,
        packetsReceived: i * 800, packetsLost: 0, jitter: .003,
        jitterBufferDelay: bufferDelay, jitterBufferEmittedCount: frames }],
    ]);
    await session.measure();
  }
  return updates;
}

const slowVideo = i => i <= 2 ? 10 : 50;
const queue = await sample({ buffer: slowVideo });
assert.equal(queue[0][0], 5000);
assert.equal(queue[0][1].mbps, 9);
assert.equal(queue[0][1].refresh, false);
const fixed = await sample({ buffer: slowVideo, adaptive: false });
assert.equal(fixed.length, 1);
assert.equal(fixed[0][1].mbps, 12);
assert.equal(fixed[0][1].refresh, true);
const linkQueue = await sample({ rtt: slowVideo });
assert.equal(linkQueue[0][1].mbps, 9);
assert.equal((await sample({ delivered: 3 })).length, 0);
const highRate = await sample({ initialRate: 35, ceiling: 500, delivered: 60, seconds: 24 });
assert.ok(highRate.at(-1)[1].mbps > 50, "a healthy receiver can ramp past the former iPad ceiling");
const gameLoad = await sample({ buffer: i => i >= 3 && i <= 8 ? 90 : 15,
  received: i => i >= 3 && i <= 8 ? 20 : 60, seconds: 30 });
assert.equal(gameLoad.find(([, update]) => update.fps === 45)?.[0], 5000);
assert.ok(gameLoad.some(([time, update]) => time >= 29000 && update.fps === 60));
const loadedAfterRamp = await sample({ initialRate: 35, ceiling: 500, delivered: 60,
  buffer: i => i >= 20 && i <= 24 ? 90 : 15, seconds: 42 });
const lastBeforeLoad = loadedAfterRamp.filter(([time]) => time < 20000).at(-1)?.[1].mbps;
assert.ok(lastBeforeLoad > 35);
assert.ok(loadedAfterRamp.some(([time, update]) => time >= 22000 && update.mbps < lastBeforeLoad));
assert.ok(!loadedAfterRamp.some(([time, update]) => time > 24000 && update.mbps >= lastBeforeLoad));
console.log("PASS growing 10→50 ms receive buffer/RTT at 60 FPS and no loss, in-session refresh, idle hold");
