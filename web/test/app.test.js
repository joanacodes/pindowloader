import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { parsePinterestUrl, extractMedia, simplifyPin, PinterestError } from "../lib/pinterest.js";
import { handleApi, handleImage, mediaCandidates } from "../lib/handlers.js";
import { ZipWriter, crc32 } from "../public/zip.js";

// --- link parsing ------------------------------------------------------------

test("parses the kinds of links people paste", () => {
  const cases = [
    ["https://pin.it/1RtWN4T9R", { kind: "short", code: "1RtWN4T9R" }],
    ["pin.it/1RtWN4T9R", { kind: "short", code: "1RtWN4T9R" }],
    ["Look at this board https://pin.it/1RtWN4T9R", { kind: "short", code: "1RtWN4T9R" }],
    ["https://www.pinterest.com/hheyjo/social-media-strategy/?invite_code=abc&x=1",
      { kind: "board", user: "hheyjo", board: "social-media-strategy" }],
    ["https://fr.pinterest.com/hheyjo/layout/", { kind: "board", user: "hheyjo", board: "layout" }],
    ["https://www.pinterest.co.uk/hheyjo/layout", { kind: "board", user: "hheyjo", board: "layout" }],
    ["pinterest.com/hheyjo/layout/", { kind: "board", user: "hheyjo", board: "layout" }],
    ["hheyjo/layout", { kind: "board", user: "hheyjo", board: "layout" }],
    ["https://www.pinterest.com/hheyjo/social-media-strategy/latest/",
      { kind: "section", user: "hheyjo", board: "social-media-strategy", section: "latest" }],
    ["https://www.pinterest.com/hheyjo/layout/_tools/more-ideas/",
      { kind: "board", user: "hheyjo", board: "layout" }],
    ["https://www.pinterest.com/pin/685673112064227672/", { kind: "pin", id: "685673112064227672" }],
    ["https://www.pinterest.com/hheyjo/caf%C3%A9-ideas/", { kind: "board", user: "hheyjo", board: "café-ideas" }],
  ];
  for (const [input, expected] of cases) assert.deepEqual(parsePinterestUrl(input), expected, input);
});

test("rejects links that aren't boards", () => {
  for (const input of ["", "https://example.com/a/b", "https://notpinterest.com/a/b",
    "https://www.pinterest.com/", "https://www.pinterest.com/search/pins/?q=x", "hello"]) {
    assert.throws(() => parsePinterestUrl(input), PinterestError, input);
  }
  for (const input of ["https://www.pinterest.com/hheyjo/", "https://www.pinterest.com/hheyjo/_saved/"]) {
    assert.throws(() => parsePinterestUrl(input), (e) => e.code === "profile_link", input);
  }
});

// --- media extraction --------------------------------------------------------

const orig = (id) => ({ orig: { url: `https://i.pinimg.com/originals/aa/bb/cc/${id}.jpg` } });

test("image pin gives its original", () => {
  assert.deepEqual(extractMedia({ images: orig("one") }), [
    { url: "https://i.pinimg.com/originals/aa/bb/cc/one.jpg", kind: "image" },
  ]);
});

test("story pin gives every page, skipping text and stickers", () => {
  const pin = {
    images: orig("cover"),
    story_pin_data: {
      pages: [
        { blocks: [{ type: "story_pin_image_block", image: { images: { originals: { url: "https://i.pinimg.com/originals/11/22/33/p1.png" } } } }] },
        { blocks: [{ type: "story_pin_paragraph_block", text: "hi" }, { type: "story_pin_image_block", image_signature: "abcdef0123" }] },
        { blocks: [{ type: "story_pin_video_block", video: { video_list: {
          V_HLSV4: { url: "https://v1.pinimg.com/videos/x.m3u8", width: 1080 },
          V_720P: { url: "https://v1.pinimg.com/videos/x_720.mp4", width: 720 },
        } } }, { type: "story_pin_static_sticker_block" }] },
      ],
    },
  };
  assert.deepEqual(extractMedia(pin), [
    { url: "https://i.pinimg.com/originals/11/22/33/p1.png", kind: "image" },
    { url: "https://i.pinimg.com/originals/ab/cd/ef/abcdef0123.jpg", kind: "image" },
    { url: "https://v1.pinimg.com/videos/x_720.mp4", kind: "video" },
  ]);
});

test("single-page story uses the pin's original", () => {
  const pin = { images: orig("cover"), story_pin_data: { pages: [{ blocks: [{ type: "story_pin_image_block", image_signature: "ffeedd" }] }] } };
  assert.deepEqual(extractMedia(pin), [{ url: "https://i.pinimg.com/originals/aa/bb/cc/cover.jpg", kind: "image" }]);
});

test("carousel slots are upgraded to originals", () => {
  const pin = { carousel_data: { carousel_slots: [
    { id: "1", images: { "736x": { url: "https://i.pinimg.com/736x/12/34/56/s1.jpg" } } },
    { id: "2", images: { "474x": { url: "https://i.pinimg.com/474x/12/34/56/s2.jpg" } } },
  ] } };
  assert.deepEqual(extractMedia(pin).map((m) => m.url), [
    "https://i.pinimg.com/originals/12/34/56/s1.jpg",
    "https://i.pinimg.com/originals/12/34/56/s2.jpg",
  ]);
});

test("video pins prefer an mp4, else fall back to the cover image", () => {
  assert.deepEqual(extractMedia({ images: orig("c"), videos: { video_list: { V_720P: { url: "https://v1.pinimg.com/v.mp4", width: 720 } } } }),
    [{ url: "https://v1.pinimg.com/v.mp4", kind: "video" }]);
  assert.deepEqual(extractMedia({ images: orig("c"), videos: { video_list: { V_HLSV4: { url: "https://v1.pinimg.com/v.m3u8" } } } }),
    [{ url: "https://i.pinimg.com/originals/aa/bb/cc/c.jpg", kind: "image" }]);
});

test("simplifyPin picks a thumbnail", () => {
  const pin = simplifyPin({ id: 5, title: " Hooks ", images: { ...orig("x"), "236x": { url: "https://i.pinimg.com/236x/aa/bb/cc/x.jpg" } } });
  assert.equal(pin.id, "5");
  assert.equal(pin.title, "Hooks");
  assert.equal(pin.thumb, "https://i.pinimg.com/236x/aa/bb/cc/x.jpg");
});

// --- API and image relay -----------------------------------------------------

const post = (body, passcode) => new Request("http://x/api/pinterest", {
  method: "POST",
  headers: { "content-type": "application/json", ...(passcode ? { "x-passcode": passcode } : {}) },
  body: JSON.stringify(body),
});

test("API refuses without the right passcode", async () => {
  assert.equal((await handleApi(post({ action: "ping" }, "x"), {})).status, 503);
  assert.equal((await handleApi(post({ action: "ping" }), { PASSCODE: "secret" })).status, 401);
  assert.equal((await handleApi(post({ action: "ping" }, "secreT"), { PASSCODE: "secret" })).status, 401);
  assert.equal((await handleApi(post({ action: "ping" }, "secret"), { PASSCODE: "secret" })).status, 200);
});

test("API explains bad links", async () => {
  const res = await handleApi(post({ action: "open", url: "https://example.com/a/b" }, "s"), { PASSCODE: "s" });
  assert.equal(res.status, 400);
  assert.equal((await res.json()).code, "not_pinterest");
});

test("image relay only fetches Pinterest files", async () => {
  const req = (u, passcode = "s") => new Request(`http://x/api/image?u=${encodeURIComponent(u)}`, { headers: { "x-passcode": passcode } });
  let fetched = 0;
  const fakeFetch = async () => { fetched++; return new Response("x"); };
  assert.equal((await handleImage(req("https://evil.example/a.jpg"), { PASSCODE: "s" }, fakeFetch)).status, 400);
  assert.equal((await handleImage(req("http://i.pinimg.com/a.jpg"), { PASSCODE: "s" }, fakeFetch)).status, 400);
  assert.equal((await handleImage(req("https://i.pinimg.com/a.jpg", "no"), { PASSCODE: "s" }, fakeFetch)).status, 401);
  assert.equal(fetched, 0);
});

test("image relay falls back when the original is refused", async () => {
  const tried = [];
  const fakeFetch = async (url) => {
    tried.push(url);
    return url.includes("/736x/")
      ? new Response(new Uint8Array([1, 2, 3]), { headers: { "content-type": "image/jpeg" } })
      : new Response("denied", { status: 403 });
  };
  const u = "https://i.pinimg.com/originals/3e/ae/e3/3eaee3af.jpg";
  const res = await handleImage(new Request(`http://x/api/image?u=${encodeURIComponent(u)}`, { headers: { "x-passcode": "s" } }), { PASSCODE: "s" }, fakeFetch);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("x-source-url"), "https://i.pinimg.com/736x/3e/ae/e3/3eaee3af.jpg");
  assert.deepEqual(new Uint8Array(await res.arrayBuffer()), new Uint8Array([1, 2, 3]));
  assert.deepEqual(tried, mediaCandidates(u));
  assert.equal(tried.length, 4); // original, .png, .webp, 736x
});

// --- zip ---------------------------------------------------------------------

test("crc32 matches the standard check value", () => {
  assert.equal(crc32(new TextEncoder().encode("123456789")), 0xcbf43926);
});

test("zip opens with a standard unzipper and keeps names and bytes", async () => {
  const zip = new ZipWriter(new Date(2026, 11, 29, 10, 30, 0));
  const a = new Uint8Array(70000).map((_, i) => i % 251);
  const b = new TextEncoder().encode("hello");
  assert.equal(zip.add("Board é/Pin 01 - 01.jpg", a), "Board é/Pin 01 - 01.jpg");
  assert.equal(zip.add("Board é/Pin 01 - 01.jpg", b), "Board é/Pin 01 - 01 (2).jpg");
  const bytes = new Uint8Array(await zip.finish().arrayBuffer());
  const dir = mkdtempSync(join(tmpdir(), "zip-"));
  const path = join(dir, "t.zip");
  writeFileSync(path, bytes);
  const out = execFileSync("python3", ["-I", "-c", `
import zipfile, sys, hashlib
z = zipfile.ZipFile(sys.argv[1])
assert z.testzip() is None
for i in z.infolist():
    print(i.filename, i.file_size, hashlib.sha256(z.read(i)).hexdigest()[:12], i.date_time)
`, path]).toString().trim().split("\n");
  const sha = (u8) => execFileSync("python3", ["-I", "-c", "import sys,hashlib;print(hashlib.sha256(sys.stdin.buffer.read()).hexdigest()[:12])"], { input: u8 }).toString().trim();
  assert.equal(out[0], `Board é/Pin 01 - 01.jpg 70000 ${sha(a)} (2026, 12, 29, 10, 30, 0)`);
  assert.equal(out[1], `Board é/Pin 01 - 01 (2).jpg 5 ${sha(b)} (2026, 12, 29, 10, 30, 0)`);
});
