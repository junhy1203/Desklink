import assert from "node:assert/strict";
import {fileURLToPath} from "node:url";
import {chromium} from "../clients/web/node_modules/playwright-core/index.mjs";
import {build} from "../clients/web/node_modules/vite/dist/node/index.js";

// Exercise the shared hook without WebRTC signaling or the machine's real clipboard.
const fixture = `
  import React from "react";
  import {createRoot} from "react-dom/client";
  import {useClipboardSync} from "/src/clipboard.ts";

  const session = {tool: async (action, _enabled, text) => {
    if (action === "clipboard-version") return String(state.hostRevision);
    if (action === "copy") return state.hostText;
    if (action === "paste") {
      setHost(text);
      state.sends++;
      return "";
    }
    throw Error(action);
  }};
  function Fixture() {
    const clip = useClipboardSync(session, true);
    return React.createElement(React.Fragment, null,
      React.createElement("button", {onClick: () => clip.toggle(true)}, "Enable"),
      React.createElement("button", {onClick: () => clip.transfer("device-to-host")}, "Send device"),
      React.createElement("button", {onClick: () => clip.transfer("from-host")}, "Get Windows"),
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
    await page.addInitScript(mode => {
      window.state = {hostRevision:0, hostText:"초기 Windows", deviceRevision:0, deviceText:"초기 기기", sends:0};
      window.setHost = text => { state.hostText = text; state.hostRevision++; };
      window.setDevice = text => { state.deviceText = text; return String(++state.deviceRevision); };
      const operation = (action, text) => {
        if (action === "read") return state.deviceText;
        if (action === "revision") return String(state.deviceRevision);
        if (action === "write") return setDevice(text);
        throw Error(action);
      };
      if (mode === "ios") {
        window.webkit = {messageHandlers:{desklinkClipboard:{postMessage: async ({action,text}) => operation(action,text)}}};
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
        Object.defineProperty(navigator,"clipboard",{configurable:true,value:undefined});
        window.enableBrowserClipboard = () => {
          Object.defineProperty(navigator,"clipboard",{configurable:true,value:{
            readText:async () => operation("read"),
            writeText:async value => { operation("write",value); },
          }});
          navigator.permissions.query = async () => ({state:"granted"});
        };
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
    if (mode === "browser") {
      await page.getByRole("button",{name:"Get Windows"}).click();
      await page.waitForFunction(() => document.querySelector("textarea").value === "초기 Windows");
      await page.evaluate(() => window.enableBrowserClipboard());
    }
    await page.getByRole("button",{name:"Send device"}).click();
    await page.waitForFunction(() => state.hostText === "초기 기기");
    await page.getByRole("button",{name:"Enable"}).click();
    await page.getByText("자동 동기화 중",{exact:true}).waitFor({timeout:7000});
    await page.evaluate(() => setHost("Windows에서 복사 🧪\n다음 줄"));
    await page.waitForFunction(() => state.deviceText === "Windows에서 복사 🧪\n다음 줄");
    await page.evaluate(() => setDevice("기기에서 복사 🧪\n다음 줄"));
    await page.waitForFunction(() => state.hostText === "기기에서 복사 🧪\n다음 줄");
    await page.evaluate(() => { setDevice(""); setHost("동시에 변경된 Windows 클립보드"); });
    await page.waitForFunction(() => state.deviceText === "동시에 변경된 Windows 클립보드");
    assert.equal(await page.evaluate(() => state.sends), 2);
    console.log(`PASS ${mode}: manual device send, two-way text sync and simultaneous changes`);
    await page.close();
  }
} finally {
  await browser.close();
}
