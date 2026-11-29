// Screenshot the running site (make serve) over the Chrome DevTools Protocol, for checking UI changes.
// Needs Playwright's chrome-headless-shell in ~/.cache/ms-playwright and its missing system libraries
// (libnspr4, libnss3, libasound2) unpacked to ~/.local/chromelibs (apt-get download + dpkg -x; no root).
// usage: node tools/shot.js out.png [--dark] [--w 1440 --h 900] [--js "code to run first"] [--wait ms]
const { spawn } = require("child_process");
const fs = require("fs");
const args = process.argv.slice(2);
const out = args[0];
const opt = (k, d) => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : d; };
const dark = args.includes("--dark");
const W = Number(opt("--w", 1440)), H = Number(opt("--h", 900));
const js = opt("--js", "");
const wait = Number(opt("--wait", 6000));
const url = opt("--url", "http://localhost:8000/");
const BIN = process.env.HOME + "/.cache/ms-playwright/chromium_headless_shell-1255/chrome-headless-shell-linux64/chrome-headless-shell";
const port = 9300 + Math.floor(Math.random() * 500);
const chrome = spawn(BIN, [`--remote-debugging-port=${port}`, "--no-sandbox", "--use-angle=swiftshader", "--enable-unsafe-swiftshader",
  "--ignore-gpu-blocklist", `--window-size=${W},${H}`, "--user-data-dir=/tmp/shot-profile-" + port, "about:blank"], { stdio: "ignore", env: { ...process.env, LD_LIBRARY_PATH: process.env.HOME + "/.local/chromelibs/root/usr/lib/x86_64-linux-gnu" } });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
(async () => {
  let targets;
  for (let i = 0; i < 50; i++) {
    try { targets = await (await fetch(`http://127.0.0.1:${port}/json`)).json(); if (targets.length) break; } catch {}
    await sleep(200);
  }
  const page = targets.find((t) => t.type === "page");
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((r) => (ws.onopen = r));
  let id = 0; const pending = {}; const logs = [];
  ws.onmessage = (m) => {
    const d = JSON.parse(m.data);
    if (d.id && pending[d.id]) { pending[d.id](d); delete pending[d.id]; }
    if (d.method === "Runtime.exceptionThrown") logs.push("EXCEPTION " + JSON.stringify(d.params.exceptionDetails.exception?.description || d.params.exceptionDetails.text));
    if (d.method === "Runtime.consoleAPICalled" && ["error", "warning"].includes(d.params.type)) logs.push(d.params.type + " " + d.params.args.map((a) => a.value ?? a.description).join(" "));
  };
  const send = (method, params = {}) => new Promise((r) => { const i = ++id; pending[i] = r; ws.send(JSON.stringify({ id: i, method, params })); });
  await send("Runtime.enable");
  await send("Emulation.setDeviceMetricsOverride", { width: W, height: H, deviceScaleFactor: 1, mobile: W < 600 });
  if (dark) await send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: "dark" }] });
  await send("Page.navigate", { url });
  await sleep(wait);
  if (js) {
    const r = await send("Runtime.evaluate", { expression: `(async () => { ${js} })()`, awaitPromise: true, returnByValue: true });
    if (r.result?.exceptionDetails) logs.push("JS ERR " + JSON.stringify(r.result.exceptionDetails.exception?.description));
    else if (r.result?.result?.value !== undefined) logs.push("JS => " + JSON.stringify(r.result.result.value));
    await sleep(1500);
  }
  const shot = await send("Page.captureScreenshot", { format: "png" });
  fs.writeFileSync(out, Buffer.from(shot.result.data, "base64"));
  console.log(logs.join("\n") || "no console errors");
  ws.close(); chrome.kill();
  process.exit(0);
})().catch((e) => { console.error(e); chrome.kill(); process.exit(1); });
