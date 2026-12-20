/* HP AI Assistant v7.1 service worker.
   Preserves push + notificationclick. Offline app-shell cache with
   network-first fetch and index.html recovery when offline. */
const CACHE = "hp-ai-v7.1-shell";
const SHELL = ["./", "index.html", "style.css", "app.js", "core.js", "offline.js", "manifest.webmanifest", "icon-192.png", "icon-512.png", "apple-touch-icon.png", "icon-maskable-512.png"];

self.addEventListener("install", event => {
  event.waitUntil(caches.open(CACHE).then(c => c.addAll(SHELL)).then(() => self.skipWaiting()));
});
self.addEventListener("activate", event => {
  event.waitUntil(caches.keys().then(keys =>
    Promise.all(keys.filter(k => k !== CACHE).map(k => caches.delete(k)))).then(() => self.clients.claim()));
});
self.addEventListener("fetch", event => {
  const url = new URL(event.request.url);
  if (event.request.method !== "GET" || url.pathname.startsWith("/api/")) return;
  event.respondWith(
    fetch(event.request).then(res => {
      const copy = res.clone();
      caches.open(CACHE).then(c => c.put(event.request, copy));
      return res;
    }).catch(() => caches.match(event.request).then(hit => hit || caches.match("index.html")))
  );
});

self.addEventListener("push", event => {
  let data = {};
  try { data = event.data ? event.data.json() : {}; }
  catch { data = { body: event.data?.text() || "HP reminder" }; }
  const title = data.title || "HP Reminder";
  const options = {
    body: data.body || "You have a reminder.",
    icon: data.icon || "icon-192.png",
    badge: data.badge,
    tag: data.tag || "hp-reminder",
    renotify: true,
    data: { url: data.url || "/" }
  };
  event.waitUntil(self.registration.showNotification(title, options));
});

self.addEventListener("notificationclick", event => {
  event.notification.close();
  const url = event.notification.data?.url || "/";
  event.waitUntil(clients.matchAll({ type: "window", includeUncontrolled: true }).then(list => {
    const client = list.find(c => "focus" in c);
    if (client) return client.focus();
    return clients.openWindow(url);
  }));
});
