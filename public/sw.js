/* Cyber Cafe Bookings service worker.
   Shows native notifications, including Web Push messages sent by the Netlify function
   (netlify/functions/push.js) when a new booking is added: they arrive even when the app is closed.
   It does not cache anything, so the app always loads the latest version. */
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', e => e.waitUntil(self.clients.claim()));

const DEF_TITLE = 'وصلك حجز جديد، شوفه / New booking received, check it out!';
/* Safari (iPhone/iPad/Mac) may cancel the subscription if a push does not show a notification, so there it always shows */
const IS_SAFARI = /Safari/.test(self.navigator.userAgent) && !/Chrome|Chromium|CriOS|Edg|Android|Firefox/.test(self.navigator.userAgent);

self.addEventListener('push', e => {
  let d = {};
  try { d = e.data ? e.data.json() : {}; } catch (x) { try { d = { body: e.data.text() }; } catch (y) {} }
  e.waitUntil((async () => {
    const cs = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    const focused = cs.find(c => c.focused && c.visibilityState === 'visible');
    /* app open and in front: it already shows its own banner + sound, so skip the system notification (not on Safari, not for tests) */
    if (focused && !IS_SAFARI && d.type !== 'test') { cs.forEach(c => { try { c.postMessage({ type: 'cafe-push', data: d }); } catch (x) {} }); return; }
    await self.registration.showNotification(d.title || DEF_TITLE, {
      body: d.body || '', tag: d.tag || ('cafe-push-' + Date.now()), renotify: true,
      icon: 'icon-192.png', badge: 'icon-192.png', vibrate: [200, 100, 200], dir: 'auto',
      data: { url: d.url || './' }
    });
  })());
});

self.addEventListener('notificationclick', e => {
  e.notification.close();
  const url = (e.notification.data && e.notification.data.url) || './';
  e.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(cs => {
    for (const c of cs) { if ('focus' in c) return c.focus(); }
    return self.clients.openWindow(url);
  }));
});

/* the browser rotated the push subscription: tell an open window so it re-registers with the server */
self.addEventListener('pushsubscriptionchange', e => {
  e.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(cs => cs.forEach(c => { try { c.postMessage({ type: 'cafe-resubscribe' }); } catch (x) {} })));
});
