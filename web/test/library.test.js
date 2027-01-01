import { test } from "node:test";
import assert from "node:assert/strict";

import { handleApi, handleFile, libraryKey, isLibraryPath } from "../lib/handlers.js";
import { handleLibrary } from "../lib/library.js";
import { createFakeBlob } from "../lib/fake-blob.js";

const env = { PASSCODE: "my-secret" };
const postJson = (url, body, headers = {}) =>
  new Request(url, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });

async function unlockCookie() {
  const res = await handleApi(postJson("http://x/api/pinterest", { action: "unlock", key: "my-secret" }), env);
  assert.equal(res.status, 200);
  const setCookie = res.headers.get("set-cookie");
  return setCookie.split(";")[0]; // "pd_device=<token>"
}

// --- remembered device ---------------------------------------------------------------

test("unlocking remembers the device with a cookie that isn't the key", async () => {
  const res = await handleApi(postJson("http://x/api/pinterest", { action: "unlock", key: "my-secret" }), env);
  const setCookie = res.headers.get("set-cookie");
  assert.match(setCookie, /^pd_device=[0-9a-f]{64}; Path=\/; Max-Age=34560000; Secure; HttpOnly; SameSite=Lax$/);
  assert.ok(!setCookie.includes("my-secret"));

  const cookie = setCookie.split(";")[0];
  const ping = await handleApi(postJson("http://x/api/pinterest", { action: "ping" }, { cookie: `other=1; ${cookie}` }), env);
  assert.equal(ping.status, 200);
});

test("a wrong key or a forged cookie stays locked", async () => {
  const bad = await handleApi(postJson("http://x/api/pinterest", { action: "unlock", key: "nope" }), env);
  assert.equal(bad.status, 401);
  assert.equal(bad.headers.get("set-cookie"), null);

  const forged = await handleApi(postJson("http://x/api/pinterest", { action: "ping" }, { cookie: "pd_device=abc" }), env);
  assert.equal(forged.status, 401);
  assert.equal((await forged.json()).code, "locked");
  assert.equal((await handleApi(postJson("http://x/api/pinterest", { action: "ping" }), env)).status, 401);
});

test("changing the key signs out remembered devices", async () => {
  const cookie = await unlockCookie();
  const res = await handleApi(postJson("http://x/api/pinterest", { action: "ping" }, { cookie }), { PASSCODE: "new-key" });
  assert.equal(res.status, 401);
});

// --- library keys and paths ---------------------------------------------------------------

test("board keys and file paths are storage-safe", () => {
  assert.equal(libraryKey("hheyjo", "social-media-strategy"), "hheyjo--social-media-strategy");
  assert.equal(libraryKey("Jo", "Café Ideas!", "Latest"), "jo--caf-ideas--latest");
  assert.ok(isLibraryPath("library/hheyjo--x/mjx2k9abc123/p0001-01.jpg"));
  assert.ok(isLibraryPath("library/hheyjo--x/mjx2k9abc123/thumbs/p0001-01.jpg"));
  assert.ok(isLibraryPath("library/hheyjo--x/p0001-01.jpg")); // saved before saves had folders
  assert.ok(isLibraryPath("library/hheyjo--x/thumbs/p0001-01.jpg"));
  for (const bad of ["library/../secret", "other/x/y.jpg", "library/x", "library/X/y.jpg", "library/x/a/b/c.jpg"]) {
    assert.ok(!isLibraryPath(bad), bad);
  }
});

// --- the whole round trip with an in-memory store ------------------------------------------

function fakePinterest() {
  const requests = [];
  const fetchImpl = async (url) => {
    requests.push(url);
    if (url.includes("/originals/aa/bb/cc/e5f6.")) return new Response("no", { status: 403 });
    if (url.includes("/736x/aa/bb/cc/e5f6.")) return new Response(new Uint8Array([7, 7, 7]), { headers: { "content-type": "image/jpeg" } });
    if (url.includes("/236x/")) return new Response(new Uint8Array([2, 3, 6]), { headers: { "content-type": "image/jpeg" } });
    if (url.endsWith(".png")) return new Response(new Uint8Array([137, 80, 78, 71, 1]), { headers: { "content-type": "image/png" } });
    return new Response(new Uint8Array([255, 216, 255, 1, 2, 3]), { headers: { "content-type": "image/jpeg" } });
  };
  return { fetchImpl, requests };
}

async function setup() {
  const blob = createFakeBlob();
  const { fetchImpl } = fakePinterest();
  const cookie = await unlockCookie();
  const call = async (body) => {
    const res = await handleLibrary(postJson("http://x/api/library", body, { cookie }), env, { blob, fetchImpl });
    return { status: res.status, body: await res.json() };
  };
  return { blob, cookie, call };
}

/** Save one small board the way the page does: start, save, finish. */
async function saveBoard(call, key, urls) {
  const { body: { save } } = await call({ action: "start", key });
  const items = urls.map((url, i) => ({ url, file: `p${String(i + 1).padStart(4, "0")}` }));
  const { body: { saved } } = await call({ action: "save", key, save, items });
  const files = saved.map((s, i) => ({ name: `Pin ${i + 1}.jpg`, ...s }));
  const finish = await call({ action: "finish", key, save, title: "Board", owner: "me", pins: [{ title: "", files }] });
  return { save, saved, finish };
}

test("save, list, open, read back and delete a board", async () => {
  const { blob, cookie, call } = await setup();
  const key = "hheyjo--social-media-strategy";

  assert.deepEqual((await call({ action: "list" })).body, { boards: [] });
  const start = await call({ action: "start", key });
  assert.equal(start.status, 200);
  const save = start.body.save;
  assert.match(save, /^[a-z0-9]{6,32}$/);
  assert.equal(blob.files.size, 0); // starting writes nothing

  const saved = await call({
    action: "save",
    key,
    save,
    items: [
      { url: "https://i.pinimg.com/originals/aa/bb/cc/a1b2.jpg", file: "p0001-01" },
      { url: "https://i.pinimg.com/originals/aa/bb/cc/c3d4.png", file: "p0001-02" },
      { url: "https://i.pinimg.com/originals/aa/bb/cc/e5f6.jpg", file: "p0002" },
    ],
  });
  assert.equal(saved.status, 200);
  assert.equal(saved.body.failed.length, 0);
  const byFile = Object.fromEntries(saved.body.saved.map((s) => [s.file, s]));
  assert.equal(byFile["p0001-01"].path, `library/${key}/${save}/p0001-01.jpg`);
  assert.equal(byFile["p0001-02"].path, `library/${key}/${save}/p0001-02.png`);
  assert.equal(byFile["p0001-02"].type, "image/png");
  assert.equal(byFile["p0002"].size, 3); // the 736px copy stood in for the refused original
  assert.equal(byFile["p0001-01"].thumb, `library/${key}/${save}/thumbs/p0001-01.jpg`);

  const finish = await call({
    action: "finish",
    key,
    save,
    title: "Social media strategy",
    owner: "hheyjo",
    source: "https://www.pinterest.com/hheyjo/social-media-strategy/",
    pins: [
      { title: "", files: [
        { name: "Pin 01 - 01.jpg", ...byFile["p0001-01"] },
        { name: "Pin 01 - 02.png", ...byFile["p0001-02"] },
      ] },
      { title: "Hooks", files: [{ name: "Pin 02.jpg", ...byFile["p0002"] }] },
    ],
  });
  assert.equal(finish.status, 200);
  assert.equal(finish.body.board.count, 3);
  assert.equal(finish.body.removed, 0);

  const listed = (await call({ action: "list" })).body.boards;
  assert.equal(listed.length, 1);
  assert.equal(listed[0].title, "Social media strategy");
  assert.equal(listed[0].cover, `library/${key}/${save}/thumbs/p0001-01.jpg`);
  assert.equal(listed[0].bytes, 6 + 5 + 3);

  const board = (await call({ action: "board", key })).body;
  assert.equal(board.save, save);
  assert.deepEqual(board.pins.map((p) => p.files.map((f) => f.name)), [["Pin 01 - 01.jpg", "Pin 01 - 02.png"], ["Pin 02.jpg"]]);

  const file = await handleFile(new Request(`http://x/api/file?path=${encodeURIComponent(byFile["p0001-02"].path)}`, { headers: { cookie } }), env, blob);
  assert.equal(file.status, 200);
  assert.equal(file.headers.get("content-type"), "image/png");
  assert.deepEqual(new Uint8Array(await file.arrayBuffer()), new Uint8Array([137, 80, 78, 71, 1]));

  const removed = await call({ action: "delete", key });
  assert.equal(removed.body.removed, 7); // 3 files, 3 previews, board.json
  assert.equal(blob.files.size, 0);
  assert.deepEqual((await call({ action: "list" })).body, { boards: [] });
});

test("saving again writes fresh names and drops the old copy only at the end", async () => {
  const { blob, call } = await setup();
  const first = await saveBoard(call, "b", ["https://i.pinimg.com/originals/aa/bb/cc/a1b2.jpg"]);
  const oldPaths = [...blob.files.keys()];
  assert.equal(oldPaths.length, 3); // file, preview, board.json

  // Mid-way through the second save, the first copy is still what the Library shows.
  const { body: { save } } = await call({ action: "start", key: "b" });
  assert.notEqual(save, first.save);
  await call({ action: "save", key: "b", save, items: [{ url: "https://i.pinimg.com/originals/aa/bb/cc/c3d4.png", file: "p0001" }] });
  assert.equal((await call({ action: "board", key: "b" })).body.save, first.save);

  const saved = (await call({ action: "save", key: "b", save, items: [{ url: "https://i.pinimg.com/originals/aa/bb/cc/a1b2.jpg", file: "p0002" }] })).body.saved;
  const finish = await call({ action: "finish", key: "b", save, title: "Board", pins: [{ files: saved.map((s) => ({ name: "x.jpg", ...s })) }] });
  assert.equal(finish.body.removed, 3);
  assert.equal((await call({ action: "board", key: "b" })).body.save, save);
  for (const path of blob.files.keys()) assert.ok(path.startsWith(`library/b/${save}/`), path);
  for (const path of oldPaths) assert.ok(!blob.files.has(path), path);
});

test("a stopped save can be discarded without touching the saved copy", async () => {
  const { blob, call } = await setup();
  const first = await saveBoard(call, "b", ["https://i.pinimg.com/originals/aa/bb/cc/a1b2.jpg"]);
  const { body: { save } } = await call({ action: "start", key: "b" });
  await call({ action: "save", key: "b", save, items: [{ url: "https://i.pinimg.com/originals/aa/bb/cc/a1b2.jpg", file: "p0001" }] });
  assert.equal(blob.files.size, 5);
  assert.equal((await call({ action: "discard", key: "b", save })).body.removed, 2);
  assert.equal(blob.files.size, 3);
  assert.equal((await call({ action: "board", key: "b" })).body.save, first.save);
});

test("boards saved before saves had their own folder still open and get replaced", async () => {
  const { blob, call } = await setup();
  const old = { key: "b", title: "Old board", savedAt: "2027-01-01T00:00:00Z", count: 1, bytes: 3, cover: "library/b/p1.jpg",
    pins: [{ title: "", files: [{ name: "Pin 1.jpg", path: "library/b/p1.jpg", thumb: null, type: "image/jpeg", size: 3 }] }] };
  await blob.put("library/b/p1.jpg", new Uint8Array([1, 2, 3]), { access: "private", contentType: "image/jpeg" });
  await blob.put("library/b/board.json", JSON.stringify(old), { access: "private", contentType: "application/json" });
  assert.equal((await call({ action: "list" })).body.boards[0].title, "Old board");

  const { save, finish } = await saveBoard(call, "b", ["https://i.pinimg.com/originals/aa/bb/cc/a1b2.jpg"]);
  assert.equal(finish.body.removed, 2);
  assert.ok(!blob.files.has("library/b/board.json"));
  assert.equal((await call({ action: "board", key: "b" })).body.save, save);
});

test("the Library turns away strangers and odd requests", async () => {
  const blob = createFakeBlob();
  const cookie = await unlockCookie();
  const call = (body, headers = { cookie }) =>
    handleLibrary(postJson("http://x/api/library", body, headers), env, { blob, fetchImpl: async () => new Response("x") });

  assert.equal((await call({ action: "list" }, {})).status, 401);
  assert.equal((await call({ action: "save", key: "../x", save: "abc123", items: [] })).status, 400);
  assert.equal((await call({ action: "save", key: "ok", items: [{ url: "https://i.pinimg.com/originals/a.jpg", file: "a" }] })).status, 400);
  assert.equal((await call({ action: "save", key: "ok", save: "abc123", items: [{ url: "https://evil.example/a.jpg", file: "a" }] })).status, 400);
  assert.equal((await call({ action: "save", key: "ok", save: "abc123", items: [{ url: "https://i.pinimg.com/originals/a.jpg", file: "../a" }] })).status, 400);
  assert.equal((await call({ action: "finish", key: "ok", save: "abc123", pins: [{ files: [{ path: "library/other/abc123/p1.jpg" }] }] })).status, 400);
  assert.equal((await call({ action: "finish", key: "ok", save: "abc123", pins: [{ files: [{ path: "library/ok/zzz999/p1.jpg" }] }] })).status, 400);
  assert.equal((await call({ action: "board", key: "missing" })).status, 404);

  const file = (path, headers = { cookie }) => handleFile(new Request(`http://x/api/file?path=${encodeURIComponent(path)}`, { headers }), env, blob);
  assert.equal((await file("library/x/abc123/p1.jpg", {})).status, 401);
  assert.equal((await file("../../etc/passwd")).status, 400);
  assert.equal((await file("library/x/abc123/p1.jpg")).status, 404);
  assert.equal((await handleLibrary(postJson("http://x/api/library", { action: "list" }, { cookie }), env, {})).status, 503);
});
