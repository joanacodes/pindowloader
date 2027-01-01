import { ZipWriter } from "./zip.js";

const OLD_STORAGE_KEY = "pindowloader:passcode"; // where earlier versions kept the code
const PART_LIMIT = 200 * 1024 * 1024; // start a new zip past about 200 MB
const WORKERS = 6;
const KEEP_BATCH = 12; // files per Save to Library request
const KEEP_PARALLEL = 3;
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
  codeInput: $("passcode"),
  lockMessage: $("lock-message"),
  app: $("app"),
  tabNew: $("tab-new"),
  tabLibrary: $("tab-library"),
  newView: $("new-view"),
  openForm: $("open-form"),
  link: $("link"),
  paste: $("paste"),
  open: $("open"),
  message: $("message"),
  library: $("library"),
  librarySummary: $("library-summary"),
  shelf: $("shelf"),
  board: $("board"),
  back: $("back"),
  title: $("board-title"),
  summary: $("board-summary"),
  sheet: $("sheet"),
  dock: $("dock"),
  dockNote: $("dock-note"),
  openSaved: $("open-saved"),
  actions: $("actions"),
  keep: $("keep"),
  photos: $("photos"),
  download: $("download"),
  remove: $("remove"),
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

let view = "new";
let boardJob = null; // the Pinterest board opened on "New board"
let savedJob = null; // the Library board being looked at
let job = null; // whichever of the two is on screen
let loading = null; // AbortController while reading a board
let busy = null; // AbortController while saving or downloading
let wakeLock = null;
let pendingLink = ""; // a shared link waiting for the unlock
let lastSavedKey = "";

class ApiError extends Error {
  constructor(message, code) {
    super(message);
    this.code = code;
  }
}

const pad = (n, width) => String(n).padStart(width, "0");
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;
const stopped = () => new DOMException("Stopped", "AbortError");
const fileUrl = (path) => `/api/file?path=${encodeURIComponent(path)}`;

function formatSize(bytes) {
  if (bytes >= 1e9) return `${(bytes / 1e9).toFixed(1)} GB`;
  if (bytes >= 1e6) return `${Math.round(bytes / 1e6)} MB`;
  return `${Math.max(1, Math.round(bytes / 1e3))} KB`;
}

function formatDate(iso) {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  return date.toLocaleDateString(undefined, { day: "numeric", month: "long", year: "numeric" });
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

// --- access --------------------------------------------------------------------

function showLock(text = "") {
  loading?.abort();
  busy?.abort();
  els.app.hidden = true;
  els.dock.hidden = true;
  els.lock.hidden = false;
  els.lockMessage.textContent = text;
}

function showApp() {
  els.lock.hidden = true;
  els.app.hidden = false;
}

async function post(url, payload, signal) {
  let res;
  try {
    res = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
      signal,
    });
  } catch (err) {
    if (err.name === "AbortError") throw err;
    throw new ApiError("Couldn't reach Pindowloader. Check your connection and try again.", "network");
  }
  let data = {};
  try {
    data = await res.json();
  } catch {
    // not JSON; handled below
  }
  if (res.status === 401 && data.code === "locked") {
    showLock();
    throw new ApiError(data.error || "This app is private.", "locked");
  }
  if (!res.ok) {
    throw new ApiError(data.error || `Pindowloader answered with error ${res.status}. Try again.`, data.code || "server");
  }
  return data;
}

const api = (payload, signal) => post("/api/pinterest", payload, signal);
const library = (payload, signal) => post("/api/library", payload, signal);

/** Trade the key for a long-lived "this device is mine" cookie. */
async function unlockWith(key) {
  try {
    const res = await fetch("/api/pinterest", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ action: "unlock", key }),
    });
    return res.ok;
  } catch {
    return false;
  }
}

// --- contact sheet ----------------------------------------------------------------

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
  frame.href = pin.media[0].view || pin.media[0].url;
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

function fileCount(target) {
  return target.pins.reduce((n, pin) => n + pin.media.length, 0);
}

function describe(target) {
  const files = fileCount(target);
  if (target.source === "library") {
    let text = `${plural(files, "picture", "pictures")}`;
    if (target.bytes) text += ` (${formatSize(target.bytes)})`;
    if (target.savedAt) text += `, saved ${formatDate(target.savedAt)}`;
    if (target.owner) text += `, from ${target.owner}`;
    return `${text}. They're in your cloud Library, not on this device.`;
  }
  let text = `${plural(target.pins.length, "pin", "pins")}, ${plural(files, "file", "files")}`;
  if (target.owner) text += `, from ${target.owner}`;
  text += ".";
  if (target.repeats) text += " Pins that appear more than once are included once.";
  return text;
}

function configureDock(target) {
  const files = fileCount(target);
  const fromLibrary = target.source === "library";
  els.keep.hidden = fromLibrary;
  els.keep.textContent = `Save ${plural(files, "picture", "pictures")} to Library`;
  els.photos.hidden = !SAVE_TO_PHOTOS;
  els.photos.textContent = "Save to Photos";
  els.download.textContent = "Download zip";
  els.remove.hidden = !fromLibrary;
  // In the Library, taking pictures out is the main job.
  els.photos.className = fromLibrary && SAVE_TO_PHOTOS ? "primary" : "secondary";
  els.download.className = fromLibrary && !SAVE_TO_PHOTOS ? "primary" : "secondary";
}

/** Draw a board that's already loaded (switching tabs, opening from the Library). */
function showJob(target) {
  job = target;
  resetSheet();
  target.pins.forEach((pin, i) => addFrame(pin, i));
  renumber(Math.max(2, String(target.pins.length).length));
  els.title.textContent = target.title;
  els.summary.textContent = describe(target);
  els.back.hidden = target.source !== "library";
  els.board.hidden = false;
  resetDock();
  configureDock(target);
  els.dock.hidden = false;
}

function hideJob() {
  job = null;
  els.board.hidden = true;
  els.dock.hidden = true;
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

async function openBoard(link) {
  link = String(link || "").trim();
  if (!link) {
    say("Paste a board link first.", "error");
    els.link.focus();
    return;
  }
  if (busy) {
    say("Wait for the current save to finish, or tap Stop.", "error");
    return;
  }
  loading?.abort();
  const controller = new AbortController();
  loading = controller;
  const { signal } = controller;

  boardJob = null;
  hideJob();
  resetSheet();
  resetDock();
  els.open.disabled = true;
  say("Opening board…");

  const target = { source: "pinterest", pins: [], seen: new Set(), repeats: 0, title: "", owner: "", key: "", sourceUrl: "" };
  try {
    const opened = await api({ action: "open", url: link }, signal);
    target.key = opened.key;
    target.sourceUrl = opened.source;
    if (opened.kind === "pin") {
      target.title = opened.pins[0]?.title || "Pinterest pin";
    } else {
      target.owner = opened.board.owner;
      target.title = opened.kind === "section"
        ? `${opened.board.name} – ${opened.section.title}`
        : opened.board.name;
    }
    job = target;
    els.title.textContent = target.title;
    els.summary.textContent = "";
    els.back.hidden = true;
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
    boardJob = target;
    document.body.classList.add("has-board"); // the how-to hint has done its job
    renumber(Math.max(2, String(target.pins.length).length));
    els.summary.textContent = describe(target);
    say("");
    configureDock(target);
    if (view === "new") els.dock.hidden = false;
  } catch (err) {
    if (err.name === "AbortError") return;
    if (err.code !== "locked") say(err.message, "error");
    if (!target.pins.length) els.board.hidden = true;
  } finally {
    if (loading === controller) {
      loading = null;
      els.open.disabled = false;
    }
  }
}

// --- tabs and the Library ------------------------------------------------------------

function markTab(name) {
  view = name;
  els.tabNew.toggleAttribute("aria-current", false);
  els.tabLibrary.toggleAttribute("aria-current", false);
  (name === "new" ? els.tabNew : els.tabLibrary).setAttribute("aria-current", "page");
  els.newView.hidden = name !== "new";
  els.library.hidden = true;
}

function switchTo(name) {
  if (busy) {
    showDockNote("Wait for this to finish, or tap Stop first.");
    return;
  }
  if (name !== "new" && loading) {
    loading.abort(); // leaving a board half-read: drop it
    loading = null;
    els.open.disabled = false;
    say("");
  }
  markTab(name);
  if (name === "new") {
    if (boardJob) showJob(boardJob);
    else hideJob();
  } else if (savedJob) {
    showJob(savedJob);
  } else {
    hideJob();
    showShelf();
  }
}

function savedEntry(board) {
  const button = document.createElement("button");
  button.type = "button";
  button.className = "saved";
  const img = document.createElement("img");
  img.alt = "";
  img.loading = "lazy";
  if (board.cover) img.src = fileUrl(board.cover);
  const text = document.createElement("span");
  text.className = "saved-text";
  const title = document.createElement("span");
  title.className = "saved-title";
  title.textContent = board.title;
  const meta = document.createElement("span");
  meta.className = "saved-meta";
  meta.textContent = `${plural(board.count, "picture", "pictures")}, saved ${formatDate(board.savedAt)}`;
  text.append(title, meta);
  button.append(img, text);
  button.addEventListener("click", () => openSaved(board.key));
  return button;
}

async function showShelf(note = "") {
  savedJob = null;
  hideJob();
  els.library.hidden = false;
  els.shelf.replaceChildren();
  els.librarySummary.textContent = "Loading your Library…";
  try {
    const { boards } = await library({ action: "list" });
    if (view !== "library") return;
    if (!boards.length) {
      els.librarySummary.textContent = `${note}Nothing saved yet. Open a board on New board and tap Save to Library.`;
      return;
    }
    const files = boards.reduce((n, b) => n + (b.count || 0), 0);
    const bytes = boards.reduce((n, b) => n + (b.bytes || 0), 0);
    els.librarySummary.textContent =
      `${note}${plural(boards.length, "board", "boards")}, ${plural(files, "picture", "pictures")}` +
      `${bytes ? `, ${formatSize(bytes)}` : ""} in your cloud Library.`;
    els.shelf.append(...boards.map(savedEntry));
  } catch (err) {
    if (err.code !== "locked") els.librarySummary.textContent = err.message;
  }
}

async function openSaved(key) {
  els.librarySummary.textContent = "Opening…";
  try {
    const manifest = await library({ action: "board", key });
    savedJob = {
      source: "library",
      key,
      title: manifest.title,
      owner: manifest.owner,
      sourceUrl: manifest.source,
      savedAt: manifest.savedAt,
      bytes: manifest.bytes,
      pins: manifest.pins.map((pin) => ({
        title: pin.title,
        thumb: fileUrl(pin.files[0].thumb || pin.files[0].path),
        media: pin.files.map((f) => ({
          url: fileUrl(f.path),
          kind: String(f.type).startsWith("video/") ? "video" : "image",
          name: f.name,
        })),
      })),
    };
    els.library.hidden = true;
    showJob(savedJob);
    window.scrollTo(0, 0);
  } catch (err) {
    if (err.code !== "locked") els.librarySummary.textContent = err.message;
  }
}

// --- files, progress and the dock ------------------------------------------------------

function showDockNote(text) {
  els.dockNote.textContent = text;
  els.dockNote.hidden = false;
}

function resetDock() {
  els.progress.hidden = true;
  els.share.hidden = true;
  els.saves.hidden = true;
  els.saves.replaceChildren();
  els.dockNote.hidden = true;
  els.openSaved.hidden = true;
  els.actions.hidden = false;
  els.bar.style.width = "0%";
}

function beginTask() {
  const controller = new AbortController();
  busy = controller;
  els.actions.hidden = true;
  els.dockNote.hidden = true;
  els.openSaved.hidden = true;
  els.saves.hidden = true;
  els.share.hidden = true;
  els.progress.hidden = false;
  els.bar.style.width = "0%";
  els.open.disabled = true;
  say("");
  return controller;
}

async function endTask(controller) {
  await keepAwake(false);
  if (busy === controller) busy = null;
  els.open.disabled = false;
}

function progress(done, total, text) {
  els.bar.style.width = `${total ? (done / total) * 100 : 0}%`;
  els.progressText.textContent = text;
}

/** Every file of a board in order, named by position: "Pin 07 - 03". */
function buildFiles(current) {
  const width = Math.max(2, String(current.pins.length).length);
  const files = [];
  current.pins.forEach((pin, i) => {
    pin.media.forEach((media, j) => {
      files.push({
        pin: i,
        slide: j,
        url: media.url,
        src: current.source === "library" ? media.url : `/api/image?u=${encodeURIComponent(media.url)}`,
        ext: media.kind === "video" ? "mp4" : "jpg",
        base: `Pin ${pad(i + 1, width)}${pin.media.length > 1 ? ` - ${pad(j + 1, 2)}` : ""}`,
        store: `p${pad(i + 1, 4)}-${pad(j + 1, 2)}`,
      });
    });
  });
  return files;
}

const extensionOf = (url) =>
  ((url || "").match(/\.(jpe?g|png|webp|gif|mp4)(?:$|\?|&)/i)?.[1] || "").toLowerCase().replace("jpeg", "jpg");

async function fetchFile(file, signal) {
  for (let attempt = 1; ; attempt++) {
    let res;
    try {
      res = await fetch(file.src, { signal });
    } catch (err) {
      if (err.name === "AbortError" || attempt >= 3) throw err;
      await sleep(700 * attempt);
      continue;
    }
    if (res.status === 401) throw new ApiError("This app is private.", "locked");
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

// --- Save to Library ----------------------------------------------------------------------

async function saveToLibrary() {
  if (!job || job.source !== "pinterest" || busy) return;
  const current = job;
  const files = buildFiles(current);
  const controller = beginTask();
  const { signal } = controller;
  await keepAwake(true);

  const saved = new Map();
  let failed = 0;
  let done = 0;
  let next = 0;
  let outcome = "done";
  let problem = "";
  let saveId = "";
  const update = () =>
    progress(done, files.length, `Saving to your Library: ${done} of ${files.length}. Keep this page open.`);
  update();

  try {
    // Each save gets its own folder; an earlier copy of the board stays until this one finishes.
    saveId = (await library({ action: "start", key: current.key }, signal)).save;
    async function worker() {
      while (next < files.length) {
        if (signal.aborted) throw stopped();
        const batch = files.slice(next, next + KEEP_BATCH);
        next += batch.length;
        const res = await library(
          { action: "save", key: current.key, save: saveId, items: batch.map((f) => ({ url: f.url, file: f.store })) },
          signal,
        );
        for (const item of res.saved) saved.set(item.file, item);
        failed += res.failed.length;
        done += batch.length;
        update();
      }
    }
    await Promise.all(Array.from({ length: KEEP_PARALLEL }, worker));
    if (!saved.size) throw new ApiError("Pinterest wouldn't give out any of these pictures.", "empty");

    progress(done, files.length, "Finishing up…");
    const byPin = current.pins.map((pin) => ({ title: pin.title, files: [] }));
    for (const f of files) {
      const item = saved.get(f.store);
      if (!item) continue;
      byPin[f.pin].files.push({
        name: `${f.base}.${item.path.split(".").pop()}`,
        path: item.path,
        thumb: item.thumb,
        type: item.type,
        size: item.size,
      });
    }
    await library(
      {
        action: "finish",
        key: current.key,
        save: saveId,
        title: current.title,
        owner: current.owner,
        source: current.sourceUrl,
        pins: byPin,
      },
      signal,
    );
  } catch (err) {
    outcome = err.code === "locked" ? "locked" : err.name === "AbortError" ? "stopped" : "error";
    problem = err.message;
    controller.abort();
    // Tidy up the half-written copy; the board's earlier copy, if any, is untouched.
    if (saveId && outcome !== "locked") library({ action: "discard", key: current.key, save: saveId }).catch(() => {});
  } finally {
    await endTask(controller);
  }

  if (outcome === "locked") return;
  resetDock();
  if (outcome === "stopped") {
    showDockNote("Stopped. Your Library is as it was.");
  } else if (outcome === "error") {
    showDockNote(`${problem} Your Library is as it was.`);
  } else {
    lastSavedKey = current.key;
    savedJob = null;
    showDockNote(
      `Saved to your Library: ${plural(saved.size, "picture", "pictures")}.` +
        (failed ? ` ${plural(failed, "file", "files")} couldn't be saved.` : ""),
    );
    els.openSaved.hidden = false;
  }
}

// --- zip -------------------------------------------------------------------------------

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
      ? `${plural(saved, "file is", "files are")} in the zip; missing.txt lists the ${plural(missing, "file", "files")} that failed. `
      : `All ${plural(saved, "file is", "files are")} in the zip. `) +
    "On iPhone it lands in Files, under Downloads: tap it there to unzip.";
  const done = document.createElement("button");
  done.type = "button";
  done.className = "quiet";
  done.textContent = "Done";
  done.addEventListener("click", resetDock);
  els.saves.append(hint, done);
  els.saves.hidden = false;
}

async function downloadAll() {
  if (!job || busy) return;
  const current = job;
  const folder = safeName(current.title);
  const files = buildFiles(current);
  const controller = beginTask();
  const { signal } = controller;
  await keepAwake(true);

  const blobs = [];
  const missing = [];
  let zip = new ZipWriter();
  let done = 0;
  let bytes = 0;
  let next = 0;
  let locked = false;
  const update = () =>
    progress(done, files.length, `Downloading ${done} of ${files.length} (${formatSize(bytes)}). Keep this page open.`);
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
        zip.add(`${folder}/${file.base}.${ext}`, data);
        bytes += data.length;
      } catch (err) {
        if (signal.aborted) return;
        if (err.code === "locked") {
          locked = true;
          controller.abort();
          return;
        }
        missing.push(`${file.base}: ${file.url} (${err.message})`);
      }
      done++;
      update();
    }
  }

  try {
    await Promise.all(Array.from({ length: Math.min(WORKERS, files.length) }, worker));
  } finally {
    await endTask(controller);
  }

  if (locked) {
    showLock();
    return;
  }
  if (signal.aborted) {
    resetDock();
    showDockNote("Download stopped.");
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

// --- save to Photos (iPhone) ---------------------------------------------------------------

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
        if (err.code === "locked") throw err;
        run.missing++;
      }
      run.fetched++;
      progress(run.fetched, run.files.length, `Getting photos: ${run.fetched} of ${run.files.length}. Keep this page open.`);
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
  if (!job || busy) return;
  const run = { files: buildFiles(job), next: 0, fetched: 0, saved: 0, missing: 0 };
  const controller = beginTask();
  const { signal } = controller;
  progress(0, run.files.length, `Getting photos: 0 of ${run.files.length}. Keep this page open.`);
  await keepAwake(true);

  let outcome = "done";
  try {
    while (run.next < run.files.length) {
      els.share.hidden = true;
      els.progress.hidden = false;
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
    outcome = err.code === "locked" ? "locked" : err.name === "AbortError" ? "stopped" : "error";
    controller.abort();
    if (outcome === "error") console.error(err);
  } finally {
    await endTask(controller);
  }

  if (outcome === "locked") {
    showLock();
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

// --- delete from Library ---------------------------------------------------------------------

async function removeSaved() {
  if (!job || job.source !== "library" || busy) return;
  const target = job;
  const files = fileCount(target);
  if (!confirm(`Delete “${target.title}” from your Library? Its ${plural(files, "picture", "pictures")} will be removed from the cloud.`)) {
    return;
  }
  els.remove.disabled = true;
  try {
    await library({ action: "delete", key: target.key });
    savedJob = null;
    if (boardJob?.key === target.key) lastSavedKey = "";
    await showShelf(`Deleted “${target.title}”. `);
  } catch (err) {
    if (err.code !== "locked") showDockNote(err.message);
  } finally {
    els.remove.disabled = false;
  }
}

// --- wiring -------------------------------------------------------------------------------------

els.lockForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  const value = els.codeInput.value.trim();
  if (!value) {
    els.lockMessage.textContent = "Enter the code.";
    return;
  }
  els.lockMessage.textContent = "Checking…";
  if (!(await unlockWith(value))) {
    els.lockMessage.textContent = "That code doesn't match.";
    return;
  }
  els.codeInput.value = "";
  els.lockMessage.textContent = "";
  enterApp();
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

els.tabNew.addEventListener("click", () => switchTo("new"));
els.tabLibrary.addEventListener("click", () => switchTo("library"));
els.back.addEventListener("click", () => {
  if (busy) return;
  showShelf();
});
els.keep.addEventListener("click", saveToLibrary);
els.download.addEventListener("click", downloadAll);
els.photos.addEventListener("click", saveToPhotos);
els.remove.addEventListener("click", removeSaved);
els.openSaved.addEventListener("click", async () => {
  if (busy || !lastSavedKey) return;
  markTab("library");
  hideJob();
  await openSaved(lastSavedKey);
});
els.stop.addEventListener("click", () => busy?.abort());
els.shareStop.addEventListener("click", () => busy?.abort());

function enterApp() {
  showApp();
  switchTo("new");
  if (pendingLink) {
    els.link.value = pendingLink;
    openBoard(pendingLink);
    pendingLink = "";
  }
}

async function start() {
  // A personal link (…/#key=…) remembers this device, then the key leaves the address bar.
  const fromLink = new URLSearchParams(location.hash.slice(1)).get("key");
  if (fromLink) history.replaceState(null, "", location.pathname + location.search);
  // Android's share sheet (and links like ?url=…) can hand over a board link.
  const query = new URLSearchParams(location.search);
  pendingLink = query.get("url") || query.get("text") || "";
  if (pendingLink) history.replaceState(null, "", location.pathname);

  let saved = "";
  try {
    saved = localStorage.getItem(OLD_STORAGE_KEY) || "";
  } catch {
    saved = "";
  }
  const key = fromLink || saved;
  if (key) {
    const ok = await unlockWith(key);
    if (ok || saved) {
      try {
        localStorage.removeItem(OLD_STORAGE_KEY); // the cookie takes over from here
      } catch {
        // nothing stored
      }
    }
  }

  try {
    await api({ action: "ping" });
  } catch (err) {
    if (err.code === "locked") {
      showLock(fromLink ? "That link didn't work. Check it, or use the code." : "");
      return;
    }
    // Offline or a hiccup: show the app; the next action will explain.
  }
  enterApp();
}

start();
