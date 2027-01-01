// Local server for trying the app: serves public/ and the two API routes.
// Usage: PASSCODE=something NODE_USE_ENV_PROXY=1 node dev-server.js [port]
import http from "node:http";
import { readFile } from "node:fs/promises";
import { extname, join, normalize } from "node:path";
import { fileURLToPath } from "node:url";
import { handleApi, handleImage } from "./lib/handlers.js";

const PUBLIC = fileURLToPath(new URL("./public/", import.meta.url));
const PORT = Number(process.argv[2] || process.env.PORT || 8787);
const env = { PASSCODE: process.env.PASSCODE || "" };
const TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".webmanifest": "application/manifest+json",
  ".woff2": "font/woff2",
  ".txt": "text/plain; charset=utf-8",
};

async function toWebRequest(req) {
  const url = `http://${req.headers.host}${req.url}`;
  const init = { method: req.method, headers: req.headers };
  if (req.method !== "GET" && req.method !== "HEAD") {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    init.body = Buffer.concat(chunks);
  }
  return new Request(url, init);
}

async function send(res, response) {
  res.writeHead(response.status, Object.fromEntries(response.headers));
  if (response.body) {
    for await (const chunk of response.body) res.write(chunk);
  }
  res.end();
}

http
  .createServer(async (req, res) => {
    try {
      const path = new URL(req.url, "http://localhost").pathname;
      if (path === "/api/pinterest") return await send(res, await handleApi(await toWebRequest(req), env));
      if (path === "/api/image") return await send(res, await handleImage(await toWebRequest(req), env));

      const file = normalize(join(PUBLIC, path === "/" ? "index.html" : path));
      if (!file.startsWith(PUBLIC)) throw Object.assign(new Error("outside"), { code: "ENOENT" });
      const data = await readFile(file);
      res.writeHead(200, { "content-type": TYPES[extname(file)] || "application/octet-stream" });
      res.end(data);
    } catch (err) {
      res.writeHead(err.code === "ENOENT" ? 404 : 500, { "content-type": "text/plain" });
      res.end(err.code === "ENOENT" ? "Not found" : "Server error");
      if (err.code !== "ENOENT") console.error(err);
    }
  })
  .listen(PORT, () => console.log(`http://localhost:${PORT}`));
