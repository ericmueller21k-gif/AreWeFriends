// Shows phone alerts for /dadbingo and opens the board when one is tapped.
self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (e) => e.waitUntil(self.clients.claim()));
self.addEventListener("push", (e) => {
  let m = {};
  try { m = e.data.json(); } catch {}
  e.waitUntil(self.registration.showNotification(m.title || "Christmas Bingo", { body: m.body || "", icon: "/dadbingo-192.png" }));
});
self.addEventListener("notificationclick", (e) => {
  e.notification.close();
  e.waitUntil((async () => {
    const open = await self.clients.matchAll({ type: "window" });
    const board = open.find((c) => new URL(c.url).pathname === "/dadbingo");
    return board ? board.focus() : self.clients.openWindow("/dadbingo");
  })());
});
