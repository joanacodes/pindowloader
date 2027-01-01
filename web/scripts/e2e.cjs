// Drives the app like a phone: unlock, paste a board link, download the zip.
// Usage: node scripts/e2e.cjs <baseUrl> <passcode> <boardLink> <outDir>
const { chromium, devices } = require("playwright");
const { join } = require("node:path");

const [, , base, passcode, link, out] = process.argv;

(async () => {
  const proxy = process.env.HTTPS_PROXY
    ? { server: process.env.HTTPS_PROXY, bypass: "localhost,127.0.0.1" }
    : undefined;
  const browser = await chromium.launch({ proxy });
  const context = await browser.newContext({ ...devices["iPhone 13"], acceptDownloads: true });
  await context.grantPermissions(["clipboard-read", "clipboard-write"], { origin: base });
  const page = await context.newPage();
  const problems = [];
  page.on("pageerror", (e) => problems.push(`page error: ${e.message}`));
  page.on("console", (m) => m.type() === "error" && problems.push(`console: ${m.text()}`));

  // 1. A stranger sees the private page; a wrong code is refused, the right one unlocks.
  await page.goto(base);
  await page.locator("#lock").waitFor();
  console.log("private page:", await page.textContent("#lock-title"), "| password box visible:", await page.locator("#passcode").isVisible());
  await page.screenshot({ path: join(out, "0-private.png") });
  await page.click(".code-entry summary");
  await page.fill("#passcode", "wrong-code");
  await page.click("#lock button[type=submit]");
  await page.waitForFunction(() => document.querySelector("#lock-message").textContent.includes("doesn't match"));
  console.log("wrong code refused:", await page.textContent("#lock-message"));
  await page.fill("#passcode", passcode);
  await page.click("#lock button[type=submit]");
  await page.locator("#app").waitFor();
  console.log("unlocked");
  await page.screenshot({ path: join(out, "1-start.png") });

  // 2. Paste the link from the clipboard: the board opens by itself.
  await page.evaluate((text) => navigator.clipboard.writeText(text), link);
  const started = Date.now();
  await page.click("#paste");
  await page.waitForFunction(() => document.querySelector("#board-summary").textContent.length > 0, null, { timeout: 90000 });
  console.log(`board read in ${((Date.now() - started) / 1000).toFixed(1)}s:`, await page.textContent("#board-title"), "|", await page.textContent("#board-summary"));
  console.log("frames:", await page.locator(".frame").count(), "| button:", await page.textContent("#download"));
  await page.waitForTimeout(1500); // let thumbnails arrive for the screenshot
  await page.screenshot({ path: join(out, "2-board.png") });

  // 3. Download everything, then save the zip.
  const dlStart = Date.now();
  await page.click("#download");
  await page.waitForTimeout(1200);
  await page.screenshot({ path: join(out, "3-progress.png") });
  await page.locator("#saves .save .primary").first().waitFor({ timeout: 300000 });
  console.log(`zip ready in ${((Date.now() - dlStart) / 1000).toFixed(1)}s:`, await page.textContent("#saves .save .primary"));
  console.log("hint:", await page.textContent("#saves .save-hint"));
  await page.waitForTimeout(900); // let the ring finish drawing
  await page.screenshot({ path: join(out, "4-ready.png") });
  const [download] = await Promise.all([page.waitForEvent("download"), page.click("#saves .save .primary")]);
  const zipPath = join(out, download.suggestedFilename());
  await download.saveAs(zipPath);
  console.log("saved:", zipPath);

  // 4. Reload: the passcode is remembered.
  await page.reload();
  await page.locator("#app").waitFor({ timeout: 5000 });
  console.log("passcode remembered after reload");

  console.log(problems.length ? `PROBLEMS:\n${problems.join("\n")}` : "no page errors");
  await browser.close();
})().catch((err) => {
  console.error("E2E FAILED:", err);
  process.exit(1);
});
