// Reads Pinterest boards through the same web API the Pinterest site uses,
// one page at a time. The request details and the media extraction follow
// gallery-dl's Pinterest extractor, which does the same job in Python.

const ROOT = "https://www.pinterest.com";
const SHORT_LINK_API = "https://api.pinterest.com/url_shortener";
export const USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:128.0) Gecko/20100101 Firefox/128.0";

const PINTEREST_HOST = /^(?:[\w-]+\.)*pinterest\.(?:com|[a-z]{2}|co\.[a-z]{2}|com\.[a-z]{2})$/i;
// First path segments that are Pinterest pages, not usernames.
const RESERVED = new Set([
  "pin", "search", "ideas", "today", "settings", "business", "login", "logout",
  "signup", "explore", "videos", "shopping", "categories", "discover",
  "news_hub", "resource", "_", "oauth", "password", "about", "help",
]);
// Second path segments that are profile tabs, not boards.
const PROFILE_TABS = new Set(["_saved", "_created", "pins", "_shop", "_profile", "boards"]);

export class PinterestError extends Error {
  constructor(message, { status = 502, code = "upstream" } = {}) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

const notPinterest = () =>
  new PinterestError("That doesn't look like a Pinterest link.", { status: 400, code: "not_pinterest" });

function decodeSegment(segment) {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

/**
 * Work out what a pasted link points to.
 * Returns {kind: "short", code} | {kind: "pin", id} |
 *         {kind: "board", user, board} | {kind: "section", user, board, section}
 */
export function parsePinterestUrl(input) {
  let text = String(input ?? "").trim();
  if (!text) {
    throw new PinterestError("Paste a Pinterest link first.", { status: 400, code: "empty" });
  }
  // Share sheets sometimes wrap the link in text ("Check out this board… https://pin.it/…").
  const embedded = text.match(/https?:\/\/[^\s<>"']+/i);
  if (embedded) text = embedded[0];

  if (!/^https?:\/\//i.test(text)) {
    if (/^(?:[\w-]+\.)*pinterest\.[a-z.]+\//i.test(text) || /^pin\.it\//i.test(text)) {
      text = "https://" + text;
    } else if (/^@?[\w.-]+\/[\w%.-]+(?:\/[\w%.-]+)?\/?$/.test(text)) {
      text = `${ROOT}/${text.replace(/^@/, "")}`;
    } else {
      throw notPinterest();
    }
  }

  let url;
  try {
    url = new URL(text);
  } catch {
    throw notPinterest();
  }
  const host = url.hostname.toLowerCase();
  const parts = url.pathname.split("/").filter(Boolean).map(decodeSegment);

  if (host === "pin.it") {
    if (parts[0] && /^[\w-]{3,40}$/.test(parts[0])) return { kind: "short", code: parts[0] };
    throw notPinterest();
  }
  if (!PINTEREST_HOST.test(host)) throw notPinterest();

  if (parts[0] === "pin") {
    if (parts[1] && /^[\w-]+$/.test(parts[1])) return { kind: "pin", id: parts[1] };
    throw notPinterest();
  }
  if (!parts.length || RESERVED.has(parts[0].toLowerCase())) throw notPinterest();
  if (parts.length === 1 || PROFILE_TABS.has(parts[1].toLowerCase())) {
    throw new PinterestError(
      "That's a profile link. Open one of the boards and copy its link instead.",
      { status: 400, code: "profile_link" },
    );
  }
  const [user, board, section] = parts;
  // Board sub-pages such as /_tools/more-ideas start with "_"; treat them as the board.
  if (section && !section.startsWith("_")) return { kind: "section", user, board, section };
  return { kind: "board", user, board };
}

/** Follow a pin.it short link to the pinterest.com address it stands for. */
export async function resolveShortLink(code, fetchImpl = fetch) {
  const res = await fetchImpl(`${SHORT_LINK_API}/${encodeURIComponent(code)}/redirect/`, {
    redirect: "manual",
    headers: { "User-Agent": USER_AGENT },
  });
  const location = res.headers.get("location");
  if (res.status >= 300 && res.status < 400 && location) return location;
  throw new PinterestError(
    "That short link didn't lead anywhere. Try copying the board link again.",
    { status: 404, code: "short_not_found" },
  );
}

function randomToken() {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

async function call(resource, options, fetchImpl = fetch) {
  const csrf = randomToken();
  const params = new URLSearchParams({ source_url: "", data: JSON.stringify({ options }) });
  const res = await fetchImpl(`${ROOT}/resource/${resource}Resource/get/?${params}`, {
    headers: {
      Accept: "application/json, text/javascript, */*, q=0.01",
      "Accept-Language": "en-US,en;q=0.5",
      "User-Agent": USER_AGENT,
      "X-Requested-With": "XMLHttpRequest",
      "X-APP-VERSION": "a89153f",
      "X-Pinterest-AppState": "active",
      "X-Pinterest-PWS-Handler": "www/[username].js",
      Cookie: `csrftoken=${csrf}`,
    },
  });
  const body = await res.text();
  let data = null;
  try {
    data = JSON.parse(body);
  } catch {
    data = null;
  }
  if (res.ok && data) return data;
  if (res.status === 404) {
    throw new PinterestError(
      "Pinterest couldn't find that. Check the link; secret and private boards can't be downloaded here.",
      { status: 404, code: "not_found" },
    );
  }
  const message = data?.resource_response?.error?.message;
  throw new PinterestError(
    message
      ? `Pinterest said: ${message}`
      : `Pinterest didn't answer properly (error ${res.status}). Try again in a minute.`,
    { status: 502, code: "upstream" },
  );
}

async function page(resource, options, bookmark, fetchImpl) {
  const opts = { ...options };
  if (bookmark) opts.bookmarks = [bookmark];
  const data = await call(resource, opts, fetchImpl);
  let results = data?.resource_response?.data ?? [];
  if (results && !Array.isArray(results)) {
    results = Array.isArray(results.results) ? results.results : [];
  }
  const mark = data?.resource?.options?.bookmarks?.[0];
  const next = !mark || mark === "-end-" || mark.startsWith("Y2JOb25lO") ? null : mark;
  return { results, next };
}

export async function getBoard(user, slug, fetchImpl) {
  const data = await call("Board", { slug, username: user, field_set_key: "detailed" }, fetchImpl);
  const b = data?.resource_response?.data;
  if (!b?.id) throw new PinterestError("Pinterest couldn't find that board.", { status: 404, code: "not_found" });
  return {
    id: String(b.id),
    name: b.name || slug,
    owner: b.owner?.username || user,
    pinCount: Number.isFinite(b.pin_count) ? b.pin_count : null,
    sectionCount: Number.isFinite(b.section_count) ? b.section_count : 0,
  };
}

export async function getSection(user, boardSlug, sectionSlug, fetchImpl) {
  const data = await call(
    "BoardSection",
    { board_slug: boardSlug, section_slug: sectionSlug, username: user },
    fetchImpl,
  );
  const s = data?.resource_response?.data;
  if (!s?.id) throw new PinterestError("Pinterest couldn't find that section.", { status: 404, code: "not_found" });
  return {
    id: String(s.id),
    title: s.title || sectionSlug,
    pinCount: Number.isFinite(s.pin_count) ? s.pin_count : null,
    board: {
      id: s.board?.id ? String(s.board.id) : null,
      name: s.board?.name || boardSlug,
      owner: s.board?.owner?.username || user,
    },
  };
}

export async function getPin(id, fetchImpl) {
  const data = await call("Pin", { id, field_set_key: "detailed" }, fetchImpl);
  const pin = data?.resource_response?.data;
  if (!pin?.id) throw new PinterestError("Pinterest couldn't find that pin.", { status: 404, code: "not_found" });
  return pin;
}

const isPin = (item) => item && (item.type === "pin" || item.images || item.story_pin_data);

export async function boardPinsPage(boardId, bookmark, fetchImpl) {
  const { results, next } = await page(
    "BoardFeed",
    { board_id: boardId, field_set_key: "react_grid_pin", prepend: false, bookmarks: null },
    bookmark,
    fetchImpl,
  );
  return { pins: results.filter(isPin), next };
}

export async function sectionPinsPage(sectionId, bookmark, fetchImpl) {
  const { results, next } = await page("BoardSectionPins", { section_id: sectionId }, bookmark, fetchImpl);
  return { pins: results.filter(isPin), next };
}

export async function boardSectionsPage(boardId, bookmark, fetchImpl) {
  const { results, next } = await page("BoardSections", { board_id: boardId }, bookmark, fetchImpl);
  const sections = results
    .filter((s) => s?.id)
    .map((s) => ({
      id: String(s.id),
      title: s.title || "Section",
      pinCount: Number.isFinite(s.pin_count) ? s.pin_count : null,
    }));
  return { sections, next };
}

// --- media extraction (mirrors gallery-dl's _extract_files) ---------------

function bestMp4(videoList) {
  const mp4s = Object.values(videoList || {}).filter(
    (v) => v && typeof v.url === "string" && /\.mp4(?:$|\?)/i.test(v.url),
  );
  if (!mp4s.length) return null;
  return mp4s.reduce((a, b) => ((b.width || 0) > (a.width || 0) ? b : a));
}

function storyImage(page, block) {
  const originals = block?.image?.images?.originals;
  if (originals?.url) return { url: originals.url, kind: "image" };
  const sig = block?.image_signature || page?.image_signature;
  if (typeof sig === "string" && /^[0-9a-f]{6,}$/i.test(sig)) {
    return {
      url: `https://i.pinimg.com/originals/${sig.slice(0, 2)}/${sig.slice(2, 4)}/${sig.slice(4, 6)}/${sig}.jpg`,
      kind: "image",
    };
  }
  return null;
}

/** Every downloadable file of a pin, in order: [{url, kind: "image" | "video"}]. */
export function extractMedia(pin) {
  const out = [];

  const pages = pin?.story_pin_data?.pages;
  if (Array.isArray(pages) && pages.length) {
    const single = pages.length === 1 && pages[0]?.blocks?.length === 1;
    for (const page of pages) {
      for (const block of page?.blocks || []) {
        const type = block?.type || "";
        if (type === "story_pin_image_block") {
          if (single && pin?.images?.orig?.url) out.push({ url: pin.images.orig.url, kind: "image" });
          else {
            const media = storyImage(page, block);
            if (media) out.push(media);
          }
        } else if (type === "story_pin_video_block" || block?.video) {
          const video = bestMp4(block?.video?.video_list);
          if (video) out.push({ url: video.url, kind: "video" });
        } else if (
          type === "story_pin_paragraph_block" || type === "story_pin_music_block" ||
          type.includes("sticker") || block?.audio
        ) {
          continue;
        } else {
          const media = storyImage(page, block);
          if (media) out.push(media);
        }
      }
    }
    if (out.length) return out;
  }

  const slots = pin?.carousel_data?.carousel_slots;
  if (Array.isArray(slots) && slots.length) {
    for (const slot of slots) {
      const first = Object.entries(slot?.images || {})[0];
      if (first && typeof first[1]?.url === "string") {
        out.push({ url: first[1].url.replace(`/${first[0]}/`, "/originals/"), kind: "image" });
      }
    }
    if (out.length) return out;
  }

  const video = bestMp4(pin?.videos?.video_list);
  if (video) return [{ url: video.url, kind: "video" }];

  // Image pins, and video pins that only offer streaming formats (their cover image).
  if (pin?.images?.orig?.url) return [{ url: pin.images.orig.url, kind: "image" }];
  return [];
}

/** The small version of a pin for the page: id, title, thumbnail and files. */
export function simplifyPin(pin) {
  const media = extractMedia(pin);
  const images = pin?.images || {};
  const firstImage = media.find((m) => m.kind === "image");
  const thumb =
    images["236x"]?.url || images["474x"]?.url ||
    (firstImage ? firstImage.url.replace("/originals/", "/236x/") : null);
  return {
    id: String(pin?.id ?? ""),
    title: String(pin?.title || pin?.grid_title || "").trim().slice(0, 200),
    thumb,
    media,
  };
}
