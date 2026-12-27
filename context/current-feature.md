# Current Feature

## Chat saves stay in order `v0.2.4`

**Status:** `v0.2.4` released (squash merge `e670b18` on `main`, tag `v0.2.4`; `main` merged back into `dev`); next the app re-pins its submodule to `v0.2.4`
**Spec:** `context/specs/ext-0.2-session-lease-spec.md` (E18; E6, E7, E8, E13, E14), ST findings in `ext-0.2-st-source-notes.md`

**Why:** SillyTavern 1.20.1 can let a late chat save replace a newer one (reproduced 2026-12-26, ST issue 6572).

1. [x] Step 0: callers in ST 1.19.1 and 1.20.1, design
2. [x] Code, unit tests (`test/chat-save-order.test.cjs`), spec, source notes, standards, `CLAUDE.md`, README
3. [x] Manual checks (E14 `0.2.4` items)
4. [x] SillyTavern 1.20.1 as a tested version (own commit)
5. [x] Merge into `dev`, tag **`v0.2.4-rc.2`** (`b90f50a`)

---

## No save while a chat loads, replies after a return `v0.2.4`

**Status:** `v0.2.4` released (squash merge `e670b18` on `main`, tag `v0.2.4`; `main` merged back into `dev`); next the app re-pins its submodule to `v0.2.4`
**Spec:** `context/specs/ext-0.2-session-lease-spec.md` (E16, E8; E6, E7, E9, E11, E12, E13, E14), ST findings in `ext-0.2-st-source-notes.md`

**Why:** a chat save asked for while the open chat is still loading writes an empty chat over the file (reproduced 2026-12-25, 3 of 3). And a reply started after a return, while a memory is being made, is never sent.

**Change (owner decisions 2026-12-25):** a save of the open chat is held until that chat is in the page, then ends unsent; `chatNotLoaded` after 30 s while a load hangs (no new contract value); `busy: true` is written again after the page's own epoch bump. Lease file untouched. `LEASE_VERSION` 5, `format` 1, release `0.2.4`; `CLAUDE.md` Hard Rule extended (approved).

1. [x] Step 0: ST 1.19.1 and Memory Books 9.6.1 checked, the loss reproduced, the rule approved
2. [x] Code, unit tests (`test/chat-load-guard.test.cjs`, `test/busy.test.cjs`), spec, source notes, standards, `CLAUDE.md`, README
3. [x] Manual checks on a second instance of the test install (E14 `0.2.4` items)
4. [x] Commit (two commits), push the branch
5. [x] Merge into `dev`, push, tag **`v0.2.4-rc.1`** (`632b692`)
6. [x] App re-pins `v0.2.4-rc.2` (app `dev` `6fb0fca`) and verifies it on the emulator
7. [x] Release 0.2.4: PR `dev` → `main` (#6, squash merge `e670b18`), tag `v0.2.4`, merge `main` back into `dev`

---

## User-file guard `v0.2.3`

**Status:** `v0.2.3` released (squash merge `cc236f8` on `main`, tag `v0.2.3`; `main` merged back into `dev`); next the app re-pins its submodule to `v0.2.3`
**Spec:** `context/specs/ext-0.2-session-lease-spec.md` (E17; E6, E7, E9, E11, E12, E13, E14), ST and Memory Books findings in `ext-0.2-st-source-notes.md`

**Why:** one failed read of `stmb-summary-prompts.json` made Memory Books 9.6.1 rewrite it with only its built-ins (reproduced 2026-12-20); the same pattern is in four of its files (Known Limit R32).

**Change (owner decisions 2026-12-20):** a failed `GET /user/files/<name>` by this page (network error, non-2xx other than 404, a body that breaks off) marks `<name>`; while marked, every `/api/files/upload` of that name is held; the first held upload reports `fileNotLoaded` (Refresh, Turn off protection) and the page stays guarded until a reload. Generic for every user file; 404 isn't held; `chatNotLoaded` wins over it. Lease file untouched. `LEASE_VERSION` 4, `format` 1, release `0.2.3`; `CLAUDE.md` Hard Rule extended (approved).

1. [x] Step 0: ST 1.19.1 routes and Memory Books 9.6.1 loaders checked (source and the loaded bundle)
2. [x] Code, unit tests (`test/user-file-guard.test.cjs`), spec (§17), source notes, `CLAUDE.md`, README
3. [x] Manual checks on a second instance of the test install (E14 `0.2.3` item)
4. [x] Check the app's slice 4 code (`memory-books.js`, `st-selectors.js` `promptsFile`, app `dev` `2e25d41`): its reads set and clear marks through the wrapped `fetch`, it writes nothing after its own failed read, a Restore after a held upload is held until Refresh
5. [x] In a visible Chrome: Refresh from the `fileNotLoaded` overlay brings no "Leave site?" prompt, with and without a half-typed message (page reloads as holder, file unchanged)
6. [x] Commit and push the branch (review), merge into `dev`, push, tag **`v0.2.3-rc.1`** (`a4dda2e`)
7. [x] App re-pins `v0.2.3-rc.1` (app `dev` `7a1654a`, CI green): `fileNotLoaded` → `ParkReason.FileNotLoaded` and its scrim, own Turn off warning line, Compose tests. On the emulator against the test install: Memory Books' own failed load holds its default upload and shows the scrim, `stmb-*` files unchanged, Refresh recovers; the app's own failed read uploads nothing; a normal reply passes. A reply's chat save passes while `fileNotLoaded` shows, so the app follows `busy` on a parked page (app D60)
8. [x] Release 0.2.3: PR `dev` → `main` (#5, squash merge `cc236f8`), tag `v0.2.3`, merge `main` back into `dev`

---

## Chat-load guard `v0.2.2`

**Status:** `v0.2.2` released (squash merge `c2438bf` on `main`, tag `v0.2.2`; `main` merged back into `dev`); next the app re-pins its submodule to `v0.2.2`
**Spec:** `context/specs/ext-0.2-session-lease-spec.md` (E16; E6, E7, E9, E11, E12, E13, E14), ST findings in `ext-0.2-st-source-notes.md`

**Why:** a failed load of the open chat makes SillyTavern save the greeting over the whole chat file (confirmed 2026-12-13, ST 1.19.1).

**Change (owner decisions 2026-12-13 and 2026-12-15):** a failed load of the open chat (matched by body and ST's context when sent) marks the page; while marked every chat save is held; the first held save reports `chatNotLoaded` (Refresh, Turn off protection) and the page stays guarded until a reload. Lease file untouched. `LEASE_VERSION` 3, `format` 1, release `0.2.2`; `CLAUDE.md` Hard Rule extended.

1. [x] Step 1: ST 1.19.1 source checked; group network error and other callers reported; open-chat matching approved
2. [x] Code, unit tests (`test/chat-load-guard.test.cjs`), spec, source notes, `CLAUDE.md`
3. [x] Manual checks on a second instance of the test install (E14 `0.2.2` item)
4. [x] Commit, merge into `dev`, push, tag **`v0.2.2-rc.1`**
5. [x] App 1.1.1 re-pins `v0.2.2-rc.1` and verifies it
6. [x] Release 0.2.2: PR `dev` → `main`, tag `v0.2.2`, merge `main` back into `dev`

---

## Lease read retry `v0.2.1`

**Status:** `v0.2.1` released (squash merge `e98725e` on `main`, tag `v0.2.1`; `main` merged back into `dev`); next the app re-pins its submodule to `v0.2.1`
**Spec:** `context/specs/ext-0.2-session-lease-spec.md` (E2, E3, E6, E11, E13, E14)

**Why:** on mobile data one failed lease read (a dead connection that hangs to the 10 s bound, or a moment without signal) parked the holder as `unreadable` although the server was fine, and Refresh hit the same problem again.

**Change (owner decision 2026-12-12):** a lease file read that can't reach the server (network error, timeout) is tried again every 2 s until 20 s after it started: first attempt bounded at 10 s, each retry at 5 s or the time left. (First built as 3 attempts 1 s apart; that parked after 2 s when reads fail at once.) Anything ST answered (404, another status, a damaged file) decides at once. After the last attempt it parks as before (fail closed). Writes unchanged. `LEASE_VERSION` 2, `format` 1, release `0.2.1`.

1. [x] Code, unit tests, spec and standards on `fix/lease-read-retry`
2. [x] Manual checks (E14, the read-retry items), in headless Chrome on a second instance of the test install with empty data: offline for 3 s (also on Slow 3G and on return) and 15 s, a server paused for 12 s → stays holder; offline for 25 s, paused for 30 s → parks at 20 s, Refresh recovers; start, Use here, return, takeover while away, two pages
3. [x] Merge into `dev`, tag **`v0.2.1-rc.1`**
4. [x] App (its `fix/slow-data-lockout`) re-pins `v0.2.1-rc.1` and re-runs its background and Refresh checks on slow mobile data
5. [x] Release 0.2.1: PR `dev` → `main`, tag `v0.2.1`, merge `main` back into `dev`

---

## Session Lease `v0.2.0`

**Status:** `v0.2.0` released (squash merge `eb6e3af` on `main`, tag `v0.2.0`; `main` merged back into `dev`); next the app re-pins its submodule to `v0.2.0`
**Spec:** `context/specs/ext-0.2-session-lease-spec.md` (E1–E15). App side: TravelingTavern's `session-lease-app-spec.md` (A1–A10)
**Requirements and evidence:** `context/decisions/session-lease-spike.md` (R1–R44)

### Order

1. [x] Slices 1–6, each merged into `dev`
2. [x] Tag **`v0.2.0-rc.1`** on `dev`, push the tag; fixes from the app's testing tagged `v0.2.0-rc.2`, `v0.2.0-rc.3`, `v0.2.0-rc.4`
3. [x] `fix/never-stuck` → `v0.2.0-rc.5`: every parked state has a way out (Refresh, Take over anyway, Turn off protection), prerender fix; E14 re-runs on it (`TravelingTavern-docs/release-0.2.0-e14-results.md`)
4. [x] App: its feature branch re-pins `v0.2.0-rc.5`, adds the new actions to its scrim, re-tests A10 item 7 and decides D30; `0.1.20` implemented and tested against it (app spec checklist). D30 decided at the app's rc.4 re-pin (app spec D44); rc.5 scrim actions built and tested (app `831568f`)
5. [x] `chore/release-0.2.0`: E14 complete (on rc.4, rc.5 re-runs); README; `manifest.json` and `EXTENSION_VERSION` → `0.2.0`, `LEASE_VERSION` kept at 1 (owner: first release); history entry
6. [x] Release PR `dev` → `main` (`Release 0.2.0`: `manifest.json` + `EXTENSION_VERSION` `0.2.0`, `LEASE_VERSION` 1, AGPL-3.0-only from this release); owner squash-merged (`eb6e3af`); tag **`v0.2.0`**
7. [ ] **Next.** App re-pins its submodule to `v0.2.0` before its merge
8. [ ] Owner reinstalls the extension on the real server from `main` (removed from it 2026-11-20, while `dev` carries lease code)

### Archives and cleanup (ask before each delete)

- `feature/save-guard`: tagged `archive/save-guard` (pushed); branch deleted after slice 3 (helpers ported or not needed)
- `spike/session-lease` (both repos, local): after the release, privacy check, tag `archive/spike-session-lease`, push the tag, delete the branches

### Notes

- **Per-save guard stopped** 2026-11-20 (owner decision); its spec and code are kept in the `archive/save-guard` tag
- Desktop notices: `tt-lease` carries `{ type, ...fields }` (`leaseState`, `leaseInfo`, `leaseNotice`); the app gets `leaseNotice` too (E11, A7)

## History

### 2026-12-25 — No save while a chat loads, replies after a return (for `v0.2.4-rc.1`)
- SillyTavern empties the page's chat before it loads one, so a save asked for meanwhile (Memory Books' start-up save, a message sent during a re-read) wrote an empty chat over the file, answered 200. A save of the open chat is now held until that chat is in the page: while ST's own load runs, while ST reads a character or saves the group before it, or while the chat has no `integrity`. It is never sent and ends with an `AbortError` once the chat is there; a failed load goes on to the 0.2.2 guard at once; a load that hangs shows `chatNotLoaded` after 30 s until it ends
- A reply started after the page came back (app return, or a freeze) while another generation still ran was held for good on a holder page: both shared one `busy: true` write for the older epoch. It is now written again for the current pair
- Gotchas: ST asks for the next request, or fills a character's chat, a few ms after an answer (100 ms settle time); `CHAT_CHANGED` is too late for a character's empty new chat (ST saves it first); a typed message makes the chat look non-empty; `CHAT_CHANGED` listeners are awaited one by one, so the lease listens first. Accepted: ST's red "Chat could not be saved" toast for character chats, though nothing is lost
- Verified in headless Chrome on a second instance of the test install with its own data, Memory Books 9.6.1 and a mock model. Accepted limits (E13): "New chat" in a group leaves a few ms uncovered; a reply ending during the check after a freeze can leave `busy` true (later list). Unverified: the app; request compression (E13)
- `manifest.json` and `EXTENSION_VERSION` `0.2.4`, `LEASE_VERSION` 5, `format` 1

### 2026-12-20 — User-file guard (for `v0.2.3-rc.1`)
- When one read of a Memory Books file fails (a network error, a non-OK answer, a body that breaks off), Memory Books uploads its defaults over the file (custom prompts gone, upload answered 200, nothing shown). The wrapper now marks a file whose `GET /user/files/<name>` failed and holds every `/api/files/upload` of that name; the first held upload shows `fileNotLoaded` ("A file didn't load": Refresh, Turn off protection with its own warning line). Once held, the page stays guarded until a reload; the lease file isn't touched
- Owner decisions: a generic rule for every user file (no extension names); a parked overlay like `chatNotLoaded`, which wins when both apply; a 404 is "missing" (ST's only meaning for it) and isn't held, so first-run creation works. Fail closed: an upload body without a readable name is held while any file is marked; an undecodable read path marks every file. Held uploads aren't aborted before a reload. XHR reads and uploads are watched too
- Not guarded (E13): a file that answers 2xx but Memory Books judges invalid; a proxy answering 404 for a file that exists; another extension that reads, fails, then uploads the same name on purpose (held until Refresh). A Memory Books job waiting behind a held upload is dropped on Refresh without notice (its queue is in memory); a failing side-prompts read shows the overlay at page load (Memory Books reads that file at startup)
- Verified in headless Chrome on a second instance of the test install with its own data, Memory Books 9.6.1: summary prompts blocked and 503, side prompts blocked at load, first run and a deleted file (404), a memory while the read fails (no model call), a reply and its save, two pages, Turn off protection. 502 / 500 / 429 / 401 and a broken-off body unit-tested only. Also checked: the app's slice 4 prompt reads and writes (its own code, run in a desktop page: a failed read writes nothing, a Restore behind a held upload is held until Refresh); Refresh from the overlay in a visible Chrome, also with a half-typed message, brings no "Leave site?". The app: verified on rc.1 (same code as `v0.2.3`), incl. its slice 4 prompt code and its native scrim
- `manifest.json` and `EXTENSION_VERSION` `0.2.3`, `LEASE_VERSION` 4, `format` 1

### 2026-12-15 — Chat-load guard (for `v0.2.2-rc.1`)
- When SillyTavern's load of the open chat fails (network error, non-2xx, a body that breaks off), it adds the greeting and saves, replacing the whole chat file (with the matching `integrity` after a re-read, so its own check passes). The wrapper now marks the page on such a failure and holds every chat save while marked; the first held save shows `chatNotLoaded` ("This chat didn't load": Refresh, Turn off protection). Once a save is held the page stays guarded until a reload; the lease file isn't touched
- Owner decisions: page-level mark; loads matched to the open chat by body and ST's context when sent (ST's own `renamePastChats` and Memory Books read other chats); an unreadable body or no context marks but never clears; an abort never marks. Group chats: a network error saves nothing at once, but the next save would; it's held too
- Not guarded (E13): ST answering 200 `{}` when its own read throws; an extension reading the open chat itself can set or clear the mark; a message typed into the broken page is lost on Refresh
- Verified in headless Chrome on a second instance of the test install with its own data: a blocked load (open and re-read), offline during the load, a new chat, a reply and its save, a takeover during a reply (waits for the reply and its save: the `trackBody` change), two pages, Turn off protection. 429 / 502 / 500 and a broken-off body unit-tested only. The app: verified on rc.1 (same code as `v0.2.2`)
- `manifest.json` and `EXTENSION_VERSION` `0.2.2`, `LEASE_VERSION` 3, `format` 1

Older entries: `context/history.md`
