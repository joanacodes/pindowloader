import { ZipWriter } from "./zip.js";

const STORAGE_KEY = "pindowloader:passcode";
const PART_LIMIT = 200 * 1024 * 1024; // start a new zip past about 200 MB
const WORKERS = 6;
const EXTENSIONS = {
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/webp": "webp",
  "image/gif": "gif",
  "video/mp4": "mp4",
};
const TYPES = Object.fromEntries(Object.entries(EXTENSIONS).map(([type, ext]) => [ext, type]));

// iPhone: pictures go to Photos through the share sheet, a group at a time.
const PHOTO_GROUP = 40;
const PHOTO_GROUP_BYTES = 45 * 1024 * 1024; // keep each group small enough for the share sheet
const IS_IOS = /iPhone|iPad|iPod/.test(navigator.userAgent) ||
  (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);

function canShareFiles() {
  try {
    const probe = new File([new Uint8Array([0xff, 0xd8, 0xff])], "probe.jpg", { type: "image/jpeg" });
    return typeof navigator.share === "function" && !!navigator.canShare?.({ files: [probe] });
  } catch {
    return false;
  }
}

const SAVE_TO_PHOTOS = IS_IOS && canShareFiles();

const $ = (id) => document.getElementById(id);
const els = {
  lock: $("lock"),
  lockForm: $("lock-form"),
  passcodeInput: $("passcode"),
  lockMessage: $("lock-message"),
  app: $("app"),
  openForm: $("open-form"),
  link: $("link"),
  paste: $("paste"),
  open: $("open"),
  message: $("message"),
  board: $("board"),
  title: $("board-title"),
  summary: $("board-summary"),
  sheet: $("sheet"),
  dock: $("dock"),
  dockNote: $("dock-note"),
  actions: $("actions"),
  photos: $("photos"),
  download: $("download"),
  progress: $("progress"),
  bar: $("bar-fill"),
  progressText: $("progress-text"),
  stop: $("stop"),
  share: $("share"),
  shareButton: $("share-button"),
  shareNote: $("share-note"),
  shareStop: $("share-stop"),
  saves: $("saves"),
};

const store = {
  get() {
    try {
      return localStorage.getItem(STORAGE_KEY) || "";
    } catch {
      return "";
    }
  },
  set(value) {
    try {
      localStorage.setItem(STORAGE_KEY, value);
    } catch {
      // private mode: the passcode is kept for this visit only
    }
  },
  clear() {
    try {
      localStorage.removeItem(STORAGE_KEY);
    } catch {
      // nothing stored
    }
  },
};

let passcode = store.get();
let pendingLink = ""; // a shared link waiting for the passcode
let job = null; // the board on screen, once fully read
let loading = null; // AbortController while reading a board
let downloading = null; // AbortController while downloading
let wakeLock = null;

class ApiError extends Error {
  constructor(message, code) {
    super(message);
    this.code = code;
  }
}

const pad = (n, width) => String(n).padStart(width, "0");
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;

function formatSize(bytes) {
  if (bytes >= 1e9) return `${(bytes / 1e9).toFixed(1)} GB`;
  if (bytes >= 1e6) return `${Math.round(bytes / 1e6)} MB`;
  return `${Math.max(1, Math.round(bytes / 1e3))} KB`;
}

function safeName(text) {
  const cleaned = String(text || "")
    .replace(/[\u0000-\u001f/\\:*?"<>|]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 80);
  return cleaned || "Pinterest board";
}

function say(text, kind = "") {
  els.message.textContent = text;
  els.message.className = kind ? `message ${kind}` : "message";
}

function showLock(text = "") {
  loading?.abort();
  downloading?.abort();
  els.app.hidden = true;
  els.dock.hidden = true;
  els.lock.hidden = false;
  els.lockMessage.textContent = text;
  els.passcodeInput.value = "";
  els.passcodeInput.focus();
}

function showApp() {
  els.lock.hidden = true;
  els.app.hidden = false;
}

function forgetPasscode() {
  passcode = "";
  store.clear();
  showLock("That passcode didn't work. Enter it again.");
}

async function api(payload, signal) {
  let res;
  try {
    res = await fetch("/api/pinterest", {
      method: "POST",
      headers: { "content-type": "application/json", "x-passcode": passcode },
      body: JSON.stringify(payload),
      signal,
    });
  } catch (err) {
    if (err.name === "AbortError") throw err;
    throw new ApiError("Couldn't reach the downloader. Check your connection and try again.", "network");
  }
  let data = {};
  try {
    data = await res.json();
  } catch {
    // not JSON; handled below
  }
  if (res.status === 401) {
    forgetPasscode();
    throw new ApiError("Wrong passcode.", "bad_passcode");
  }
  if (!res.ok) {
    throw new ApiError(data.error || `The downloader answered with error ${res.status}. Try again.`, data.code || "server");
  }
  return data;
}

// --- contact sheet -----------------------------------------------------------

let strip = null;

function resetSheet() {
  els.sheet.replaceChildren();
  strip = null;
}

function addFrame(pin, index) {
  if (!strip || strip.childElementCount === 3) {
    strip = document.createElement("div");
    strip.className = "strip";
    els.sheet.append(strip);
  }
  const files = pin.media.length;
  const videos = pin.media.filter((m) => m.kind === "video").length;

  const frame = document.createElement("a");
  frame.className = "frame";
  frame.href = pin.media[0].url;
  frame.target = "_blank";
  frame.rel = "noopener noreferrer";
  frame.setAttribute(
    "aria-label",
    `${pin.title || `Pin ${index + 1}`}, ${plural(files, "file", "files")}. Opens full size.`,
  );

  const img = document.createElement("img");
  img.alt = "";
  img.loading = "lazy";
  img.decoding = "async";
  img.referrerPolicy = "no-referrer";
  if (pin.thumb) img.src = pin.thumb;

  const edge = document.createElement("span");
  edge.className = "edge";
  edge.setAttribute("aria-hidden", "true");
  const number = document.createElement("span");
  number.className = "no";
  number.textContent = pad(index + 1, 2);
  const count = document.createElement("span");
  count.textContent = files > 1 ? `×${files}` : videos ? "video" : "";
  edge.append(number, count);

  frame.append(img, edge);
  strip.append(frame);
}

function renumber(width) {
  els.sheet.querySelectorAll(".no").forEach((el, i) => {
    el.textContent = pad(i + 1, width);
  });
}

function addPins(target, pins) {
  for (const pin of pins) {
    if (!pin.media?.length) continue;
    // A board's sections repeat its pins under other ids: keep each set of files once.
    const key = pin.media.map((m) => m.url).join("|");
    if (target.seen.has(key)) {
      target.repeats++;
      continue;
    }
    target.seen.add(key);
    target.pins.push(pin);
    addFrame(pin, target.pins.length - 1);
  }
}

async function readFeed(target, kind, id, signal) {
  let bookmark = null;
  do {
    const page = await api({ action: "pins", kind, id, bookmark }, signal);
    addPins(target, page.pins);
    bookmark = page.next;
    say(`Reading pins… ${target.pins.length} so far`);
  } while (bookmark);
}

function fileCount(target) {
  return target.pins.reduce((n, pin) => n + pin.media.length, 0);
}

function describe(target) {
  const files = fileCount(target);
  let text = `${plural(target.pins.length, "pin", "pins")}, ${plural(files, "file", "files")}`;
  if (target.owner) text += `, from ${target.owner}`;
  text += ".";
  if (target.repeats) text += " Pins that appear more than once are included once.";
  return text;
}

async function openBoard(link) {
  link = String(link || "").trim();
  if (!link) {
    say("Paste a board link first.", "error");
    els.link.focus();
    return;
  }
  downloading?.abort();
  loading?.abort();
  const controller = new AbortController();
  loading = controller;
  const { signal } = controller;

  job = null;
  resetSheet();
  resetDock();
  els.board.hidden = true;
  els.dock.hidden = true;
  els.open.disabled = true;
  say("Opening board…");

  const target = { pins: [], seen: new Set(), repeats: 0, title: "", owner: "" };
  try {
    const opened = await api({ action: "open", url: link }, signal);
    if (opened.kind === "pin") {
      target.title = opened.pins[0]?.title || "Pinterest pin";
    } else {
      target.owner = opened.board.owner;
      target.title = opened.kind === "section"
        ? `${opened.board.name} – ${opened.section.title}`
        : opened.board.name;
    }
    els.title.textContent = target.title;
    els.summary.textContent = "";
    els.board.hidden = false;

    if (opened.kind === "pin") {
      addPins(target, opened.pins);
    } else if (opened.kind === "section") {
      await readFeed(target, "section", opened.section.id, signal);
    } else {
      await readFeed(target, "board", opened.board.id, signal);
      if (opened.board.sectionCount > 0) {
        let bookmark = null;
        do {
          const page = await api({ action: "sections", id: opened.board.id, bookmark }, signal);
          for (const section of page.sections) await readFeed(target, "section", section.id, signal);
          bookmark = page.next;
        } while (bookmark);
      }
    }

    if (!target.pins.length) {
      say("This board has no images to download.", "error");
      return;
    }
    job = target;
    document.body.classList.add("has-board"); // the how-to hint has done its job
    renumber(Math.max(2, String(target.pins.length).length));
    els.summary.textContent = describe(target);
    say("");
    const files = fileCount(target);
    if (SAVE_TO_PHOTOS) {
      els.photos.hidden = false;
      els.photos.textContent = `Save all ${files} to Photos`;
      els.download.className = "secondary";
      els.download.textContent = "Download as a zip instead";
    } else {
      els.download.textContent = `Download all ${plural(files, "file", "files")}`;
    }
    els.dock.hidden = false;
  } catch (err) {
    if (err.name === "AbortError") return;
    if (err.code !== "bad_passcode") say(err.message, "error");
    if (!target.pins.length) els.board.hidden = true;
  } finally {
    if (loading === controller) {
      loading = null;
      els.open.disabled = false;
    }
  }
}

// --- download ----------------------------------------------------------------

function resetDock() {
  els.progress.hidden = true;
  els.share.hidden = true;
  els.saves.hidden = true;
  els.saves.replaceChildren();
  els.dockNote.hidden = true;
  els.actions.hidden = false;
  els.bar.style.width = "0%";
}

/** Every file of the board in order, named by position: "Pin 07 - 03". */
function buildFiles(current) {
  const width = Math.max(2, String(current.pins.length).length);
  const files = [];
  current.pins.forEach((pin, i) => {
    pin.media.forEach((media, j) => {
      files.push({
        url: media.url,
        ext: media.kind === "video" ? "mp4" : "jpg",
        base: `Pin ${pad(i + 1, width)}${pin.media.length > 1 ? ` - ${pad(j + 1, 2)}` : ""}`,
      });
    });
  });
  return files;
}

const extensionOf = (url) =>
  ((url || "").match(/\.(jpe?g|png|webp|gif|mp4)(?:$|\?)/i)?.[1] || "").toLowerCase().replace("jpeg", "jpg");

async function fetchFile(file, signal) {
  for (let attempt = 1; ; attempt++) {
    let res;
    try {
      res = await fetch(`/api/image?u=${encodeURIComponent(file.url)}`, {
        headers: { "x-passcode": passcode },
        signal,
      });
    } catch (err) {
      if (err.name === "AbortError" || attempt >= 3) throw err;
      await sleep(700 * attempt);
      continue;
    }
    if (res.status === 401) throw new ApiError("Wrong passcode.", "bad_passcode");
    if (res.ok) {
      const data = new Uint8Array(await res.arrayBuffer());
      const type = (res.headers.get("content-type") || "").split(";")[0].trim().toLowerCase();
      const ext = EXTENSIONS[type] || extensionOf(res.headers.get("x-source-url")) || extensionOf(file.url) || file.ext;
      return { data, ext };
    }
    if (res.status >= 500 && attempt < 3) {
      await sleep(700 * attempt);
      continue;
    }
    let reason = `error ${res.status}`;
    try {
      reason = (await res.json()).error || reason;
    } catch {
      // keep the status code
    }
    throw new Error(reason);
  }
}

async function keepAwake(on) {
  try {
    if (on && "wakeLock" in navigator) wakeLock = await navigator.wakeLock.request("screen");
    else if (!on && wakeLock) {
      await wakeLock.release();
      wakeLock = null;
    }
  } catch {
    wakeLock = null;
  }
}

function ring() {
  const ns = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(ns, "svg");
  svg.setAttribute("viewBox", "0 0 380 74");
  svg.setAttribute("preserveAspectRatio", "none");
  svg.setAttribute("aria-hidden", "true");
  const path = document.createElementNS(ns, "path");
  path.setAttribute(
    "d",
    "M22 44 C 14 16, 110 5, 196 5 C 282 5, 372 12, 371 36 C 370 62, 280 70, 190 69 C 100 68, 8 62, 10 38 C 11 24, 40 14, 72 10",
  );
  path.setAttribute("pathLength", "1");
  svg.append(path);
  return svg;
}

function saveBlob(blob, name) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 120000);
}

function showSaves(blobs, folder, saved, missing) {
  els.saves.replaceChildren();
  blobs.forEach((blob, i) => {
    const name = blobs.length > 1 ? `${folder} (part ${i + 1} of ${blobs.length}).zip` : `${folder}.zip`;
    const wrap = document.createElement("div");
    wrap.className = "save";
    const button = document.createElement("button");
    button.type = "button";
    button.className = "primary";
    button.textContent = blobs.length > 1
      ? `Save part ${i + 1} of ${blobs.length} (${formatSize(blob.size)})`
      : `Save zip (${formatSize(blob.size)})`;
    button.addEventListener("click", () => saveBlob(blob, name));
    wrap.append(button);
    if (i === 0) wrap.append(ring());
    els.saves.append(wrap);
  });

  const hint = document.createElement("p");
  hint.className = "save-hint";
  hint.textContent =
    (missing
      ? `${plural(saved, "file is", "files are")} in the zip; missing.txt lists the ${plural(missing, "file", "files")} Pinterest refused. `
      : `All ${plural(saved, "file is", "files are")} in the zip. `) +
    "On iPhone it lands in Files, under Downloads: tap it there to unzip.";
  els.saves.append(hint);
  els.saves.hidden = false;
}

async function downloadAll() {
  if (!job || downloading) return;
  const current = job;
  const folder = safeName(current.title);
  const files = buildFiles(current).map((file) => ({ ...file, name: `${folder}/${file.base}` }));

  const controller = new AbortController();
  downloading = controller;
  const { signal } = controller;
  els.actions.hidden = true;
  els.dockNote.hidden = true;
  els.saves.hidden = true;
  els.progress.hidden = false;
  els.open.disabled = true;
  say("");
  await keepAwake(true);

  const blobs = [];
  const missing = [];
  let zip = new ZipWriter();
  let done = 0;
  let bytes = 0;
  let next = 0;
  let passcodeRejected = false;

  const update = () => {
    els.bar.style.width = `${(done / files.length) * 100}%`;
    els.progressText.textContent = `Downloading ${done} of ${files.length} (${formatSize(bytes)}). Keep this page open.`;
  };
  update();

  async function worker() {
    while (next < files.length && !signal.aborted) {
      const file = files[next++];
      try {
        const { data, ext } = await fetchFile(file, signal);
        if (signal.aborted) return;
        if (zip.count && zip.size + data.length > PART_LIMIT) {
          blobs.push(zip.finish());
          zip = new ZipWriter();
        }
        zip.add(`${file.name}.${ext}`, data);
        bytes += data.length;
      } catch (err) {
        if (signal.aborted) return;
        if (err.code === "bad_passcode") {
          passcodeRejected = true;
          controller.abort();
          return;
        }
        missing.push(`${file.name}: ${file.url} (${err.message})`);
      }
      done++;
      update();
    }
  }

  try {
    await Promise.all(Array.from({ length: Math.min(WORKERS, files.length) }, worker));
  } finally {
    await keepAwake(false);
    if (downloading === controller) downloading = null;
    els.open.disabled = false;
  }

  if (passcodeRejected) {
    forgetPasscode();
    return;
  }
  if (signal.aborted) {
    resetDock();
    say("Download stopped.");
    return;
  }
  if (missing.length) {
    const note = `These files couldn't be downloaded:\n\n${missing.join("\n")}\n`;
    zip.add(`${folder}/missing.txt`, new TextEncoder().encode(note));
  }
  if (zip.count) blobs.push(zip.finish());
  els.progress.hidden = true;
  showSaves(blobs, folder, files.length - missing.length, missing.length);
}

// --- save to Photos (iPhone) ---------------------------------------------------

const stopped = () => new DOMException("Stopped", "AbortError");

function showDockNote(text) {
  els.dockNote.textContent = text;
  els.dockNote.hidden = false;
}

function showPhotoProgress(run) {
  els.bar.style.width = `${(run.fetched / run.files.length) * 100}%`;
  els.progressText.textContent = `Getting photos: ${run.fetched} of ${run.files.length}. Keep this page open.`;
}

/** Fetch the next group in board order; a big group stops early to stay light. */
async function fetchGroup(run, signal) {
  const start = run.next;
  let stopAt = Math.min(run.files.length, start + PHOTO_GROUP);
  let cursor = start;
  let bytes = 0;
  const got = [];
  async function worker() {
    while (cursor < stopAt && !signal.aborted) {
      const index = cursor++;
      const file = run.files[index];
      try {
        const { data, ext } = await fetchFile(file, signal);
        if (signal.aborted) return;
        const type = TYPES[ext] || "application/octet-stream";
        got.push({ index, file: new File([data], `${file.base}.${ext}`, { type }) });
        bytes += data.length;
        if (bytes >= PHOTO_GROUP_BYTES) stopAt = cursor; // finish what's in flight, start nothing new
      } catch (err) {
        if (signal.aborted) return;
        if (err.code === "bad_passcode") throw err;
        run.missing++;
      }
      run.fetched++;
      showPhotoProgress(run);
    }
  }
  await Promise.all(Array.from({ length: WORKERS }, worker));
  if (signal.aborted) throw stopped();
  run.next = cursor;
  return got.sort((a, b) => a.index - b.index);
}

/** Put one group on the Save button. Resolves "saved", or {error} if the share sheet refuses it. */
function offerGroup(items, note, signal) {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(stopped());
      return;
    }
    const first = items[0].index + 1;
    const last = items[items.length - 1].index + 1;
    const hasVideo = items.some((item) => item.file.type.startsWith("video/"));
    const noun = hasVideo ? "Items" : items.length === 1 ? "Image" : "Images";
    els.shareButton.textContent = first === last ? `Save photo ${first}` : `Save photos ${first}–${last}`;
    els.shareNote.textContent = note || `Tap it, then choose “Save ${items.length} ${noun}”.`;
    const wrap = els.shareButton.parentElement;
    wrap.querySelector("svg")?.remove();
    wrap.append(ring());
    els.progress.hidden = true;
    els.share.hidden = false;

    const finish = (value, failed) => {
      signal.removeEventListener("abort", onAbort);
      els.shareButton.onclick = null;
      if (failed) reject(value);
      else resolve(value);
    };
    const onAbort = () => finish(stopped(), true);
    signal.addEventListener("abort", onAbort, { once: true });

    els.shareButton.onclick = () => {
      // Called straight from the tap: iOS only opens the share sheet for a fresh tap.
      navigator.share({ files: items.map((item) => item.file) }).then(
        () => finish("saved"),
        (err) => {
          if (signal.aborted) return;
          if (err.name === "AbortError") {
            els.shareNote.textContent = "Not saved yet. Tap the button to try again.";
            return;
          }
          finish({ error: err });
        },
      );
    };
  });
}

async function saveToPhotos() {
  if (!job || downloading) return;
  const run = { files: buildFiles(job), next: 0, fetched: 0, saved: 0, missing: 0 };
  const controller = new AbortController();
  downloading = controller;
  const { signal } = controller;
  els.actions.hidden = true;
  els.dockNote.hidden = true;
  els.saves.hidden = true;
  els.share.hidden = true;
  els.progress.hidden = false;
  els.open.disabled = true;
  say("");
  showPhotoProgress(run);
  await keepAwake(true);

  let outcome = "done";
  try {
    while (run.next < run.files.length) {
      els.share.hidden = true;
      els.progress.hidden = false;
      showPhotoProgress(run);
      const queue = [await fetchGroup(run, signal)].filter((group) => group.length);
      let note = "";
      while (queue.length) {
        const group = queue.shift();
        const result = await offerGroup(group, note, signal);
        note = "";
        if (result === "saved") {
          run.saved += group.length;
        } else if (group.length > 5) {
          // The share sheet turned the group down, usually for being too big: halve it.
          const half = Math.ceil(group.length / 2);
          queue.unshift(group.slice(0, half), group.slice(half));
          note = "That was too many at once, so they're split into smaller groups. Tap again.";
        } else {
          run.missing += group.length;
        }
      }
    }
  } catch (err) {
    outcome = err.code === "bad_passcode" ? "passcode" : err.name === "AbortError" ? "stopped" : "error";
    controller.abort();
    if (outcome === "error") console.error(err);
  } finally {
    await keepAwake(false);
    if (downloading === controller) downloading = null;
    els.open.disabled = false;
  }

  if (outcome === "passcode") {
    forgetPasscode();
    return;
  }
  resetDock();
  if (outcome === "stopped") {
    showDockNote(run.saved ? `Stopped. ${plural(run.saved, "photo was", "photos were")} saved before that.` : "Stopped.");
  } else if (outcome === "error") {
    showDockNote("Something went wrong while saving. Try again, or download the zip instead.");
  } else {
    let text = `Done: ${plural(run.saved, "photo", "photos")} saved. They're at the end of Recents in Photos.`;
    if (run.missing) text += ` ${plural(run.missing, "file", "files")} couldn't be saved.`;
    showDockNote(text);
  }
}

// --- wiring ------------------------------------------------------------------

els.lockForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  const value = els.passcodeInput.value.trim();
  if (!value) {
    els.lockMessage.textContent = "Enter the passcode.";
    return;
  }
  passcode = value;
  els.lockMessage.textContent = "Checking…";
  try {
    await api({ action: "ping" });
    store.set(value);
    els.lockMessage.textContent = "";
    showApp();
    if (pendingLink) {
      els.link.value = pendingLink;
      openBoard(pendingLink);
      pendingLink = "";
    } else {
      els.link.focus();
    }
  } catch (err) {
    if (err.code !== "bad_passcode") els.lockMessage.textContent = err.message;
  }
});

els.openForm.addEventListener("submit", (event) => {
  event.preventDefault();
  openBoard(els.link.value);
});

if (navigator.clipboard?.readText) {
  els.paste.addEventListener("click", async () => {
    try {
      const text = (await navigator.clipboard.readText()).trim();
      if (!text) {
        say("The clipboard is empty. Copy the board link in Pinterest first.", "error");
        return;
      }
      els.link.value = text;
      openBoard(text);
    } catch {
      say("Pasting wasn't allowed. Press and hold the box, then choose Paste.", "error");
    }
  });
} else {
  els.paste.hidden = true;
}

els.download.addEventListener("click", downloadAll);
els.photos.addEventListener("click", saveToPhotos);
els.stop.addEventListener("click", () => downloading?.abort());
els.shareStop.addEventListener("click", () => downloading?.abort());

function start() {
  // A link like https://…/#key=PASSCODE sets the passcode once, then the key leaves the address bar.
  const fromLink = new URLSearchParams(location.hash.slice(1)).get("key");
  if (fromLink) {
    passcode = fromLink;
    store.set(fromLink);
    history.replaceState(null, "", location.pathname + location.search);
  }
  // Android's share sheet (and links like ?url=…) can hand over a board link.
  const query = new URLSearchParams(location.search);
  const shared = query.get("url") || query.get("text") || "";
  if (shared) history.replaceState(null, "", location.pathname);

  if (!passcode) {
    pendingLink = shared;
    showLock();
    return;
  }
  showApp();
  if (shared) {
    els.link.value = shared;
    openBoard(shared);
  }
}

start();
