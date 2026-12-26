# TravelingTavern Extension `v0.2.0` — Session Lease

Requirements: `context/decisions/session-lease-spike.md` (cited as **R1–R44**). Requirement map: `session-lease-spike.md` → Requirement Map (final). App side: the TravelingTavern repo's `session-lease-app-spec.md`, which references this spec for every shared definition and never restates it.

## 1. Purpose and Rule

**Rule:** nothing TravelingTavern runs may delete or overwrite SillyTavern (ST) data unless the user confirmed it in a dialog. Saving an older copy over newer data counts as deleting.

**Problem:** an ST page reads data once and later saves whole files from its own copy. A page left open on one device erases what another device saved since (chats, settings, lorebooks, personas, extension files).

**Design: one active page per ST user.** A small lease file names the page that may write. Every other page is **parked**: it shows an overlay with **Use here**, and its requests to the server are held, never sent. Use here claims the lease and reloads the page, so it starts from fresh data. **Never stuck:** every parked or waiting state offers a way back in, and going ahead at the user's own risk (Take over anyway, Turn off protection: E4) is always a tap after a warning. The lease needs no knowledge of which endpoints save what; the per-save guard it replaces did (why, and the evidence: `context/decisions/session-lease-spike.md`).

**Scope:** every page that runs `session-lease.js`: desktop tabs with this extension installed, and the TravelingTavern app's page (bundled copy, app spec). Pages without it are not protected (E13).

## 2. Lease and Release Files *(shared contract)*

Two small JSON files in the ST user's files. Each ST user has their own, so the lease is **one active page per ST user**.

| | Lease | Release marker |
|---|---|---|
| Name | `tt-session-lease.json` | `tt-session-release.json` |
| Read | `GET /user/files/<name>` | same |
| Written by | the page that claims; then only the holder (E3) | only the holder that is releasing (E5, app: A5) |
| Means | who may write to SillyTavern now | "this exact claim was given up" |

### Reading

- Uncached every time: page `fetch(url, { cache: 'no-store' })`; Kotlin sends `Cache-Control: no-cache`
- **404 = the file doesn't exist.** Any other non-2xx, a network error, a body that isn't a JSON object, or a missing or mistyped required field = **unreadable**. Unreadable is never "missing" and never "free": the page parks (R11)
- **Bound: 10 s** (`LEASE_FETCH_TIMEOUT_MS`): every lease read (fetch and body) is aborted after 10 s and counts as "can't reach" (retried with a shorter bound, below), so no state waits on a server that accepts the connection but never answers: the start decision, a claim, the wait for `busy`, Take over anyway, a holder's checks. The lease's own CSRF token fetch has the same bound
- **Retry when ST couldn't be reached** (`0.2.1`): a read that fails with a network error or at its bound is tried again **every 2 s until 20 s after the read started** (`READ_RETRY_DELAY_MS`, `READ_BUDGET_MS`). The first attempt keeps the 10 s bound; each retry is bounded by **5 s** (`READ_RETRY_TIMEOUT_MS`) or the time left, whichever is shorter. That covers a drop of up to about 18 s when reads fail at once, and a hang of up to about 19 s. Why: on mobile data the first read after a pause can go out on a dead connection and hang, or meet a moment without signal, while the server is fine; one such read used to park the holder
    - **Not retried:** anything ST answered, i.e. 404 (missing), any other status (incl. 401 / 403), a 2xx that isn't valid (`damaged`). These decide at once
    - The 20 s count the time the attempts and the waits take, each attempt at most its own bound: a page frozen during a read (a phone in the background) still retries when it wakes, and a clock change can't stretch the read
    - After the 20 s the read is unreadable and the page parks as below (fail closed)
    - It sits in the file read itself, so every read of either file has it: the start decision, a claim and its verify, the wait for `busy`, a holder's checks, `onForeground()`, resume after a freeze, the re-read before a write (E3). Requests wait (held) meanwhile, and a read in the write queue keeps its place. The pair rule then decides on the read that succeeded
    - Each retry is logged: file name, attempt, why
- Unreadable has two park reasons, so the user reads the right text (E9): a network error, the 10 s bound, or a status other than 2xx / 404 parks as **`unreadable`** (can't reach ST); a 2xx answer that isn't valid JSON or has a wrong field parks as **`damaged`** (the file is damaged). Both decide the same way; only the text and the ways out (E9) differ
- The lease is read through the original `fetch`, never through the wrapper (R1)

### Writing

- `POST /api/files/upload` with the CSRF token the lease fetched itself (E6), body `{ "name": "<file name>", "data": "<base64 of the UTF-8 JSON>" }`. ST writes the file atomically (temp file + rename)
- A write can fail transiently (Windows `EPERM` on the rename, answered as 500). Retry rules: E3
- Every lease write has the 10 s bound too (then aborted). The release marker's `keepalive` upload (E5) is not: nothing waits for it. A write aborted at the bound may still land later: the next re-read finds it (an own pair is verified, not written again; a page that already gave up stays parked, E7)
- Each file stays under 1 KB. No other files are written

### Lease fields

| Field | Type | Meaning |
|---|---|---|
| `format` | integer | File format, currently **`1`** (below) |
| `holder` | string | Page id of the holder: **`<tab id>.<load id>`**. The tab id is one per tab (per page in the app), kept in `sessionStorage` for that origin, so a refresh keeps it and a duplicated tab copies it; the load id is new on every page load. Both random, no personal data, no dot inside either. Pairs compare the whole holder; only the start decision looks at the tab part (E4) |
| `epoch` | integer ≥ 1 | Counts claims. Every claim writes `epoch + 1`; a holder that must invalidate its own release marker bumps it to `epoch + 1` with itself as holder (E5, A5). Never compared alone: see the pair rule |
| `claimedAt` | string (ISO 8601) | Informational only |
| `busy` | boolean | The holder is generating a reply (E8). Claimers wait for it to clear (E4) |
| `active` | object or `null` | The holder's open chat, for reopening after a takeover (E4): `{ "avatar", "chatFile" }` or `{ "groupId", "chatFile" }` |

A claim writes all fields (`busy: false`, `active` carried over from the previous lease). The holder afterwards changes only `busy`, `active` and, for an epoch bump, `epoch`, always after re-reading the lease and confirming `holder` and `epoch` are still its own (E3).

**Readers ignore fields they don't know.** A page that writes the lease keeps nothing it doesn't know about: it writes only the fields of its own format.

### The pair rule

Every lease decision compares the pair **(`holder`, `epoch`)**, never `epoch` alone: "still holder", "the marker matches", Kotlin's pre-check (A4).

- **After a claim** the page waits the grace period, re-reads, and continues only if the lease holds its own pair (E4)
- **After an epoch bump** the holder re-reads the same way and continues only if the lease holds `(itself, new epoch)`; otherwise it parks
- A bump and a claim at the same moment can both write the same epoch number (`n + 1`). Whichever write landed last is in the file; the other page's re-read finds a different `holder` for that epoch and parks. The pair, not the number, decides

### Release marker fields

| Field | Type | Meaning |
|---|---|---|
| `format` | integer | Same format numbers as the lease |
| `holder`, `epoch` | string, integer | The exact claim being given up |
| `releasedAt` | string (ISO 8601) | Informational only |

- **The lease is released** only when both files are readable, both formats are known, and the marker's `holder` **and** `epoch` equal the lease's. Anything else: not released
- The marker never changes the lease. A late or stale marker (a closed tab's old claim, a frozen app thawing) no longer matches and means nothing
- A released claim's `busy` is stale and is not waited for (R15, E5)
- The marker is overwritten by the next release, never deleted

### No lease yet

No lease file (404) = free: the page claims (E4). A missing marker with a lease present = not released.

### `format`

- Every page knows a set of formats it can read, and writes only the newest format it knows
- **A page that reads a format it doesn't know parks** (fail closed, R41): it doesn't claim, doesn't offer Use here, and never writes over the file by itself. Only the user's **Take over anyway** after a warning writes over it (E4), in this copy's format; a newer reader that still knows that format then works, an older one meanwhile parks as before. Its parked state names the outdated side, which is always its own copy: the extension on desktop (`source: 'extension'`), the app in the app's page (`source: 'app'`). See `leaseState` reason `unknownFormat` (E11)
- A missing `format` is an unknown format.
- **`format` changes only for a change that would make an older reader decide wrongly** (a field whose meaning changes, a new field that a decision depends on). Additive fields that older readers can safely ignore don't bump it
- Why so strict: the app's bundled copy lags the extension (app releases vs `git pull`), so the two regularly run different versions against one file; a bump locks the older side out until it updates
- `format` is separate from `LEASE_VERSION` (E11), which changes with any lease behavior

### Time

No decision uses a clock time from the files: devices' clocks differ. `claimedAt` and `releasedAt` are for people reading the files.

## 3. Lease Writes

- **One write in flight at a time** (R24): claims, epoch bumps and `busy` / `active` updates go through one queue in the page. Otherwise an update that read the lease before an epoch bump can write the old epoch back
- **Every update re-reads first** and writes only if the lease still holds this page's pair (E2). Pair changed → park (`lost`) at once; unknown format → park (`unknownFormat`) at once. An unreadable or missing (404) lease may be transient: it counts as a failed attempt (below)
- **Bounded retry** (R7): a failed write (e.g. Windows `EPERM`, answered as 500) is retried after a random 100–200 ms, at most 3 attempts in total, re-reading before each; an unreadable or missing re-read counts as a failed attempt (a re-read that can't reach ST has its own retries first, E2). If the last attempt's re-read was unreadable or missing, the page parks (`unreadable` or `damaged`, or `lost` for a missing lease), whatever the write type. When all 3 attempts fail at the write:
    - **claim (incl. Take over anyway) or epoch bump** → the page isn't holder: it parks (`error`: the reads worked, the writes didn't; E9 offers Refresh, Take over anyway and Turn off protection). A claim or bump whose last write got no answer (network error, the 10 s bound) parks as `unreadable` (can't reach) instead, and so does Take over anyway whose own first read couldn't reach ST
    - **`active`** → the page stays holder; logged (only reopening the chat after a takeover is affected)
    - **`busy: true`** → see below; a `busy: false` stays pending as for `busy: false` (the failed write may still have landed)
    - **`busy: false`** → the page stays holder and keeps the pending `busy: false`: it goes with the holder's next lease write or check until it lands, so the file never stays `busy: true` after a reply
- **Skip unchanged writes:** no write when `busy` and `active` already have the values to be written
- **A failed `busy: true` is not just metadata:** claimers wouldn't wait for the reply. The generation request is sent only after `busy: true` is written and confirmed (E8). If that write fails after the retry above, the request is **not sent**: the wrapper rejects it with an `AbortError` (as ST's Stop would), so ST ends the generation, and the page reports `leaseNotice` `replyNotStarted` (E11): desktop shows one toast, "Couldn't reach SillyTavern to start the reply. Try again."; the app shows its native notice (A7)
- Bounded one-off delays only (`coding-standards.md` → Timers and Waiting, R34)

## 4. Claim and Takeover

**Claim** (Use here, an automatic claim at start, or the app's `useHere()` / `onForeground()`):

1. Read the lease and the marker. Unknown format → park (`unknownFormat`) and stop
2. **Wait for `busy`** (R6, R35) unless the lease is released (its `busy` is stale) or there is no lease: re-read once per second for at most 60 s while the lease is `busy`, reporting `waitingForReply`. A changed pair (another page claimed) parks this page (`lostRace`); a lease that becomes released ends the wait. After **10 s** of waiting, `leaseState.actions` offers **Take over anyway** (re-reported at the wait's next 1 s step); a tap ends the wait at the following step and continues as a forced claim (below). The one named polling exception (`coding-standards.md`). A `busy` that can never clear (R19) is prevented by E8, not waited out
3. Write `{ format, holder: own id, epoch: lease.epoch + 1 (1 if no lease), claimedAt, busy: false, active: carried over }`
4. **Grace:** wait 1 s, so a write the old holder already sent lands before this page loads
5. **Verify:** re-read; continue only if the lease holds this page's pair, else park (`lostRace`). Two pages claiming at once end with exactly one holder: the last write wins, the other's verify fails
6. Set the reopen flag (`sessionStorage`), abort held chat saves (E7), reload

**Start decision** (every page load; requests wait for it, E6):

- Lease's holder has this tab's id as its tab part (before the first dot): a refresh, or a duplicated tab. **Always bump the epoch** to `(this load's holder, epoch + 1)`, with `busy: false` (no reply can be running in a fresh load), and verify after the grace (pair rule, E2) before becoming holder. The newest load in that tab wins; an older page of the same tab fails its next pair check and parks. Each load has its own holder, so two loads of one tab never verify the same pair
- **A duplicated tab** therefore takes over from the original without a click (intended); the original parks at its next write
- On desktop, SillyTavern's first reads happen before the extension loads (E6), so the start bump's grace doesn't fully cover a save a duplicated tab's original still has in flight
- No lease, or the lease is released → **automatic claim** (steps 1–6, no click), at most once per tab between successful loads (a `sessionStorage` mark prevents a reload loop), cleared when a load becomes holder or the automatic claim ends without a reload
- Otherwise → parked (`held`). Lease or marker unreadable → parked (`unreadable`, or `damaged` for a 2xx answer that isn't valid: E2)
- **Prerendered page** (Chrome can load ST hidden while the address is typed, `document.prerendering`): the start decision **never runs** while hidden; requests wait for it (E6) and nothing is decided or written. On `prerenderingchange` the page **reloads** (E7's reload: held chat saves aborted, `reloadPending` fallback), and the fresh, shown load decides as usual. Not just starting on activation: a prerendered page's sessionStorage (its tab id) is swapped for the tab's at activation, and its ST data may predate the old page's last saves (a prerender of the address in the holder's own tab would bump and hold with that data). Costs one extra ST load, only when Chrome prerenders. Requests waiting for the start decision aren't in the held registry, so that reload can't abort a waiting chat save; ST doesn't save a chat while prerendered, and a page without user activation shows no "Leave site?". The app's WebView has no address bar and ST has no speculation rules, so it doesn't prerender

**Take over anyway (forced claim)**, offered on `unreadable`, `damaged`, `error`, `unknownFormat`, and on `waitingForReply` after 10 s (E9). Always a user tap after the warning "Anything unsaved on your other device may be lost." (the overlay's own card on desktop; the app's own dialog), never by itself:

1. Park `claiming` (requests held). During the wait for `busy`, the wait ends at its next step
2. Read both files once, only to choose what to write: a readable lease of a known format gives `epoch + 1` and its `active`; anything else gives epoch 1 and `active: null`. Nothing has to match, no wait for `busy`
3. A release marker that is damaged or in an unknown format is first replaced by one naming a fresh random holder (matches no lease), so other pages park as `held`, not `damaged` / `unknownFormat`. A marker that couldn't be fetched is left alone
4. Write the lease over whatever the file holds: `{ format, holder: <this tab id>.<new random load id>, epoch, claimedAt, busy: false, active }`. A new holder id, so no stale marker or older pair can match, and every other page parks at its next check by the pair rule (`lost`). Write queue and retry as E3; all attempts failed → `error` (`unreadable` when step 2's reads couldn't reach ST)
5. Grace, verify (`lostRace` if another write landed after it), reopen flag (`useHere`: reopen and reconnect), abort held chat saves, reload. The fresh load bumps from its own tab as usual. Protection stays on

**Turn off protection** (this tab only), offered on `unreadable`, `damaged`, `error` and `unknownFormat` (E9), the last resort for a problem that comes back on every load (writes that keep failing, a lease bug). Always a user tap after the warning "This page can save over newer changes from your other devices.":

1. Set `tt-lease-off` in this tab's `sessionStorage`, abort held chat saves, reload (E7). The flag is set before the reload, so if the user cancels it ("Leave site?" → Stay) the page parks `reloadPending` and its next load is already off: what the user confirmed. Held requests are dropped by the reload, never sent. **Never stands down in place:** the page that hit trouble may hold a stale copy, so it reloads from fresh server data before anything passes
2. A load that finds the flag stands down for this load: no wrapper, no lease reads or writes, no claim, no release. `window.__ttLease` is still defined (a second copy stands down) and reports `leaseState` `state: 'off'` (E11); desktop shows the banner (E9). ST then works as if the extension weren't installed
3. The flag survives refreshes of this tab, so the problem doesn't ask again on every load, until **Turn protection back on** (removes it and reloads; the fresh load decides as E4) or the tab is closed. Other tabs and devices stay protected. A duplicated tab copies `sessionStorage`, so it is off too (banner shown)
4. Storage blocked: the off mark goes on `window.name` (prefix `tt-lease-off-once:`) for the next load only, which removes it and restores the name (ST doesn't use `window.name`: E15). The prefix counts **only** when that load can't write `sessionStorage` and is a reload (Navigation Timing `type: 'reload'`); otherwise it is removed and ignored, because another site can name a window it opens (`window.open(url, name)`) and must never turn protection off

**Refresh**, offered on every error state (`unreadable`, `damaged`, `error`, `unknownFormat`, `reloadPending`): E7's reload (held chat saves aborted, so no "Leave site?"); the fresh load decides as E4

**Reopen the chat** (R10, R30): after a reload that follows any claim (Use here, automatic or onForeground), once ST fires `APP_READY` and the page is holder, open the `active` the lease held when this load became holder, with ST's context functions (`SillyTavern.getContext()`, read fresh each time: it returns a snapshot), the same steps as ST's own "open recent chat":

- **Character:** `selectCharacterById(index of avatar)`, then `openCharacterChat(chatFile)` if `chatId` isn't that chat, only if the character really is selected afterwards (ST skips the switch while a save or reply runs; the open would change the wrong character's chat)
- **Group → stays on ST's start screen** (logged): `openGroupChat` needs the group selected, and `openGroupById` isn't in ST's context (the lease imports no ST modules). The app reopens groups by its own `chatFile` route (E13)
- A character that no longer exists → start screen (logged)
- The reopen flag (`sessionStorage`) is read and removed when the page loads, so only the load right after the claim reopens; a load that ends up parked reopens nothing
- While the reopen is pending, `CHAT_CHANGED` doesn't write `active` (ST's startup chat changes would overwrite the chat to reopen). When it is over, the chat then open is recorded; without one `active` stays as it was

**Recording the open chat:** on `CHAT_CHANGED` the holder writes `active` (E3; skipped when unchanged): `{ avatar, chatFile }` for a character, `{ groupId, chatFile }` for a group, `null` without a chat.

## 5. Release (desktop)

Best effort, so closing the holder doesn't cost the next page a click (R15). The app releases differently: app spec A5.

- On **`pagehide`**, and on the Page Lifecycle **`freeze`** event (on `document`). Not on `beforeunload`, which fires before a "Leave site?" prompt the user may cancel. Only a holder releases; a parked page reloading after a claim never does
- **Why `freeze`:** Chrome may discard a frozen background tab, which never fires `pagehide`. The marker's request is sent synchronously from the handler (before any `await`); `keepalive` lets it finish while frozen
- Sent with `fetch(..., { keepalive: true })` through the original `fetch` with ST's request headers (not `sendBeacon`: the upload needs the CSRF header). Body: the release marker (E2) naming this page's exact pair. Never touches the lease
- **A refreshed holder** finds its own marker matching; the always-bump at start (E4) makes it stop counting (R16)
- **Back/forward cache** (R17): `pagehide` also fires when a page enters the cache, so a holder restored from it (`pageshow` with `persisted`) has released its claim. It parks at once (holds everything) and reloads; the fresh load decides as in E4
- **Resumed after a freeze** (`resume` on `document`): the app's foreground holder check (A5), **no reload** (a reload would cost unsent text). The page re-reads the lease and the marker:
    - Lease still holds its exact pair (no other page claimed): **bump the epoch** to `(itself, epoch + 1)`, invalidating its own marker, wait the grace, verify with the pair rule (E2), and hold again
    - Pair changed (another page claimed, incl. during the grace): park (`lost`, Use here). Lease unreadable: park (`unreadable`). Unknown format: park (`unknownFormat`). A failed bump: as E3
    - Requests wait for this check (like the start decision, E6): sent if the page holds again, held otherwise
    - A page released on `pagehide` ignores `resume`: a back/forward-cache restore fires `resume` and then `pageshow`, and keeps the reload above
- **Discarded after a freeze:** the marker was written on `freeze`, so the next page claims without a click. Reopening the discarded tab is a fresh load (E4)
- Desktop only: the app's page releases from Kotlin (app spec A5) and wires neither `pagehide` nor `freeze`
- **No marker** (browser crash, killed tab, power loss): the next page parks and offers Use here

## 6. Request Wrapper

Wraps `window.fetch`, `XMLHttpRequest.prototype.open` / `send` and `navigator.sendBeacon`. Nothing else in ST is patched.

**Server data** = a path under `/api/` or `/user/` (compared lower-case, trailing slashes ignored), or any method other than `GET`. Everything else (scripts, styles, templates, images, `/version`) passes untouched; `/csrf-token` passes after the ordering wait below. Every `GET` outside `/api/` and `/user/` only reads (E15).

| Page state | Server-data request |
|---|---|
| Before the start decision (R18), incl. a prerendered page (E4) | Waits for it, then as below |
| Holder, non-`GET`, not allowlisted | Re-reads the lease first (pair check); sent only if still holder, else the page parks and holds it |
| Holder, `GET` or allowlisted | Sent if the last lease read is at most 2 s old; otherwise re-read first, as above (R5, R21) |
| Parked | **Held** (R2): never sent, never refused |

A re-read that can't reach ST is retried first (E2): the request waits, and the page parks only after the last attempt.

- **Exempts nothing** (R1): no request passes by URL while parked. The lease's own reads and writes use the original `fetch` captured at install, so they never pass through the wrapper
- **Held** fetches stay pending; only their path and reject function are kept, never the request, so nothing can send one later. Held XHRs are never sent and never complete (refusing breaks ST's startup)
- **A held fetch whose own `AbortSignal` fires** (e.g. ST's Stop) is rejected with an `AbortError` and dropped at once, so it is never sent
- **`navigator.sendBeacon`** returns `false` without sending unless the page is holder (it can't wait for a lease check; ST doesn't use it)
- **CSRF token** (R42): the lease fetches its own once at install, `GET /csrf-token` through the original `fetch` (ST returns the session's existing token, E15). Kept in memory only, never logged, never in a message. A lease write answered `403` fetches the token again once and resends
- **CSRF ordering:** two token requests on a session without a token would each create one, and the later cookie wins. So ST's own `GET /csrf-token` waits until the lease's token fetch has finished, at most **2 s**, then is sent (never held), so ST's startup never stalls
- **Fail closed** (R11): a lease read that fails parks the page and holds the request
- **Allowlist** (R21): read-only `POST` endpoints, each confirmed read-only in ST's source for every tested ST version, kept in a named constant. Confirmed for 1.19.0, 1.19.1 and 1.20.1 (E15): `/api/settings/get`, `/api/characters/all`, `/api/characters/get`, `/api/groups/all`, `/api/chats/get`, `/api/chats/group/get`, `/api/chats/recent`, `/api/worldinfo/get`, `/api/avatars/get`, `/api/backgrounds/folders`, `/api/image-metadata/all`, `/api/secrets/read`, `/api/stats/get`, `/api/sd/comfy/workflows`, `/api/tokenizers/*/encode`, `/api/tokenizers/*/count` (`*` is one path segment). **Not** `/api/backgrounds/all`: it rewrites `image-metadata.json`. Anything not listed is checked. Allowlisted requests are still held while parked. On an untested ST version the allowlist is off (E12)
- **Before the extension loads** (desktop) ST sends only reads (`/csrf-token`, `/version`, `/api/secrets/read`, `/api/settings/get`, `/api/extensions/discover`). In the app the bundled copy is installed at document start, before any of them
- **Chat-load guard** (E16): in a holder, a chat save is also held while the open chat's last load failed, and a save of the open chat asked for before that chat is in the page (judged when it is asked for, before the lease check); `sendBeacon` to a chat-save path is refused then
- **User-file guard** (E17): in a holder, an upload (`/api/files/upload`) of a file is also held while this page's last read of that file failed; `sendBeacon` to the upload path is refused while any file is marked
- **Chat saves in order** (E18): in a holder, a chat save waits while an older one of the same chat runs, and is checked against the lease only in its turn; a read of a chat waits for that chat's saves; `sendBeacon` to a chat-save path is refused while a save of that chat runs or waits
- **WebSockets** (R31, checked, E15): ST 1.19.0 / 1.19.1 / 1.20.1 has no WebSocket endpoint and opens none; streaming reads fetch bodies; no `sendBeacon`, workers or form posts. Third-party extensions and server plugins could still open one (E13)

## 7. Parking and Reloads

- **A page becomes writable only through a fresh load that holds the lease** (R4): the start decision (E4) is the only place a page unparks. A page that lost the lease never re-claims by itself; it offers Use here, which claims and reloads. **Second exception, the user's:** a tab with protection off (E4) writes without the lease, but only from a fresh load after the user's tap and warning
- **One exception: resume after a freeze** (E5): a page that released on `freeze` holds again without a fresh load when the lease still holds its exact pair (no other page claimed since, so its data is still the newest). It still bumps and verifies first; requests wait for that check
- Parking is immediate: from that moment every new server-data request is held
- **Before any reload, abort only held chat saves** (R3): held `/api/chats/save` and `/api/chats/group/save` are rejected with an `AbortError`, so ST's `isChatSaving` clears and its `beforeunload` doesn't block the reload with "Leave site?". These paths are a named constant (E15). Chat saves the chat-load guard held (E16) are aborted the same way. One it held because the chat wasn't loaded yet is also rejected with an `AbortError` without a reload, once the chat is there (E16); uploads the user-file guard held (E17) are not (they are pending fetches no `beforeunload` waits on, and aborting would run the extension's error paths for nothing). **Then wait one task (`setTimeout(0)`) before reloading:** ST clears the flag in its save handlers, which run only after the rejection; reloading at once lets `beforeunload` cancel the reload
- **A reload that didn't happen** (cancelled by `beforeunload` or the user): a page still alive **2.5 s** later parks as `reloadPending` (E9), never stays in `claiming`; its **Refresh** button reloads again (E9). No new claim: the fresh load decides (E4)
- **Held reads are never aborted:** an extension that sees a failed read may write a default file (Memory Books does). They stay pending until the page unloads
- No held request is ever sent, before or after a reload. A chat save **waiting for its turn** (E18) isn't held: it is sent later, by a page that is still the holder; before a reload it is aborted like a held one

## 8. `busy`

`busy` tells claimers the holder is generating a reply, or hasn't saved it yet (R8, R19).

- **Tied to the generation request itself,** not to ST's `GENERATION_STARTED` event (it fires for dry runs too, and has no end event when a generation fails before it starts). The wrapper holds a request to a generation endpoint until `busy: true` is written and confirmed (E3), then sends it. The reply **ends** when that response is over: the body fully read or the stream closed, an error, or the read cancelled (Stop). **Never when the headers arrive:** a streaming reply continues long after them. Dry runs and generations that fail before sending never set it
- **Then the chat save:** ST saves the reply only after the response ends, up to about a second later, more on a hidden page (E15). A claim landing in between would hold that save and lose the finished reply. So after the last reply ends, `busy` stays `true` until a request to a chat-save path (E7, `CHAT_SAVE_PATHS`) that **started after that end** (reached the wrapper, before the lease check) has completed, whatever its status (a network error too); then `busy: false` is written. An earlier save (e.g. the user's message) doesn't count. A save that waited its turn (E18) counts from when it was asked for and completes when it really ended
- **Bound: 3 s** (a one-off delay, E3). No such save completed by then (nothing generated, an error, a quiet generation, no chat open, or ST skipped the save: E15) → `busy: false` at the bound and one warning with the generation's path and the reason (no chat data)
- **A new reply during the wait:** `busy` stays `true`; the wait starts again when that one ends. If that reply can't start (its `busy: true` write fails), the wait is gone and `busy: false` stays pending (E3); the next lease check, possibly the earlier reply's own save, writes it, so `busy` may clear just before that save (only when ST is barely reachable)
- A page that parks during the wait writes nothing; one that is no longer holder when the reply ends doesn't wait (its save is held). `leaseState.busy` (E11) stays `true` until the wait is over
- Generation endpoints, a named constant (checked per ST version, E15; confirmed for 1.19.0, 1.19.1 and 1.20.1): any `/api/backends/*/generate` (so a new backend still sets `busy`; today `chat-completions`, `text-completions`, `kobold`), plus `/api/novelai/generate` and `/api/horde/generate-text`
- **Fallback:** the end of a response is seen by passing its body through a stream of the lease's own (a rebuilt `Response`). If the `Response` can't be rebuilt, `busy: false` is written at the headers instead, without the chat-save wait, and a warning is logged, so `busy` never sticks (the reply may still be streaming; a claimer could then not wait for it)
- `busy` written by an epoch bump (resume, the app's foreground bump) comes from this page's own generations or save wait, never copied from the lease (a reply that ended while released wrote no `busy: false`). A `busy` write that finds the lease at this page's own newer pair retries once with that pair
- Several generation requests at once (e.g. an extension's background summary during a reply): `busy` stays `true` until the last one finishes, then the chat-save wait above. They share one `busy: true` write
- **A reply after this page's own epoch bump** (a return to the app, a resume after a freeze) while another still runs: the shared write was for the older pair, so it decides nothing. `busy: true` is written again for the pair the page holds now, one write for all replies that wait, and that one is checked; the same when the bump lands while the write is awaited (a resume's check is waited for). At most `BUSY_REWRITES` (3) times per reply, then it isn't started (`AbortError`, `replyNotStarted`) rather than held on a holder page. Another holder, a parked page or an unreadable lease still holds it; a write that keeps failing still refuses it, and `busy` then stays `true` for the reply that runs (no pending `busy: false`)

## 9. Web Overlay (desktop)

Shown by `index.js` from `tt-lease` events of type `leaseState` (E11). **Overlay only, no toast** for parked tabs. Never shown in the app's page.

**Behavior**

- A `<dialog>` opened with `showModal()`, covering the window, so it sits above ST's loader and popups and everything under it is inert. Whenever another dialog opens while parked (ST popups are modal), the overlay is closed and re-opened so it is the top modal again and **Use here** stays clickable. Escape can't close it
- The buttons come from `leaseState.actions` (E11), in that order: **Use here**, **Refresh**, **Take over anyway**, **Turn off protection** call the `window.__ttLease` member of the same name (Refresh reloads directly if the lease doesn't offer it). A parked card whose `actions` has nothing known still shows Refresh, so no card is a dead end
- **Warning step** before Take over anyway and Turn off protection: the card's content is replaced, in the overlay's own DOM (no `window.confirm`, no ST popup), by a title, the warning line, the action's button and **Cancel** (back to the card). A new `leaseState` replaces it
- **Protection-off banner** (`state: 'off'`): a bar fixed under ST's top bar (`top: var(--topBarBlockSize)`, ST's own variable, E15; `z-index` below ST's top-bar drawers), centered at `--sheldWidth`, theme colors, accent border. Text: "Protection is off in this tab. If this keeps happening, please report it on GitHub with the steps that led to it, or uninstall the extension." ("GitHub" links to the repo's Issues page, new tab) and a **Turn protection back on** button. Stays visible while off; no overlay

**Design**

- A **centered card** (rounded, soft shadow, narrow, full width minus margins on small windows) on a **dimmed, blurred backdrop** (`::backdrop`, `backdrop-filter: blur(var(--SmartThemeBlurStrength))`)
- Content, top to bottom: a clear **title**, **one line** of text, then the buttons: the first (primary) **large, full-width, rounded**, the others smaller and plainer below it (transparent, border in `--SmartThemeBorderColor`), stacked
- While claiming (`claiming`, `waitingForReply`): a **spinner** instead of the primary button; any offered action (Take over anyway after 10 s) sits below it as a secondary button. Under `prefers-reduced-motion: reduce`, and under ST's own **Reduced Motion** setting (ST's `reduced-motion` class on `body`), the spinner doesn't rotate (a static indicator instead) and the card's fade-in is off
- **Colors from ST's theme variables** (confirmed in ST 1.19.1 `public/style.css`), so it matches the user's theme: card background `--SmartThemeBlurTintColor`, text `--SmartThemeBodyColor`, border `--SmartThemeBorderColor`, shadow `--SmartThemeShadowColor`, spinner accent `--SmartThemeQuoteColor`, font size `--mainFontSize`, transitions `--animation-duration`
- The button **builds on ST's `menu_button` class**, made full width and larger, with a **soft accent fill** (`--SmartThemeQuoteColor` mixed into `--SmartThemeBlurTintColor`), an accent border (`--SmartThemeQuoteColor`), text in `--SmartThemeBodyColor`, and a **stronger tint on hover and keyboard focus** that outranks ST's own `menu_button` focus fill
- **Focus:** the card takes the focus when the overlay opens (and when it's re-raised), not the button, so the button shows its focus tint only once tabbed to (Chrome ignores `autofocus` on the dialog)
- **Static markup built with DOM methods** (`createElement`, `textContent`); no HTML strings, no data in markup, no external fonts or assets. Styles in one `<style>` element the extension adds once, every rule scoped to the overlay's own class prefix
- No other change to ST's look

**Texts and buttons by `reason`** (buttons primary first, from `actionsFor`, E11)

| `reason` | Title | Line | Buttons |
|---|---|---|---|
| `held`, `lost` | In use on another device | Use SillyTavern here instead? | Use here |
| `claiming` | Taking over… | Loading your chat on this device. If your browser asks whether to leave the site, choose Leave. | spinner |
| `waitingForReply` | Finishing a reply… | Your other device is still writing a reply. After 10 s: "… If it has stopped responding, you can take over anyway." | spinner; after 10 s Take over anyway |
| `lostRace` | Another device took over | It claimed SillyTavern first. | Use here |
| `unreadable` | Can't reach SillyTavern | Nothing is saved from this page. Check that SillyTavern is running. | Use here, Refresh, Take over anyway, Turn off protection |
| `damaged` | The lease file is damaged | TravelingTavern can't read its lease file. Nothing is saved from this page. | Take over anyway, Refresh, Turn off protection |
| `error` | Something went wrong | TravelingTavern couldn't update its lease file. Nothing is saved from this page. | Refresh, Take over anyway, Turn off protection |
| `unknownFormat` | Update needed | Update the TravelingTavern extension to use SillyTavern here. | Refresh, Take over anyway, Turn off protection |
| `reloadPending` | Reload needed | Reload this page to finish taking over. | Refresh |
| `chatNotLoaded` (E16; also when the chat is still loading after 30 s, until it is there) | This chat didn't load | Saving now could replace the whole chat on your SillyTavern, so nothing was saved. Refresh to load it again. | Refresh, Turn off protection |
| `fileNotLoaded` | A file didn't load | Saving now could replace it on your SillyTavern with default settings, so nothing was saved. Refresh to load it again. | Refresh, Turn off protection |

**Warning texts**

| Action | Title | Line | Confirm button |
|---|---|---|---|
| Take over anyway | Take over anyway? | Anything unsaved on your other device may be lost. | Take over anyway |
| Turn off protection | Turn off protection in this tab? | This page can save over newer changes from your other devices. On a `fileNotLoaded` card: "A file didn't load. With protection off, an extension can save its default settings over it." | Turn off protection |

## 10. Model Connection After a Takeover Reload

ST connects to the model at startup only when its **Auto-connect** option is on (`power_user.auto_connect`, off by default). After a takeover reload the user would otherwise land in their chat unable to generate (R36).

- After a reload that follows **Use here** or the app's `onForeground()` claim (not the automatic claim: ST's own Auto-connect decides there), once `APP_READY` has fired and the page is holder: if `onlineStatus` is `no_connection`, the page presses ST's connect button for the selected API once (the buttons of ST's `RA_autoconnect`), by `main_api`: `kobold` → `#api_button`, `novel` → `#api_button_novel`, `textgenerationwebui` → `#api_button_textgenerationwebui`, `openai` → `#api_button_openai`. Any other API (e.g. `koboldhorde`) has none: nothing is pressed, the wait below still decides
- Already connected (e.g. ST's own Auto-connect got there first): nothing is pressed
- **Already connecting:** the selected API's button carries ST's `disabled` class (from `startStatusLoading()` until `stopStatusLoading()`, E15) → nothing is pressed (a press would start a second status check); the wait below still decides
- **End of ST's attempt:** `ONLINE_STATUS_CHANGED` to anything but `no_connection`, or else a bounded wait of **10 s** after the press, then `onlineStatus` decides (a failed attempt fires no event)
- Still not connected after ST's own attempt: the page reports `leaseNotice` `notConnected` (E11). Desktop shows one toast, "Not connected to a model. Connect in API Connections."; the app shows its native notice (A7) until `leaseState.connected` turns `true`
- `leaseState.connected` follows ST's `onlineStatus` (set at `APP_READY` and on every `ONLINE_STATUS_CHANGED`), on every page, not only after a takeover
- Reopening the chat (E4) doesn't wait for the connection
- **When the hooks attach** (reopen, reconnect, `connected`, `CHAT_CHANGED` → `active`): on desktop at once (the extension loads during ST's startup). In the app's page (injected at document start) on `load`; `getContext()` throws until ST's `script.js` resumes from its own `load` wait, which runs after the lease's listener (E15), so a context that can't be read on `load` is tried once more one task later (`setTimeout(0)`); still unreadable → a warning, no hooks (lease safety doesn't depend on them). `APP_READY` is auto-fired for late listeners, so nothing is missed
- Never changes ST's settings (doesn't turn Auto-connect on)

## 11. App Contract *(shared)*

Everything the app and the extension rely on from each other. Changing any of it is raised with the owner first and bumps `LEASE_VERSION`.

### Files

| File | Where | Role |
|---|---|---|
| `session-lease.js` | extension repo root | The lease core: a classic script, one IIFE, no `import` / `export`. The only copy; the app bundles it through its submodule (pinned tag) and injects it at document start (A2) |
| `index.js` | extension repo root | Desktop only: loads `session-lease.js`, shows the web overlay (E9), announces the extension |

### One lease instance per page (R40)

- `session-lease.js` installs once per page, in the main frame only, and **never on SillyTavern's login page** (URL pathname ending in `/login`, compared lower-case with trailing slashes ignored; the query string isn't part of the pathname). There the lease's files answer `403`, so it would park and hold the login request; the login page sends only ST's public `/api/users/*` requests. It defines `window.__ttLease` as non-writable and non-configurable; a second copy that finds it already defined **stands down completely** (no wrapper, no lease reads, no messages)
- **In the app's page** the bundled copy is injected at document start, so it is always first (and attaches its ST hooks on `load`, E10). An installed extension then stands down for the lease, but still announces itself (`window.__ttExtension`, `tt-extension-ready`) so `leaseInfo` can report its version
- **On desktop** `index.js` sets `window.__ttLeaseSource = 'extension'` and loads `session-lease.js`. A copy injected without that mark reports `source: 'app'`
- Where reports go: if the app's `TravelingTavern` listener exists, to the app (messages below); otherwise a `tt-lease` `CustomEvent` on `window`, for `index.js`. Its `detail` is `{ type, ...fields }`: `type` is the message type (`leaseState`, `leaseInfo` or `leaseNotice`) and the fields are that message's, below. `index.js` drives the overlay from `leaseState` and the toasts from `leaseInfo` (untested ST version, E12) and `leaseNotice`

### `window.__ttLease`

Frozen, defined once, before the wrapper is installed (an install error can't leave held requests behind dead buttons). Only the user can turn protection off, in one tab (`turnOffProtection`).

| Member | Meaning |
|---|---|
| `version` | `LEASE_VERSION`, an integer |
| `source` | `'app'` or `'extension'`: which copy runs in this page |
| `useHere()` | Use here: claims if parked and not already claiming (E4), then reloads. Returns a promise; outcome is reported through `leaseState` |
| `onForeground()` | The app returned to the foreground. Holder: confirm the lease is still its own, bump the epoch if its release marker matches (A5), else park. Parked: claim **only if the lease is released** (R43), else stay parked. Always reports `leaseState`, even when unchanged (unless a claim's reload follows; off: re-reports `state: 'off'`). Returns a promise |
| `takeOverAnyway()` | Take over anyway (E4), only while `leaseState.actions` lists it. The caller has shown the warning. Returns a promise (`ignored` when not offered; `forcing` during the wait for `busy`, whose claim then reloads); the outcome is reported through `leaseState` |
| `turnOffProtection()` | Turn off protection in this tab (E4), only while offered; the caller has shown the warning. Sets the flag and reloads. Returns `true` when it reloads, else `false` |
| `turnProtectionOn()` | Only while off: removes the flag and reloads protected. Returns `true` when it reloads, else `false` |
| `refresh()` | Refresh (E4, E7), only while offered: aborts held chat saves and reloads. Returns `true` when it reloads, else `false` |

Nothing else is exposed. No member takes arguments, and none can make a parked page writable without a claim and a fresh load (R4); turning protection off also goes through a fresh load.

### Messages to the app

Posted as JSON strings to the app's `TravelingTavern` listener, main frame only, in the app's envelope `{ "v": 1, "type": "...", ... }`. The app registers the listener for its saved server's origin only.

**`leaseState`**: sent once the start decision is made, on every change (holder ↔ parked, a new reason, `epoch`, `busy`, `actions`), and on every `onForeground()`, unchanged too (unless a claim's reload follows): the app's pre-check (A4) may have put up its own parked scrim and waits for the page to confirm. A load with protection off sends it once at install (`state: 'off'`).

| Field | Type | Meaning |
|---|---|---|
| `state` | `"holder"`, `"parked"` or `"off"` | `"off"`: protection is off in this tab (E4); the other fields are `null` / `false`, `actions` is `["turnProtectionOn"]` |
| `reason` | string or `null` | `null` when holder. Parked: `"held"` (another page holds the lease), `"lost"` (this page lost it), `"claiming"`, `"waitingForReply"` (claiming, waiting for the other page's `busy` to clear: R29), `"lostRace"` (another page claimed first), `"unreadable"` (a lease file couldn't be fetched: ST unreachable), `"damaged"` (a lease file answered 2xx but isn't valid: E2), `"error"` (lease writes kept failing while reads worked, or a lease-code error: E3), `"unknownFormat"` (a lease file in a newer format: this page's own copy is outdated, so in the app's page the app needs an update: E2), `"reloadPending"` (the reload after a claim didn't happen: E7), `"chatNotLoaded"` (the open chat didn't load, or still hasn't after 30 s, and a chat save was held: E16; in the second case it clears by itself, `holder` follows; the page is still holder in the lease file, `epoch` is the one it holds), `"fileNotLoaded"` (this page's read of a user file failed and an upload of that file was held: E17; holder in the lease file as with `chatNotLoaded`, which wins when both apply) |
| `pageId` | string or `null` | This load's `holder` id (`<tab id>.<load id>`); `null` when off |
| `epoch` | integer or `null` | The epoch this page holds; `null` if it never held the lease in this load |
| `busy` | boolean | This page is generating a reply or waiting for its chat save (E8), with `busy: true` in the lease |
| `connected` | boolean | ST is connected to a model (`onlineStatus` isn't `no_connection`); the app shows its notice when a holder reports `false` after a takeover (E10, A7) |
| `actions` | array of strings | The ways out offered now, primary first: `"useHere"`, `"refresh"`, `"takeOverAnyway"`, `"turnOffProtection"`, or `"turnProtectionOn"` when off. Each calls the `window.__ttLease` member of the same name. Per reason: E9's table (`chatNotLoaded`, `fileNotLoaded`: `["refresh", "turnOffProtection"]`); `[]` for a holder and while `claiming`; `waitingForReply` gets `["takeOverAnyway"]` after 10 s. Readers ignore values they don't know |
| `origin` | string | `location.origin`, where Kotlin reads the lease files and sends its release |

**`leaseInfo`**: once per page load after the start decision, and again whenever `tt-extension-ready` fires.

| Field | Type | Meaning |
|---|---|---|
| `leaseVersion` | integer | `LEASE_VERSION` of the running copy |
| `extensionVersion` | string or `null` | Installed extension's `manifest.json` version (display only), from `window.__ttExtension` |
| `extensionLeaseVersion` | integer or `null` | Installed extension's `LEASE_VERSION` |
| `stVersion` | string or `null` | From ST's `/version`; `null` if it couldn't be read |
| `untestedServer` | boolean | `stVersion` outside `TESTED_ST_VERSIONS` (E12) |

The app compares the two versions in both directions (A8):

- `extensionLeaseVersion < leaseVersion`: the desktop extension is older than the app's copy → prompt to **update the extension**
- `extensionLeaseVersion > leaseVersion`: the extension is newer than the app's bundled copy → prompt to **update the app**
- `extensionLeaseVersion` `null`: no extension installed → offer to install it

It also uses `leaseVersion` to confirm its page runs the current code (R26, A2).

**`leaseNotice`**: a one-off event the user should hear about, sent once each time it happens.

| Field | Type | Meaning |
|---|---|---|
| `kind` | string | `"replyNotStarted"`: `busy: true` couldn't be written, so the generation request wasn't sent (E3, E8). `"notConnected"`: after a takeover reload ST is still not connected to a model after the page's connect attempt (E10) |

Readers ignore a `kind` they don't know. Desktop shows the toast for each kind (E3, E10); the app shows its native notices (A7).

### `window.__ttExtension`

Set by `index.js` before it loads (or stands down for) `session-lease.js`: `{ version: "<manifest version>", leaseVersion: <integer> }`, frozen. Then it fires `tt-extension-ready` on `window`.

### CSRF token for the app's release (R42)

The page never sends ST's CSRF token in a message. For the background release, Kotlin fetches its own from `GET /csrf-token`; ST returns the session's existing token, so the page's keeps working (app spec A5).

### Versions

- **`LEASE_VERSION`** (integer, in `session-lease.js`): bumped on every change to lease behavior or to this contract. The app compares it; it never parses `manifest.json`'s version. Currently **5**: `0.2.4` holds saves of a chat that isn't loaded yet (E16) and starts replies after the page's own epoch bump (E8), and sends a chat's saves in order (E18); no new contract value. **4**: `0.2.3` added the user-file guard (E17) and the `leaseState.reason` `fileNotLoaded`. **3**: `0.2.2` added the chat-load guard (E16) and the `leaseState.reason` `chatNotLoaded`. **2**: `0.2.1` added the read retry (E2). The files are unchanged, so `format` stays 1
- **`format`** (E2): bumped only when the files change incompatibly
- **`manifest.json` version** (`MAJOR.MINOR.PATCH`): the release shown to users; this spec shipped as `0.2.0`; the read retry (E2) ships as `0.2.1`; the chat-load guard (E16) as `0.2.2`; the user-file guard (E17) as `0.2.3`; saves before the chat is there (E16), replies after a return (E8) and chat saves in order (E18) as `0.2.4`
- **Release candidates and tags:** see `CLAUDE.md` → Versioning

### Names

`window.__ttLease` (incl. `takeOverAnyway`, `turnOffProtection`, `turnProtectionOn`, `refresh`), `window.__ttLeaseSource`, `window.__ttExtension`, `tt-extension-ready`, `tt-lease` (and its `type` field), `leaseState`, `leaseInfo`, `leaseNotice`, `LEASE_VERSION`, `TESTED_ST_VERSIONS`, `session-lease.js`, `tt-session-lease.json`, `tt-session-release.json`, the `TravelingTavern-Extension` folder, the app's `TravelingTavern` listener.

The app's own `window.__ttBridge` is not part of this contract.

### What the contract never does

- Pass ST data, the CSRF token or anything from chats, cards, lorebooks or settings to the app. Messages carry only the fields above
- Turn the lease off, skip the wrapper, or make a parked page writable without a claim and a fresh load, except by the user's tap after a warning (Take over anyway: a claim and a reload; Turn off protection: this tab only, after a reload). The one internal exception is resume after a freeze (E7)
- Log content: logs carry the kind of event, the reason, endpoint paths and counts only

## 12. Version Check

- `TESTED_ST_VERSIONS` in `session-lease.js`: the ST versions this lease was tested against, starting with **1.19.0 and 1.19.1** (the spike), and **1.20.1** since `0.2.4`. Read from ST's `/version` at start
- The lease depends on ST's names in six lists: the allowlist (E6), the chat-save paths (aborted before a reload, E7; ending the save wait, E8; held by the chat-load guard, E16), the chat-load paths, what ST requests before a load, and the context fields that match them to the open chat and show whether it is there (`chat`, `chatMetadata.integrity`: E16), the user-file read and upload paths and what ST answers on them (`/user/files/*`: 404 only for a missing file; `/api/files/upload` `{ name, data }`: E17), the generation endpoints (E8) and the connect buttons (E10). Everything else is held or checked whatever its name
- **Untested ST version:** the allowlist is turned off (every request is checked: slower, never less safe); `leaseInfo.untestedServer` is `true`; desktop (`index.js`, from the `leaseInfo` event) shows one toast, without a title: "TravelingTavern hasn't been tested with this SillyTavern version." Only on a holder page (on a parked page it would sit behind the overlay), once per ST version per browser (the version shown is remembered in `localStorage`; if storage is blocked, it shows again on the next load). Chat-save and generation paths stay as they are: if ST renamed them, a reload may show "Leave site?", `busy` clears only at the 3 s bound after each reply, or a takeover may not wait for a reply; the checklist (E14) catches all three before the version is added
- On every ST release: re-check the six lists in ST's source (`ext-0.2-st-source-notes.md`), run the checklist on the test install, then add the version

## 13. Known Limits

| Limit | Effect | What would close it |
|---|---|---|
| Pages without the lease code (a desktop browser without the extension, the extension disabled, other ST clients, scripts) | They write freely | A server plugin that enforces the lease on the server |
| A write slower than the grace period plus the new holder's reload | It could land after the new holder loaded (not seen, incl. a 3 MB save) | Server plugin: refuse writes from a page that isn't the holder |
| Release is best effort | A crash leaves the lease held; the next page needs Use here | — (by design) |
| WebSockets from third-party extensions or server plugins (R31; ST itself has none, E15) | The wrapper doesn't see them | Server plugin, or wrap if one is found |
| A page that parked while a message was being edited | "Leave site?" on the takeover reload (`this_edit_mes_id >= 0`, not cleared by aborting chat saves); discarding the stale edit is correct. Desktop: the overlay says to choose Leave (E9). App: confirms `onJsBeforeUnload` itself, only during a takeover reload (A2) | — |
| Memory Books writes default files in the holder when a read fails transiently (R32) | Closed for what the page can see (E17, `0.2.3`): a read that fails (network, non-2xx other than 404, a body that breaks off) holds the upload. Still rewritten: a file that answers 2xx but Memory Books judges invalid (below) | The rows below |
| A user file that answers 2xx but its extension judges invalid (a damaged file, a file from a newer Memory Books, a prompt with a blank text: E17) | Memory Books rewrites it with its defaults: the page can't know an extension's rules | The app's phone backup and Restore; report to Memory Books |
| A proxy that answers 404 for a user file that exists (E17) | Counted as missing: the upload of defaults isn't held | — (ST itself answers 404 only for a missing file, E15) |
| An extension that reads a user file and later uploads the same name on purpose, after a failed read (E17) | Its upload is held and `fileNotLoaded` shown: Refresh fixes it | — (fail closed) |
| An upload whose body isn't a JSON string with a `name` (a `Request` object, a `Blob`) while any user file is marked (E17) | Held although it may be another file's: Refresh fixes it | — (fail closed) |
| A Memory Books job (a memory, `/scenememory`) that waits behind a held upload (E17) | Dropped without notice on Refresh: Memory Books keeps its job queue in memory only. No model call was made and nothing was written; the user starts it again | — (Memory Books' own queue) |
| A failing read of a user file an extension reads at startup (Memory Books 9.6.1 reads `stmb-side-prompts.json` at load, E17) | `fileNotLoaded` comes at page load, before the user does anything: Refresh fixes it | — (by design: its upload would replace the file) |
| Switch cost (R22, measured) | Desktop about 3.3 s, phone about 6.6 s from Use here to the reopened chat; about 1.8 s of the phone's is the lease (grace and checks), the rest ST reloading | Server plugin (no reload needed) |
| A holder that doesn't yet know it lost the lease still releases on `pagehide` (it can't read the lease while leaving) | Its stale marker overwrites the real holder's, so the next page needs **Use here** (one click). Never data: a stale marker frees nothing | Server plugin |
| A holder that stops without `pagehide` or `freeze` (a crash, a killed process, a discard that skips freezing first; frozen-then-discarded tabs release on `freeze`, E5) | No marker: the next page needs **Use here** | — (release stays best effort) |
| A tab closed (or discarded) during a claim, after its claim write and before its reload becomes holder (it isn't holder yet, so it writes no marker: E5) | The lease names a page that's gone: the next page needs **Use here**. Never data | — (release stays best effort) |
| Chrome's automatic (proactive) discards may skip the `freeze` event (untested: only an urgent discard could be triggered) | No marker: the next page needs **Use here** | Investigate if seen; release stays best effort |
| A parked tab whose chat save is held, closed, reloaded or navigated away by hand (Refresh and every other reload the lease starts abort held chat saves first: E7) | ST's own "Leave site?" prompt. The held save is never sent either way | — |
| A reply can't move to another device | A takeover waits for the reply (up to 60 s), then reloads | — |
| Horde text replies are asynchronous: `/api/horde/generate-text` only submits the job, the reply comes from later `/api/horde/task-status` polls (E15) | A takeover doesn't wait for a Horde reply; its polls and save are held once the old page parks, and the reply is lost (never data) | Track Horde's polling, or a server plugin |
| Group chats aren't reopened after a takeover (ST's context has no function that selects a group; E4) | Desktop lands on ST's start screen; `active` keeps the group. The app reopens groups by its own `chatFile` route | A group-select function in ST's context, or a dynamic import of ST's `group-chats.js` (owner decision) |
| ST's Auto-load chat can win the startup race: its `active_character` / `active_group` setting comes from ST's settings file, and if the old holder's settings save didn't land, it may open a different chat while the reopen runs (neither is awaited) | The page may end on the auto-loaded chat, recorded as `active`. Never data | — |
| A chat file deleted outside ST's normal flow (on disk, or by another client), while the lease still names it | The reopen starts it again, empty (ST's `getChat` for a missing file) | — (accepted; no guard) |
| ST's Custom (OpenAI-compatible) chat completion source bypasses its status check (`onlineStatus` "Status check bypassed") | Counts as connected with the model down: no `notConnected` notice; the first reply fails in ST as usual | — (ST's own behavior) |
| ST doesn't save after every reply end (a failed or errored generation, a quiet generation; on a hidden page its save wait can time out and skip the save: E15), and a save can take longer than 3 s (slow extension handlers on `MESSAGE_RECEIVED`, a hidden page's slowed timers) | Up to 3 s of needless waiting when no save comes; a save later than 3 s can still lose the reply (never data); a skipped save leaves it unsaved whatever the lease does | Server plugin, or a longer bound if seen |
| A failed `busy: false` on a holder that then goes idle (no further lease write or check to carry it) | One claimer can wait the full 60 s cap | Server plugin, or the holder retrying on its next activity (already the rule, E3) |
| A reply that ends while the page checks the lease after a freeze (about a second, E5, E8) | `busy` can stay `true` until that page's next reply ends, or it reloads or is closed. No data is lost; another device's Use here waits up to 60 s, with Take over anyway after 10 s | The resume's check clearing `busy` when no reply runs any more (`project-schema.md` → Later Ideas) |
| A damaged lease or release marker (a truncated write, a hand edit, a disk problem) | Every page parks (`damaged`); Use here can't build on it | **Take over anyway** (E4) writes a fresh claim (and a fresh marker if that one is damaged) |
| Take over anyway while the other device is still writing (a reply, a save in flight, or a holder that isn't really stuck) | That device's unsaved work is lost: its reply's save and later writes are held once it parks; a write already in flight may still land within the grace | — (the user's choice after the warning) |
| Take over anyway over an unknown (newer) `format` | The file is rewritten in this copy's format. Pages of the newer copy read it if they still know that format; the older copy keeps working until it updates | Update the outdated side (E2) |
| A tab with protection off (E4) | It writes like a page without the lease: it can save over newer changes from other devices, and no other page knows it is writing (it holds no lease and parks nobody). The banner stays visible and asks for a report | — (the user's last resort after the warning); a server plugin could refuse its writes |
| A duplicated tab copies `sessionStorage`, so a duplicate of a tab with protection off is off too | Two unprotected tabs; both show the banner | — (Turn protection back on in each) |
| A server that accepts the connection but never answers | A lease read takes up to 20 s (its retries, E2), a write up to 10 s, before it counts as "can't reach" (`unreadable`, with its ways out). A claim whose three writes all hang can take about 30 s to show them; a lease write whose re-reads can't reach ST, about 60 s (three attempts of one read each); Take over anyway with ST down the whole time, about 80 s (its first read comes on top; up to about 110 s when its writes hang too). A write aborted at the bound can still land later (found by the next re-read) | — (the bounds, E2) |
| ST 1.19.1's `/api/chats/get` answers 200 with `{}` when its own read of the chat throws (its `catch`, E15) | The page can't tell it from a new, empty chat: not guarded (E16); ST adds the greeting and saves over the file | ST 1.20.1 (answers 500) |
| An extension that reads the open chat itself (E16 matches loads by chat, not by caller) | Its failed read marks the page (a save is then held and `chatNotLoaded` shown although ST's own load worked: Refresh fixes it); its successful read clears a mark no save was held for yet | Telling ST's own load apart, if it is ever seen |
| A message typed into a page showing `chatNotLoaded` (E16) | Lost on Refresh (its save was held); far less than the whole chat | — (by design) |
| A message sent while the open chat is still loading or being re-read (E16) | Its save is held and ST's arriving chat replaces it in the page: the message is gone, the chat intact. Without the guard the file kept only that message | — (ST's own behavior) |
| A save held during a load of a character chat (E16) | ST shows its red "Chat could not be saved" toast although nothing is lost; the next save writes the whole chat | — (accepted: ST can't be told otherwise) |
| ST's request compression (`performance.requestCompression`, off by default) makes a large save's body unreadable (E16) | It can't be matched, so another chat's save is held too while the open chat loads. A save packed while the chat was empty but asked for after the load ended would pass: compressing takes a moment | — (off by default) |
| New chat in a group: ST clears the chat twice, the second time with an `await` before any request, while the old chat's name and `integrity` are still set (E16) | A save by an extension in those few milliseconds would write the old group chat without its messages; it looks the same as ST's own save of a chat it is about to delete | — (not seen; ST's backups keep the old copy) |
| A first message sent in a character chat without a greeting while ST re-reads that character (right after "New chat", E16) | Its save is held and ends unsent; the next one goes out with the message | — (fail closed) |
| A group chat without any message (no member has a greeting): ST saves the group (`/api/groups/edit`) about a second after each chat save (E16) | A chat save in that moment is held and ends unsent; the next one goes out | — (fail closed) |
| A connection that stays down longer than a read's retries (about 18 s, E2) | The page parks (`unreadable`) at 20 s, its requests held until then without a notice; it doesn't come back by itself: Refresh or Use here once the server is reachable | — (fail closed, E2) |
| A cancelled chat save that had already left the device (whole in its network buffer, or at a proxy that passes it on anyway) (E18) | It can still land, minutes later too, and replace the newer one until the next save of that chat | ST's server refusing an older copy |
| Chat saves waiting for their turn when the page is closed, reloaded (by hand, or with Refresh on `chatNotLoaded`) or taken over (E18) | Never sent: their messages are lost. ST 1.20.1 shows no "Leave site?" once its own 60 s are over | — (as with any slow save) |
| A reply asked for while its message's save waits (E18) | ST saves the user's message before it asks the model, so the reply starts only after that save, or after ST's own 60 s | — (accepted) |
| A read of a chat that went on past a save still running or waiting (after `READ_AFTER_SAVE_MAX_MS`, E18) | The page shows the chat without that save's messages; its next save can replace them | — (a chat must open) |
| Deleting or renaming a chat or its character while a save of it runs or waits (E18) | The save can bring the deleted chat back, or write to the old name | — (rare; ST waits for a save it knows of) |
| A save that no waiting one covers takes longer than `SAVE_BOUND_MAX_MS`, e.g. with request compression on and another chat's save waiting (E18) | It is cancelled and its messages are lost if nothing saves that chat again; ST shows its red toast | — (else no chat could be saved any more) |
| ST 1.19.1: a chat save that never ends, with nothing waiting (E18) | ST drops every later save until a reload | ST 1.20.1 |

## 14. Tests

**Unit** (`node --test`, no dependencies, fake `fetch`, one file per topic under `test/`). The lease's decisions are pure functions inside `createSessionLease({ fetch, post, now, sleep, storage, log })`; the browser wrapper stays thin.

- `files`: reading both files (E2): 404 vs unreadable vs damaged, malformed JSON, missing and unknown fields, unknown or missing `format`, released only on an exact pair match
- `pair-rule`: every decision compares (`holder`, `epoch`), never the epoch alone (E2)
- `writes`: one write in flight, re-read first, 3 attempts 100–200 ms apart, unchanged writes skipped, outcomes per write type after all retries (E3)
- `claim`: busy wait (60 s cap, skipped when released, changed pair → `lostRace`), claim write, grace, verify, lost race, reopen flag (E4)
- `start-decision`: own tab → epoch bump with `busy: false`; free or released → automatic claim, once per tab; otherwise parked; refresh and duplicated tab (E4)
- `release`: marker on `pagehide` and `freeze`, back/forward cache, the check on `resume` after a `freeze` (E5)
- `actions`: `actionsFor` for every reason (primary first, every error state has Refresh), Take over anyway on `waitingForReply` from 10 s and the `leaseState` re-posted once then, nothing for a holder or a released page (E9, E11)
- `force-claim`: Take over anyway on a damaged lease, an unknown format, a busy lease (offered at 10 s, ends the wait), a new holder id of this tab, marker repair, the old holder parking by the pair rule, verify and a lost race after it, writes that keep failing (`error`), an unreachable server (`unreadable`), not offered → ignored (E4)
- `off-mode`: Turn off protection only when offered, the per-tab flag (survives a refresh, cleared by Turn protection back on), the one-load `window.name` fallback (only on a reload without working storage; another site's window name ignored), the stood-down page (no wrapper, no lease I/O, `state: 'off'`), `refresh()` (E4, E11)
- `wrapper`: what counts as server data, holder vs parked, 2 s read window, allowlist on and off, held requests never settle, only chat saves aborted, `sendBeacon` refused while parked, requests wait for the start decision (E6, E7)
- `reload`: held chat saves aborted and ST's handlers run before the reload; a reload that doesn't happen ends in `reloadPending` (E7)
- `busy`: generation requests sent only after `busy: true` is confirmed, `AbortError` and `replyNotStarted` when it can't be written, cleared only when the response is over and then a chat save started after that end has completed (any status) or at the 3 s bound, a new reply during the wait, parked during the wait, overlapping generations, one started after the page's own bump (a return, a freeze) or waiting across it (sent, `busy` ends once; another holder, an unreadable lease, a failed write → as before; bounded), the headers fallback, writes behind the page's own bump (E8)
- `claim` also: a claimer waiting on `busy` claims only after the holder's chat save (E8)
- `csrf`: the lease's own CSRF token, fetched again once on 403, a hung token fetch ended at the 10 s bound; ST's `/csrf-token` ordered after it (E6)
- `read-retry`: the read retry (E2): a network error or a timeout, then an answer → no park (failing at once for 3 s and 15 s, a hang of 12 s); failing for 25 s or hanging for 30 s → `unreadable` at 20 s; the bounds; a frozen page or a changed clock; nothing ST answered is retried; requests wait meanwhile; the pair rule after a retried read; no write cuts in; start, verify, `onForeground`, resume
- `timeout`: the 10 s lease I/O bound: a hung read at start (`unreadable`, ways out), a hung write in a claim (`unreadable`, not `error`), a write that lands after its timeout (found by the re-read; after the page gave up it stays parked), a hung read in the wait for `busy`, Take over anyway with ST not answering (E2, E3)
- `foreground`: `onForeground` for a holder (bump that invalidates its own marker) and a parked page (claims only a released or missing lease); always one `leaseState`, unchanged too (E11, app A5)
- `instance`: one instance per page, main frame only, never on the login page, frozen `window.__ttLease` with the contract's members, defined before the wrapper (an install error leaves working buttons), desktop-only release wiring, a prerendered page never decides and reloads when shown, `index.js` versions match (E4, E11)
- `messages`: `leaseState`, `leaseInfo` and `leaseNotice` payloads, to the app and as `tt-lease` with `type`; no CSRF token or ST data (E11)
- `overlay`: what `index.js` shows for each report: overlay texts and buttons per reason (from `actions`), damaged vs unreachable, the 10 s line, the warning step, the banner, toasts (E9, E10, E12)
- `reopen`: the reopen flag, character reopen and its guards, group and deleted character → start screen, recording `active` (incl. behind the page's own bump) (E4)
- `connect`: connect press only after Use here / onForeground and only while not connected or connecting, button by `main_api`, `notConnected` after the 10 s wait, `connected` tracking, hooks on desktop and at document start, incl. a context that throws on `load` and works one task later (E10)
- `chat-load-guard`: a failed load of the open chat (network, 500, 502, 429, a body that breaks off) holds the next chat save, never sent, `chatNotLoaded` reported once with Refresh and Turn off protection, the lease file untouched; a later successful load clears the mark only before a save was held; a held save stays held and is aborted before a reload; a save with the chat's matching `integrity` is held too; successful and new-chat loads mark nothing; off mode; group chats, incl. the network error that saves only later; another chat's failed load doesn't mark and its successful load doesn't clear; an unreadable body or no context marks but doesn't clear; an abort or a failure while unloading doesn't mark; synchronous XHR and `sendBeacon`; other requests pass (E16)
- `chat-load-guard` also, saves before the chat is there: never sent and ended with the load, the next one sent (character and group, open and re-read); the load ending while a check would run; asked for just before the load → sent; the load fails → held, `chatNotLoaded` once and at once, guarded until a reload; never ends → the ways out after 30 s, gone when it ends, then `fileNotLoaded` or the lease's reason; another reader's load; another chat's save, an unreadable body; another chat opened; new chats (character, group) after a held save; a group's gap after the answer, a character's; `characters/get` and `groups/edit` before the load; messages typed meanwhile; one of these without an answer → as a failed load; a new load after a failed one; a freeze and resume during the load; `CHAT_CHANGED` before a listener that awaits a save; another reader's aborted load, an older hung one; XHR, `sendBeacon`; off mode; the lease file untouched (E16)
- `chat-save-order`: one save of a chat at a time (character and group), other chats at once; the newest waiting one goes out and its outcome counts for all; `force`, `new_chat`, another or no `integrity` and unreadable bodies never merged; failures, an integrity refusal only for the newest; the bound, its doubling and reset, the longest one for a save nothing covers; a takeover, a reload and a caller's own signal while one waits; a read waiting, at its limit, and behind a save with another one held for it (E16); XHR and `sendBeacon` (E18)
- `user-file-guard`: a failed read of a user file (network, 500, 502, 503, 429, 401, a body that breaks off) holds the next upload of that file, never sent, `fileNotLoaded` reported once with Refresh and Turn off protection, the lease file untouched; a 404 doesn't mark; a later successful read clears the mark only before an upload was held; a held upload stays held and isn't aborted before a reload; another file's upload passes; an abort or a failure while unloading doesn't mark; an upload body that isn't a JSON string with a name is held while any file is marked (a `Request` too) and then freezes every mark; a percent-encoded or undecodable read path; a reverse-proxy prefix; `chatNotLoaded` wins over `fileNotLoaded`; off mode; synchronous and async XHR uploads, XHR reads, `sendBeacon`; other requests pass; a parked page holds the reads (E17)
- `setup`: `manifest.json` points at `index.js`

**Manual checklist, on the separate test install only** (never the real server: `CLAUDE.md` Hard Rules). Throwaway persona, lorebook, character and chat; Memory Books installed.

- [x] Two pages: the second parks; a stale page's chat, persona, card, lorebook and settings saves never reach the server
- [x] Use here: same chat reopened; switch time recorded. A group and a deleted character: start screen, logged. With ST's Auto-load chat on: the reopened chat wins
- [x] Two simultaneous Use here: exactly one holder
- [x] Takeover while generating (holder tab in front and in the background): claimer waits, reply saved before its claim lands. No model connected, and Stop: no stuck `busy` (cleared after the save or at the 3 s bound)
- [x] Save queued just before a takeover: held, or saved and visible in the new holder
- [x] Holder refresh: stays holder, epoch bumped. Duplicated tab: the older copy parks
- [x] Close the holder: the next tab claims without a click. Close an old tab after a takeover: the lease is untouched
- [x] Back/forward cache: a restored holder parks and reloads; a write at restore never reaches disk
- [x] Freeze, then discard, the holder (`chrome://discards`): a marker for its exact pair each time; the next tab claims without a click; a resumed tab with no claim since holds again at `epoch + 1` without a reload; a resumed tab after another page claimed parks (`lost`)
- [x] Held chat save before a reload: no "Leave site?"
- [x] Parked tab with Memory Books: held reads stay pending, no default files written
- [x] ST popup open before and after parking: overlay on top, Use here works
- [x] Overlay design: card, blurred backdrop, theme colors in a light and a dark ST theme; spinner static under reduced motion
- [x] Server unreachable: pages park, nothing sent after the restart
- [x] Lease write `EPERM` (Windows): retried, no false park
- [x] Unknown `format` in the lease file: page parks with the update message, writes nothing
- [x] Untested ST version: toast once, every request checked
- [x] Damaged lease file: "The lease file is damaged"; Take over anyway (warning, Cancel, confirm) → holder, the other tab parks. Unknown format: Refresh, then Take over anyway → format 1, marker repaired, other tabs park as held. Writes that keep failing (lease file locked): "Something went wrong"; Refresh after the lock is gone parks normally
- [x] Take over anyway during a reply: offered at 10 s, the claim lands right after the tap; the other device's reply is lost (its save held)
- [x] Turn off protection: warning, banner, requests go through unwrapped, the lease files untouched; Refresh → still off; other tabs protected; Turn protection back on → protected, parks or claims normally
- [x] Server unreachable: "Can't reach SillyTavern" (not the damaged text); Take over anyway while down stays `unreadable`. Server paused (accepts, never answers): "Can't reach SillyTavern" after about 10 s (20 s since `0.2.1`)
- [x] `0.2.1`, read retry: a holder whose network drops for a moment around a check (DevTools: offline for 3 s and 15 s; Slow 3G; a server paused for 12 s) logs `lease read retry`, stays holder and sends the waiting request; offline for 25 s or paused for 30 s parks at 20 s (`unreadable`) with every way out, and Refresh recovers once online
- [x] `0.2.1`, re-run on the retry code: start decision, Use here, return (`onForeground()`), a takeover while away, the two-page test
- [ ] Prerender: after a release, a typed address that Chrome prerendered (`activationStart` above 0) reloads when shown and becomes holder with no click. Not reproduced: Chrome didn't prerender in any try (unit-tested, `instance`)
- [x] Model connection restored after a Use here reload; not pressed after an automatic claim at start. A backend that can't connect (not the Custom source, which bypasses its check): one `notConnected` toast within about 10 s
- [x] `0.2.2`, chat-load guard (E16), in headless Chrome on a second instance of the test install: `/api/chats/get` blocked (DevTools), a chat of about 10 invented messages opened → "This chat didn't load", file on disk unchanged; block removed, Refresh → the full chat. Offline during the load, online, a message sent → still held, file unchanged. The same on a re-read (the chat open, a reload of it that fails). A new chat, a normal open, a reply and its save, Use here during a reply ("Finishing a reply…", the claim only after the reply and its save, full reply in the file), the two-page test, the wrapper items above → unchanged. Turn off protection from the overlay → warning, then off mode
- [x] `0.2.3`, user-file guard (E17), in headless Chrome on a second instance of the test install with its own data, Memory Books 9.6.1, invented custom prompts added: one read of `stmb-summary-prompts.json` blocked (DevTools), and once answered 503, then Memory Books' settings opened → "A file didn't load", the upload never reached the network, file on disk unchanged; Refresh → the Summary Prompt Manager lists the custom prompt. `stmb-side-prompts.json` blocked: Memory Books reads it at startup, so the overlay comes at load (its manager reads only the cached copy); Refresh → unchanged. First run on empty data and `stmb-side-prompts.json` deleted on disk → created through ST's 404, not held. `/scenememory` while the read fails → the overlay, no model call, the chat lorebook unchanged; after Refresh ST's start screen, Memory Books shows nothing about the job (its queue is in memory; it needs Chat Top Bar, not installed there). A normal load, a reply and its save, the two-page test (the second page parks, its save held; Use here; the old holder parks as `lost` at its next request) → unchanged. Turn off protection from the overlay → the file's warning line, then off mode; Turn protection back on → holder. The files compared byte for byte with their backups at the end
- [x] `0.2.4`, saves before the chat is there (E16), in headless Chrome on a second instance of the test install with its own data, Memory Books 9.6.1, invented chats of 24 messages, compared with copies: the read slowed by 5 s with Memory Books' own start-up save in it (3 of 3, and once with only the answer slowed) → no save during the load, all messages kept. Two chats opened in quick succession, a message sent during a re-read, a character in short form, another group chat opened, a group re-read with `groups/edit`, member reads or the prompts load slowed → nothing sent, files intact. ST's own `saveChat()` called every 1–2 ms through two re-reads → none sent. A new chat and a new group chat after a held save → saved. A load that hangs for 34 s → the overlay at 30 s, gone when it ends; one that fails, on open and re-read → at once, Refresh recovers. Unchanged: new chats, "delete the current chat", a reply and its save (character, group), a chat and a character rename, a memory, Use here during a reply, the two-page test
- [x] `0.2.4`, a reply after a return (E8), same setup with a mock model: a Memory Books memory that takes 25 s, meanwhile the page's release marker and `onForeground()` (as the app returns), or a freeze and resume, then a message → the reply starts within a second, the memory is saved, `busy` ends once after both (before the fix the reply was never sent)
- [x] `0.2.4`, chat saves in order (E18), a proxy holding a save, in headless Chrome and in the app on the emulator: one held for 90 s with a message sent after 60 s, on 1.20.1 (three times) and 1.19.1; one that never ends; a slow one with nothing after it; another chat meanwhile; a group chat; a re-read behind it; a takeover while one waits. The files hold every message, except after the takeover: the waiting save was never sent, and the running one landed after the new page had loaded the chat (E13)
- [x] ST 1.20.1, clean copy, two tabs: a damaged lease file, Take over anyway (also while the server is down), Turn off protection and back on, a frozen tab (resumed with and without a claim meanwhile), the server going away, a normal chat with the allowlist on, the two-page test. On the test install with Memory Books: a takeover during a reply (waits, the reply is saved, `busy` ends), the model connected again after Use here, a user file that didn't load, a reply after a return while a memory is made
- [x] The app's checks: app spec checklist (A10 against `v0.2.0-rc.4`, its scrim actions against `v0.2.0-rc.5`)

## 15. Verified in SillyTavern's source

Source findings per ST version: `ext-0.2-st-source-notes.md`. Re-check them on every ST release (E12).

## 16. Chat-Load Guard

**Why** (ST 1.19.1, E15): when ST's load of the open chat fails, ST treats the chat as empty, adds the greeting and saves, and that save **replaces the whole chat file** with the greeting. ST shows no error (its backups keep the old copy). The lease can't prevent this by itself: a load is a read, and a failure during it (a drop mid-download, a proxy's 502 / 504, a 429) passes the lease's checks.

- **Character chats:** `getChat()` (`public/script.js`) throws on a non-2xx answer, a network error or a body that can't be read; its `catch` calls `getChatResult()`, which finds the chat empty (`selectCharacterById`, `openCharacterChat`, `doNewChat` and `reloadCurrentChatUnsafe()` cleared it), adds the greeting and calls `saveChatConditional()` → `/api/chats/save`. After an open (`chat_metadata = {}`) the save carries no `integrity`, so the server skips its check; after a re-read (`reloadCurrentChatUnsafe()`, which the app uses on every return, keeps `chat_metadata`) it carries the chat's **matching** `integrity`, so the check passes
- **Group chats:** `getGroupChat()` (`public/scripts/group-chats.js`) loads through `loadGroupChat()`. A non-2xx answer returns `[]`: the chat counts as new, the members' greetings are added and `saveGroupChat()` → `/api/chats/group/save` runs (before the loaded `chat_metadata` is applied, so with `integrity` as above). A **network error** throws out of `getGroupChat()` (no `catch`): nothing is saved then, but the page keeps the cleared chat and its next chat save (the user's next message) replaces the file
- If that save fails too (offline), the page keeps the greeting-only chat and its next save does the same

**Rule**

- **Mark:** the wrapper watches chat loads (`/api/chats/get`, `/api/chats/group/get`, named constants). A load is **of the open chat** when, as ST sends it, its JSON body matches ST's context (a fresh `getContext()`): a character chat's `file_name` and `avatar_url` equal `getCurrentChatId()` and the selected character's `avatar`; a group chat's `id` equals `getCurrentChatId()` while a group is open. ST sets the chat it opens before it loads it, so an open, a new chat and a re-read all match (E15). A load of the open chat that **fails** (a network error, a non-2xx answer, or a 2xx body that breaks off before its end) sets a page-level mark: "the open chat didn't load". One that **succeeds** (2xx, body read to the end) clears it
- **Unknown** (a body that isn't a JSON string, e.g. a `Request` object, or no context): fail closed: a failure marks, a success doesn't clear
- **Not counted:** loads of other chats (ST's `renamePastChats`, Memory Books reading chats), either way; an `AbortError` (ST's own loads pass no signal; an extension's timeout aborts its own read); a failure after `pagehide` (the page is unloading)
- **Hold:** while the mark is set, every chat save (`CHAT_SAVE_PATHS`) a holder would send is **held** (E6: never sent, never refused), whatever it carries (`integrity` or not). Synchronous XHR saves are held; `sendBeacon` to a chat-save path returns `false`. Page-level is enough: a page has one open chat, and a successful load of it replaces it
- **Once a save is held, the page stays guarded until a reload:** that save holds the greeting-only chat, so it is never sent, even after a later successful load. Before any reload held chat saves are aborted (E7)
- **Shown:** when the first save is held, the page reports `leaseState` `state: "parked"`, `reason: "chatNotLoaded"`, `actions: ["refresh", "turnOffProtection"]` (E11), once. Desktop overlay: "This chat didn't load" (E9). No Use here or Take over anyway: the lease itself is fine
- **The lease file isn't touched:** the page stays holder in it (no release, no epoch bump, `busy` and the release on `pagehide` as usual). Other requests (reads, generation, settings) pass as for any holder, before and after a save was held. A page that parks for a lease reason shows that reason instead (its ways out reload too)
- **Off mode** (E4): the lease stands down, the guard with it
- **Never stuck:** Refresh reloads (aborting the held save) and ST loads the chat again; if it keeps failing, Turn off protection, after its warning, is the way past
- **Logs:** `chat load failed` (path, `network` or `status <code>`, whether it was the open chat) and `chat save held: chat didn't load` (path). Never content
- **Not guarded** (E13): ST 1.19.1's server answering 200 `{}` when its own read throws; an extension reading the open chat itself

### Saves before the chat is there (`0.2.4`)

**Why** (ST 1.19.1, E15; reproduced 2026-12-25): ST empties the page's chat before it loads one. A save asked for meanwhile (Memory Books about 10 s after a page load, any extension's `saveMetadata()`, a message sent during a re-read) writes that empty chat over the file and is answered 200: after an open it carries no `integrity`, after a re-read the matching one. If the server reads the file after that save, the chat is gone. No load failed, so the mark above doesn't help.

**Rule** (owner decisions 2026-12-25)

- **Hold** a chat save **of the open chat** when, as it is asked for, the chat isn't in the page yet. Any one of:
    - **ST's own load of it runs:** a load of the open chat, or one that can't be matched, asked for while the page's chat was empty. Another reader (Memory Books, `renamePastChats`) reads the open chat with its messages in the page: not counted. The load runs until its body is read, and then
        - **a group chat with messages:** until `chat` has a message the user didn't type, or `CHAT_CHANGED` (`getGroupChat()` awaits `loadItemizedPrompts()` before it fills `chat`)
        - **a character chat with messages:** until ST replaced `chat_metadata` (with `chat`, a few ms later), at most `CHAT_LOAD_SETTLE_MS` (100 ms). Not until `CHAT_CHANGED`: ST saves an empty chat before it
        - **an empty answer** (`[]` or `{}`: no file): over at once, a new chat is saved on purpose
    - **ST prepares the load:** `/api/characters/get` (a character in short form) or, with a group open, `/api/groups/edit` runs while `chat` is empty; it counts until the load is asked for, at most `CHAT_LOAD_SETTLE_MS` after its answer
    - **The open chat has no `integrity`** in ST's `chatMetadata`: ST gives every chat one when it puts it in the page. Exception: right after an empty answer, until `CHAT_CHANGED` (a new group chat's greetings are saved before their metadata are applied). A context without `chatMetadata` isn't judged by this
- **A message typed meanwhile** doesn't make the chat "there": while ST loads or prepares, a chat with nothing but typed messages counts as empty
- **Matched** by the save's body as a load is (`file_name` and `avatar_url`, or `id`); a body that can't be read is held. Saves of other chats pass, and so do saves asked for before the load
- **Judged when asked for,** not after the lease check: a save asked for during the load is never sent, also when the load ends meanwhile
- **The held save ends** with an `AbortError` as soon as none of these applies, or another chat is open (checked when a load or a preparing request starts or ends and on `CHAT_CHANGED`). ST waits for a running save, so it must end for a new chat's own save to go out. For a character chat ST shows its red "Chat could not be saved" toast (accepted); the next save carries the whole chat. On a page parked meanwhile it stays held until the reload, or until a resume's check (E5) makes the page holder again
- **The load fails:** the rule above takes over at once: the save stays held, `chatNotLoaded` is shown, guarded until a reload. An aborted load is another reader's (ST's own pass no signal) and tells nothing; one failing while the page unloads counts as still running
- **A request before the load gets no answer** (a network error, a body that breaks off) with the chat empty: ST gives up the load, so this counts as a failed load (mark, hold, `chatNotLoaded`). After a non-2xx answer ST goes on to the load
- **The mark is judged when the save is asked for too,** so a load that works before the save would be sent doesn't let it through. While a new load of a failed chat runs, a save waits for that load instead (unless one was held for the failure already)
- **`CHAT_CHANGED` is listened to first** (`eventSource.makeFirst`): ST awaits its listeners one by one, and an extension's may await a chat save or start a load
- **The load never ends:** `CHAT_LOAD_WAIT_MS` (30 s) after the first held save, whichever condition held it, the page reports `chatNotLoaded` with the same ways out. Its own state (`chatGuard.overdue`), not the guard until a reload: it goes away when no save is held any more, and what applies underneath (`fileNotLoaded`, a lease reason, holder) is reported
- **Logs:** `chat save held: chat not loaded yet` (path; `loading`, `preparing` or `noIntegrity`), `held chat saves ended: chat loaded` (count), `chat still loading: ways out offered`

## 17. User-File Guard

**Why** (Memory Books 9.6.1, E15): four Memory Books loaders read a user file with `GET /user/files/<name>` and, on a network error, a non-OK answer, a body that can't be read or a file they judge invalid, **write a fresh default document** over it with `POST /api/files/upload` `{ name, data }` and await that write: `stmb-summary-prompts.json` (custom and edited memory prompts), `stmb-side-prompts.json` (side prompts and sets), `stmb-arc-prompts.json` (consolidation prompts, `defaultPresetKey`), `stmb-context-settings.json` (context settings per profile). Upload answered 200, nothing shown. Memory Books reads these lazily (first open of its settings, its prompt manager, the first memory after a page load), so any page load on bad mobile data can do it (reproduced 2026-12-20). ST answers `/user/files/*` with 404 **only** for a missing file (403 outside the folder, 500 on any error), and Memory Books creates its files on first run through that 404.

**Rule** (generic: the rule keys on "this page's own read of this exact file failed", not on an extension's names or version)

- **Mark:** the wrapper watches `GET` reads of `/user/files/<name>` (`USER_FILES_PATH`; a reverse-proxy prefix before it is allowed), by `fetch` and by `XMLHttpRequest`. `<name>` is the rest of the path, URL-decoded as ST decodes it, compared lower-case like every path here. A read that **fails** (a network error, any non-2xx answer **except 404**, or a 2xx body that breaks off before its end) marks `<name>`. One that **succeeds** (2xx, body read to the end) clears that file's mark, unless an upload of it is already held
- **404 doesn't mark** (and clears nothing): ST answers it only for a missing file; holding that first-run write would hang Memory Books on a fresh install
- **Not counted:** an `AbortError`, a failure after `pagehide` (the page is unloading). A parked page holds the reads themselves, so nothing fails there
- **Unknown names** (fail closed): a read path that can't be decoded marks every file (`UNKNOWN_FILE`); its success clears nothing
- **Hold:** while `<name>` is marked, an upload (`UPLOAD_PATH`, `POST /api/files/upload`) whose JSON body's `name` equals `<name>` (lower-case) is **held** (E6: never sent, never refused). While any file is marked, an upload whose body isn't a JSON string with a string `name` (a `Request`, a `Blob`, broken JSON) is held too, and from then on no mark clears. Synchronous XHR uploads are held; `sendBeacon` to the upload path returns `false` while any file is marked. Uploads of other files, and every other request, pass as for any holder
- **Once an upload of a file is held, the page stays guarded until a reload:** that upload carries the defaults, so it is never sent, even after a later successful read. Held uploads are **not** aborted before a reload (E7): they are pending fetches, nothing in ST or Memory Books waits on them in `beforeunload` (ST's prompts only for `isChatSaving` and an open edit; Memory Books' `beforeunload` handlers only disconnect observers), and aborting would run Memory Books' error paths for nothing
- **Shown:** when the first upload is held, the page reports `leaseState` `state: "parked"`, `reason: "fileNotLoaded"`, `actions: ["refresh", "turnOffProtection"]` (E11), once. Desktop overlay: "A file didn't load" (E9); its Turn off protection warning has its own line. If `chatNotLoaded` (E16) also applies, `chatNotLoaded` is shown (the bigger loss); both reload the same way. A page that parks for a lease reason shows that reason instead
- **The lease file isn't touched:** the page stays holder in it (no release, no epoch bump, `busy` and the release on `pagehide` as usual)
- **Off mode** (E4): the lease stands down, the guard with it
- **Never stuck:** Refresh reloads and the extension reads the file again on its next use; if reads keep failing, Turn off protection, after its warning, is the way past
- **Logs:** `user file read failed` (path, `network` or `status <code>`) and `upload held: file didn't load` (path). Never content

**While Memory Books waits** (it awaits the held upload inside its loader, so whatever asked for the file waits too, and the overlay comes up then): opening its settings or a prompt manager doesn't open the panel; a memory waits before it calls the model (the prompt is read first), so no tokens are spent and no lorebook entry is written, and Refresh drops the job; a side prompt read on a reply waits, the reply and its chat save don't.

**Not guarded** (E13): a file that answers 2xx but its extension judges invalid; a proxy answering 404 for a file that exists; pages without the lease code.

## 18. Chat Saves in Order

**Why** (ST 1.20.1, E15; reproduced 2026-12-26 without any extension; ST issue 6572): ST saves a chat as a whole and one save at a time, but since 1.20.1 it stops waiting for a save after 60 s without cancelling its request. The next save goes out, and the late one, when it lands, replaces the file with the older chat. ST 1.19.1 waits for as long as the save takes.

**Rule**

- **One save of a chat at a time:** a save waits while an older one of the same chat runs or waits, and is then checked against the lease and the guards as any request (E6). Matched by the body: `avatar_url` and `file_name`, or a group chat's `id`. A body that can't be read (compressed, a `Request`) counts as every chat's
- **Of several waiting ones only the newest goes out:** it holds everything the older ones do. They get its outcome, so ST shows no error. Only between readable saves with the same `integrity` and without `force` or `new_chat`; any other goes out in the order it was asked for
- **The running one doesn't work** (a network error, a non-2xx answer) while a newer one that covers it waits: its caller isn't told yet, the newest one's outcome counts for both. If the lease holds the newest one, it gets its own failure
- **An integrity refusal goes only to the newest;** the older ones get an `AbortError`. Each would open ST's pop-up, and an overwrite confirmed in an older one saves older messages
- **Bound:** a running save that a newer one waits for is cancelled `SAVE_BOUND_MS` (120 s) after its start, and the newest goes out. ST asks for the next save after 60 s at the earliest and gives up waiting for that one 60 s later. The bound doubles after each cancel, at most to `SAVE_BOUND_MAX_MS` (480 s), so a link on which every save takes longer still gets one through; a save that worked sets it back, for saves that start after it. A running save that no waiting one covers (an unreadable body on either side, `force`, `new_chat`, another `integrity`) always gets the longest bound, then an `AbortError`: its messages may be nowhere else. A save nothing waits for is never cancelled
- **A read of a chat** (`/api/chats/get`, `/api/chats/group/get`) waits for that chat's saves, at most `READ_AFTER_SAVE_MAX_MS` (120 s) from when it was asked for, then goes on. Without it a re-read would bring the old file, and the page's next save would write that back. It cancels nothing, and a waiting save still goes out in its turn. The read counts as running for E16, so a save asked for meanwhile is held there, never here: the two can't wait for each other. Its ways out (`chatNotLoaded`) can show after 30 s and go away when the chat is there
- **XHR** saves take their turn and are never merged; a synchronous one is held, a `sendBeacon` refused, while a save of that chat runs or waits
- **Before a reload** (E7) waiting saves are aborted as held ones are. **Off mode** (E4): no order
- **Logs:** `chat save waits for an older one`, `chat save cancelled: a newer one waits` (with the next bound), `chat load waits for a save` (path only)
