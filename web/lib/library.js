// The Library: boards saved to private cloud storage (Vercel Blob).
//
// Every save goes into its own folder, and file names are never reused:
//   library/<board>/<save>/board.json, .../<save>/p0001-01.jpg, .../<save>/thumbs/p0001-01.jpg
// Blob storage can keep serving a replaced or deleted file for a while, so
// writing to fresh names means nobody ever reads a stale copy. Older saves of
// a board are removed only once a new save has finished.
// `blob` is @vercel/blob (or the in-memory stand-in from fake-blob.js).
import { USER_AGENT } from "./pinterest.js";
import { fetchMedia, isMediaUrl, thumbnailFor, extensionFor } from "./media.js";
import { checkAccess, json, readJson, isLibraryPath } from "./handlers.js";

const ROOT = "library/";
const MAX_ITEMS = 16; // files per "save" request
const SAVE_CONCURRENCY = 4;
const MAX_FILES = 10000;

const validKey = (key) => typeof key === "string" && /^[a-z0-9._-]{1,120}$/.test(key);
const validSave = (id) => typeof id === "string" && /^[a-z0-9]{6,32}$/.test(id);
const validFile = (name) => typeof name === "string" && /^[\w.-]{1,80}$/.test(name);
const newSaveId = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 8).padEnd(6, "0");
const boardPrefix = (key) => `${ROOT}${key}/`;
const savePrefix = (key, id) => `${ROOT}${key}/${id}/`;

class BadRequest extends Error {}

function requireKey(key) {
  if (!validKey(key)) throw new BadRequest("Missing or invalid board.");
  return key;
}

function requireSave(id) {
  if (!validSave(id)) throw new BadRequest("Missing or invalid save.");
  return id;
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

async function deleteAll(blob, blobs) {
  for (let i = 0; i < blobs.length; i += 100) {
    await blob.del(blobs.slice(i, i + 100).map((b) => b.url));
  }
  return blobs.length;
}

/** The newest finished save of a board, or null. */
async function latestManifest(blob, key) {
  const manifests = (await listAll(blob, boardPrefix(key)))
    .filter((b) => b.pathname.endsWith("/board.json"))
    .sort((a, b) => new Date(b.uploadedAt).getTime() - new Date(a.uploadedAt).getTime());
  for (const entry of manifests) {
    const result = await blob.get(entry.pathname, { access: "private" });
    if (result && result.statusCode === 200 && result.stream) {
      return JSON.parse(await new Response(result.stream).text());
    }
  }
  return null;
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
        const manifest = await latestManifest(blob, key);
        if (manifest) boards.push(summarize(manifest)); // a folder without board.json is an unfinished save
      } catch (err) {
        console.error(`library: unreadable board ${key}`, err);
      }
    }),
  );
  return boards.sort((a, b) => String(b.savedAt).localeCompare(String(a.savedAt)));
}

const asBuffer = (arrayBuffer) =>
  typeof Buffer !== "undefined" ? Buffer.from(arrayBuffer) : new Uint8Array(arrayBuffer);

async function saveOne(blob, prefix, item, fetchImpl) {
  const found = await fetchMedia(item.url, fetchImpl);
  if (!found) throw new Error("Pinterest wouldn't give out this file");
  const data = asBuffer(await found.response.arrayBuffer());
  const contentType = (found.response.headers.get("content-type") || "application/octet-stream").split(";")[0].trim();
  const path = `${prefix}${item.file}.${extensionFor(contentType, found.source)}`;
  await blob.put(path, data, { access: "private", contentType });

  // A small preview keeps the Library quick to browse; the original stands in if there isn't one.
  let thumb = null;
  const preview = thumbnailFor(item.url);
  if (preview) {
    try {
      const res = await fetchImpl(preview, { headers: { "User-Agent": USER_AGENT } });
      if (res.ok) {
        thumb = `${prefix}thumbs/${item.file}.jpg`;
        await blob.put(thumb, asBuffer(await res.arrayBuffer()), { access: "private", contentType: "image/jpeg" });
      }
    } catch {
      thumb = null;
    }
  }
  return { file: item.file, path, thumb, type: contentType, size: data.length };
}

async function saveItems(blob, prefix, items, fetchImpl) {
  const saved = [];
  const failed = [];
  let next = 0;
  async function worker() {
    while (next < items.length) {
      const item = items[next++];
      try {
        saved.push(await saveOne(blob, prefix, item, fetchImpl));
      } catch (err) {
        failed.push({ file: item.file, error: err.message || "couldn't be saved" });
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(SAVE_CONCURRENCY, items.length) }, worker));
  return { saved, failed };
}

function buildManifest(body, key, saveId) {
  const prefix = savePrefix(key, saveId);
  const inSave = (path) => isLibraryPath(path) && path.startsWith(prefix);
  const text = (value, max) => String(value ?? "").slice(0, max);
  if (!Array.isArray(body.pins)) throw new BadRequest("Missing pins.");

  let count = 0;
  let bytes = 0;
  const pins = body.pins.map((pin) => {
    if (!Array.isArray(pin?.files)) throw new BadRequest("Each pin needs its files.");
    const files = pin.files.map((f) => {
      if (!inSave(f?.path) || (f.thumb && !inSave(f.thumb))) throw new BadRequest("A file isn't in this save.");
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
    version: 2,
    key,
    save: saveId,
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
      case "start": // a fresh folder for this save; the earlier copy stays until it finishes
        requireKey(body.key);
        return json(200, { save: newSaveId() });
      case "save": {
        const key = requireKey(body.key);
        const saveId = requireSave(body.save);
        const items = Array.isArray(body.items) ? body.items : [];
        if (!items.length || items.length > MAX_ITEMS) throw new BadRequest(`Send 1 to ${MAX_ITEMS} files at a time.`);
        for (const item of items) {
          if (!isMediaUrl(item?.url) || !validFile(item?.file)) throw new BadRequest("Only Pinterest files can be kept.");
        }
        return json(200, await saveItems(blob, savePrefix(key, saveId), items, fetchImpl));
      }
      case "finish": {
        const key = requireKey(body.key);
        const saveId = requireSave(body.save);
        const manifest = buildManifest(body, key, saveId);
        await blob.put(`${savePrefix(key, saveId)}board.json`, JSON.stringify(manifest), {
          access: "private",
          contentType: "application/json",
        });
        // The new copy is complete: clear out earlier saves of this board.
        const current = savePrefix(key, saveId);
        const older = (await listAll(blob, boardPrefix(key))).filter((b) => !b.pathname.startsWith(current));
        const removed = await deleteAll(blob, older);
        return json(200, { ok: true, removed, board: summarize(manifest) });
      }
      case "discard": // a save that was stopped: remove what it wrote
        return json(200, {
          ok: true,
          removed: await deleteAll(blob, await listAll(blob, savePrefix(requireKey(body.key), requireSave(body.save)))),
        });
      case "board": {
        const manifest = await latestManifest(blob, requireKey(body.key));
        if (!manifest) return json(404, { error: "That board isn't in the Library.", code: "not_found" });
        return json(200, manifest);
      }
      case "delete":
        return json(200, { ok: true, removed: await deleteAll(blob, await listAll(blob, boardPrefix(requireKey(body.key)))) });
      default:
        return json(400, { error: "Unknown action.", code: "bad_request" });
    }
  } catch (err) {
    if (err instanceof BadRequest) return json(400, { error: err.message, code: "bad_request" });
    console.error(err);
    return json(502, { error: "The Library's storage didn't answer. Try again.", code: "storage" });
  }
}
