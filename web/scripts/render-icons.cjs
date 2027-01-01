// Renders public/icon.svg to the PNG sizes phones want. Run: node scripts/render-icons.cjs
const { chromium } = require("playwright");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");

const pub = join(__dirname, "..", "public");
const svg = readFileSync(join(pub, "icon.svg"), "utf8");
const sizes = { "apple-touch-icon.png": 180, "icon-192.png": 192, "icon-512.png": 512 };

(async () => {
  const browser = await chromium.launch();
  for (const [name, size] of Object.entries(sizes)) {
    const page = await browser.newPage({ viewport: { width: size, height: size }, deviceScaleFactor: 1 });
    await page.setContent(
      `<style>html,body{margin:0}svg{display:block;width:${size}px;height:${size}px}</style>${svg}`,
    );
    await page.screenshot({ path: join(pub, name) });
    await page.close();
    console.log(name, size);
  }
  await browser.close();
})();
