// Drives the Library like a phone: open with the personal link, save a board
// to the cloud, open it from the Library, get a zip out, then delete it
// (pass --keep as the last argument to leave the board saved).
// Usage: node scripts/e2e-library.cjs <baseUrl> <key> <boardLink> <outDir> [--keep]
const { chromium, devices } = require("playwright");
const { join } = require("node:path");

const [, , base, key, link, out, flag] = process.argv;
const keep = flag === "--keep";
const seconds = (t) => `${((Date.now() - t) / 1000).toFixed(1)}s`;

(async () => {
  const proxy = process.env.HTTPS_PROXY
    ? { server: process.env.HTTPS_PROXY, bypass: "localhost,127.0.0.1" }
    : undefined;
  const browser = await chromium.launch({ proxy });
  const context = await browser.newContext({ ...devices["iPhone 13"], acceptDownloads: true });
  const page = await context.newPage();
  const problems = [];
  page.on("pageerror", (e) => problems.push(`page error: ${e.message}`));
  page.on("console", (m) => m.type() === "error" && problems.push(`console: ${m.text()}`));
  page.on("dialog", (d) => d.accept());

  // The personal link remembers the device; no password screen.
  await page.goto(`${base}/#key=${encodeURIComponent(key)}`);
  await page.locator("#app").waitFor();
  console.log("opened with the personal link; address bar now:", page.url());

  await page.click("#tab-library");
  await page.waitForFunction(() => !/Loading/.test(document.querySelector("#library-summary").textContent));
  console.log("library at start:", await page.textContent("#library-summary"));

  // Open a board and save it to the Library.
  await page.click("#tab-new");
  await page.fill("#link", link);
  await page.click("#open");
  await page.locator("#keep").waitFor({ state: "visible", timeout: 90000 });
  console.log("board:", await page.textContent("#board-title"), "| button:", await page.textContent("#keep"));
  await page.waitForTimeout(1200);
  await page.screenshot({ path: join(out, "l1-board.png") });

  let t = Date.now();
  await page.click("#keep");
  await page.waitForTimeout(2500);
  await page.screenshot({ path: join(out, "l2-saving.png") });
  await page.locator("#dock-note").waitFor({ state: "visible", timeout: 600000 });
  console.log(`saved in ${seconds(t)}:`, await page.textContent("#dock-note"));
  await page.screenshot({ path: join(out, "l3-saved.png") });

  // Open it from the Library: pictures come from the cloud.
  await page.click("#open-saved");
  await page.locator("#back").waitFor({ state: "visible", timeout: 30000 });
  console.log("in the Library:", await page.textContent("#board-title"), "|", await page.textContent("#board-summary"));
  console.log("frames:", await page.locator(".frame").count(), "| actions:",
    await page.textContent("#download"), "/", await page.textContent("#remove"));
  await page.waitForFunction(() => {
    const imgs = [...document.querySelectorAll(".frame img")].slice(0, 9);
    return imgs.length && imgs.every((img) => img.complete);
  }, null, { timeout: 30000 });
  const thumbs = await page.evaluate(() => [...document.querySelectorAll(".frame img")].slice(0, 9)
    .map((img) => ({ ok: img.naturalWidth > 0, src: img.getAttribute("src").slice(0, 60) })));
  console.log("first 9 previews loaded:", thumbs.every((x) => x.ok), "| e.g.", thumbs[0].src);
  const full = await page.evaluate(async () => {
    const href = document.querySelector(".frame").getAttribute("href");
    const res = await fetch(href);
    return { href: href.slice(0, 60), status: res.status, type: res.headers.get("content-type"), bytes: (await res.arrayBuffer()).byteLength };
  });
  console.log("full-size from the cloud:", JSON.stringify(full));
  await page.screenshot({ path: join(out, "l4-saved-board.png") });

  await page.click("#back");
  await page.locator(".saved").first().waitFor({ timeout: 30000 });
  console.log("shelf:", await page.textContent("#library-summary"), "| first:", await page.textContent(".saved"));
  await page.waitForTimeout(800);
  await page.screenshot({ path: join(out, "l5-shelf.png") });

  // Take everything out as a zip, straight from the cloud.
  await page.click(".saved");
  await page.locator("#back").waitFor({ state: "visible" });
  t = Date.now();
  await page.click("#download");
  await page.locator("#saves .save .primary").waitFor({ timeout: 300000 });
  const [download] = await Promise.all([page.waitForEvent("download"), page.click("#saves .save .primary")]);
  const zipPath = join(out, download.suggestedFilename());
  await download.saveAs(zipPath);
  console.log(`zip from the Library in ${seconds(t)}:`, zipPath);

  await page.click("#saves .quiet"); // Done: back to the buttons
  if (!keep) {
    await page.click("#remove");
    await page.waitForFunction(() => /Deleted/.test(document.querySelector("#library-summary").textContent), null, { timeout: 60000 });
    console.log("after delete:", await page.textContent("#library-summary"), "| boards left:", await page.locator(".saved").count());
  } else {
    console.log("kept the board in the Library");
  }

  // Reload: still remembered, no password.
  await page.goto(base);
  await page.locator("#app").waitFor({ timeout: 10000 });
  console.log("remembered after reload:", await page.locator("#lock").isHidden());

  console.log(problems.length ? `PROBLEMS:\n${problems.join("\n")}` : "no page errors");
  await browser.close();
})().catch((err) => {
  console.error("E2E FAILED:", err);
  process.exit(1);
});
