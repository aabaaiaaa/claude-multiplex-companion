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

/** The message in a gzip of its JSON; `data` is the Uint8Array or ArrayBuffer PeerJS handed
 *  over. Throws on anything that isn't one. */
export async function gunzipJson(data) {
  const bytes = data instanceof ArrayBuffer ? new Uint8Array(data)
    : ArrayBuffer.isView(data) ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
    : null;
  if (!bytes) throw new TypeError("not binary");
  const text = await new Response(new Blob([bytes]).stream().pipeThrough(new DecompressionStream("gzip"))).text();
  return JSON.parse(text);
}

/**
 * Both directions of one connection. `send(message)` compresses a large message once
 * `allowCompressed(true)` (the app's `welcome` named `"compressed"`), and `receive(raw)` unpacks
 * a `z`. Each keeps the order its messages came in, so a plain message never overtakes a
 * compressed one still being worked on; one with nothing ahead of it goes at once.
 */
export function createWire(rawSend, onMessage, log = () => {}) {
  let allowed = false;
  let sending = Promise.resolve();
  let sendQueued = 0;
  let receiving = Promise.resolve();
  let receiveQueued = 0;

  const unpack = async raw => {
    try {
      const inner = await gunzipJson(raw.data);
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
