# browser.nvim

`browser.nvim` is a browser-native Neovim frontend. It renders Neovim's
external UI protocol to a canvas and sends browser input back through the
Neovim API. It is not a terminal emulator and does not allocate a TTY or PTY.

```text
browser canvas + input
        │ same-origin JSON/WebSocket
        ▼
replaceable Node bridge
        │ private authenticated loopback proxy
        ▼
per-session worker
        │ MessagePack-RPC over stdin/stdout pipes
        ▼
nvim --embed + nvim_ui_attach(ext_linegrid=true)
```

Each browser connection owns one worker and embedded Neovim process. Redraw
batches are applied in protocol order and painted only after Neovim's `flush`
event. In desktop-service mode, workers survive a bridge replacement and the
browser automatically reconnects to the same editor session.

## Features

- `ext_linegrid` rendering with 24-bit colors, highlight styles, cursor modes,
  scrolling, wide characters, damage-aware painting, and high-DPI canvas backing
- Neovide-inspired smooth vertical scrolling with a critically damped spring,
  immediate cursor positioning, interruption-safe retargeting, and
  automatic reduced-motion support
- keyboard notation, Unicode, IME composition, browser paste, mouse, focus,
  and responsive grid resizing through the dedicated Neovim UI API
- a streaming MessagePack-RPC client for fragmented and concatenated frames
- bounded input queues, WebSocket backpressure, and TERM-to-KILL child cleanup
- a pinned Nix package, development shell, and checks using Neovim and Chromium
- browser E2E tests against a real embedded Neovim and the installed Nix package
- restart-safe desktop sessions across NixOS service and package replacements

The initial UI deliberately uses Neovim's single composited line grid. Neovim
continues to compose splits, floating windows, messages, and command-line UI
into that grid. Externalized popup-menu or message widgets and browser
clipboard-provider synchronization are not implemented yet. Native browser paste
events are forwarded to Neovim while editing; Ctrl-V itself goes to Neovim.

The editor starts in **Neovim keys** mode: keyboard shortcuts delivered to the
page go to Neovim, including Ctrl-V for visual-block mode. **Ctrl+Shift+P**
toggles **Browser keys enabled**, releasing keyboard events to the browser
without sending typing, paste, or IME input to Neovim. Press the toggle again
to resume editing. Holding it does not repeatedly switch modes.

There is no floating keyboard menu or mode indicator. Configure the toggle in
`$XDG_CONFIG_HOME/browser-nvim/config.json` (default
`~/.config/browser-nvim/config.json`):

```json
{
  "keyboard": {
    "passthroughKey": "Ctrl+Shift+P"
  }
}
```

Use modifiers in order `Ctrl`, `Alt`, `Shift`, `Meta`, separated by `+`, followed
by an uppercase letter, digit, `Space`, or `F1`–`F24`. At least one of `Ctrl`,
`Alt`, or `Meta` is required. Choose a combination your browser and OS deliver
to the page, for example `Ctrl+Alt+Y`.

The daemon reads this file at startup, including when launched by the desktop
entry or NixOS user service. Restart the daemon and reload the browser page
after changes. Missing files use defaults; invalid JSON, unknown options, and
invalid shortcuts report an error naming the file. Old localStorage shortcuts
are ignored; every page starts in Neovim mode.

Following the [XDG Base Directory specification](https://specifications.freedesktop.org/basedir/latest/),
relative XDG paths are ignored. If no user file exists, the first available
`browser-nvim/config.json` in `$XDG_CONFIG_DIRS` (default `/etc/xdg`) is used.
Files are not merged. The HTTP configuration endpoint exposes only validated
frontend preferences, never daemon environment variables or filesystem paths.

Browser and OS shortcuts that never reach a webpage cannot be captured. If a
browser shortcut moves focus to the address bar or another tab, return focus to
the editor page before using its toggle. Browser mode releases keys; mouse
interaction with Neovim continues normally.

Smooth scrolling animates Neovim's flushed vertical `grid_scroll` regions and
semantic `win_viewport.scroll_delta` updates with a 300 ms spring response while
keeping the logical screen, cursor, and accessibility mirror on the newest
authoritative redraw. Confirmed repeated `j`/`k`, arrow, page, Ctrl-scroll, and
wheel input adds bounded source-specific velocity: sustained input accelerates,
release coasts briefly, and opposite input brakes before reversing. Raw browser
input never moves pixels by itself; an expiring intent must match Neovim's next
semantic viewport delta. It snaps directly to that redraw for reduced motion,
resizes, unsupported horizontal copies, and structurally incompatible updates.
Cursor cells move immediately to Neovim's authoritative position on each rendered
update, with no independent spring or typing animation. During smooth scrolling,
the cursor follows the same viewport offset as its text. Cursor-linked
grid decorations such as `CursorLine` and relative line numbers cross-fade while
the cursor moves, so configured redraws do not visually jump ahead of it.

Sessions start with `scrolloff=5`, so cursor-follow scrolling begins five lines
before the top or bottom edge instead of waiting for the cursor to reach it.
This is an override-friendly default: a user's Neovim configuration or a later
command-line argument can set another value. The bridge also defines
`g:browser_nvim` before startup files load so configuration can detect this UI.

This is a visual transition for the single composed `ext_linegrid`: Neovim may
also use `grid_scroll` for non-viewport cell copies. When a configuration forces
a full window repaint and omits that optional copy event, the bridge enriches the
semantic viewport delta with freshly queried Neovim API geometry after confirming
that it matches the prior window layout. Intersecting floating windows remain
stationary: the bridge identifies their composed rectangles and the browser masks
those pixels out of both moving snapshots. Layout transitions, failed geometry
checks, and batches that scroll multiple windows together snap instead of
translating ambiguous composed pixels. Independent multi-window animation would
require a future `ext_multigrid` renderer.

## Run

With Nix flakes enabled:

```sh
nix run . -- --clean
```

Then open <http://127.0.0.1:4173>. Arguments after `--` are passed to the
embedded Neovim after `--embed`. Omit `--clean` to use the normal Neovim
configuration from the server's environment.

The server accepts these optional environment variables:

| Variable | Default | Purpose |
| --- | --- | --- |
| `BROWSER_NVIM_HOST` | `127.0.0.1` | HTTP and WebSocket bind address |
| `BROWSER_NVIM_PORT` | `4173` | HTTP and WebSocket port |
| `BROWSER_NVIM_CWD` | current directory | Working directory for Neovim |
| `BROWSER_NVIM_NVIM` | `nvim` | Neovim executable; the Nix app supplies its pinned version |
| `BROWSER_NVIM_ARGS_JSON` | CLI arguments | JSON array replacing Neovim CLI arguments |
| `BROWSER_NVIM_STATIC_DIR` | `dist/client` | Built browser assets; set by the Nix app wrapper |
| `BROWSER_NVIM_ENABLE_TEST_API` | disabled | Enables test-only buffer/session diagnostics |
| `BROWSER_NVIM_MAX_SESSIONS` | `4` | Maximum simultaneous embedded Neovim sessions, from 1 to 32 |
| `BROWSER_NVIM_RUNTIME_DIR` | unset | Enables private desktop discovery; requires loopback host and port `0` |

## Desktop launcher

The renderer uses the browser's actual device-pixel ratio at every zoom level,
including zoom below 100%. Grid spacing is aligned to device pixels and cached
scrolling rows are copied without rescaling, avoiding an extra blur pass.
Font antialiasing still varies with the font, zoom, and display; this does not
require browser settings or extensions.

Desktop launches use a fresh `browser-nvim-<id>.localhost` hostname for each
window. Chromium/Helium store native zoom by hostname (not port), so these
addresses isolate zoom from other editor windows, browser-tty, and other local
apps. `.localhost` resolves to loopback in the browser; the daemon still binds
only its configured address. Authentication and restart-safe sessions are unchanged.
Reloading a window keeps its hostname and zoom. Use the launcher for each new
window: duplicating an existing URL deliberately shares its site's zoom.
Old `127.0.0.1` URLs still work, but retain the browser's shared-host zoom behavior.

Install the flake package, refresh the user service catalog, and launch an
editor window:

```sh
nix profile install .
systemctl --user daemon-reload
browser-nvim-launch
```

The package installs `browser-nvim-launch`, an XDG desktop entry named
**Browser Neovim**, and `browser-nvim.service`. The launcher asks the systemd
user manager to start or reuse the service, waits for its private endpoint, and
opens a new authenticated URL with `xdg-open`. Each opened browser window owns
its own embedded Neovim process; the loopback server remains available for
later windows until it is stopped:

```sh
systemctl --user status browser-nvim.service
systemctl --user stop browser-nvim.service
```

During a NixOS rebuild, systemd may replace the bridge because its Nix store
path changed. Active Neovim processes remain in private per-session workers.
The old bridge closes browsers with an explicit restart signal, the replacement
bridge reuses the private loopback endpoint identity, and each browser
reattaches to its original worker and requests a fresh full UI redraw. Buffers,
undo history, modes, and other in-process Neovim state therefore survive the
replacement. A worker exits immediately when its browser closes normally; a
disconnected restart worker is bounded by a two-minute reconnect grace period.

`nix run .#launch` exposes the same launcher when the user service is already
installed. Startup failures are written to stderr and sent through
`notify-send` when available.

### New-session links without browser controls

Use the CLI to start a new session or obtain a link, with no browser toolbar,
context-menu override, or reserved editor keybinding:

```sh
browser-nvim new                              # open with xdg-open
browser-nvim new --print-url                  # print only the link to stdout
browser-nvim new --copy-url                   # copy to the system clipboard
browser-nvim new --cwd ~/Projects/example --print-url
nix run . -- new --print-url                  # with the user service installed
```

These commands start or reuse the installed user service. The default directory
is the invoking shell's current directory; `--cwd` accepts absolute or relative
paths. Creating a link does not start Neovim or reserve a session slot. Opening
it creates a fresh editor in that directory, using the daemon's configured
Neovim executable and arguments. Each link has its own zoom-isolated hostname.
`--print-url` and `--copy-url` are mutually exclusive and do not open a browser.
Copying uses the packaged `wl-copy` on Wayland or `xclip` on X11, and requires
access to the graphical session's clipboard.

Inside a browser-nvim editor, run:

```vim
:BrowserNvimNewLink
```

This asynchronously copies a fresh link using Neovim's effective current
directory (including `:lcd`/`:tcd`) and reports success or failure inside Neovim.
It has no default keybinding. It requires the installed user service and a
graphical-session environment, just like the CLI; it does not open a browser.

Links are local-machine launch capabilities, **not remote sharing URLs or
bookmarks**. Each is single-use and expires five minutes after creation.
Unopened links also become invalid when the daemon restarts. The random ticket
is in the URL fragment, not a query parameter; it is removed from the address
bar before redemption. Merely fetching the HTML cannot consume it. The reusable
daemon authentication token is never embedded in a generated launch link.
Treat links as secrets until used or expired. If a link is used, expired, or
cannot launch a session (for example, the session limit is reached), create a
new one. Existing sessions retain the normal daemon-restart reconnection behavior.

### NixOS module

The flake exports `nixosModules.default`. Enabling it installs the desktop app
and declares an on-demand systemd user service; it does not run Neovim as a
system daemon or start the service at boot.

```nix
{
  inputs.browser-nvim.url = "github:hermetic-foundation/browser-nvim";

  outputs = { nixpkgs, browser-nvim, ... }: {
    nixosConfigurations.workstation = nixpkgs.lib.nixosSystem {
      system = "x86_64-linux";
      modules = [
        browser-nvim.nixosModules.default
        {
          services.browser-nvim = {
            enable = true;
            neovim = "/run/current-system/sw/bin/nvim";
            arguments = [ ]; # Load the normal user configuration.
            workingDirectory = "%h";
            maxSessions = 4;
          };
        }
      ];
    };
  };
}
```

The remaining `openCommand` option defaults to `xdg-open`. After applying the
configuration, log into a new graphical session so it receives the declarative
session environment, then choose Browser Neovim or run `browser-nvim-launch`.

### Desktop discovery and authentication

On its first start, desktop mode binds `127.0.0.1:0`, allowing the kernel to
choose an unused port. Later daemon generations reuse that private endpoint so
an already-open browser can reconnect after a service replacement.
The service creates `$XDG_RUNTIME_DIR/browser-nvim` with mode `0700`, holds an
exclusive process lock, and atomically publishes a mode-`0600` `endpoint.json`.
The launcher rejects malformed, oversized, wrong-owner, stale-process, or
unhealthy endpoint state before opening anything.

The launch URL carries a random 256-bit endpoint token only in its fragment. The client
immediately removes that fragment from browser history, keeps the token in
session storage, and authenticates the WebSocket through a subprotocol header.
The endpoint token and port persist only in a mode-`0600` identity file under
the mode-`0700` runtime directory so existing pages can survive replacement;
the health probe additionally requires a new per-startup nonce. Each worker has
an independent random token and mode-`0600` registry record. Same-origin checks,
loopback-only listeners, private ownership and mode validation, live-PID checks,
and the session limit remain enforced independently.

## Develop and verify

```sh
nix develop
npm ci
npm run dev
```

The Vite development server proxies `/api` to the concurrently running bridge;
use the URL it prints for live-reloading development. Build the production
client and server with `npm run build`.

The authoritative verification command is:

```sh
nix flake check -L
```

It builds the installable package, type-checks, lints, runs unit tests, and
drives Chromium through the installed package wrapper against a real Neovim
process. For a faster iteration inside `nix develop`, use `npm run check`.
The launch-link tests exercise the real X11 clipboard on an isolated Xvfb
display, all CLI output modes, directory inheritance, and the Neovim command.
The expiry E2E test waits five real minutes to verify the production lifetime;
there is no production timeout override just for testing.

The hermetic browser tests use `--clean` by default. The configuration-agnostic
scroll artifact tests can also exercise the system Neovim configuration without
changing the test code:

```sh
env -u NVIM \
BROWSER_NVIM_NVIM=/run/current-system/sw/bin/nvim \
BROWSER_NVIM_E2E_ARGS_JSON='[]' \
BROWSER_NVIM_E2E_CONFIGURED=1 \
nix develop -c npm exec -- playwright test tests/e2e/ui.spec.ts \
  -g 'tiles every interrupted|configured Treesitter context'
```

`BROWSER_NVIM_E2E_ARGS_JSON` replaces the E2E harness's default
`["--clean", "-n", "-i", "NONE"]` arguments. The tests inspect every sampled
animation canvas for an internal transparent seam while repeatedly interrupting
`j/k` cursor-follow and mouse-wheel scrolling in both directions. The configured
Treesitter-context case additionally checks every sampled upward frame for full
tiling and extra cursor-line trails while retaining screenshots for visual review.

### Frame profiling

Append `?profile` to the browser URL to enable bounded client-side performance
diagnostics. The profiler correlates animation-frame cadence and canvas work with
the redraw batches and rendered-line history synchronization that preceded each
frame. It is disabled by default, so normal sessions do not read extra clocks or
retain profiling samples.

From the browser console, reset a capture before an interaction and inspect it
after the scroll settles:

```js
window.__browserNvimPerformance.reset();
window.__browserNvimPerformance.snapshot();
```

The snapshot reports median, p95, and maximum timings, including the latency from
an animation callback to its completed canvas paint, plus per-frame grid, cell,
background-fill, glyph, decoration, actual highlight-lookup, and prepared drawing
style cache-hit counts. The same capture
is exercised by Playwright in `tests/e2e/performance.spec.ts` for both clean and
configured Neovim sessions.

Grid snapshots reuse unchanged grids and rows across redraw batches; cursor-only
updates no longer copy the complete viewport. The renderer prepares colors,
blending, fonts, and decoration styles once per highlight and palette revision.
Palette updates invalidate those styles and the scrolling atlas.

Reproduce the CPU benchmarks inside the pinned development environment:

```sh
nix develop -c node --import tsx scripts/benchmark-grid.ts
nix develop -c node --import tsx scripts/benchmark-renderer.ts
```

The grid benchmark measures 2,000 redraw/snapshot cycles with two 200×60 grids.
The renderer benchmark uses a recording-free fake canvas to isolate JavaScript
work; it excludes browser rasterization and GPU work. Both are diagnostic tools,
not timing assertions in CI. The installed-package browser tests verify cache
reuse, palette updates, editing, scrolling, and resizing alongside the existing
pixel-artifact and zoom checks.

## Security

The default loopback bind is intentional. A connected browser can control a
Neovim process with the server user's permissions, including invoking shell
commands through Neovim. If exposing the service beyond one trusted machine,
put it behind authentication and TLS and isolate the server process. Keep
`BROWSER_NVIM_ENABLE_TEST_API` disabled outside automated tests because that
endpoint exposes live buffer contents. WebSocket upgrades enforce same-origin
browser requests. Desktop service mode adds a private local capability token;
manually exposed network deployments still require independent authentication.

## License

MIT; see [LICENSE](LICENSE).
