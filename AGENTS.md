# p2p-chat

Pure static PWA — no build tools, no `package.json`, no lockfile, no CI. (A root `.gitignore` exists for Android build artifacts; `tools/test_net.mjs` is a zero-dep offline self-check, not a test framework.)

## Quick start

```bash
python3 -m http.server 8080
```

No build step. During dev **Hard Refresh** (Ctrl+F5) to bypass SW cache. Before syncing any web-asset change, bump `CACHE_VERSION` in `sw.js` and keep its `android/app/src/main/assets/` copy in sync.

## Architecture

| File | Role |
|---|---|
| `index.html` | SPA — UI + messaging/calls/file-transfer logic |
| `net.js` | Network module: getStats sampling, voice-first ABR, ICE black-hole recovery, signaling/TURN settings, `NetUI` panel |
| `peerjs.min.js` | Local PeerJS 1.5.2 copy (no CDN dependency) |
| `sw.js` | SW: network-first HTML, cache-first static assets; dynamic BASE_PATH from URL |
| `manifest.json` | PWA manifest (scope `/p2p-chat/`, standalone) |
| `tools/test_net.mjs` | `node tools/test_net.mjs` — ABR decision + binary frame protocol checks |
| `android/` | Android WebView wrapper (Gradle project): audio route, network callback, streaming file save |

- **Only dependency**: `peerjs@1.5.2` from `https://unpkg.com/peerjs@1.5.2/dist/peerjs.min.js`
- **Signaling**: `0.peerjs.com`, Google/Cloudflare/Twilio STUN + freeturn.net TURN (`free:free`) — configurable at runtime via the `📶` badge (`net.js`, persisted in `localStorage` key `p2p.net.settings.v1`)
- **Room model**: shared room ID → creator gets fixed peer ID, joiner gets ephemeral ID and calls `peer.connect(roomId)`

## Implementation details

- **Connection**: creator = `new Peer(roomId, peerOptions)`, joiner = `new Peer(peerOptions)` then `peer.connect(roomId)`. Auto-reconnect on disconnect with `_reconnectAttempts`.
- **File transfer**: binary frame `[P2PF][type][flags][rsv][seq][crc32][payload]` (legacy 8-byte header still parsed; `flags` high bit + 7-bit transferId isolates stale frames), 16KB chunks (8KB during calls; smaller on high-RTT/lossy paths), adaptive 16–256 window via throughput×RTT/BDP (≤4MB in flight; quick ACK every 16 chunks), CRC32 slicing-by-8, 60ms cumulative ACK with explicit gap list, selective NACK resend (fast path not counted as timeout failure), 10 silent timeouts with adaptive RTO (RTO derived from the smoothed current RTT; any ACK/NACK feedback resets the counter; cumulative ACK is sent on any advance), resume by `fileId` (includes chunkSize, dual 32-bit hash + per-file salt), write-chain serialization with disk-error propagation, OPFS/Android streaming fallback, write backpressure, max 10GB. JSON control messages carry `transferId` and `side` to isolate stale feedback and bidirectional cancels; 60s no-progress watchdog (only real ACK byte growth, pauses during backpressure); Map fallback keeps all chunks (no out-of-order cap) up to 256MB limit. Start handshake (sender waits `file-ready`/`file-resume` before sending data) and durable `file-complete` confirmation; transfer queue pauses (not drops) on disconnect and resumes on `conn.on('open')`; Map-mode partials are persisted in IndexedDB (`p2p.partials.v1`) and streaming partials checkpoint to OPFS every 16MB, so resume survives reload/re-selection; stable content-fingerprint `fileId`; sender seeks to `lastSeq+1` with frozen per-entry chunkSize; chunk boundaries are always `seq*chunkSize` — stream reads are carry-merged by `_alignChunks` in both `readMore` and `resendFrom`, because read-size-dependent boundaries make `resendFrom`'s aligned re-read skip bytes after a resume (74/74 chunks but short total → false 文件不完整); call-time token-bucket pacing (4MB/s). Signaling rides a separate ordered `p2p-ctrl` DataConnection, while transfer feedback (ACK/NACK/ping/pong) goes over the unordered bulk channel so a single lost control frame cannot stall the sliding window and feedback shares the data path.
- **Cross-network throughput/stability**: ACK cadence adapts to RTT (`_feedbackIntervalMs`, RTT/4 clamped 15–60ms) so the window is not drained by a fixed 60ms feedback timer on relay paths; quick ACK threshold tracks in-flight chunks (inflight/4). ACKs carry a SACK list so out-of-order received chunks release sender window slots immediately — a single gap no longer head-of-line blocks the pipeline. The list is run-length encoded (`sackRuns`, up to 512 runs; legacy flat `sack` kept for old senders): a fixed flat cap would keep sending the *lowest* seqs while the sender window holds the *highest* in-flight seqs, starving those slots when the cumulative ACK is stuck. The sender matches runs against its window via binary search (never expands ranges, so a hostile huge range cannot hang the main thread). `_adaptWindowByRate` probes for spare capacity by growing `_windowRamp` when the delivery rate beats a decaying high-water mark, shrinking on regression and refusing to grow when estimated loss >8%. Loss estimate counts distinct gap seqs only (`_lostSeqs`), gaps are reported after 150ms so reordering is not mistaken for loss. RTO = clamp(2.5×EMA RTT + 250ms, 500–4000ms). Durable completion is guarded by a 2s `complete-probe` from the sender and dual-channel (`p2p-ctrl` + bulk) `file-complete` replies, so a lost confirmation cannot stall the 20s complete gate; the sender also probes via both channels when the tail window stalls (6s probe / 12s force) and replies to probes with `file-complete` once all chunks are in, so no tail gap can hang indefinitely. Write backpressure recovery: `_queueWrite` drains into `_promoteAfterDrain()` (below half the pending cap), which re-writes buffered chunks from `_nextStreamSeq` and advances `_lastCumulAck` — otherwise the cumulative ACK sticks at the backpressure point and the sender never gets confirmation (fast start, then sudden 60s STALL). The pump watchdog counts SACK byte progress (`lastProgressAt`) as well as cumulative ACK progress, and the SACK list cap is 256 (= MAX_WINDOW) so a stuck cumulative ACK cannot starve high seqs. Data-liveness beats ICE state: `_lastDataActivity` (any `conn.on('data')`) gates teardown — ICE `disconnected` only reconnects after the grace (30s during transfer / 8s idle) AND ≥5s with no data arriving, and the 10-silent-retry `conn.close()` likewise only fires when data has been silent for 15s; signaling drops call `peer.reconnect()` instead of forcing a full data-channel rebuild (queue resumes by fileId); network-type changes are deduped and force a fresh ICE path (4G↔5G is invisible to the Android type API).
- **Data path probe**: the bulk channel's RTCPeerConnection is polled every 3s (`_sampleDataPath`) for the selected candidate pair — path label (TURN 中继 / 直连 / NAT 穿透), `currentRoundTripTime` and `availableOutgoingBitrate` — feeding the BDP window, RTO and chunk-size decisions and logging the path on change.
- **Heartbeat**: 15s interval, 20s timeout, 3 max failures; one ping in flight at a time, pings carry `ts` for RTT sampling; RTT estimated via 12-sample sliding-window minimum (plus an EMA of the current RTT used for RTO).
- **Adaptive bitrate**: in `net.js`; 9 video tiers (60kbps–2Mbps) + voice-first priority (`audio=high/low`), sampled every 1s, down instantly on audio loss >2%, up after 2 consecutive good samples (≥6s apart). Unknown bandwidth (WebKit/Gecko) caps max tier at 720p@24/600kbps; initial tier conservative at 480p@20/250kbps. `setParameters` applied in progressive fallback tiers (full → bitrate-only) to survive browsers that reject `scaleResolutionDownBy`/`framerate`/`priority`.
- **Image compression**: auto-resize 800px, JPEG quality 0.6
- **Voice messages**: max 60s, `audio/webm;codecs=opus`, sent as a binary frame (`FRAME_TYPE_VOICE`), played via blob URL
- **Calls**: ICE restart via data-channel SDP exchange (owner by peer-id order) + exponential backoff (1s→2s→4s→8s→16s, 5x). Opus FEC/DTX, screen wake lock requested at user gesture. Black-hole detection: 8s idle / 24s for pure-audio DTX, 2 consecutive idle samples, 15s cooldown — **media byte counting only** (data-channel bytes excluded). Android audio route toggle; incoming-call video type detected via caller `metadata.callType` (not SDP); `_callGeneration` token aborts stale `getUserMedia` on glare/concurrent calls; wake lock re-acquired after auto-release; reconnect paths rebind `peer.on('call')` and retry after call teardown.
- **Security**: `escapeHTML` on all user input, image URLs restricted to `http://`/`https://`
- **UI**: Chinese labels, English identifiers

## Release checklist

1. Bump SW cache version in `sw.js` and `android/app/src/main/assets/sw.js` before syncing any web-asset change (currently `v30`) and keep `net.js` + `assets/net.js` in sync
2. Update `versionCode` + `versionName` in `android/app/build.gradle.kts` (currently 18 / 1.3.9)
3. Build APK: `./gradlew assembleDebug` (from `android/`)
4. `git tag -a v<version> -m "<message>"` and push

## Pitfalls

- SW scope is `/p2p-chat/`. If deploying elsewhere, `sw.js` auto-detects `BASE_PATH` from its own URL — no manual change needed.
- `onAppPause()` may be invoked from both the Android bridge and `visibilitychange`; the `_savedVideoTrack` guard prevents double track substitution. iOS may end tracks in background; `onAppResume()` re-acquires via `getUserMedia` if `readyState !== 'live'`.
- `android/app/src/main/assets/` is a copy of the web files — after editing `index.html`/`net.js`/`sw.js`, re-copy them, keeping `index.html` CRLF.
- `net.js` is loaded before the inline script; it must stay before it or `Net.peerOptions()` at `index.html` top level fails.
- Run `node tools/test_net.mjs` after touching ABR/frame code.
- Every sync that changes web assets must bump `CACHE_VERSION` in `sw.js` (web + `android/app/src/main/assets/sw.js`); otherwise existing PWA clients keep serving stale cached files even after the code is pushed.
- `sw.js` static-asset fallback returns a throwing script (not empty 408) when offline+uncached, so missing JS fails loudly in console.
