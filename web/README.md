# Pindowloader web

A private web app for Pinterest boards. Paste a board link (the `pin.it` link
from Pinterest's Share button works), then:

- **Save to Library**: keep every picture, at original size, in your own cloud
  storage. It takes no space on your phone or computer, and you can open the
  board in the app any time.
- **Save to Photos** (iPhone) or **Download zip**: take the pictures out, from
  a new board or from the Library.

It runs on Vercel: a static page in `public/`, functions in `api/`, and a
private Vercel Blob store for the Library.

## How it works

- `api/pinterest.js` reads a board through Pinterest's own web API, one page
  at a time, the same way gallery-dl does (`lib/pinterest.js`).
- `api/library.js` saves a board server to server: it fetches each original
  from Pinterest and writes it to private storage with a small preview, then
  writes `board.json` listing the board's pins. Storage layout:
  `library/<owner--board>/p0001-01.jpg`, `.../thumbs/...`, `.../board.json`.
  Saving a board again replaces the earlier copy. Deleting removes all of it.
- `api/file.js` streams a saved file to the app. Nothing in storage is public.
- `api/image.js` relays a file from Pinterest to the page, because Pinterest's
  image server doesn't let web pages download images directly. When Pinterest
  refuses an original, it tries the other file types and then the 736px copy.
- On iPhone, **Save to Photos** hands the pictures to the share sheet in
  groups of about 40: tap the button, then **Save Images**. A web page can't
  write to Photos without that tap. If the share sheet refuses a group, it's
  split in half.
- **Download zip** builds the zip in the browser (`public/zip.js`). Files are
  named by board order: `Pin 07 - 03.jpg` is the 7th pin's 3rd slide. Pins that
  appear twice (a board's sections repeat its pins) are kept once.

## Who can use it

There is no password screen. Opening the personal link
`https://<site>/#key=<PASSCODE>` once makes that browser remember the device
(a private cookie, kept for 400 days). Anyone else sees a page saying the app
is private, with a small "Use the code instead" option. Every API request
checks the cookie (or an `x-passcode` header).

To sign every device out, change `PASSCODE` in the Vercel project's
Environment Variables and redeploy; then open the new personal link on your
own devices.

## Running it locally

Node 22 or newer:

```bash
npm install
```

```bash
PASSCODE=anything PD_FAKE_BLOB=1 node dev-server.js
```

`PD_FAKE_BLOB=1` keeps the Library in memory instead of Vercel Blob. Behind an
HTTPS proxy, add `NODE_USE_ENV_PROXY=1` (Node 22.21+). Open
`http://localhost:8787/#key=anything`.

```bash
npm test
```

The phone-sized browser tests need Playwright and take
`<baseUrl> <key> <boardLink> <outDir>`: `scripts/e2e.cjs` (private page,
unlock, zip), `scripts/e2e-photos.cjs` (Save to Photos with a stand-in share
sheet) and `scripts/e2e-library.cjs` (save, browse, zip and delete in the
Library; add `--keep` to leave the board saved). `scripts/live-check.mjs`
reads a real board from the command line, and `scripts/render-icons.cjs`
redraws the PNG icons from `public/icon.svg`.

## Limits

- Public boards and their sections. Secret boards need a login, which this
  doesn't do.
- Video pins are saved as MP4 when Pinterest offers one, otherwise as their
  cover image.
- Vercel charges for Blob storage and transfer beyond what the plan includes.
  A board of a few hundred pictures is around 50 MB.
- Pinterest's terms don't allow automated downloading. Keep this for your own
  boards and personal use, and keep the app private.

The Archivo font in `public/fonts` is under the SIL Open Font License
(`public/fonts/OFL.txt`).
