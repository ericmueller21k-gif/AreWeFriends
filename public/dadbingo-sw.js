// Shows phone alerts for /dadbingo and opens the board when one is tapped.
self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (e) => e.waitUntil(self.clients.claim()));
self.addEventListener("push", (e) => {
  let m = {};
  try { m = e.data.json(); } catch {}
  e.waitUntil(self.registration.showNotification(m.title || "Christmas Bingo", { body: m.body || "", icon: "/dadbingo-192.png", data: m.url || "/dadbingo" }));
});
self.addEventListener("notificationclick", (e) => {
  e.notification.close();
  e.waitUntil((async () => {
    const open = await self.clients.matchAll({ type: "window" });
    const at = new URL(e.notification.data, self.location.origin).href;
    const same = open.find((c) => c.url === at);
    return same ? same.focus() : self.clients.openWindow(at);
  })());
});
