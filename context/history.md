# History

<!-- One entry per completed feature / fix, 3–5 lines max: what changed, cause/key decisions, gotchas, what's unverified, version. No verification logs or test counts. Nothing private. -->

### 2026-12-26 — SillyTavern 1.20.1 is a tested version (for the next `v0.2.4` release candidate)
- Endpoint lists re-checked in its source, nothing to change; the checklist run on a clean 1.20.1. The "not tested" message is gone there and reads go through with the read shortcut
- 1.20.1 handles a failed chat load itself (its own pop-up, no save), so `chatNotLoaded` doesn't show there for its own loads

### 2026-12-26 — Chat saves stay in order (for the next `v0.2.4` release candidate)
- SillyTavern 1.20.1 stops waiting for a chat save after 60 s without cancelling it, so a late save replaced a newer one (reproduced without extensions; not on 1.19.1). A chat's saves now go out one after the other; of several waiting ones only the newest, whose outcome counts for all; one that a newer one waits for is cancelled after 120 s (doubled after each cancel, up to 480 s; 480 s at once when the newer one doesn't hold its messages)
- Key decisions: a read of a chat waits for its saves (at most 120 s), or a re-read would bring the old file and the page would write it back; an integrity refusal goes only to the newest save, so ST shows one pop-up, with the newest messages; no "Leave site?", no order for delete and rename (E13)
- Gotcha: ST saves the user's message before it asks the model, so a reply asked for behind a stuck save starts late. Known limit: a cancelled save that had already left the device can still land; the next save repairs the file
- `LEASE_VERSION` stays 5 and the version `0.2.4` (neither released yet), `format` 1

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

### 2026-12-13 — Lease read retry (for `v0.2.1-rc.1`)
- On mobile data one failed lease read parked the holder as `unreadable` although the server was fine. A lease file read that can't reach SillyTavern (network error, timeout) is now tried again every 2 s until 20 s after it started (first attempt bounded at 10 s, each retry at 5 s or the time left), then parks as before. Anything SillyTavern answered still decides at once; requests stay held meanwhile; writes unchanged
- Owner decision: a time budget, not a count (3 attempts 1 s apart parked after 2 s when reads fail at once). Each attempt uses up at most its own bound, so a page frozen mid-read still retries on waking
- Gotcha: with the server really down the overlay comes after 20 s, and a lease write or Take over anyway takes longer to give up (E13)
- Verified in headless Chrome on a second instance of the test install with empty data: short and long drops, a hung server, Refresh, two pages. The app: verified on rc.1 (same code as `v0.2.1`): R4, R6, N1 on the emulator
- `manifest.json` and `EXTENSION_VERSION` `0.2.1`, `LEASE_VERSION` 2, `format` 1

### 2026-11-28 — README: the Connect press after a takeover
- README's "What you'll see" now says that after a takeover the page presses SillyTavern's Connect button once if no model is connected, without changing Auto-connect (spec E10: after Use here, Take over anyway or the app's takeover, not on a normal load or an automatic claim)
- Docs only: no code change, no version bump, `LEASE_VERSION` 1

### 2026-11-23 — Release 0.2.0: E14 complete, README, version
- E14 run on `v0.2.0-rc.4`; the items rc.5 touched (2, 3, 4 incl. a background holder, 6, 7, 8, 13–18) and its new checks (damaged, unknown format, failing writes, Take over anyway during a reply, Turn off protection, unreachable and hung server) re-run on `v0.2.0-rc.5`; the rest carried over (wrapper and file handling unchanged). Results outside the repo. The app: A10 against rc.4, its scrim actions against rc.5
- README rewritten: what it does and why, install (per ST user on the server), the overlay and the ways out with three screenshots from the test install, toasts, the app, limits in plain words, bug reports, technical details. E13 gained two rows found in the run (a tab closed mid-claim leaves no marker; closing a parked tab with a held chat save shows ST's "Leave site?")
- `manifest.json` and `EXTENSION_VERSION` `0.2.0`; `LEASE_VERSION` 1, `format` 1 (owner: first release). No code change
- Unverified: a real Chrome prerender (never reproduced; unit-tested); Chrome's proactive discards (E13)

### 2026-11-23 — Never stuck: a way out of every parked state (for `v0.2.0-rc.5`)
- A corrupt lease file, writes that keep failing, a lease-code error and `unknownFormat` parked with no working way out, and "Finishing a reply…" had no skip. Now every error state has **Refresh**, plus **Take over anyway** (a forced claim over whatever the file holds: new holder id, marker repaired, grace and verify) and **Turn off protection** (this tab only, a `sessionStorage` flag, the lease stands down after a reload; banner with Turn protection back on). Take over anyway also joins "Finishing a reply…" after 10 s. Always a tap after an in-card warning
- New reasons `damaged` (2xx but invalid, vs `unreadable` = can't reach ST) and `error` (claim / bump writes exhausted, lease-code errors); `leaseState.actions` and `state: 'off'`; `__ttLease.takeOverAnyway / turnOffProtection / turnProtectionOn / refresh` (owner-approved E11). A prerendered page never decides and reloads when shown (same-tab prerender could have held with stale data). `__ttLease` is defined before the wrapper. Every lease read / write is aborted after 10 s and counts as "can't reach" (owner decision), so no state waits on a hung server
- Verified against SillyTavern 1.19.1 in Chrome on the separate test install with the mock model: each new card and button, the warning steps, a forced claim on damaged / unknown-format / busy leases, off mode across a refresh and back on, the E14 re-runs (incl. a background holder and a duplicated tab by hand). A forced claim with ST down first showed `error`; fixed to stay `unreadable`. Review: the one-load `window.name` off mark counts only on a reload without working storage (another site can name a window it opens)
- Unverified: a real Chrome prerender (Chrome didn't prerender under automation or in two typed tries); the app (needs its scrim buttons). `LEASE_VERSION` 1 (owner's pre-release exception)

### 2026-11-22 — Relicense to AGPL-3.0-only
- `LICENSE` is now the unmodified GNU AGPL v3 text, `package.json` says `AGPL-3.0-only`, README and `coding-standards.md` got a License section; same license as SillyTavern. `manifest.json` unchanged (ST manifests have no license field)
- Commits before this one, including the `v0.2.0-rc.*` tags, stay Apache 2.0. `main` and GitHub's sidebar show Apache 2.0 until the `v0.2.0` release PR; the app picks it up when it re-pins to `v0.2.0`
- No code changed: no version bump, `LEASE_VERSION` 1

### 2026-11-22 — `busy` until the chat save after a reply (for `v0.2.0-rc.4`)
- The app's slice 10 lost a finished reply: `busy: false` went out when the response ended, the claim landed 205 ms later, and ST's chat save (0.2–1.1 s after the end, later on a hidden page) hit the new pair and was held
- Fix: after the last reply ends, `busy` stays true until a chat save that started after that end has completed (any status), at most 3 s (then a warning). Not when no longer holder; the headers fallback is unchanged. E15: impersonate saves; errors and `quiet` don't; ST's save wait has no immediate check and can skip the save on a hidden page (E13)
- Verified against SillyTavern 1.19.1 in Chrome on the separate test install with the mock model: three takeovers during a reply, each reply on disk 8–20 ms before `busy: false`, the claim 0.4–0.7 s after it; Stop (saved, then cleared); a failed generation (cleared at 3 s, one warning)
- Unverified: a hidden holder tab (Claude in Chrome kept its tabs `visible` even while minimized), the app (A10 item 7 after the re-pin). `LEASE_VERSION` 1 (owner's pre-release exception, decided again at `v0.2.0`)

### 2026-11-21 — `onForeground` always reports `leaseState` (for `v0.2.0-rc.3`)
- The app's Kotlin pre-check (A4) parks its own scrim on an unreadable or mismatched read and calls `onForeground()` for the page to confirm; a page still holder with an unchanged lease posted nothing (`report()` skips repeats), so the scrim stayed up until a Use here tap timed out
- Fix: `onForeground` re-posts the current `leaseState` when the call itself posted nothing (holder and parked alike; not when a claim's reload follows), so a bump or a park still posts exactly once. E11 states it
- Unverified: the app (needs a rebuild with this code). `LEASE_VERSION` 1 (owner decision: stays until the release)

### 2026-11-21 — ST hooks attach in the app's page (for `v0.2.0-rc.2`)
- In the app's page the lease's `load` listener ran before `script.js` resumed from its `load` wait, so `getContext()` threw a `ReferenceError` (temporal dead zone) and the hooks never attached: no `connected`, no reopen / reconnect after a takeover, no `active` from `CHAT_CHANGED`. Lease safety unaffected; desktop unaffected (the extension loads later)
- Fix: a `load` attach that can't read the context retries once, one task later (`setTimeout(0)`), then warns as before. Added to the bounded delays (spec E2, E10, `coding-standards.md`); E10, E11 and E15 now state the timing (confirmed in 1.19.1's `script.js`: one top-level `await`)
- Found by the app's slice 3; unverified: the app (needs a rebuild with this code). `LEASE_VERSION` 1

### 2026-11-21 — Session lease slice 6: reopen and reconnect after a takeover
- After a claim's reload the holder reopens the lease's character chat through `SillyTavern.getContext()` (select, then open the chat only if the selection happened); `CHAT_CHANGED` records `active`, not while a reopen is pending. After Use here / onForeground only, a page with `no_connection` presses ST's connect button once (not while ST is already connecting), then `notConnected` after `ONLINE_STATUS_CHANGED` or a 10 s wait; `leaseState.connected` tracks ST
- Groups stay on the start screen (owner decision: ST's context can't select a group; the app reopens groups by its `chatFile` route). E13: Auto-load can win the race, a chat deleted outside ST is started again empty, the Custom source bypasses its status check
- Gotchas: Claude in Chrome's console log repeats a page's lines when it switches back to that tab (no second load); a Text Completion type on the test install held a real saved key, removed
- Verified against SillyTavern 1.19.1 in Chrome on the separate test install (character reopen, group and deleted character → start screen, automatic claim, Auto-load on, reconnect, `notConnected` toast); switch time about 4–5 s (rough, whole-second timestamps); unverified: Auto-load with a different chat, the app. `LEASE_VERSION` 1

### 2026-11-21 — Session lease slice 5: `busy` from generation requests
- Generation requests (`/api/backends/*/generate`, NovelAI, Horde text) are sent only after `busy: true` is confirmed; overlapping replies share it; `busy: false` once the last response is over (body read, closed, error or Stop, never at the headers). A `busy: true` that can't be written rejects the request with `AbortError` and `leaseNotice` `replyNotStarted`. Endpoints and ST's full body reads confirmed in 1.19.0 / 1.19.1
- Review fixes: a `busy` write queued behind the page's own epoch bump parked the holder as `lost`; it now retries once with the newer pair. Bumps on resume and in the app's foreground write `busy` from the page's own replies (a stale `busy: true` survived a freeze)
- Horde replies are asynchronous (submit, then polls), so `busy` covers only the submit: an E13 known limit
- Verified against SillyTavern 1.19.1 in Chrome on the separate test install with a local mock model (streamed reply, Stop, no model, takeover while generating, save queued before a takeover); unverified: real backends (incl. NovelAI, Kobold, Horde), the `Response` rebuild fallback, the app. `LEASE_VERSION` 1

### 2026-11-21 — Lease release on `freeze`; resume checks the pair
- A desktop holder also releases on the Page Lifecycle `freeze` (a frozen tab may be discarded, which fires no `pagehide`). On `resume` it runs the app's foreground holder check: unchanged pair → bump, verify, holder again without a reload; changed → `lost`; unreadable → `unreadable`; requests wait for it. Back/forward cache keeps park-and-reload
- Cause: an idle background holder tab closed without a marker, twice. A reload on every resume was rejected (Chrome freezes background tabs routinely; unsent text would be lost); E7 notes the one exception to "writable only through a fresh load"
- Gotchas: `chrome://discards` greyed out Proactive Discard for the frozen tab, only Urgent Discard worked; a page's own `fetch` is held once it released (use the files on disk to check)
- Verified against SillyTavern 1.19.1 in Chrome on the separate test install (freeze, resume, freeze + urgent discard, next tab claims, the `lost` case); unverified: proactive discards (may skip `freeze`, E13). `LEASE_VERSION` 1

### 2026-11-21 — Session lease slice 4: overlay and toasts
- `index.js`: modal `<dialog>` card from `leaseState` (texts per reason, Use here / Reload / spinner), ST theme variables, re-raised over ST popups, Escape can't close it; toasts from `leaseInfo` (untested ST version, once per version via `localStorage`, holder only) and `leaseNotice`, no title
- Button: accent fill and border from `--SmartThemeQuoteColor`; outranks ST's own `menu_button` focus fill; the card takes the focus after `showModal()` (Chrome ignores `autofocus` on the dialog). Spinner also stops under ST's Reduced Motion
- Gotchas: an idle background holder tab closed without a release marker, twice (likely frozen, then discarded: no `pagehide`); fix next on `fix/lease-freeze-release`
- Verified against SillyTavern 1.19.1 in Chrome on the separate test install (dark and light theme, reduced motion, popups before / after parking, two simultaneous Use here, untested-version toast); unverified: hover by mouse, `prefers-reduced-motion` from the OS. `LEASE_VERSION` 1

### 2026-11-20 — Session lease slice 3: request wrapper and app contract
- `install()`: `fetch` / XHR / `sendBeacon` wrappers (held, never refused; held fetches reject on their own abort), allowlist confirmed in ST source minus `backgrounds/all`, own CSRF token with ST's `/csrf-token` ordered after it, `window.__ttLease` + `onForeground`, `leaseState` / `leaseInfo`, `tt-lease` with `type`, no install on `/login`; minimal `index.js` loader. Slices 1–2 (files, writes, claim, start decision, release) merged before it
- Fixed after the test-install run: the takeover reload waits one task after aborting chat saves (`beforeunload` cancelled it on a clicked page), `reloadPending` if it still doesn't happen; lease checks read through the write queue
- Gotchas: a stale holder's `pagehide` marker can overwrite the real holder's (E13, costs a click); ST's quick-reply hook times out in parked pages; `EPERM` retried as designed
- Verified against SillyTavern 1.19.1 in Chrome on the separate test install (full slice 3 checklist incl. forced `EPERM`); unverified: a write at the exact back/forward-cache restore, Chrome's real Duplicate (simulated), the app. `LEASE_VERSION` 1

### 2026-11-20 — Session-lease spike, part 2 (app)
- App spike as a separate `.spike` app on the Pixel 8 over Tailscale, against the separate test install: the page reports its lease state; Kotlin shows a native parked screen, checks the lease before each bridge command and writes the background release itself
- Lease holds between the app and desktop in every case tested, incl. takeovers during a reply, a release with JavaScript paused and a killed app. Phone switch 6.6 s, about 1.8 s of it the lease
- Gotchas: a reply stalls in the background, likely because Android freezes the WebView's renderer about 20 s after Home (to confirm; fix decided: `shortService` foreground service); the first load after an extension update ran cached code; `setAppState` isn't visual
- Unverified: WebSockets; document-start holding not built

### 2026-11-20 — Session-lease spike, part 1 (desktop)
- Per-save guard stopped for a session lease ("Use here"); spike against SillyTavern 1.19.0 in Chrome. Lease protects every data type tested; held (not refused) requests keep a parked tab quiet; switch to the reopened chat takes about 3.5 s with a 1 s grace
- Gotchas: ST popups are modal (re-raise the overlay); dry runs fire `GENERATION_STARTED`; held chat saves block reloads via `beforeunload`; Windows `EPERM` on lease writes falsely parks the holder
- Incident: an upload exemption let a parked tab, and later the cleanup, overwrite two real Memory Books files. Testing now only on the test install
- Unverified: part 2 (app), WebSockets, per-request check cost from the phone

### 2026-11-20 — Project setup
- Added `CLAUDE.md`, context files, the v0.1 save guard spec, `manifest.json` (`0.0.1`), a placeholder `index.js`, `package.json` (test script only) and a placeholder test
- The app's spec stays in the app repo only, not here
- Two-tab check confirmed: an old copy of a chat saves over newer messages, so the chat guard is needed
- Unverified: whether `loading_order: 1` loads before Memory Books (Phase 1)
