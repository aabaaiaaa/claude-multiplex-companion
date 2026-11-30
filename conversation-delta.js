// Conversation deltas: the app sends only the live window's turns that changed (PROTOCOL.md).

/** The full `conversation` message that delta `d` makes of `prev` (the held live window), or null
 *  when `d` wasn't made from it and a whole message is needed. */
export function applyDelta(prev, d) {
  if (!prev || !d || d.sessionId !== prev.sessionId || d.baseMtimeMs !== prev.mtimeMs) return null;
  const kept = prev.entries.filter(e => e.index >= d.first && e.index < d.from);
  return {
    v: 1,
    type: "conversation",
    sessionId: d.sessionId,
    mtimeMs: d.mtimeMs,
    ...(d.lastResponseAtMs === undefined ? {} : { lastResponseAtMs: d.lastResponseAtMs }),
    entries: kept.concat(d.entries),
    hasEarlier: d.hasEarlier,
  };
}
