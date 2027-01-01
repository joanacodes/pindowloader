// Drives "Save to Photos" like an iPhone, with a stand-in for Safari's share sheet:
// the first tap is cancelled, the second is refused as too big, the rest save.
// Usage: node scripts/e2e-photos.cjs <baseUrl> <passcode> <boardLink> <outDir>
const { chromium, devices } = require("playwright");
const { join } = require("node:path");

const [, , base, passcode, link, out] = process.argv;

(async () => {
  const proxy = process.env.HTTPS_PROXY
    ? { server: process.env.HTTPS_PROXY, bypass: "localhost,127.0.0.1" }
    : undefined;
  const browser = await chromium.launch({ proxy });
  const context = await browser.newContext({ ...devices["iPhone 13"] });
  await context.addInitScript(() => {
    window.__shared = [];
    window.__shareCalls = 0;
    navigator.canShare = (data) => Array.isArray(data?.files) && data.files.length > 0;
    navigator.share = async (data) => {
      window.__shareCalls++;
      if (window.__shareCalls === 1) throw new DOMException("Share canceled", "AbortError");
      if (window.__shareCalls === 2) throw new TypeError("Too many files");
      window.__shared.push(data.files.map((f) => ({ name: f.name, size: f.size, type: f.type })));
    };
  });
  const page = await context.newPage();
  const problems = [];
  page.on("pageerror", (e) => problems.push(`page error: ${e.message}`));
  page.on("console", (m) => m.type() === "error" && problems.push(`console: ${m.text()}`));

  await page.goto(`${base}/#key=${encodeURIComponent(passcode)}`);
  await page.locator("#app").waitFor();
  await page.fill("#link", link);
  await page.click("#open");
  await page.locator("#photos").waitFor({ state: "visible", timeout: 90000 });
  console.log("buttons:", await page.textContent("#photos"), "|", await page.textContent("#download"));
  await page.waitForTimeout(1200);
  await page.screenshot({ path: join(out, "p1-buttons.png") });

  const started = Date.now();
  await page.click("#photos");
  let taps = 0;
  const log = [];
  for (;;) {
    await page.waitForFunction(
      () => !document.querySelector("#share").hidden || !document.querySelector("#dock-note").hidden,
      null,
      { timeout: 180000 },
    );
    if (await page.locator("#dock-note").isVisible()) break;
    const label = await page.textContent("#share-button");
    if (taps === 0) {
      await page.waitForTimeout(800);
      await page.screenshot({ path: join(out, "p2-group.png") });
    }
    await page.click("#share-button");
    taps++;
    await page.waitForTimeout(200);
    log.push(`${label} -> ${(await page.locator("#share").isVisible()) ? await page.textContent("#share-note") : "saved"}`);
    if (taps > 80) throw new Error("too many taps");
  }
  console.log(`finished in ${((Date.now() - started) / 1000).toFixed(1)}s after ${taps} taps`);
  console.log(log.slice(0, 5).join("\n"));
  console.log("note:", await page.textContent("#dock-note"));
  await page.screenshot({ path: join(out, "p3-done.png") });

  const shared = await page.evaluate(() => window.__shared);
  const files = shared.flat();
  const names = files.map((f) => f.name);
  const key = (n) => n.match(/Pin (\d+)(?: - (\d+))?/).slice(1).map((x) => Number(x || 0));
  const ordered = names.every((n, i) => i === 0 || key(n)[0] > key(names[i - 1])[0] ||
    (key(n)[0] === key(names[i - 1])[0] && key(n)[1] > key(names[i - 1])[1]));
  const types = files.reduce((a, f) => ((a[f.type] = (a[f.type] || 0) + 1), a), {});
  console.log(`share calls: ${await page.evaluate(() => window.__shareCalls)} | groups saved: ${shared.length} (${shared.map((g) => g.length).join(", ")})`);
  console.log(`files shared: ${names.length} | unique: ${new Set(names).size} | in board order: ${ordered} | empty files: ${files.filter((f) => !f.size).length}`);
  console.log("types:", JSON.stringify(types), "| first:", names.slice(0, 2), "| last:", names.slice(-1));

  // Stop partway: the dock says so and offers the buttons again.
  await page.click("#photos");
  await page.locator("#progress").waitFor({ state: "visible" });
  await page.click("#stop");
  await page.locator("#dock-note").waitFor({ state: "visible", timeout: 10000 });
  console.log("after Stop:", await page.textContent("#dock-note"), "| buttons back:", await page.locator("#photos").isVisible());

  console.log(problems.length ? `PROBLEMS:\n${problems.join("\n")}` : "no page errors");
  await browser.close();
})().catch((err) => {
  console.error("E2E FAILED:", err);
  process.exit(1);
});
