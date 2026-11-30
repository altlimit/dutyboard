#!/usr/bin/env node
// Real desktop Vue component, with the native bridge stubbed. No native updater/network actions.
import assert from "node:assert/strict";
import { createServer } from "../cli/desktop/frontend/node_modules/vite/dist/node/index.js";
import vue from "../cli/desktop/frontend/node_modules/@vitejs/plugin-vue/dist/index.mjs";
const { chromium } = await import(process.env.DUTYBOARD_PLAYWRIGHT_MODULE || "playwright");
const root = new URL("../cli/desktop/frontend", import.meta.url).pathname;
const stubs = {
  bridge: `export const Setup = { Deployment: async () => window.fixture.deployment, Open: async url => {window.opened = url} };
    export const Machine = { Logs: async () => [], Autostart: async () => false };
    export const Updates = { Status: async () => window.fixture.update };`,
  host: `export const State = Object.fromEntries(['Working','Starting','Stopping','Paused','External','Failed','Unpaired'].map(k => [k,k])); export const Snapshot = {};`,
  runtime: `export const Events = { On: () => () => {} };`,
  entry: `import { createApp, h } from 'vue'; import MachineView from '/src/MachineView.vue'; import '/@fs/${new URL("../app/src/styles.css", import.meta.url).pathname}'; createApp({render: () => h(MachineView, {status: {state:'Working',version:window.fixture.binary,machine:'Test machine',projects:'/tmp/projects',home:'/tmp/test',console:'https://console.example'}})}).mount('#app');`,
};
const server = await createServer({ root, configFile: false, plugins: [{
  name: "native-test-bridge", enforce: "pre",
  resolveId(id) {
    if (id === "@wailsio/runtime") return "\0runtime";
    if (id.includes("bindings/github.com/altlimit/dutyboard/cli/desktop")) return id.endsWith("/host") ? "\0host" : "\0bridge";
    if (id === "/test-entry.js") return "\0entry";
  },
  load(id) { if (id.startsWith("\0")) return stubs[id.slice(1)]; },
  configureServer(s) { s.middlewares.use((req, res, next) => { if (req.url !== "/") return next(); res.setHeader("content-type", "text/html"); res.end('<div id="app"></div><script type="module" src="/test-entry.js"></script>'); }); },
}, vue()], server: { host: "127.0.0.1", port: 5174, strictPort: true, fs: { allow: [new URL("..", import.meta.url).pathname] } } });
await server.listen();
const browser = await chromium.launch({ headless: true });
try {
  for (const binary of ["2.1.0", "2.900.0"]) {
    for (const behind of [false, true]) {
      const page = await browser.newPage({ viewport: { width: 1000, height: 800 } });
      const errors = [];
      page.on("pageerror", e => errors.push(e.message));
      await page.addInitScript(fixture => { window.fixture = fixture; }, { binary, deployment: { reachable: true, version: "2.40.0", ours: "2.41.0", behind, appIsOlder: true, upgradeLink: "https://console.example/upgrade" }, update: { enabled: true, state: "ready", version: "2.901.0" } });
      await page.goto("http://127.0.0.1:5174/");
      await page.locator("#update-ready").waitFor();
      assert.equal(await page.locator("#app-older").count(), 0);
      assert.equal(await page.locator("#board-version").innerText(), "2.40.0");
      assert.equal(await page.locator("#upgrade").count(), behind ? 1 : 0);
      if (behind) {
        await page.locator("#upgrade-now").focus();
        await page.locator("#upgrade-now").press("Enter");
        assert.equal(await page.evaluate(() => window.opened), "https://console.example/upgrade");
      }
      assert.match(await page.locator("#update-ready").innerText(), /2\.901\.0/);
      assert.deepEqual(errors, []);
      await page.close();
    }
  }
  console.log("Desktop versions: independent values in both directions, hosted upgrade link, no app-is-older advice, separate self-update notice passed.");
} finally { await browser.close(); await server.close(); }
