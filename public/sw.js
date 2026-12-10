// Service worker de TurnoYa: muestra avisos del sistema (con vibración en Android)
self.addEventListener('install', () => self.skipWaiting())
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()))

self.addEventListener('notificationclick', (e) => {
  e.notification.close()
  e.waitUntil((async () => {
    const all = await self.clients.matchAll({ type: 'window', includeUncontrolled: true })
    const win = all.find((c) => c.url.includes(self.registration.scope))
    if (win) return win.focus()
    return self.clients.openWindow(e.notification.data?.url || '/')
  })())
})
