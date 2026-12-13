/* Service worker do app do entregador: notificação de nova entrega
   mesmo com o app fechado ou em outra aba. */
self.addEventListener('push', (event) => {
  let d = {};
  try { d = event.data ? event.data.json() : {}; } catch (e) { d = {}; }
  const title = d.title || '🛵 Novo pedido para entrega!';
  const options = {
    body: d.body || 'Toque para ver e aceitar a entrega.',
    icon: '/images/icon-senshi-192.png',
    badge: '/images/icon-senshi-192.png',
    tag: d.tag || 'senshi-oferta',
    renotify: true,
    requireInteraction: true,
    vibrate: [400, 150, 400, 150, 600],
    data: { url: d.url || '/entregas' },
  };
  event.waitUntil(self.registration.showNotification(title, options));
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const url = (event.notification.data && event.notification.data.url) || '/entregas';
  event.waitUntil(
    clients.matchAll({ type: 'window', includeUncontrolled: true }).then((lista) => {
      for (const c of lista) {
        if (c.url.includes('/entregas') && 'focus' in c) return c.focus();
      }
      return clients.openWindow(url);
    })
  );
});
