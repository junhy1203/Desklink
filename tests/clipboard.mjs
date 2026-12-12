import assert from "node:assert/strict";
import {fileURLToPath} from "node:url";
import {chromium} from "../clients/web/node_modules/playwright-core/index.mjs";
import {build} from "../clients/web/node_modules/vite/dist/node/index.js";

// Exercise the shared hook without WebRTC signaling or the machine's real clipboard.
const fixture = `
  import React, {useState} from "react";
  import {createRoot} from "react-dom/client";
  import {useClipboardSync} from "/src/clipboard.ts";

  const makeSession = () => ({tool: async (action, _enabled, text) => {
    state.calls++;
    if (action === "clipboard-version") return String(state.hostRevision);
    if (action === "copy") return state.hostText;
    if (action === "paste") {
      setHost(text);
      state.sends++;
      return "";
    }
    throw Error(action);
  }});
  function Fixture() {
    const [session, setSession] = useState(null);
    const [allowed, setAllowed] = useState(true);
    const available = Boolean(session) && allowed;
    const clip = useClipboardSync(session, available);
    return React.createElement(React.Fragment, null,
      React.createElement("button", {onClick: () => setSession(makeSession())}, "Connect"),
      React.createElement("button", {onClick: () => setSession(null)}, "Disconnect"),
      React.createElement("button", {onClick: () => setAllowed(!allowed)}, allowed ? "Block clipboard" : "Allow clipboard"),
      React.createElement("label", null,
        React.createElement("input", {type:"checkbox", checked:clip.enabled, disabled:!available && !clip.enabled,
          onChange:event => clip.toggle(event.target.checked)}), "Sync clipboard"),
      React.createElement("button", {disabled:!available || clip.working, onClick: () => clip.transfer("device-to-host")}, "Send device"),
      React.createElement("button", {disabled:!available || clip.working, onClick: () => clip.transfer("from-host")}, "Get Windows"),
      React.createElement("output", null, clip.status),
      React.createElement("textarea", {readOnly:true, value:clip.text}));
  }
  createRoot(document.getElementById("root")).render(React.createElement(Fixture));
`;
const {output} = await build({
  root: fileURLToPath(new URL("../clients/web/", import.meta.url)),
  configFile: false,
  logLevel: "error",
  plugins: [{
    name:"clipboard-fixture",
    resolveId: id => id === "clipboard-fixture" ? "\0clipboard-fixture" : null,
    load: id => id === "\0clipboard-fixture" ? fixture : null,
  }],
  build:{write:false, rollupOptions:{input:"clipboard-fixture"}},
});
const browser = await chromium.launch({executablePath:process.env.DESK_BROWSER || "C:/Program Files/Google/Chrome/Application/chrome.exe"});
try {
  for (const mode of ["browser", "ios", "android"]) {
    const page = await browser.newPage();
    await page.clock.install();
    await page.addInitScript(mode => {
      window.state = {hostRevision:0, hostText:"초기 Windows", deviceRevision:0, deviceText:"초기 기기", sends:0, calls:0, approved:false};
      window.setHost = text => { state.hostText = text; state.hostRevision++; };
      window.setDevice = text => { state.deviceText = text; return String(++state.deviceRevision); };
      const operation = (action, text) => {
        if (action === "read") return state.deviceText;
        if (action === "revision") return String(state.deviceRevision);
        if (action === "write") return setDevice(text);
        throw Error(action);
      };
      if (mode === "ios") {
        window.webkit = {messageHandlers:{desklinkClipboard:{postMessage: async ({action,text}) => {
          if (!state.approved) throw Error("Approve iOS clipboard access");
          return operation(action,text);
        }}}};
      } else if (mode === "android") {
        Object.defineProperty(navigator,"userAgent",{value:`${navigator.userAgent} DesklinkClipboard/1`});
        window.connectFixture = nonce => {
          const {port1, port2} = new MessageChannel();
          port1.onmessage = ({data}) => {
            const {id,action,text} = JSON.parse(data);
            port1.postMessage(JSON.stringify({id,ok:true,value:operation(action,text)}));
          };
          window.dispatchEvent(new MessageEvent("message",{data:`desklink:clipboard:${nonce}`,ports:[port2]}));
        };
      } else {
        window.setBrowserClipboard = available => {
          Object.defineProperty(navigator,"clipboard",{configurable:true,value:available ? {
            readText:async () => operation("read"),
            writeText:async value => { operation("write",value); },
          } : undefined});
        };
        window.setBrowserClipboard(true);
        navigator.permissions.query = async () => { throw new TypeError("Clipboard permission descriptors are unsupported"); };
      }
    }, mode);
    if (mode === "android") {
      const cdp = await page.context().newCDPSession(page);
      await cdp.send("Page.enable");
      cdp.on("Page.frameRequestedNavigation", ({url}) => {
        if (url.startsWith("desklink-app://clipboard?"))
          void page.evaluate(nonce => window.connectFixture(nonce), new URL(url).searchParams.get("nonce"));
      });
    }
    await page.route("https://clipboard.test/", route => route.fulfill({contentType:"text/html",body:'<div id="root"></div><script type="module" src="/test.js"></script>'}));
    await page.route("https://clipboard.test/test.js", route => route.fulfill({contentType:"text/javascript",body:output[0].code}));
    await page.goto("https://clipboard.test/");
    const button = name => page.getByRole("button", {name, exact:true});
    const sync = page.getByRole("checkbox", {name:"Sync clipboard"});
    const waitForSync = text => page.waitForFunction(expected => state.deviceText === expected, text, {timeout:7000});

    await button("Connect").click();
    assert.equal(await sync.isChecked(), true);
    if (mode === "ios") {
      await page.getByText("Approve iOS clipboard access", {exact:true}).waitFor();
      assert.equal(await page.evaluate(() => state.deviceText), "초기 기기");
      await page.evaluate(() => { state.approved = true; });
      await page.clock.runFor(3100);
    }
    await waitForSync("초기 Windows");
    assert.deepEqual(await page.evaluate(() => [state.deviceText, state.sends]), ["초기 Windows", 0]);

    await page.evaluate(() => setHost("Windows에서 복사 🧪\n다음 줄"));
    await page.waitForFunction(() => state.deviceText === "Windows에서 복사 🧪\n다음 줄");
    await page.evaluate(() => setDevice("기기에서 복사 🧪\n다음 줄"));
    await page.waitForFunction(() => state.hostText === "기기에서 복사 🧪\n다음 줄");
    await page.evaluate(() => { setDevice(""); setHost("동시에 변경된 Windows 클립보드"); });
    await page.waitForFunction(() => state.deviceText === "동시에 변경된 Windows 클립보드");
    assert.equal(await page.evaluate(() => state.sends), 1);

    await sync.uncheck();
    if (mode === "browser") {
      const calls = await page.evaluate(() => state.calls);
      await page.evaluate(() => setHost("호스트 동기화 중지 후 복사"));
      await page.clock.runFor(2500);
      assert.deepEqual(await page.evaluate(() => [state.calls, state.deviceText]), [calls, "동시에 변경된 Windows 클립보드"]);
      await button("Disconnect").click();
      await button("Connect").click();
      assert.equal(await sync.isChecked(), true);
      await waitForSync("호스트 동기화 중지 후 복사");
      assert.equal(await page.evaluate(() => state.deviceText), "호스트 동기화 중지 후 복사");
      await button("Block clipboard").click();
      await page.getByText("클립보드 동기화 일시 중지", {exact:true}).waitFor();
      const blockedCalls = await page.evaluate(() => state.calls);
      await page.evaluate(() => setHost("차단 중 Windows에서 복사"));
      await page.clock.runFor(2500);
      assert.deepEqual(await page.evaluate(() => [state.calls, state.deviceText]), [blockedCalls, "호스트 동기화 중지 후 복사"]);
      await button("Allow clipboard").click();
      await waitForSync("차단 중 Windows에서 복사");
      assert.equal(await page.evaluate(() => state.deviceText), "차단 중 Windows에서 복사");
      await sync.uncheck();

      await page.evaluate(() => window.setBrowserClipboard(false));
      await button("Get Windows").click();
      await page.waitForFunction(() => document.querySelector("textarea").value === "차단 중 Windows에서 복사");
      await page.evaluate(() => window.setBrowserClipboard(true));
    }

    await page.evaluate(() => setDevice("수동으로 보낼 기기 클립보드"));
    await button("Send device").click();
    await page.waitForFunction(() => state.hostText === "수동으로 보낼 기기 클립보드");
    assert.equal(await page.evaluate(() => state.sends), 2);
    console.log(`PASS ${mode}: automatic start, initial host text, two-way sync and manual transfer`);
    await page.close();
  }
} finally {
  await browser.close();
}
