// Reads a real board end to end with lib/pinterest.js and prints a summary.
// Usage: NODE_USE_ENV_PROXY=1 node scripts/live-check.mjs <link> [--json out.json]
import { writeFile } from "node:fs/promises";
import * as P from "../lib/pinterest.js";

const [, , link, flag, out] = process.argv;
let target = P.parsePinterestUrl(link);
if (target.kind === "short") {
  const location = await P.resolveShortLink(target.code);
  console.log("short link ->", location);
  target = P.parsePinterestUrl(location);
}
console.log("target:", target);

const all = [];
const seen = new Set();
let duplicates = 0;
function add(pins, source) {
  for (const raw of pins) {
    const pin = P.simplifyPin(raw);
    const key = pin.media.map((m) => m.url).join("|") || `id:${pin.id}`;
    if (seen.has(key)) {
      duplicates++;
      continue;
    }
    seen.add(key);
    all.push({ ...pin, source });
  }
}

async function drain(fn, id, source) {
  let next = null;
  let pages = 0;
  do {
    const res = await fn(id, next);
    add(res.pins, source);
    next = res.next;
    pages++;
  } while (next);
  return pages;
}

if (target.kind === "board") {
  const board = await P.getBoard(target.user, target.board);
  console.log("board:", board);
  console.log("feed pages:", await drain(P.boardPinsPage, board.id, "board"));
  if (board.sectionCount) {
    let next = null;
    do {
      const res = await P.boardSectionsPage(board.id, next);
      for (const s of res.sections) {
        console.log("section:", s, "pages:", await drain(P.sectionPinsPage, s.id, s.title));
      }
      next = res.next;
    } while (next);
  }
} else if (target.kind === "section") {
  const section = await P.getSection(target.user, target.board, target.section);
  console.log("section:", section);
  console.log("pages:", await drain(P.sectionPinsPage, section.id, section.title));
} else if (target.kind === "pin") {
  add([await P.getPin(target.id)], "pin");
}

const files = all.reduce((n, p) => n + p.media.length, 0);
const kinds = all.flatMap((p) => p.media.map((m) => m.kind)).reduce((a, k) => ((a[k] = (a[k] || 0) + 1), a), {});
console.log(`unique pins: ${all.length}  files: ${files}  kinds: ${JSON.stringify(kinds)}  duplicates skipped: ${duplicates}`);
console.log("pins without files:", all.filter((p) => !p.media.length).map((p) => p.id));
console.log("first pin:", JSON.stringify(all[0]).slice(0, 300));
if (flag === "--json" && out) await writeFile(out, JSON.stringify(all, null, 1));
