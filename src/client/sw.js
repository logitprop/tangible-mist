// The wisp's service worker, for push only: show what arrives at once (Safari revokes
// permission otherwise), and open or focus the wisp when the notification is tapped.
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (event) => event.waitUntil(self.clients.claim()));

self.addEventListener('push', (event) => {
  let data = {};
  try { data = event.data?.json() ?? {}; } catch { data = { body: event.data?.text() ?? '' }; }
  event.waitUntil(self.registration.showNotification(data.title || 'New message', {
    body: data.body ?? '',
    // One with the tag of an earlier one takes its place, and says so with a sound again:
    // without renotify Android replaces it in silence.
    ...(data.tag ? { tag: data.tag, renotify: data.renotify !== false } : {}),
    data: { url: data.url || self.registration.scope },
  }));
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const url = new URL(event.notification.data?.url || self.registration.scope, self.registration.scope).href;
  event.waitUntil((async () => {
    const open = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    const tab = open.find((c) => c.url.startsWith(self.registration.scope));
    if (tab) return tab.focus();
    return self.clients.openWindow(url);
  })());
});
