// Fetching image and video files from Pinterest's file servers.
import { USER_AGENT } from "./pinterest.js";

export const MEDIA_HOSTS = new Set(["i.pinimg.com", "v1.pinimg.com"]);

/** True for an https address on one of Pinterest's file servers. */
export function isMediaUrl(value) {
  try {
    const url = new URL(value);
    return url.protocol === "https:" && MEDIA_HOSTS.has(url.hostname);
  } catch {
    return false;
  }
}

/**
 * Addresses to try, best first. Pinterest sometimes keeps an original under
 * another extension, and the 736px copy nearly always exists.
 */
export function mediaCandidates(url) {
  const m = url.match(/^(https:\/\/i\.pinimg\.com\/)originals(\/[0-9a-f]{2}\/[0-9a-f]{2}\/[0-9a-f]{2}\/)([0-9a-f]+)\.(jpe?g|png|webp|gif)$/i);
  if (!m) return [url];
  const [, base, dir, sig, ext] = m;
  const others = ["jpg", "png", "webp"].filter((e) => e !== ext.toLowerCase().replace("jpeg", "jpg"));
  return [url, ...others.map((e) => `${base}originals${dir}${sig}.${e}`), `${base}736x${dir}${sig}.jpg`];
}

/** The 236px preview of an original, when there is one. */
export function thumbnailFor(url) {
  const m = url.match(/^(https:\/\/i\.pinimg\.com\/)originals(\/[0-9a-f]{2}\/[0-9a-f]{2}\/[0-9a-f]{2}\/[0-9a-f]+)\.\w+$/i);
  return m ? `${m[1]}236x${m[2]}.jpg` : null;
}

/** Fetch the first candidate that works. Returns {response, source} or null. */
export async function fetchMedia(url, fetchImpl = fetch) {
  for (const candidate of mediaCandidates(url)) {
    let res;
    try {
      res = await fetchImpl(candidate, { headers: { "User-Agent": USER_AGENT } });
    } catch {
      continue;
    }
    if (res.ok && res.body) return { response: res, source: candidate };
    try {
      await res.body?.cancel();
    } catch {
      // ignore
    }
  }
  return null;
}

const EXTENSIONS = {
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/webp": "webp",
  "image/gif": "gif",
  "video/mp4": "mp4",
};

/** File extension for a content type, falling back to the address. */
export function extensionFor(contentType, url) {
  const type = (contentType || "").split(";")[0].trim().toLowerCase();
  if (EXTENSIONS[type]) return EXTENSIONS[type];
  const fromUrl = (url.match(/\.(jpe?g|png|webp|gif|mp4)(?:$|\?)/i)?.[1] || "jpg").toLowerCase();
  return fromUrl.replace("jpeg", "jpg");
}
