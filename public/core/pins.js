// Pinned chats (docs/SYNC.md, O9). Pure functions, no DOM, no storage.
// A chat record holds `pin`: when it was pinned. Pinned chats come first, the newest pin on top, so a
// chat you just pinned is where you look for it and the order does not jump when messages arrive.
// Everything else follows, newest message first.

const recent = (c) => c.last?.ts || c.createdAt || 0;

/** Compare two chats (contacts or groups) for the chat list. */
export function byPinThenRecent(a, b) {
  const pa = a.pin || 0, pb = b.pin || 0;
  if (pa || pb) return pb - pa || recent(b) - recent(a);
  return recent(b) - recent(a);
}

/** The chats in list order. */
export const listOrder = (chats) => [...chats].sort(byPinThenRecent);
