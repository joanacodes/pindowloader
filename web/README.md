# Pindowloader web

A private web page for saving a whole Pinterest board from your phone. Paste a
board link (the `pin.it` link from Pinterest's Share button works), check the
pins, tap **Download all**, and save one zip with every image at original size.

It runs on Vercel: a static page in `public/` and two small functions in `api/`.

## How it works

- `api/pinterest.js` reads the board through Pinterest's own web API, one page
  at a time, the same way gallery-dl does (`lib/pinterest.js`).
- `api/image.js` fetches each file for the page, because Pinterest's image
  server doesn't let web pages download images directly. When Pinterest
  refuses an original, it tries the other file types and then the 736px copy.
- On iPhone, **Save to Photos** fetches the images in groups of about 40 and
  hands each group to the share sheet: tap the button, then **Save Images**,
  and they go into the Photos app. If the share sheet refuses a group, it's
  split in half. A web page can't write to Photos without that tap.
- Elsewhere (and on iPhone, as a second option) the page builds a zip in the
  browser (`public/zip.js`). Files are named by board order: `Pin 07 - 03.jpg`
  is the 7th pin's 3rd slide. Pins that appear twice (a board's sections
  repeat its pins) are saved once.
- Every request needs the passcode stored in the `PASSCODE` environment variable.

## Using it

Open the site and enter the passcode, or open `https://<site>/#key=<passcode>`
once to set it. The phone remembers it.

To keep it on your home screen: in Safari, Share, then Add to Home Screen
(iPhone); in Chrome, the menu, then Install app (Android). On Android you can
then share a board from the Pinterest app straight to Pindowloader.

## Changing the passcode

In Vercel, open the project, then Settings, Environment Variables, edit
`PASSCODE`, and redeploy.

## Running it locally

Node 20 or newer, no dependencies:

```bash
PASSCODE=anything node dev-server.js
```

Behind an HTTPS proxy, add `NODE_USE_ENV_PROXY=1` (Node 22.21+). Tests:

```bash
npm test
```

```bash
node scripts/e2e.cjs http://localhost:8787 anything https://pin.it/XXXX /tmp/out
```

The second one drives the page in a phone-sized browser and needs Playwright;
`scripts/e2e-photos.cjs` (same arguments) does the same for Save to Photos
with a stand-in share sheet.
`scripts/live-check.mjs` reads a real board from the command line, and
`scripts/render-icons.cjs` redraws the PNG icons from `public/icon.svg`.

## Limits

- Public boards and their sections. Secret boards need a login, which this
  doesn't do.
- Video pins are saved as MP4 when Pinterest offers one, otherwise as their
  cover image.
- Big boards are split into zips of about 200 MB so the phone doesn't run out
  of memory.
- Pinterest's terms don't allow automated downloading. Keep this for your own
  boards and personal use, and keep the site private.

The Archivo font in `public/fonts` is under the SIL Open Font License
(`public/fonts/OFL.txt`).
