// HTTP handlers shared by the Vercel functions and the local dev server.
// Each takes a standard Request and returns a standard Response.
import * as P from "./pinterest.js";
import { fetchMedia, isMediaUrl } from "./media.js";

export { mediaCandidates } from "./media.js";

const DEVICE_COOKIE = "pd_device";
const DEVICE_MAX_AGE = 400 * 24 * 60 * 60; // the longest browsers keep a cookie

export function json(status, body, headers = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...headers },
  });
}

/** Compare without stopping at the first difference. */
function sameText(a, b) {
  if (typeof a !== "string" || typeof b !== "string") return false;
  let diff = a.length ^ b.length;
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    diff |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
  }
  return diff === 0;
}

async function sha256Hex(text) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

/** What a remembered device's cookie holds: derived from the key, never the key itself. */
function deviceToken(env) {
  return sha256Hex(`pindowloader-device:${env.PASSCODE}`);
}

function readCookie(request, name) {
  for (const part of (request.headers.get("cookie") || "").split(";")) {
    const [key, ...rest] = part.trim().split("=");
    if (key === name) return rest.join("=");
  }
  return "";
}

/**
 * Returns an error Response unless the request comes from a remembered device
 * (cookie) or carries the key (x-passcode header). Null means "go ahead".
 */
export async function checkAccess(request, env) {
  const key = env?.PASSCODE;
  if (!key) {
    return json(503, { error: "This app isn't set up yet: it has no key.", code: "no_key" });
  }
  const header = request.headers.get("x-passcode");
  if (header && sameText(header, key)) return null;
  const cookie = readCookie(request, DEVICE_COOKIE);
  if (cookie && sameText(cookie, await deviceToken(env))) return null;
  return json(401, { error: "This app is private.", code: "locked" });
}

/** Remember this device for good when the key matches. */
async function unlock(body, env) {
  if (!env?.PASSCODE) return json(503, { error: "This app isn't set up yet: it has no key.", code: "no_key" });
  if (!sameText(String(body?.key ?? ""), env.PASSCODE)) {
    return json(401, { error: "That link or code doesn't match.", code: "bad_key" });
  }
  const cookie = `${DEVICE_COOKIE}=${await deviceToken(env)}; Path=/; Max-Age=${DEVICE_MAX_AGE}; Secure; HttpOnly; SameSite=Lax`;
  return json(200, { ok: true }, { "set-cookie": cookie });
}

/** A storage-safe name for a board, e.g. "hheyjo--social-media-strategy". */
export function libraryKey(...parts) {
  const clean = (part) =>
    String(part).toLowerCase().replace(/[^a-z0-9._]+/g, "-").replace(/^-+|-+$/g, "");
  return parts.map(clean).filter(Boolean).join("--").slice(0, 120) || "board";
}

async function open(link) {
  let target = P.parsePinterestUrl(link);
  if (target.kind === "short") target = P.parsePinterestUrl(await P.resolveShortLink(target.code));

  if (target.kind === "board") {
    const board = await P.getBoard(target.user, target.board);
    return {
      kind: "board",
      key: libraryKey(board.owner, target.board),
      source: `https://www.pinterest.com/${target.user}/${target.board}/`,
      board,
    };
  }
  if (target.kind === "section") {
    const section = await P.getSection(target.user, target.board, target.section);
    return {
      kind: "section",
      key: libraryKey(section.board.owner, target.board, target.section),
      source: `https://www.pinterest.com/${target.user}/${target.board}/${target.section}/`,
      section,
      board: section.board,
    };
  }
  return {
    kind: "pin",
    key: libraryKey("pin", target.id),
    source: `https://www.pinterest.com/pin/${target.id}/`,
    pins: [P.simplifyPin(await P.getPin(target.id))],
  };
}

function requireId(value, what) {
  if (typeof value !== "string" || !/^[\w-]{1,64}$/.test(value)) {
    throw new P.PinterestError(`Missing or invalid ${what}.`, { status: 400, code: "bad_request" });
  }
  return value;
}

const optionalBookmark = (value) => (typeof value === "string" && value.length < 4096 ? value : null);

export async function readJson(request) {
  try {
    return await request.json();
  } catch {
    return null;
  }
}

/** POST /api/pinterest  {action, ...} */
export async function handleApi(request, env) {
  if (request.method !== "POST") return json(405, { error: "Use POST.", code: "method" });
  const body = await readJson(request);
  if (!body) return json(400, { error: "The request wasn't valid JSON.", code: "bad_request" });
  if (body.action === "unlock") return unlock(body, env);

  const denied = await checkAccess(request, env);
  if (denied) return denied;

  try {
    switch (body.action) {
      case "ping":
        return json(200, { ok: true });
      case "open":
        return json(200, await open(body.url));
      case "pins": {
        const id = requireId(body.id, "board or section id");
        const bookmark = optionalBookmark(body.bookmark);
        const res = body.kind === "section"
          ? await P.sectionPinsPage(id, bookmark)
          : await P.boardPinsPage(id, bookmark);
        return json(200, { pins: res.pins.map(P.simplifyPin), next: res.next });
      }
      case "sections": {
        const res = await P.boardSectionsPage(requireId(body.id, "board id"), optionalBookmark(body.bookmark));
        return json(200, res);
      }
      default:
        return json(400, { error: "Unknown action.", code: "bad_request" });
    }
  } catch (err) {
    if (err instanceof P.PinterestError) return json(err.status, { error: err.message, code: err.code });
    console.error(err);
    return json(500, { error: "Something went wrong on the server. Try again.", code: "server" });
  }
}

/** GET /api/image?u=<https://i.pinimg.com/...>  streams one Pinterest file. */
export async function handleImage(request, env, fetchImpl = fetch) {
  const denied = await checkAccess(request, env);
  if (denied) return denied;

  const target = new URL(request.url).searchParams.get("u") || "";
  if (!isMediaUrl(target)) {
    return json(400, { error: "Only Pinterest images can be fetched.", code: "bad_host" });
  }
  const found = await fetchMedia(target, fetchImpl);
  if (!found) return json(404, { error: "Pinterest wouldn't give out this file.", code: "media_unavailable" });

  const headers = {
    "content-type": found.response.headers.get("content-type") || "application/octet-stream",
    "cache-control": "private, max-age=3600",
    "x-source-url": found.source,
  };
  const length = found.response.headers.get("content-length");
  if (length) headers["content-length"] = length;
  return new Response(found.response.body, { status: 200, headers });
}

/**
 * Library paths look like library/<board>/<save>/<file> or .../<save>/thumbs/<file>
 * (boards saved before saves had their own folder have no <save> part).
 */
export function isLibraryPath(path) {
  return typeof path === "string" && !path.includes("..") &&
    /^library\/[a-z0-9._-]+\/(?:[a-z0-9]{6,32}\/)?(?:thumbs\/)?[\w.-]+$/.test(path);
}

/** GET /api/file?path=library/...  streams one saved file from private storage. */
export async function handleFile(request, env, blob) {
  const denied = await checkAccess(request, env);
  if (denied) return denied;
  if (!blob) return json(503, { error: "The Library's storage isn't connected.", code: "no_storage" });

  const path = new URL(request.url).searchParams.get("path") || "";
  if (!isLibraryPath(path)) return json(400, { error: "That isn't a Library file.", code: "bad_path" });

  let result;
  try {
    result = await blob.get(path, { access: "private" });
  } catch (err) {
    console.error(err);
    return json(502, { error: "The Library's storage didn't answer. Try again.", code: "storage" });
  }
  if (!result || result.statusCode !== 200 || !result.stream) {
    return json(404, { error: "That file isn't in the Library.", code: "not_found" });
  }
  return new Response(result.stream, {
    status: 200,
    headers: {
      "content-type": result.blob?.contentType || "application/octet-stream",
      "cache-control": "private, max-age=86400",
      "x-content-type-options": "nosniff",
    },
  });
}
