// The gzip envelope for large messages (PROTOCOL.md, *Compression*): `{ v:1, type:"z", data }`
// holds the gzip of an inner message's JSON, so a big conversation is smaller on the relay.

/** Messages whose JSON is shorter than this go plain: gzip would save little. */
export const COMPRESS_MIN_CHARS = 1024;

/** Messages that are never compressed: the pairing and screen lock steps, the two that say
 *  what each end can do, and image pieces (already compressed). */
export const NEVER_COMPRESSED = Object.freeze([
  "challenge", "auth", "authed", "enrol", "enrolled", "confirmCode", "pairingConfirmed",
  "hello", "welcome", "goodbye", "imagePiece",
]);

/** The gzip of `message`'s UTF-8 JSON. */
export async function gzipJson(message) {
  const body = new Blob([JSON.stringify(message)]).stream().pipeThrough(new CompressionStream("gzip"));
  return new Uint8Array(await new Response(body).arrayBuffer());
}

/** The most a `z` may unpack to: far above any message the app sends, so a small gzip can't
 *  swell into a huge string. */
export const MAX_UNPACKED_BYTES = 64 * 1024 * 1024;

/** The message in a gzip of its JSON; `data` is the Uint8Array or ArrayBuffer PeerJS handed
 *  over. Throws on anything that isn't one, or that unpacks to more than `max` bytes. */
export async function gunzipJson(data, max = MAX_UNPACKED_BYTES) {
  const bytes = data instanceof ArrayBuffer ? new Uint8Array(data)
    : ArrayBuffer.isView(data) ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
    : null;
  if (!bytes) throw new TypeError("not binary");
  const reader = new Blob([bytes]).stream().pipeThrough(new DecompressionStream("gzip")).getReader();
  const chunks = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > max) {
      // Read a piece at a time, so it stops here rather than after unpacking the rest.
      await reader.cancel().catch(() => {});
      throw new RangeError("too large");
    }
    chunks.push(value);
  }
  return JSON.parse(await new Blob(chunks).text());
}

/**
 * Both directions of one connection. `send(message)` compresses a large message once
 * `allowCompressed(true)` (the app's `welcome` named `"compressed"`), and `receive(raw)` unpacks
 * a `z` from then on, dropping one before. Each keeps the order its messages came in, so a plain
 * message never overtakes a compressed one still being worked on; one with nothing ahead of it
 * goes at once. `maxUnpacked`: the most a `z` may unpack to, lowered only by tests.
 */
export function createWire(rawSend, onMessage, log = () => {}, maxUnpacked = MAX_UNPACKED_BYTES) {
  let allowed = false;
  let sending = Promise.resolve();
  let sendQueued = 0;
  let receiving = Promise.resolve();
  let receiveQueued = 0;

  const unpack = async raw => {
    try {
      const inner = await gunzipJson(raw.data, maxUnpacked);
      // One envelope deep: a `z` inside a `z` isn't from an app.
      if (!inner || typeof inner !== "object" || inner.type === "z") throw new TypeError("not a message");
      return inner;
    } catch {
      log("Couldn't read a compressed message");
      return null;
    }
  };

  return {
    allowCompressed(on) { allowed = on === true; },

    send(message) {
      const big = allowed && !NEVER_COMPRESSED.includes(message.type) && JSON.stringify(message).length >= COMPRESS_MIN_CHARS;
      if (!big && sendQueued === 0) {
        rawSend(message);
        return;
      }
      sendQueued += 1;
      sending = sending.then(async () => {
        try {
          rawSend(big ? { v: 1, type: "z", data: await gzipJson(message) } : message);
        } catch {
          log("Couldn't send a message");
        } finally {
          sendQueued -= 1;
        }
      });
    },

    receive(raw) {
      const z = raw?.type === "z" && raw.v === 1;
      // Before the welcome, the app is unproven: nothing it sends is worth unpacking.
      if (z && !allowed) {
        log("Couldn't read a compressed message");
        return;
      }
      if (!z && receiveQueued === 0) {
        onMessage(raw);
        return;
      }
      receiveQueued += 1;
      receiving = receiving.then(async () => {
        try {
          const message = z ? await unpack(raw) : raw;
          if (message) onMessage(message);
        } catch {
          // Keeps the chain going: one failing handler mustn't hold back what follows.
          log("Couldn't handle a message");
        } finally {
          receiveQueued -= 1;
        }
      });
    },
  };
}
