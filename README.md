# Turtle Browser

A real web browser that runs on a server and shows up on any device.

Chromium runs on the server (a cloud host such as Render, or your own computer). The Turtle Browser page streams its picture to you and sends your clicks, touches and typing back. Sites open **inside** Turtle Browser, with tabs, an address bar, back and forward, bookmarks and history. Nothing sends you off to Google or another app, and sites that refuse to be embedded in an iframe work, because no iframe is involved.

## What it does

- Tabs, address bar, back / forward / reload, loading bar, site icons
- Type a web address, or type words to search (DuckDuckGo by default; Bing, Brave and Google are in Settings)
- Start page with your bookmarks; bookmarks, history and open tabs are remembered
- Mouse, keyboard, copy and paste on computers; touch scrolling, pinch and the on-screen keyboard on tablets and phones
- Links that open a new window become a new tab; page pop-up messages (alert / confirm / prompt) are shown
- Open it from several devices at once and they share the same tabs
- Add it to an iPad or phone home screen (Share → Add to Home Screen) to use it full screen

## Run it on your own computer

You need [Node.js](https://nodejs.org) 22.12 or newer.

```bash
npm install
```

```bash
npm start
```

Then open <http://localhost:3000>. `npm install` also downloads the Chromium build that Turtle Browser drives (about 280 MB). On a Linux machine that lacks them, it downloads fonts for Chinese, Japanese, Korean, Arabic, Hebrew, Thai, Hindi and emoji as well (about 55 MB), because pages are drawn on the server and need its fonts.

With no access code set, only that computer can open it. To use it from another device on your network, start it with a code and open `http://<your computer's address>:3000` on the other device.

On macOS or Linux:

```bash
ACCESS_CODE=pick-something-long npm start
```

On Windows (PowerShell):

```powershell
$env:ACCESS_CODE="pick-something-long"; npm start
```

Your computer's address is the "IPv4 Address" that `ipconfig` shows on Windows (`ip addr` or System Settings elsewhere); it usually looks like `192.168.1.23`. If Windows asks whether Node.js may be reached on private networks, allow it. The computer has to stay on, with that window open, while you use it.

Two things differ from a cloud host when you use it this way, because the address is plain `http`: copying text out of a page to your device's clipboard does not work, and the bookmarklet does not work on `https` websites (browsers refuse to mix the two). Opening the address directly works normally.

Settings can also go in a file named `.env` (one `NAME=value` per line), started with `node --env-file=.env server.js`.

If the Chromium download is blocked where you are, install with `PUPPETEER_SKIP_DOWNLOAD=1 npm install` and point `CHROMIUM_PATH` at a Chrome or Chromium you already have.

## Run it on Render

| Setting | Value |
| --- | --- |
| Runtime | Node |
| Build command | `yarn install` (or `npm install`) |
| Start command | `yarn start` (or `npm start`) |
| Health check path | `/api/health` |

Set one environment variable: `ACCESS_CODE`, the code you type to unlock the browser. Without it the server makes up a new code on every start and prints it in the logs.

Render's free plan has 512 MB of memory and a small share of a CPU, so Turtle Browser switches itself to low-power mode there: fewer tabs stay awake, the picture is plainer, and the browser engine shuts down a few minutes after you leave. Pages load noticeably slower than on your own computer, and heavy sites can run out of memory. A paid instance removes most of that.

## Settings

All optional. Set them as environment variables.

| Variable | Default | What it does |
| --- | --- | --- |
| `ACCESS_CODE` | none | Code needed to open the browser. Required for anything reachable from the internet. |
| `PORT` | `3000` | Port to listen on. Cloud hosts set this themselves. |
| `HOST` | see text | Address to listen on. `127.0.0.1` when no code is set, otherwise `0.0.0.0`. |
| `SEARCH_ENGINE` | `duckduckgo` | Default search: `duckduckgo`, `bing`, `brave` or `google`. Can be changed in Settings. |
| `SAFE_BROWSING` | `on` | Family filter: looks sites up through Cloudflare's family DNS, which refuses known malware and adult sites, and asks search engines for safe results. `off` disables it. |
| `BLOCK_ADS` | `on` | Blocks a short list of the busiest ad and tracker hosts. Saves memory and CPU. |
| `ALLOW_PRIVATE_NETWORK` | `off` | Lets pages on private addresses (`localhost`, `192.168.x.x`, ...) be opened. Only turn on when running on your own computer. |
| `LOW_POWER` | automatic | `on` or `off` to override the automatic choice (on when the server has about 1 GB of memory or less). |
| `MAX_TABS` | 12 (6 low-power) | Most tabs that can be open. |
| `MAX_LIVE_TABS` | 6 (2 low-power) | Most tabs kept loaded. Others go to sleep and reload when you return. |
| `IDLE_SHUTDOWN_MINUTES` | 20 (3 low-power) | Chromium is closed this long after the last device disconnects. Tabs are kept. |
| `STREAM_QUALITY` | 75 (60 low-power) | Picture quality, 20 to 95. |
| `STREAM_MAX_SCALE` | 2 (1 low-power) | Highest picture sharpness for high-resolution screens. |
| `CHROMIUM_PATH` | downloaded build | Use a specific Chrome or Chromium program. |
| `CHROMIUM_SANDBOX` | `auto` | `auto` tries Chromium's sandbox and falls back if the host does not allow it; `on` or `off` force it. |
| `CHROMIUM_ARGS` | none | Extra Chromium command-line switches, separated by spaces. |
| `PREWARM` | `on` | Start Chromium when the server starts, so the first page opens sooner. `off` waits for the first visitor. |
| `TURTLE_FONTS` | automatic | Read at install time. `all` always downloads the extra language fonts, `skip` never does. |
| `DATA_DIR` | `./data` | Where bookmarks, history and tabs are saved. |
| `FIREBASE_DATABASE_URL`, `FIREBASE_SERVICE_ACCOUNT` | none | Save to Firebase instead of the disk. See below. |
| `TRUST_PROXY` | automatic | Whether to trust the `X-Forwarded-For` header (on for cloud hosts). |

## Keeping bookmarks with Firebase (optional)

Free cloud instances lose their disk on every restart, so bookmarks, history and open tabs would be forgotten. Point Turtle Browser at a Firebase Realtime Database and they are kept there instead, under `turtleBrowser/profile`.

1. In the [Firebase console](https://console.firebase.google.com), open your project, go to **Build → Realtime Database** and create a database. Locked mode is fine.
2. Copy the database address shown at the top of that page (it ends in `firebaseio.com` or `firebasedatabase.app`). That is `FIREBASE_DATABASE_URL`.
3. Go to **Project settings → Service accounts → Generate new private key**. The contents of the file you get, all of it, is `FIREBASE_SERVICE_ACCOUNT`.
4. Add both as environment variables on the server (on Render: your service → Environment).

The service-account key is a password to your Firebase project. Put it only in the host's environment settings. Never commit it to GitHub or paste it into a chat.

## The bookmarklet

Opening the site directly (or from the home screen) is the simplest way in. There is also a bookmarklet: tap it on any web page and Turtle Browser is drawn into a panel on that page; tap it again, or the ✕ in its toolbar, to close it.

The bookmarklet does not open Turtle Browser's own page in a frame. The whole interface is added to the page you are on, and it talks to your server in the background. The server only accepts that when an access code is set.

The easy way to set it up: open Turtle Browser, choose **Bookmarklet** in the ⋮ menu (or go to `/bookmarklet` on your server), and follow the steps there. That page gives you the code with your server's address filled in, a button to copy it, and a box that turns green when you tap your new bookmark, so you know it was saved correctly.

By hand: make a bookmark, edit its address, and replace it with this, using your own server's address:

```
javascript:void((window.__turtleLoader=document.createElement('script')).src='https://YOUR-SERVICE.onrender.com/bookmarklet.js',document.documentElement.appendChild(window.__turtleLoader))
```

It is written without spaces, braces or % signs on purpose: phones' bookmark editors tend to re-write those, which silently breaks a bookmarklet.

What to know about it:

- **Use it on pages you trust.** The panel is walled off from the page underneath: that page's styles cannot change it, and it does not see ordinary clicks and typing in the panel. But the code still runs inside that page, so a site that set out to watch could read what you type, including the access code. Opening Turtle Browser's own address has no such exposure.
- **Sign-in is short there.** A sign-in made through the bookmarklet is kept for that browser tab only and lasts 12 hours.
- **It has to be a saved bookmark.** Safari refuses to run the code when it is pasted into the search bar ("JavaScript cannot be used this way").
- **Many sites refuse it.** A website can forbid scripts it did not send, and many large ones do. On those sites tapping the bookmark does nothing at all. That is the site's protection and cannot be switched off. Bookmarklets also do nothing on a blank start page. Use another website, or the direct address.
- **Some devices refuse it.** If the bookmark's address starts with `javascript:` and tapping it does nothing even on the setup page, that device does not let bookmarks run code.

## Good to know

- **Websites see the server, not you.** Pages are loaded from the server's internet connection and address. If you use a school or work network or device, its rules about what you may browse still apply to you; Turtle Browser is not for getting around them.
- **Use an access code.** Anyone who can open the page can browse as your server, so nothing reachable from the internet runs without a code. A few wrong guesses lock that visitor out for some minutes.
- **The server's own network is off limits.** Pages cannot be used to reach private addresses on the machine or network the server runs on, unless you allow it.
- **The family filter is best effort.** It depends on Cloudflare's lists and on the server being able to reach Cloudflare's DNS; the startup log says whether it can.
- **Whoever runs the server can see what is browsed there.** History and open tabs are saved on it (or in your Firebase).

## Limits

- No sound, and video is choppy: only pictures are streamed.
- No file downloads or uploads yet, and PDFs do not display.
- Some sites show "are you a robot" checks or refuse visitors coming from cloud servers.
- Right-click menus and long-press menus are not shown.
- Languages need fonts on the server. The install step adds the ones listed above; the startup log says which scripts the server can display. Other scripts may show as empty boxes.

## Tests

```bash
npm test
```

Runs the unit tests and, when Chromium is installed, end-to-end tests that start the server, browse a local test site through it and check that private addresses stay blocked.

## How it is put together

| File | Job |
| --- | --- |
| `server.js` | Web server and the WebSocket link between the page and the engine |
| `src/engine.js` | Starts Chromium and manages tabs, the picture stream and input |
| `src/egress-proxy.js`, `src/netguard.js` | The gate every page request passes: private-address blocking, family filter, ad blocking |
| `src/auth.js` | Access code and sign-in tokens |
| `src/store.js` | Saves bookmarks, history, settings and tabs (file or Firebase) |
| `src/urls.js` | Turns what you type into a web address or a search |
| `src/embed.js` | Builds `/bookmarklet.js`: the same interface wrapped to run inside another page |
| `src/config.js` | Reads the settings above |
| `scripts/install-browser.js` | Install step that makes sure Chromium is downloaded, also when the host reuses cached packages |
| `scripts/install-fonts.js` | Install step that downloads language fonts a bare server lacks |
| `public/` | The page itself: `index.html`, `app.css`, `app.js`, icons; and the bookmarklet setup page, `bookmarklet.html` |
