// Local server for trying the app: serves public/ and the API routes.
// Usage: PASSCODE=something NODE_USE_ENV_PROXY=1 node dev-server.js [port]
// PD_FAKE_BLOB=1 keeps the Library in memory instead of Vercel Blob.
import http from "node:http";
import { readFile } from "node:fs/promises";
import { extname, join, normalize } from "node:path";
import { fileURLToPath } from "node:url";
import { handleApi, handleFile, handleImage } from "./lib/handlers.js";
import { handleLibrary } from "./lib/library.js";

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

let blob = null;
if (process.env.PD_FAKE_BLOB === "1") {
  const { createFakeBlob } = await import("./lib/fake-blob.js");
  blob = createFakeBlob();
  console.log("Library: in memory");
} else {
  try {
    blob = await import("@vercel/blob");
  } catch {
    console.log("Library: off (install @vercel/blob or set PD_FAKE_BLOB=1)");
  }
}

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

const routes = {
  "/api/pinterest": (request) => handleApi(request, env),
  "/api/image": (request) => handleImage(request, env),
  "/api/library": (request) => handleLibrary(request, env, { blob }),
  "/api/file": (request) => handleFile(request, env, blob),
};

http
  .createServer(async (req, res) => {
    try {
      const path = new URL(req.url, "http://localhost").pathname;
      if (routes[path]) return await send(res, await routes[path](await toWebRequest(req)));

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
