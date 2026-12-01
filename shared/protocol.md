# Desklink protocol v1

The host control channel reports `touch-injected` after Windows accepts the first native touch frame. Direct mode maps fingers and primary web mouse presses to touch contacts. Pen tips use ordered op 13 with the same normalized coordinates. Its low two flag bits select down, update or up (0, 1, 2), and its high six bits carry pressure (0–63). The host reports `pen-injected` or `pen-error` for its Windows PT_PEN device. Cursor mode uses relative motion and independent mouse button transitions. Approved session tools `outputs`, `select-output` and `virtual-count` list active Windows displays, select a capture/input target and activate a bounded number of preconfigured MttVDD targets. Monitor-selection success requires the first frame from the chosen capture. Input op 12 binds the private helper to a native display handle and is rejected on peer channels.

The current host accepts ordered op 8 for Windows touch. Coordinates use the same normalized capture surface as op 1. Flags encode a zero-based contact slot (0–9) multiplied by four, plus phase 0 (down), 1 (move/hold) or 2 (up). Op 5 also cancels all contacts. Op 9 injects one UTF-16 code unit from x. Op 10 uses x=0/1 to disable/enable locking on session end. Op 11 selects lock, restart or shutdown with x=0, 1 or 2. Op 14 sends the Windows Hangul IME key. The host replies on control with `ime-korean`, `ime-english`, `ime-toggled`, or `ime-error`.

Video quality accepts 1–500 Mbps. The receiver can adjust its request within the selected ceiling. An optional Opus receive transceiver and the ordered `sound` channel enable WASAPI audio with `on` and `off`. The ordered `session-tools` channel accepts JSON requests containing id, action, enabled and text, and responds with id, action, ok, enabled and text. Clipboard actions are `clipboard-version`, `copy`, and `paste`. Text uses LF on the wire and supports up to 8,192 UTF-16 units. Other actions include mute, privacy and gamepad. Enabled Xbox emulation accepts a 12-byte little-endian XINPUT_GAMEPAD report on this channel. Changing sessions releases all session-scoped helpers.

The session UI release also supports two ordered control messages. Op 6 sends signed relative mouse displacement in x/y. Op 7 sends button transitions at the current host pointer location using the same flags as op 2. The touchpad mode uses these messages and requires the matching Windows host. View-only mode sends a release-all before suppressing further input. An explicit repeat of the current quality object requests a fresh capture and keyframe on the same connection.

An optional quality object in the offer sets width/height (bounding box, both zero for native), fps, mbps, preset (1–3), and hideCursor. A reliable ordered DataChannel named quality accepts the same JSON object as a UTF-8 text message. The host validates the bounds and restarts the capture process while preserving the RTP clock and WebRTC connection. Session-time changes affect only the current connection.

Cloud mode uses HTTPS POST /api/desklink/offer and /state for the browser, /poll and /answer for the host, and /close or /end to terminate. The HTTPS service checks a Google-backed session plus CSRF for browser calls and a scoped device credential for host calls. The native host must approve the request before producing an SDP answer. PC account storage, revocation and setup are documented in [the connection guide](../docs/google-connect.md).

The client sends one same-origin WebSocket message to /session. Fields are version (1), code (an opaque single-use invitation), and SDP (a WebRTC offer with all gathered ICE candidates). Server replies are exactly one of pending (request ID), error (displayable text), and answer (WebRTC description). A pending request can proceed only after local operator approval. The signaling socket stays open for the session and closing it revokes control. A fresh invitation is required to reconnect.

Video uses H.264 RTP at 90 kHz with non-interleaved packetization. A separate DataChannel named motion is unordered with zero retransmits. The control DataChannel is ordered and reliable. Both use binary messages, no SCTP text.

| Offset | Type | Field |
|---|---|---|
| 0 | u8 | version = 1 |
| 1 | u8 | operation |
| 2 | u8 | flags |
| 3 | u8 | reserved = 0 |
| 4 | u32 LE | sequence, starts at 1, session-wide |
| 8 | i32 LE | x or scan code |
| 12 | i32 LE | y or wheel delta |

Motion uses op 1 with coordinates 0..65535 relative to the captured output. Control op 2 carries the click position; flags = DOM button index × 2 + down bit. Buttons 0, 1, 2 are left, middle, right. Op 3 sends a set-1 scan code in x with bit 8 for E0 and the down flag. Op 4 carries signed vertical wheel ticks in y (120 per detent). Op 5 releases all held inputs. Receivers discard non-increasing sequences per channel. A fresh connection resets sequences. Keyboard auto-repeat and IME composition are outside v1.

