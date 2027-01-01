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
  assert.ok(isLibraryPath("library/hheyjo--x/p0001-01.jpg"));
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

test("save, list, open, read back and delete a board", async () => {
  const blob = createFakeBlob();
  const { fetchImpl } = fakePinterest();
  const cookie = await unlockCookie();
  const call = async (body) => {
    const res = await handleLibrary(postJson("http://x/api/library", body, { cookie }), env, { blob, fetchImpl });
    return { status: res.status, body: await res.json() };
  };
  const key = "hheyjo--social-media-strategy";

  assert.deepEqual((await call({ action: "list" })).body, { boards: [] });
  assert.equal((await call({ action: "start", key })).status, 200);

  const saved = await call({
    action: "save",
    key,
    items: [
      { url: "https://i.pinimg.com/originals/aa/bb/cc/a1b2.jpg", file: "p0001-01" },
      { url: "https://i.pinimg.com/originals/aa/bb/cc/c3d4.png", file: "p0001-02" },
      { url: "https://i.pinimg.com/originals/aa/bb/cc/e5f6.jpg", file: "p0002" },
    ],
  });
  assert.equal(saved.status, 200);
  assert.equal(saved.body.failed.length, 0);
  const byFile = Object.fromEntries(saved.body.saved.map((s) => [s.file, s]));
  assert.equal(byFile["p0001-01"].path, `library/${key}/p0001-01.jpg`);
  assert.equal(byFile["p0001-02"].path, `library/${key}/p0001-02.png`);
  assert.equal(byFile["p0001-02"].type, "image/png");
  assert.equal(byFile["p0002"].size, 3); // the 736px copy stood in for the refused original
  assert.equal(byFile["p0001-01"].thumb, `library/${key}/thumbs/p0001-01.jpg`);

  const finish = await call({
    action: "finish",
    key,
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

  const listed = (await call({ action: "list" })).body.boards;
  assert.equal(listed.length, 1);
  assert.equal(listed[0].title, "Social media strategy");
  assert.equal(listed[0].cover, `library/${key}/thumbs/p0001-01.jpg`);
  assert.equal(listed[0].bytes, 6 + 5 + 3);

  const board = (await call({ action: "board", key })).body;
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

test("the Library turns away strangers and odd requests", async () => {
  const blob = createFakeBlob();
  const cookie = await unlockCookie();
  const call = (body, headers = { cookie }) =>
    handleLibrary(postJson("http://x/api/library", body, headers), env, { blob, fetchImpl: async () => new Response("x") });

  assert.equal((await call({ action: "list" }, {})).status, 401);
  assert.equal((await call({ action: "save", key: "../x", items: [] })).status, 400);
  assert.equal((await call({ action: "save", key: "ok", items: [{ url: "https://evil.example/a.jpg", file: "a" }] })).status, 400);
  assert.equal((await call({ action: "save", key: "ok", items: [{ url: "https://i.pinimg.com/originals/a.jpg", file: "../a" }] })).status, 400);
  assert.equal((await call({ action: "finish", key: "ok", pins: [{ files: [{ path: "library/other/p1.jpg" }] }] })).status, 400);
  assert.equal((await call({ action: "board", key: "missing" })).status, 404);

  const file = (path, headers = { cookie }) => handleFile(new Request(`http://x/api/file?path=${encodeURIComponent(path)}`, { headers }), env, blob);
  assert.equal((await file("library/x/p1.jpg", {})).status, 401);
  assert.equal((await file("../../etc/passwd")).status, 400);
  assert.equal((await file("library/x/p1.jpg")).status, 404);
  assert.equal((await handleLibrary(postJson("http://x/api/library", { action: "list" }, { cookie }), env, {})).status, 503);
});

test("saving again replaces the earlier copy", async () => {
  const blob = createFakeBlob();
  const { fetchImpl } = fakePinterest();
  const cookie = await unlockCookie();
  const call = (body) => handleLibrary(postJson("http://x/api/library", body, { cookie }), env, { blob, fetchImpl });
  await call({ action: "save", key: "b", items: [{ url: "https://i.pinimg.com/originals/aa/bb/cc/a1b2.jpg", file: "p0001" }] });
  assert.equal(blob.files.size, 2);
  const res = await call({ action: "start", key: "b" });
  assert.equal((await res.json()).removed, 2);
  assert.equal(blob.files.size, 0);
});
