# CodePair — project report

**Date:** 12 December 2026
**Version:** 0.9.0 (`package.json`), on branch `main`
**Commit:** `284c971 docs: finalize v0.9.0 release documentation`
**Tree:** 27 modified files and 10 untracked entries, not committed
**Platform seen:** macOS arm64, Node 22, npm 10.9.4

This report describes the project as it is in the working tree, not only the last
release. It separates what was checked from what was not.

---

## 1. What CodePair is

CodePair is a **local-host collaborative IDE**. One computer, the Host, runs a small
Node daemon. The daemon gives a browser app access to real project folders and a real
terminal. Other people open a link, pass the Host's entry checks, and then work in the
same files.

Nothing is simulated:

- Files are read and written on the Host disk.
- The terminal is a real `node-pty` shell process.
- Editing uses a real Yjs CRDT over authenticated WebSockets.
- Calls use the browser's own `RTCPeerConnection`.
- There is no cloud service in the middle and no database. Files on disk are the
  source of truth.

**Main use cases:** pair programming, code review, and technical interviews. The app
also supports a public tunnel for people who are not on the same network.

---

## 2. Status at a glance

| Area | State |
| --- | --- |
| Server, client, build | Builds and typechecks clean (last run in this work) |
| Server tests | **266 tests in 19 files, all pass** (re-run for this report) |
| Browser test harness | 28 checks committed; last full run reported 28/28 at 0.9.0 |
| Feature work since 0.9.0 | Built in the working tree, **not committed** |
| Live daemon | **Not running** at report time (port 7440 does not answer) |
| Public tunnel | None live; the old URL died with the daemon |
| Windows | Not supported or verified |

---

## 3. Feature inventory

### 3.1 Guest workspace

| Feature | Behaviour |
| --- | --- |
| File tree | Real folders, lazy loading, hidden names filtered |
| Editor | Monaco, syntax colouring, TS/JS/JSON/CSS/HTML language workers |
| Tabs and sidebar | Open files, close, search, quick open |
| Terminal | Real PTY per tab, scrubbed environment, `cd` guard |
| Presence | Coloured remote cursors, name tags, avatar list |
| Save | Debounced 300 ms, atomic temp-file + rename |
| External edits | A file changed on disk is merged into the open document |
| Calls | Mic, camera, screen share; mesh; panel minimise/maximise; fullscreen tiles |
| Moderation | Ask to mute, spotlight, hand raise, remove from call |
| Mobile layout | Drawer sidebar, touch targets, no overflow at 390×844 |

### 3.2 Host console

A separate page on a loopback-only listener (`/host`). It has its own token and its
own port. None of its routes exist on the guest port.

The console is now the **first window**. It runs a five-step setup:

1. **Session type** — code share, review only, or interview.
2. **Project folder** — a real folder picker with shortcuts, breadcrumbs, a typed
   path, a filter and keyboard navigation.
3. **Reach** — this computer only, local network, or a Cloudflare link.
4. **Entry mode** — anyone, waiting room, or selected email domain.
5. **Create link** — the first guest link exists only after this step.

After a link is made, the console opens the Host's own IDE tab and keeps the room
controls in its navbar: waiting room over SSE, admit/deny, kick, lock, project switch,
live policy editor, invite links, role token rotation, tunnel status and QR.

### 3.3 Access and admission

| Entry mode | What a guest meets |
| --- | --- |
| Anyone with the link | No admission step at all; the console marks this unsafe |
| Waiting room | A queue; the Host admits as editor, viewer or candidate |
| Selected domain | An email claim for `gmail.com` or `vjti.ac.in`, then still the queue |

The domain check is a **claim**, not a sign-in. The server only checks the address
suffix. The stronger option is the OIDC gate (`--allow-domain`), which verifies a
Google Workspace or Microsoft account before the token is checked.

Other access features:

- Per-role tokens: owner, editor, viewer, candidate.
- Expiring invites with a use cap, revoked when a role is rotated.
- Seat ceiling: an admitted seat can narrow a token's rights, never widen them.
- Connection ids are per tab and cannot cross rooms.
- Kick closes live sockets with code `4429`; a removed tab has no retry button.

### 3.4 Interview mode

An interview is an ordinary room with an extra candidate seat.

- The candidate writes only inside `solution/`; the rest of the project is read-only.
- The candidate cannot delete files and has no host terminal.
- A consent screen with an 8-item manifest comes first. No lobby entry, document
  update or integrity event exists before acceptance.
- Integrity data is bounded: 2000 events, 2000 updates, 256 snapshots, 4 MB total.
- The interviewer sees a live side panel: current file, files opened or edited with
  read/write counts, and recent events (copy, paste, focus, fullscreen, screen share).
  It shows paths and sizes, never file content.
- The candidate terminal uses Docker only, with no network, dropped capabilities,
  a non-root user, CPU and memory caps, the project mounted read-only and only
  `solution/` writable. If Docker is missing it closes with `4403`; there is no host
  fallback.
- If the Host picks the folder the main room already uses, the interview room gets its
  own bounded copy in the temp folder. Hidden entries, symlinks, `node_modules` and
  build output stay behind. The copy is deleted with the room.

### 3.5 Networking

- **Loopback** — `127.0.0.1`, this computer only.
- **LAN** — `0.0.0.0`, every local IPv4 address printed with a ready link.
- **Tunnel** — `cloudflared` or `ngrok` as a child process; the HTTPS URL is read from
  its output. The console can now publish and stop a tunnel **without a restart**.
- **Calls** — STUN by default. Cross-NAT calls need TURN. The daemon can mint
  coturn REST credentials per `/api/session` request; the shared secret stays server-side.

### 3.6 Optional OIDC and activity metrics

- OIDC (0.9.0) is an extra gate in front of the token. It checks the provider, issuer,
  audience, expiry, signature, a verified email, and Google's exact `hd` claim or
  Microsoft's tenant plus exact email domain. The browser keeps a signed 12-hour
  marker; a restart rejects every marker.
- Activity is local and in memory: active minutes, distinct participants, distinct UTC
  days. A minute counts only when at least two admitted tabs are present and one sends
  a real edit. Nothing is written to disk.

---

## 4. Architecture

```
Host computer                                  Remote clients
┌───────────────────────────────────────┐      ┌──────────────────────┐
│ Express + ws (server/)                │ HTTP │ React app (client/)  │
│  /api/*       files, lobby, session   │◀────▶│  FileTree            │
│  /ws/doc      Yjs sync per file       │  WS  │  Monaco + Yjs        │
│  /ws/terminal one PTY per tab         │◀────▶│  xterm.js            │
│  /ws/signal   WebRTC signalling       │◀────▶│  CallDock            │
│  node-pty, PathGuard, DocumentHub     │      │  (desktop/mobile)     │
└───────────────────────────────────────┘      └──────────────────────┘
        ▲
        │ second loopback listener, own token
┌───────┴───────────────────────────────┐
│ Host console (/host)                  │
│ setup, queue, control, invites        │
└───────────────────────────────────────┘
```

Key design points:

- **One process, no external services.** The daemon owns HTTP, three WebSocket
  endpoints, the PTYs and the tunnel child process.
- **Rooms own sessions.** Each room has its own root, token store, lobby, invites,
  document hub, PTYs and signalling hub.
- **One Yjs document per file**, created on first connect and torn down after the last
  client leaves (15 s idle).
- **One policy choke point.** `AccessFileService` decides tree, search, read, create,
  rename, delete and document-socket access. `FileService` stays policy-free.
- **Two listeners, two token types.** Guest tokens cannot administer. The admin token
  cannot read files.
- **The Host's IDE tab** is opened with a one-use seat: minted on the loopback console,
  valid two minutes, spent by its first redeem, and stripped from the URL afterwards.

---

## 5. Repository layout

| Path | Purpose |
| --- | --- |
| `server/src/index.ts` | CLI entry, saved profile, tunnel lifecycle, signals, opens console |
| `server/src/config.ts` | Flags, environment, tokens, ICE/TURN, eager validation |
| `server/src/server.ts` | Express app, HTTP routes, WebSocket routing, host seat redeem |
| `server/src/admin/adminApp.ts` | Loopback console API and `/host` page |
| `server/src/admin/hostSeat.ts` | One-use, two-minute Host IDE seats |
| `server/src/setup/setupProfile.ts` | Saved reach/entry profile, applied at next start |
| `server/src/rooms/roomRegistry.ts` | Default and extra rooms; host-wide entry gate |
| `server/src/session/*` | One root: files, policy, hub, terminal, lobby, invites |
| `server/src/lobby/*` | Queue, locks, kicks, seat ceiling, connection registry |
| `server/src/security/*` | Tokens, principals, headers, path guard, glob, access policy |
| `server/src/documents/documentHub.ts` | Yjs docs, sync, presence, debounced saves |
| `server/src/terminal/*` | PTYs, scrubbed shell, Docker-only interview sandbox |
| `server/src/interview/*` | Consent, integrity evidence, bounded replay, project copy |
| `server/src/invites/invites.ts` | Expiring, limited-use invite ids |
| `server/src/signaling/signalingHub.ts` | Room-scoped WebRTC relay and moderation |
| `server/src/webrtc/turnCredentials.ts` | coturn REST credential minting |
| `server/src/auth/*` | OIDC metadata, JWKS verification, start/callback routes |
| `server/src/activity/activityTracker.ts` | Local per-room activity minutes |
| `server/src/tunnel.ts`, `tunnelStatus.ts` | Provider child process, URL discovery, status |
| `client/src/App.tsx` | Guest session lifecycle, gates, workspace, tabs |
| `client/src/components/*` | IDE chrome, lobby, consent, claim, splash, call dock |
| `client/src/host/*` | Console app, setup wizard, folder picker, QR, API client |
| `client/src/lib/*` | API, Yjs provider, calls, tokens, OIDC marker, integrity |
| `server/test/*` | 19 Vitest files, 266 tests |
| `e2e/browser.mjs` | Two-client headless Chrome harness, 28 checks |
| `demo/`, `solution/` | Sample projects; `solution/` is the interview sample folder |
| `AGENT.md`, `README.md`, `REPORT.md` | Operations, user docs, release report |
| `PROJECT-REPORT.md` | This report |

Size: about **26,600 lines** of TypeScript/TSX across server source, client source and
server tests. Server source is 38 files; the client source tree is 44 files
(including two type-declaration files).

### Stack

| Layer | Choice |
| --- | --- |
| Server | Node 20+, Express 4, `ws` 8, Yjs, `y-protocols`, `node-pty`, `jose` |
| Build | `tsup` for the server bundle, Vite 6 for the client |
| Client | React 18, Monaco 0.52, `y-monaco`, xterm 5, qrcode, IBM Plex fonts |
| Tests | Vitest 2 (server), Puppeteer-core (browser harness) |
| Repo | npm workspaces: `server`, `client` |

No new dependency was added for the console work.

---

## 6. How to run it

```bash
npm install                 # builds node-pty

# Both processes, development
npm run dev

# Production build and start
npm run build
npm start -- --root ~/code/project --host 0.0.0.0 --port 7440 --admin-port 7441
```

The daemon opens the Host console and prints its loopback link. `--no-open` (or
`CODE_PAIR_OPEN=off`) leaves the browser alone. Deeper docs are in `AGENT.md`.

### Important flags

| Flag | Default | Meaning |
| --- | --- | --- |
| `--root <dir>` | current dir | Folder to expose |
| `--host <host>` | `127.0.0.1` | `0.0.0.0` for LAN |
| `--port <port>` | `7420` | Guest listener |
| `--admin-port <port>` | port + 1 | Loopback console |
| `--mode read-only` | read-write | Writes and terminal off, server-side |
| `--no-lobby` | lobby on | Admit every authenticated guest |
| `--open-lobby` | closed | Admit now, but the room can still be closed |
| `--claim-domain <d>` | none | Require an email on this domain |
| `--lobby-timeout <s>` | 120 | Pending request lifetime |
| `--no-terminal` | terminal on | Refuse remote shells |
| `--interview-sandbox` | off | Docker-only candidate terminal |
| `--rule <glob=access>` | none | `hidden`, `r` or `rw` path rule |
| `--tunnel <provider>` | off | `cloudflare` or `ngrok` |
| `--allow-domain <d>` | off | Verified OIDC account from this domain |
| `--no-open` | open | Do not open the console window |

### Saved setup

The console saves its choices to `~/.codepair/setup.json` (override with
`CODE_PAIR_SETUP_FILE`). The file is written mode `0600`, holds no secret, and is read
at the next start. Explicit flags and environment variables always win over it.

```json
{ "reach": "lan", "entry": "domain", "allowedDomain": "vjti.ac.in" }
```

---

## 7. Security model

What is enforced on the server:

- **Token auth on every route and every WebSocket upgrade.** 256-bit token, SHA-256
  hashing and `timingSafeEqual`. The token travels in a URL fragment and is cleared
  from the address bar. WebSockets carry it in a subprotocol, never in a query.
- **Origin checks** on every upgrade.
- **Two listeners.** Guest roles cannot use the admin API. The admin token cannot read
  a guest file.
- **Path sandbox.** Lexical and realpath containment, with no `..`, no absolute paths,
  no NUL bytes and no symlink escape. Hidden names include `.git`, `node_modules`,
  `.env*` and keys.
- **Path policy.** Glob rules for `hidden`, `r` and `rw`, with 19 built-in secret
  defaults that need explicit confirmation to unhide. A live rule change flushes open
  documents first, then replays only the frames the new rules allow.
- **Read-only mode** is enforced on the server, not by hiding buttons.
- **Seat ceilings.** A viewer token cannot be admitted as an editor.
- **Interview consent** is a hard gate before any data exists.
- **Security headers:** CSP, `nosniff`, `no-referrer`, COOP, permissions policy. Only
  the loopback console may frame the IDE.

What is **not** enforced:

- The terminal is **not** an OS sandbox. A guest with `term.use` runs commands as the
  Host user. `--no-terminal` and read-only mode are the only way to close that gap.
- Path checks are check-then-act. A symlink swapped during an operation is out of
  scope. Hard links are not detected.
- The domain gate checks a claim, not an identity.
- A call "mute" is advisory; the target's own client turns the track off.
- OIDC markers cannot be revoked before they expire.

The honest rule from the docs: **holding the token means permission to edit the project
and, unless the terminal is off, to run commands as the Host user.**

---

## 8. Testing and verification

### 8.1 Server suite (re-run for this report)

```
Test Files  19 passed (19)
Tests      266 passed (266)
```

Coverage by file:

| File | Tests | Area |
| --- | --- | --- |
| `policy.test.ts` | 38 | Glob matcher, secret floor, choke point, live changes |
| `pathGuard.test.ts` | 28 | Traversal, symlinks, NUL bytes, Windows forms |
| `admin.test.ts` | 26 | Loopback guards, route audit, rotation, tunnel, setup |
| `capabilities.test.ts` | 24 | Role gates, host principal, route audit |
| `session.test.ts` | 21 | Lifecycle, root switch, flush to old root |
| `lobby.test.ts` | 19 | Queue, timeout, cap, lock, kick, seat ceiling, SSE |
| `oidc.test.ts` | 18 | JWKS, claims, marker lifetime, API and WS gate |
| `invites.test.ts` | 15 | TTL, use caps, fail-closed errors, rate limits |
| `turnCredentials.test.ts` | 10 | HMAC, expiry, per-session entries, secret leaks |
| `activityTracker.test.ts` | 10 | Two-tab accrual, dedupe, UTC days, disposal |
| `api.test.ts` | 9 | Auth, CRUD, read-only, error codes |
| `interview.test.ts` | 9 | Candidate caps, consent, replay, role ceiling |
| `principal.test.ts` | 9 | Role matrix; owner never has `session.admin` |
| `rooms.test.ts` | 8 | Rooms, tokens, cross-room ids, console follow, entry gate |
| `signaling.test.ts` | 8 | Room isolation, payload caps, moderation |
| `docSync.test.ts` | 6 | Convergence, awareness, external edits |
| `terminal.test.ts` | 4 | Read-only, `--no-terminal`, real PTY |
| `twoLaptop.test.ts` | 2 | Typing bursts, reconnect convergence |
| `interviewTerminal.test.ts` | 2 | Exact Docker flags, fail-closed, no host spawn |

The run logs one expected `EACCES` write error from a permission test. It does not
fail the suite.

### 8.2 Browser harness

`e2e/browser.mjs` drives two real Chrome contexts and a mobile-sized page. The last
reported full run at 0.9.0 passed **28/28**, with no console errors. It covers: file
load from disk, typing that lands on disk, presence, remote cursors, convergence, a real
shell, 401 for unauthenticated calls, traversal rejection, one-use invites, two root
switches, QR, and mobile/landscape layout.

A separate temporary pass covered the interview flow (13 checks): consent first, no data
before acceptance, one queued request, admission, candidate capabilities, no terminal
without Docker, no console errors.

### 8.3 What was not verified

- A real two-device WebRTC media call, and a live coturn relay.
- A real Google or Microsoft sign-in (only a local JWKS and an injected verifier).
- Windows.
- Visual review of the new console screens by a person.
- The end-to-end browser flow **after** the latest entry-gate fix. That fix was checked
  over the HTTP API on a temporary daemon, and with the new server test.

---

## 9. Work in the working tree (uncommitted)

27 files are modified and 10 entries are new. The main pieces:

| Change | Where |
| --- | --- |
| Console-first Host window, five-step setup, links | `client/src/host/HostSetup.tsx` |
| Real folder picker | `client/src/host/FolderPicker.tsx` |
| Host's own IDE tab via one-use seat | `server/src/admin/hostSeat.ts`, `server/src/server.ts`, `client/src/App.tsx` |
| Saved reach/entry profile | `server/src/setup/setupProfile.ts`, `server/src/index.ts` |
| Live tunnel publish/stop | `server/src/index.ts`, `server/src/tunnelStatus.ts`, admin API |
| Host-wide entry gate | `server/src/rooms/roomRegistry.ts`, `server/src/admin/adminApp.ts` |
| Email claim screen and gate | `client/src/components/ClaimScreen.tsx`, `server/src/lobby/lobby.ts` |
| Four-second "you'll appear as" card | `client/src/components/EntrySplash.tsx` |
| Interviewer candidate panel and evidence route | `client/src/components/CandidatePanel.tsx`, `GET /api/interview/evidence` |
| Interview project copy | `server/src/interview/roomCopy.ts` |
| Sample interview folder | `solution/` |
| Empty-file create fix, kick poll 1.5 s, removed screen, console copy | `server/src/server.ts`, `client/src/App.tsx`, lobby screen |

### Recent bug fixes recorded in this tree

1. **Interview link admitted the candidate directly.** The entry gate was per room, so
   an interview room created after a gate change started open. The gate is now one
   host-wide value; every existing room follows it and every new room inherits it. A
   regression test covers the exact sequence.
2. **A removed tab could ask to rejoin.** The removed screen no longer offers a retry;
   only the Host can issue another link.
3. **An empty file could not be created.** `content: ""` is now valid while a path
   still cannot be empty.
4. **The Host's own IDE tab was blocked by the domain gate.** The owner bypass is now
   checked before the email claim.
5. **Kick was slow on terminal-only tabs.** The seat poll is 1.5 s instead of 5 s.

---

## 10. Known limitations

**Product limits**

- Entry mode, invites, lobbies, rooms and tokens live in memory. A restart clears them
  and makes new tokens.
- No room-management screen beyond the setup wizard. Listing, selecting and deleting
  rooms is still API work.
- No saved policy presets or per-role rule sets.
- No host transfer by design.
- No chat and no pinned speaker view.
- No conflict-merge UI: a colliding external edit keeps the local copy and warns.

**Verification gaps**

- Public tunnel and QR were exercised for status only in earlier releases; the console
  now starts and stops `cloudflared`, and a trycloudflare URL was produced in this work,
  but no long-run or reconnect test was done.
- Media calls and TURN relay are not proven on real hardware.
- OIDC is not proven against a real provider.
- The new console and interview panel were not viewed by a person in a final pass.

**Security limits**

- The terminal equals Host-user code execution.
- Path policy hides files from the app, not from a shell.
- TOCTOU and hard links are outside the path guarantee.
- The email domain gate is a claim, not a check.

**Platform**

- Windows is unverified (path canonicalisation and shell setup are POSIX).
- Java/C/C++ get syntax colouring only; no language server.
- `node-pty` is a native module; `postinstall` survives a failed rebuild and the daemon
  reports the terminal as unavailable instead of crashing.

---

## 11. Remaining work

1. Verify the full flow in a real browser after the entry-gate fix: create an interview
   link with *waiting room* + *domain*, open it in an incognito window, accept consent,
   confirm the waiting screen and the pending card.
2. Place a real two-device WebRTC call, including a coturn relay.
3. Run a tunnel for a longer period and test reconnect.
4. Add room management to the console: list, select, delete, and profiles.
5. Decide on a stronger terminal sandbox for ordinary sessions.
6. Windows support.
7. Optional: conflict-resolution UI, full-tree file watching, language servers.

---

## 12. Current operational state

- No daemon is running. `http://127.0.0.1:7440/api/health` does not answer and the last
  process is gone.
- No public URL is live. A tunnel stops when its daemon stops.
- The console's saved profile is still on disk at `~/.codepair/setup.json` and is read at
  the next start.
- Nothing is committed or pushed. The report and all code changes are in the working
  tree only.

Restart:

```bash
npm run build
npm start -- --root . --port 7440 --admin-port 7441 --open-lobby
```

Then open the console link printed by the daemon. If it is lost, restart with `--token`
fixed or check the terminal output; the admin token appears once in the `#admin=`
fragment.
