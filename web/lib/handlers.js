// HTTP handlers shared by the Vercel functions and the local dev server.
// Both take a standard Request and return a standard Response.
import * as P from "./pinterest.js";

const MEDIA_HOSTS = new Set(["i.pinimg.com", "v1.pinimg.com"]);

function json(status, body) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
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

/** Returns an error Response when the passcode is missing or wrong, else null. */
export function checkPasscode(request, env) {
  const expected = env?.PASSCODE;
  if (!expected) {
    return json(503, { error: "This downloader isn't set up yet: it has no passcode.", code: "no_passcode" });
  }
  if (!sameText(request.headers.get("x-passcode") || "", expected)) {
    return json(401, { error: "Wrong passcode.", code: "bad_passcode" });
  }
  return null;
}

async function open(link) {
  let target = P.parsePinterestUrl(link);
  if (target.kind === "short") target = P.parsePinterestUrl(await P.resolveShortLink(target.code));

  if (target.kind === "board") {
    return { kind: "board", board: await P.getBoard(target.user, target.board) };
  }
  if (target.kind === "section") {
    const section = await P.getSection(target.user, target.board, target.section);
    return { kind: "section", section, board: section.board };
  }
  return { kind: "pin", pins: [P.simplifyPin(await P.getPin(target.id))] };
}

function requireId(value, what) {
  if (typeof value !== "string" || !/^[\w-]{1,64}$/.test(value)) {
    throw new P.PinterestError(`Missing or invalid ${what}.`, { status: 400, code: "bad_request" });
  }
  return value;
}

const optionalBookmark = (value) => (typeof value === "string" && value.length < 4096 ? value : null);

/** POST /api/pinterest  {action, ...} */
export async function handleApi(request, env) {
  if (request.method !== "POST") return json(405, { error: "Use POST.", code: "method" });
  const denied = checkPasscode(request, env);
  if (denied) return denied;

  let body;
  try {
    body = await request.json();
  } catch {
    return json(400, { error: "The request wasn't valid JSON.", code: "bad_request" });
  }

  try {
    switch (body?.action) {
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

/**
 * Other addresses to try when Pinterest refuses an original: it sometimes
 * stores the original under another extension, and the 736px copy nearly
 * always exists.
 */
export function mediaCandidates(url) {
  const m = url.match(/^(https:\/\/i\.pinimg\.com\/)originals(\/[0-9a-f]{2}\/[0-9a-f]{2}\/[0-9a-f]{2}\/)([0-9a-f]+)\.(jpe?g|png|webp|gif)$/i);
  if (!m) return [url];
  const [, base, dir, sig, ext] = m;
  const others = ["jpg", "png", "webp"].filter((e) => e !== ext.toLowerCase().replace("jpeg", "jpg"));
  return [url, ...others.map((e) => `${base}originals${dir}${sig}.${e}`), `${base}736x${dir}${sig}.jpg`];
}

/** GET /api/image?u=<https://i.pinimg.com/...>  streams one Pinterest file. */
export async function handleImage(request, env, fetchImpl = fetch) {
  const denied = checkPasscode(request, env);
  if (denied) return denied;

  let target;
  try {
    target = new URL(new URL(request.url).searchParams.get("u") || "");
  } catch {
    return json(400, { error: "Missing image address.", code: "bad_request" });
  }
  if (target.protocol !== "https:" || !MEDIA_HOSTS.has(target.hostname)) {
    return json(400, { error: "Only Pinterest images can be fetched.", code: "bad_host" });
  }

  for (const candidate of mediaCandidates(target.href)) {
    let res;
    try {
      res = await fetchImpl(candidate, { headers: { "User-Agent": P.USER_AGENT } });
    } catch {
      continue;
    }
    if (res.ok && res.body) {
      const headers = {
        "content-type": res.headers.get("content-type") || "application/octet-stream",
        "cache-control": "private, max-age=3600",
        "x-source-url": candidate,
      };
      const length = res.headers.get("content-length");
      if (length) headers["content-length"] = length;
      return new Response(res.body, { status: 200, headers });
    }
    try {
      await res.body?.cancel();
    } catch {
      // ignore
    }
  }
  return json(404, { error: "Pinterest wouldn't give out this file.", code: "media_unavailable" });
}
