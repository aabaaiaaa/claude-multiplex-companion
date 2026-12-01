# Protocol

The page and the desktop app exchange messages over a PeerJS data connection, opened with
`serialization: "binary"`, so PeerJS splits large messages into chunks; its JSON mode drops anything over about 16 KB. Every message is `{ "v": 1, "type": ..., ... }`. A side ignores any type
it doesn't know. Example messages for every type are in `test/fixtures/messages.json`, and the
desktop app keeps an identical copy.

## The pairing check

Every connection starts with it, and neither side reads anything else first.

1. The app sends `challenge` with a fresh `nonce`.
2. The page sends `auth`: `kind` is `"pair"` with the QR link's code, or `"device"` with the key the
   app gave it. `proof` is an HMAC-SHA-256, keyed with that secret (base64url-decoded), over these
   lines joined by `\n`: `cmx-companion phone v1`, the nonce, the app's certificate fingerprint,
   and the page's. Each end reads both fingerprints from WebRTC's stats for the DTLS link in use
   (the transport's local and remote certificates), not from the descriptions the signalling
   server relays, so a relay in the middle, which sees different ones from each end, can't make
   a proof that matches.
3. The app checks it, then sends `authed`: its own `proof` over the same lines with
   `cmx-companion app v1` first, and, for a `"pair"`, the `deviceKey` the page proves itself with
   from now on. The page checks the proof before it trusts anything, then sends `hello`.

A wrong, spent or expired code gets `goodbye` `refused`. `auth.js` holds the code, and
`authVector` in the fixtures is a known answer both sides test against. With no `challenge`
within 8 s the page connects again, as for any stalled connection.

## Screen lock

While its screen lock setting is on, the app lets no connection in without the phone's own
screen lock (PIN, pattern, fingerprint or face): the page has no choice to skip it. A page can't
read the lock, so it uses a WebAuthn credential that needs user verification, on the phone's own
(platform) authenticator, and the app, not the page, checks what the phone signs.
`screen-lock.js` and `screen-lock-ui.js` hold the page's side.

1. **Setting it up.** Until the phone has a credential, the app's `challenge` carries
   `enrolUV: true`, on the first pairing and on any reconnect. The page answers as usual and
   checks `authed`, keeping the device key it's given, but doesn't send `hello`: it shows **Set
   up screen lock** instead, and the app sends it nothing more. A tap makes the credential
   (`rp.id` is the page's host, ES256 only, no attestation) and sends `enrol`. The app checks it
   and answers `enrolled`. On `ok`, the page keeps the credential's id with the pairing and sends
   `hello`, and from there it's connected. Otherwise it stays on the setup to try again; with
   `"not asked"` (the setting was turned off meanwhile) it goes on without. Anything but `enrol`
   gets `goodbye` `refused`. A phone with no screen lock the page can use says so and has nothing
   to tap. Turning the setting on closes a connected phone that didn't pass the lock, so its
   reconnect sets it up.
2. **Reconnecting.** Once the app holds a credential, its `challenge` carries `requireUV: true`.
   On a `"device"` reconnect the page then shows **Unlock**, as Safari lets a page ask for the
   lock only from a tap. The tap asks the phone, and `auth` carries `webauthn` alongside the
   proof. The WebAuthn challenge is SHA-256 over these lines joined by `\n`:
   `cmx-companion uv v1`, the nonce, the app's certificate fingerprint and the page's,
   base64url, so a signature fits only the link it was made on. `uvVector` in the fixtures is a
   known answer both sides test against. The app checks the signature against the key it was
   given, the origin and site, that the phone checked its lock, and that the signature count
   rises. A cancelled or failed lock check sends nothing: Unlock stays, and the app waits
   60 s, then closes the connection and the page connects again. A reconnect the app turns down
   ends the pairing, as a refused key does.
3. **The pass, while the page stays open.** Each time the screen lock passes, `enrolled` `ok` or
   `authed` carries a new `pass`: `{id, secret}`, each base64url. The app holds one pass at a
   time, until the pairing ends or the app restarts, and names it in each `requireUV` challenge
   as `passId`. While the page still holds that pass, it answers without asking for the lock:
   `auth` carries `passProof`, the proof over the challenge's lines (*The pairing check*) made
   with the pass's secret, instead of `webauthn`. The secret never travels again, and the page
   keeps the pass only in memory: never in storage, so a reload or a reopened page asks for the
   lock. The page drops it once it has been hidden for 10 s (the phone locked, the screen went
   off, or another app was in front), when it closes, and when a challenge names another pass
   or none. A pass the app turns down, or one the app replaced while checking it, isn't the
   screen lock failing: the page drops it and connects again, and that reconnect asks for the lock.

A setup or Unlock left untouched gets the same 60 s. An app from before the setting never sends
`enrolUV` or `requireUV`, and the page answers as before. An app from before the pass sends no
`pass` or `passId`, so every reconnect asks for the lock; a page from before it ignores both and
always asks.

## Confirming a new pairing

The pairing check only proves the phone has the QR code, which anyone who saw it in its minute
could. So until the person at the computer confirms the phone, the app's `challenge` carries
`confirmPairing: true`.

1. **The page answers as usual,** checks `authed`, and sets the screen lock up first if it's
   asked to (*Screen lock*).
2. **The app sends `confirmCode`** with six digits, which the computer shows too. The page shows
   them on its Confirm on your computer screen, and sends nothing, not even `hello`. The code
   can arrive while the page is still checking `authed`, so the page keeps it whenever it comes.
3. **This is my phone at the computer:** the app sends `pairingConfirmed`, and the page is let in
   and sends `hello`.
4. **Not my phone, or no answer within 2 minutes:** the app sends `goodbye` `refused`, and the
   page ends the pairing, forgets its key, and asks for a new scan (`notConfirmed`).

Once confirmed, reconnects are never asked again. An app from before this never sends
`confirmPairing`, and the page goes straight in as before.

## Page → app

| type | fields |
|---|---|
| `auth` | `kind`, `proof`: see *The pairing check*; and `webauthn`: `{credentialId, authenticatorData, clientDataJSON, signature}`, each base64url, when the `challenge` had `requireUV`, or instead `passProof` when it also named the pass the page holds: see *Screen lock* |
| `enrol` | `credentialId`, `publicKey` (SPKI, as `getPublicKey()` gives it), `alg` (`-7`), `authenticatorData`, `clientDataJSON`, each base64url but `alg`: the phone's new screen-lock credential. Only after `authed`, when the `challenge` had `enrolUV` |
| `hello` | `clientId`, a random id this page keeps in `localStorage`; `features`, what this page shows beyond the base protocol (`PAGE_FEATURES` in `connection.js`, see *Versions*) |
| `listSessions` | none |
| `openSession` | `sessionId`: the app then sends `conversation` and `prompt` for it until another `openSession` or `closeSession` |
| `closeSession` | none |
| `loadEarlier` | `sessionId`, `before`: the turn number to fetch the turns before; the app answers with `earlier` |
| `disconnect` | none: the person ended the pairing from the page; the app ends it too, as if ended there |
| `sendPrompt` | `sessionId`, `text` |
| `resumeSession` | `sessionId`: starts a session whose row has `canResume` |
| `restartSession` | `sessionId`: starts the claude of a session whose row has `certError` again, in the same row. Only with `certRestart` |
| `answer` | `sessionId`, `cardId`, `choice`: `{kind:"option",index}`, `{kind:"options",indices}` (multi-select, or one index per question), `{kind:"picks",picks}` (one list for each question, for several questions where one is ticked; only to an app with `mixedQuestions`), `{kind:"text",text}` or `{kind:"reject"}` |
| `openImage` | `id`, a fresh random id for this request, `sessionId`, `turn`: the turn number the reference is in, `ref`: the reference as Claude wrote it. Only with the `images` capability. `full: true` (only with `imagePreview`): the original of an image the app sent reduced, for the same `sessionId`, `turn` and `ref`. `choice` (only with `imageChoices`): the file picked from an `"ambiguous"` answer's `choices`, exactly as listed, for the same `sessionId`, `turn` and `ref`; see *Images*. Any request still in flight is cancelled first |
| `cancelImage` | `id`: stop sending that image; sent when the viewer closes while it loads, or before a newer `openImage` |
| `z` | `data`: a large message, gzipped; only once the app said `compressed`: see *Compression* |

## App → page

| type | fields |
|---|---|
| `challenge` | `nonce`: see *The pairing check*; `requireUV: true` when the app wants the screen lock with a `"device"` answer, with `passId` when it holds a pass, or `enrolUV: true` when it wants it set up after `authed`, before anything else: see *Screen lock*; `confirmPairing: true` while the person at the computer hasn't confirmed this phone yet: see *Confirming a new pairing* |
| `confirmCode` | `code`: six digits the computer shows too, while the person there confirms this phone |
| `pairingConfirmed` | none: the person at the computer confirmed this phone; the page is let in and sends `hello` |
| `enrolled` | `ok`, and `reason` when not: the app's answer to `enrol`; on `ok` the page is let in and sends `hello`, and `pass` is the screen-lock pass (*Screen lock*) |
| `authed` | `proof`, and `deviceKey` after a `"pair"`: see *The pairing check*; `pass` after the screen lock passed: see *Screen lock* |
| `welcome` | `deviceId`, `appVersion`: the app's version, such as `"0.25.0"`, or empty if the app couldn't read it, `features`: what the app lets this phone do, see *Images* |
| `features` | `features`: the same list as in `welcome`, sent again whenever it changes |
| `sessions` | `sessions: [{id, name, state, live, canType, pending, canResume, certError, status, detail, awaiting, group, groupKey}]`, in the app's sidebar order. `status` is what the app's sidebar says (`"your turn"`, `"waiting on 2 agents"`), `detail` what's still running (`"Still running: 1 agent"`, or empty), `awaiting` whether it's your turn, `group` the sidebar group the row is in, to show (`"Awaiting input"`, or a folder name when the sidebar groups by folder), and `groupKey` that group's stable id, to group by (`"awaiting"`, `"processing"`, `"idle"`, `"resumable"`, or the folder name). `certError`, from an app with `certRestart`: the session is running and its last turn failed with a certificate error |
| `conversation` | `sessionId`, `mtimeMs`, `lastResponseAtMs` (optional: sent by 0.27.0 on): when Claude last replied, in milliseconds since the epoch by the app's clock, from the transcript's timestamps. The page shows "Last response from Claude" by it, never later than its own now, rather than by when the message arrived, which can be late if the page was asleep. Without it the page dates a reply by when it arrives. `entries: [{kind:"turn", index, prompt?, items: [{kind:"text",text} \| {kind:"tools",labels}]}]`, `hasEarlier`. The entries are a window that rolls forward: the last hour's turns, at least the latest 5 and at most 30. `index` is the transcript's turn number. `hasEarlier` says there are turns before the window |
| `conversationDelta` | only to a page that says `conversationDelta`: `sessionId`, `baseMtimeMs` (the `mtimeMs` of the `conversation` it builds on), `mtimeMs`, `lastResponseAtMs` (optional, as in `conversation`), `first`, `from`, `entries`, `hasEarlier`. The page's new window is its held window's turns with `index` from `first` up to but not including `from`, then `entries`. A page that doesn't hold that `conversation` (another `baseMtimeMs` or session) ignores it and sends `openSession` for a whole one |
| `earlier` | `sessionId`, `before`, `entries`: up to 10 turns before turn `before`, `hasEarlier`: there are more before those |
| `prompt` | `sessionId`, `card`: a permission card `{id, kind:"permission", toolName, summary, options:[{label}]}`, a question card `{id, kind:"question", questions:[{header, question, multiSelect, options:[{label, description?}]}]}`, the app's own question `{id, kind:"confirm", title, body, options:[{label}]}` (such as the over-budget reminder before it starts a session; the first option goes ahead), a plan card `{id, kind:"plan", plan, cut, options:[{label, input?}]}` (Claude's plan with the options of the plan menu as the app read them off its screen; `input`: the option is a text box, answered with `{kind:"text", text}`; `cut`: the plan is longer than `plan`; only to a page that says `planCards`), or `null` once it's answered. A card of a kind the page doesn't know says to answer in the app |
| `turn` | `turn`: `{urls, username, credential}` or `null`, and `pausedUntilMs` (optional): the relay this phone may use, sent when it changes; only to a page that says `turn`: see *The TURN relay* |
| `z` | `data`: a large message, gzipped; only to a page that says `compressed`: see *Compression* |
| `error` | `message` |
| `goodbye` | `reason`: `"disconnected"` (ended in the app), `"replaced"` (this phone connected to the app again, from another tab or browser) or `"refused"` (the pairing check failed) |
| `usage` | `usage`: `{percent, dailyUsd, level}`, today's spend as a percentage of today's budget share, and that share in USD; `level` is `"ok"`, `"warn"` or `"alert"`. `null` when the app has no budget set |
| `image` | `id`, `sessionId`, `ref`, then either `mime`, `size` (bytes), `pieces` (how many `imagePiece`s follow) and, only on a reduced image (`mime` is `image/webp`, sent to a page that says `imagePreview`), `original`: `{size, width, height}` of the full image, or `error`: `"not-found"`, `"ambiguous"` (more than one file matches a name), `"not-image"`, `"too-large"` or `"refused"`; with `"ambiguous"`, from an app that says `imageChoices`, `choices`: the full paths of the files the name matches, for `openImage`'s `choice` |
| `imagePiece` | `id`, `index` (from 0), `data`: up to 64 KB of the file, binary (an ArrayBuffer or typed array, as PeerJS hands it over) |
| `imageDone` | `id`: every piece is sent; a page missing any of them shows the image couldn't be loaded |

## Images

`welcome`'s `features` holds `"images"` while the app's image sharing setting is on (it's off by
default), and `features` says when that changes. Only then does the page make the image
references in Claude's text tappable. A tap sends `openImage`; the app answers with one `image`,
then its `imagePiece`s and `imageDone`. A cancelled or superseded request gets nothing more, not
even a reply, so the page never waits on one and ignores anything late for an id it's no longer
asking for. A connection lost while loading loses the image too: the page closes the viewer and ignores
anything still on its way for that id.
An `error` message, or a `features` message without `"images"`, also ends a request in flight:
the app won't send it, so the page sends `cancelImage` and shows the image couldn't be loaded.
A request that hears nothing for 20 seconds (no `image` or `imagePiece` for it) is given up the
same way, with an offer to ask again. So are pieces that don't add up to the header's `size`,
and bytes the browser can't show as an image.

A big image can come reduced, to a page that said `imagePreview`: the `image` header has `mime`
`image/webp` and `original: {size, width, height}` for the full image, and the page shows it with
a Full size button. That sends `openImage` with `full: true` and the same `sessionId`, `turn` and
`ref`, and the app answers with the original, whose header has no `original`. An image with no
`original` is the whole file.

An image reference is a code span or a Markdown link target (`<...>` or bare) that ends in
`.png`, `.jpg`, `.jpeg`, `.gif`, `.webp` or `.bmp`, isn't a URL, isn't led by `\`, `//` or
`/??/` (a path with no drive, a network or device path, which the app never reads), and isn't
inside a fenced code block. With `"plainPaths"` (see *Versions*), so is a full path written as
plain text: led by a drive (`C:\`, `C:/`) or `/`, ending at a space, without the brackets,
quotes, `*`, `_` or sentence punctuation around it. The page and the app find the same ones:
`test/fixtures/image_refs.json` lists cases with the references each holds, with plain paths on,
and both sides test against an identical copy. A reference that isn't a full path (a drive
letter, or a leading `/`) the app looks for by name, which can find none or several; the page
then offers to ask Claude for the full path.

With `"imageChoices"` (see *Versions*), an `"ambiguous"` answer can carry `choices`: the full
paths of the files the name matches, when the app can list two or more. The page then shows
"Claude gave only `<ref>`. Which one?" with a button for each path, in the order given, in place
of the offer to ask Claude. A tap sends `openImage` again, with a new `id`, the same `sessionId`,
`turn` and `ref`, and `choice`: the path tapped, byte for byte as listed. The app finds the
matches again and answers as for any image, with the header's `ref` the one sent; a `choice` that
isn't one of them now, or a name that no longer matches several files, gets `"refused"`. Try
again sends the same `choice`, and so does Full size for a picked image sent reduced. The page
takes `choices` only as an array of 2 to 20 non-empty strings of at most 32,767 characters each,
and shows them as text; anything else it treats as no `choices`. Without `"imageChoices"`, it
ignores `choices` and says the name matched more than one file, as before, and a `features`
message that drops it takes a list on screen back to that.

## Versions

One page serves every app, so the page says which apps it works with: `MIN_DESKTOP_VERSION` in
`desktop-version.js`. On `welcome`, an app older than that, or one whose version is empty, gets
a `disconnect`, and the page asks for the app to be updated. Raise the minimum only when an
older app would break with the page.

What a newer app adds goes in `features` instead, so the page can use it without asking older
apps to update. The page turns each one on only for an app that names it (`desktop-features.js`),
and ignores names it doesn't know:

| Feature | The page | First sent by |
|---|---|---|
| `images` | makes image references tappable and opens them | 0.26.0, while the app's image sharing setting is on |
| `plainPaths` | counts plain full paths as image references too; only with `images` | 0.27.0, alongside `images` |
| `imageChoices` | lists the paths an `"ambiguous"` answer's `choices` names, and sends the one tapped as `openImage`'s `choice` (see *Images*); only with `images` | the next app release, alongside `images` |
| `certRestart` | offers Restart session for a running session whose row has `certError`, and sends `restartSession` | 0.29.0, always |
| `mixedQuestions` | answers several questions where one is ticked, sending `picks`; without it, such a card says to answer in the app | 0.29.0, always |
| `imagePreview` | shows an image the app sent reduced, with a Full size button that sends `openImage` with `full: true`; the app sends a reduced image only to a page that says `imagePreview`, and names it only while `images` is on | the next app release |
| `compressed` | sends its own large messages as `z`; the app sends them the same way to a page that says `compressed` | the next app release |
| `conversationDelta` | named when the app can send deltas; the page applies each one it gets (see *Conversation deltas*) | the next app release |
| `turn` | named while the app has a TURN relay for phones; the page keeps the credentials it's sent (see *The TURN relay*) | the next app release |

The screen lock comes before `welcome`, so it's said in `challenge` instead: `enrolUV` and
`requireUV` (see *Screen lock*), first sent by 0.27.0, while the app's screen
lock setting is on. `confirmPairing` (see *Confirming a new pairing*) is said there too, first
sent by 0.28.0, and `passId` (see *Screen lock*), first sent by the next app release.

The other way, the page names what it shows in `hello`'s `features`, so a newer app sends a newer card only to a page that can show it. An app that doesn't know a name ignores it:

| Feature | The app | First read by |
|---|---|---|
| `planCards` | sends a `plan` card for Claude's plan prompt | 0.27.0 |
| `mixedQuestions` | sends a card for several questions where one is ticked, and types its `picks` | 0.29.0 |
| `turn` | sends `turn`, the relay's credentials and when it's paused (see *The TURN relay*) | the next app release |
| `compressed` | sends large messages as `z` (see *Compression*) | the next app release |
| `conversationDelta` | sends only the turns of the live window that changed, as `conversationDelta`, after a whole `conversation` | the next app release |
| `imagePreview` | sends an image reduced, with `original` in its header, and the original on `openImage` with `full: true` | the next app release |

A page change that needs new app behaviour adds a name here, with the app change that sends it,
and goes live whenever it's ready: apps that don't send the name carry on as before.

## Compression

Either end may send `{ v: 1, type: "z", data }` in place of a large message: `data` is the bytes
(a `Uint8Array`) of the gzip of the UTF-8 JSON of the message it stands for. A message is worth it
once its JSON is 1024 characters or more; shorter ones, and `challenge`, `auth`, `authed`, `enrol`,
`enrolled`, `confirmCode`, `pairingConfirmed`, `hello`, `welcome`, `goodbye` and `imagePiece`,
always go plain. Each end compresses only after the other named `compressed` in `features`: the
page in `hello`, the app in `welcome`, so each connection starts plain. A receiver handles messages in the order they arrived, a
plain one after any compressed one before it. One it cannot unpack is dropped.
The page also drops a `z` that comes before a `welcome` naming `compressed`, or that unpacks to more than 64 MiB.

## Conversation deltas

An app told `conversationDelta` first sends a whole `conversation` for the open session, then, as
the live window changes, a `conversationDelta` in place of repeating it. The page holds the last
live window it took, a `conversation` or one built from a delta, and the new window is
`held.entries.filter(e => e.index >= first && e.index < from).concat(entries)`, with `mtimeMs`,
`lastResponseAtMs` and `hasEarlier` from the delta.

The page applies a delta only when its `sessionId` is the open session and its `baseMtimeMs` is
the `mtimeMs` of the window it holds. A delta for another session is ignored. Any other mismatch,
or no window held, sends `openSession` once for a whole `conversation`, and deltas are ignored
until it arrives. A page that never says `conversationDelta` is sent a whole `conversation` every
time.

## The TURN relay

Only the phone uses a TURN relay: the app's own servers stay STUN only. The credentials come in
the pairing link (see *Pairing link*), and the app sends `turn` to a page that said `turn`
whenever they change. `turn` is `{urls, username, credential}`, or `null` when the app has no
relay any more, which clears the page's. `urls` are `turn:` or `turns:` servers, each with at
most a `?transport=udp` or `?transport=tcp`; a message with no usable server, no username or no
password is ignored.

`pausedUntilMs` (optional, milliseconds since the epoch by the app's clock) says the relay's
allowance is used until then. The page keeps the credentials but offers no relay while that time
is ahead of its own clock, and uses it again once it passes, with no further message.

The page keeps the relay out of every log: a username shows as its first 4 characters and `…`, a
password never shows, and a server's `?…` part is never shown.

While the page is hidden, a connection that goes through the phone's own relay is released after
60 s, which stops the traffic it costs. The pairing is kept, and showing the page connects again,
as after any lost connection. A shorter time hidden, or a direct connection, changes nothing.

## Pairing link

The app's QR code opens `<page url>#peer=<desktop peer id>&server=<pairing server>&stun=<relay
server>…&turn=<relay url>…&tu=<username>&tp=<password>&k=<code>`, each value URL-encoded. The
`turn`, `tu` and `tp` are there only while the app has a relay for phones (see *The TURN relay*). `server` is the PeerJS server's URL, which must be
https:// (http:// only for `localhost` or `127.0.0.1`, as the tests use); a link without a usable
one isn't a pairing. There's a `stun` for each relay server set in the app, `stun:` or `stuns:`
only. A `turn` is a relay URL, repeated once for each, followed by one `tu` and one `tp`; they
reach the page byte for byte, whatever characters the password holds. The page has no servers of
its own, and keeps these with the pairing for reconnects. The
code is 32 random bytes, base64url; the app shows a new one every 30 seconds, takes each for under
a minute, and takes none once a phone has paired. Browsers never send the `#` part to the
page's host, and the page takes it out of the address bar as soon as it loads. The page keeps
only the device key it's given, never the code.
