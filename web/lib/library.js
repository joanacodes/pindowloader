// The Library: boards saved to private cloud storage (Vercel Blob).
// Layout: library/<board>/board.json, library/<board>/<file>, library/<board>/thumbs/<file>.
// `blob` is @vercel/blob (or the in-memory stand-in from fake-blob.js).
import { USER_AGENT } from "./pinterest.js";
import { fetchMedia, isMediaUrl, thumbnailFor, extensionFor } from "./media.js";
import { checkAccess, json, readJson, isLibraryPath } from "./handlers.js";

const ROOT = "library/";
const MAX_ITEMS = 16; // files per "save" request
const SAVE_CONCURRENCY = 4;
const MAX_FILES = 10000;

const validKey = (key) => typeof key === "string" && /^[a-z0-9._-]{1,120}$/.test(key);
const validFile = (name) => typeof name === "string" && /^[\w.-]{1,80}$/.test(name);

class BadRequest extends Error {}

function requireKey(key) {
  if (!validKey(key)) throw new BadRequest("Missing or invalid board.");
  return key;
}

async function listAll(blob, prefix) {
  const blobs = [];
  let cursor;
  do {
    const page = await blob.list({ prefix, cursor, limit: 1000 });
    blobs.push(...page.blobs);
    cursor = page.hasMore ? page.cursor : undefined;
  } while (cursor);
  return blobs;
}

async function deleteBoard(blob, key) {
  const blobs = await listAll(blob, `${ROOT}${key}/`);
  for (let i = 0; i < blobs.length; i += 100) {
    await blob.del(blobs.slice(i, i + 100).map((b) => b.url));
  }
  return blobs.length;
}

async function readManifest(blob, key) {
  const result = await blob.get(`${ROOT}${key}/board.json`, { access: "private" });
  if (!result || result.statusCode !== 200 || !result.stream) return null;
  return JSON.parse(await new Response(result.stream).text());
}

const summarize = (m) => ({
  key: m.key,
  title: m.title,
  owner: m.owner,
  source: m.source,
  count: m.count,
  bytes: m.bytes,
  savedAt: m.savedAt,
  cover: m.cover,
});

async function listBoards(blob) {
  const { folders = [] } = await blob.list({ prefix: ROOT, mode: "folded", limit: 1000 });
  const boards = [];
  await Promise.all(
    folders.map(async (folder) => {
      const key = folder.slice(ROOT.length).replace(/\/$/, "");
      if (!validKey(key)) return;
      try {
        const manifest = await readManifest(blob, key);
        if (manifest) boards.push(summarize(manifest)); // boards without board.json were interrupted
      } catch (err) {
        console.error(`library: unreadable board ${key}`, err);
      }
    }),
  );
  return boards.sort((a, b) => String(b.savedAt).localeCompare(String(a.savedAt)));
}

const asBuffer = (arrayBuffer) =>
  typeof Buffer !== "undefined" ? Buffer.from(arrayBuffer) : new Uint8Array(arrayBuffer);

async function saveOne(blob, key, item, fetchImpl) {
  const found = await fetchMedia(item.url, fetchImpl);
  if (!found) throw new Error("Pinterest wouldn't give out this file");
  const data = asBuffer(await found.response.arrayBuffer());
  const contentType = (found.response.headers.get("content-type") || "application/octet-stream").split(";")[0].trim();
  const path = `${ROOT}${key}/${item.file}.${extensionFor(contentType, found.source)}`;
  await blob.put(path, data, { access: "private", contentType, allowOverwrite: true });

  // A small preview keeps the Library quick to browse; the original stands in if there isn't one.
  let thumb = null;
  const preview = thumbnailFor(item.url);
  if (preview) {
    try {
      const res = await fetchImpl(preview, { headers: { "User-Agent": USER_AGENT } });
      if (res.ok) {
        thumb = `${ROOT}${key}/thumbs/${item.file}.jpg`;
        await blob.put(thumb, asBuffer(await res.arrayBuffer()), {
          access: "private",
          contentType: "image/jpeg",
          allowOverwrite: true,
        });
      }
    } catch {
      thumb = null;
    }
  }
  return { file: item.file, path, thumb, type: contentType, size: data.length };
}

async function saveItems(blob, key, items, fetchImpl) {
  const saved = [];
  const failed = [];
  let next = 0;
  async function worker() {
    while (next < items.length) {
      const item = items[next++];
      try {
        saved.push(await saveOne(blob, key, item, fetchImpl));
      } catch (err) {
        failed.push({ file: item.file, error: err.message || "couldn't be saved" });
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(SAVE_CONCURRENCY, items.length) }, worker));
  return { saved, failed };
}

function buildManifest(body, key) {
  const prefix = `${ROOT}${key}/`;
  const inBoard = (path) => isLibraryPath(path) && path.startsWith(prefix);
  const text = (value, max) => String(value ?? "").slice(0, max);
  if (!Array.isArray(body.pins)) throw new BadRequest("Missing pins.");

  let count = 0;
  let bytes = 0;
  const pins = body.pins.map((pin) => {
    if (!Array.isArray(pin?.files)) throw new BadRequest("Each pin needs its files.");
    const files = pin.files.map((f) => {
      if (!inBoard(f?.path) || (f.thumb && !inBoard(f.thumb))) throw new BadRequest("A file isn't in this board.");
      count++;
      bytes += Number.isFinite(f.size) ? f.size : 0;
      return {
        name: text(f.name, 120),
        path: f.path,
        thumb: f.thumb || null,
        type: text(f.type, 60) || "application/octet-stream",
        size: Number.isFinite(f.size) ? f.size : null,
      };
    });
    return { title: text(pin.title, 200), files };
  }).filter((pin) => pin.files.length);

  if (!count) throw new BadRequest("There are no files to keep.");
  if (count > MAX_FILES) throw new BadRequest("That's more files than the Library takes at once.");
  const first = pins[0].files[0];
  return {
    version: 1,
    key,
    title: text(body.title, 200) || "Pinterest board",
    owner: text(body.owner, 100),
    source: text(body.source, 400),
    savedAt: new Date().toISOString(),
    count,
    bytes,
    cover: first.thumb || first.path,
    pins,
  };
}

/** POST /api/library  {action, ...} */
export async function handleLibrary(request, env, { blob, fetchImpl = fetch } = {}) {
  if (request.method !== "POST") return json(405, { error: "Use POST.", code: "method" });
  const denied = await checkAccess(request, env);
  if (denied) return denied;
  if (!blob) return json(503, { error: "The Library's storage isn't connected.", code: "no_storage" });
  const body = await readJson(request);
  if (!body) return json(400, { error: "The request wasn't valid JSON.", code: "bad_request" });

  try {
    switch (body.action) {
      case "list":
        return json(200, { boards: await listBoards(blob) });
      case "start": // clear any earlier copy of this board before saving it again
        return json(200, { ok: true, removed: await deleteBoard(blob, requireKey(body.key)) });
      case "save": {
        const key = requireKey(body.key);
        const items = Array.isArray(body.items) ? body.items : [];
        if (!items.length || items.length > MAX_ITEMS) throw new BadRequest(`Send 1 to ${MAX_ITEMS} files at a time.`);
        for (const item of items) {
          if (!isMediaUrl(item?.url) || !validFile(item?.file)) throw new BadRequest("Only Pinterest files can be kept.");
        }
        return json(200, await saveItems(blob, key, items, fetchImpl));
      }
      case "finish": {
        const key = requireKey(body.key);
        const manifest = buildManifest(body, key);
        await blob.put(`${ROOT}${key}/board.json`, JSON.stringify(manifest), {
          access: "private",
          contentType: "application/json",
          allowOverwrite: true,
        });
        return json(200, { ok: true, board: summarize(manifest) });
      }
      case "board": {
        const manifest = await readManifest(blob, requireKey(body.key));
        if (!manifest) return json(404, { error: "That board isn't in the Library.", code: "not_found" });
        return json(200, manifest);
      }
      case "delete":
        return json(200, { ok: true, removed: await deleteBoard(blob, requireKey(body.key)) });
      default:
        return json(400, { error: "Unknown action.", code: "bad_request" });
    }
  } catch (err) {
    if (err instanceof BadRequest) return json(400, { error: err.message, code: "bad_request" });
    console.error(err);
    return json(502, { error: "The Library's storage didn't answer. Try again.", code: "storage" });
  }
}
