const ADMIN_CACHE = 'swamy-admin-shell-v3';
const ADMIN_SHELL_ASSETS = [
  '/admin/',
  '/admin.css?v=2',
  '/admin.js?v=3',
  '/logo.png',
  '/assets/admin-icon-192.png',
  '/assets/admin-icon-512.png',
  '/admin/manifest.webmanifest',
];

const OFFLINE_HTML = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8"/>
<meta name="viewport" content="width=device-width,initial-scale=1"/>
<title>Swamy Bakery Admin — Offline</title>
<style>
  body{margin:0;font-family:system-ui,-apple-system,sans-serif;background:#FFFCF7;color:#1F2A44;display:flex;align-items:center;justify-content:center;min-height:100vh;padding:24px;text-align:center}
  .card{max-width:360px;background:#F5EEE0;border:1px solid #e2d6be;border-radius:16px;padding:28px 22px}
  h1{margin:0 0 8px;font-size:1.25rem;color:#1F2A44}
  p{margin:0 0 18px;font-size:0.9rem;color:#5c554a;line-height:1.5}
  button{background:#D9480F;color:#fff;border:none;border-radius:10px;padding:11px 20px;font-weight:700;font-size:0.9rem;cursor:pointer}
</style>
</head>
<body>
  <div class="card">
    <h1>You're Offline</h1>
    <p>Swamy Bakery Admin requires an active internet connection to load live orders, payments, and inventory safely.</p>
    <button onclick="location.reload()">Retry Connection</button>
  </div>
</body>
</html>`;

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(ADMIN_CACHE).then((cache) => cache.addAll(ADMIN_SHELL_ASSETS)).catch(() => {})
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(
        keys
          .filter((k) => k.startsWith('swamy-admin-') && k !== ADMIN_CACHE)
          .map((k) => caches.delete(k))
      )
    )
  );
  self.clients.claim();
});

self.addEventListener('message', (event) => {
  if (event.data && event.data.type === 'SKIP_WAITING') {
    self.skipWaiting();
  }
});

self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);

  // SECURITY: NEVER cache authenticated API responses or non-GET requests
  if (
    event.request.method !== 'GET' ||
    url.pathname.startsWith('/api/') ||
    url.origin !== self.location.origin
  ) {
    return;
  }

  // Only cache known static admin shell assets (network-first for freshness)
  event.respondWith(
    fetch(event.request)
      .then((res) => {
        if (res && res.status === 200) {
          const ct = res.headers.get('content-type') || '';
          if (!ct.includes('application/json')) {
            const clone = res.clone();
            caches.open(ADMIN_CACHE).then((c) => c.put(event.request, clone)).catch(() => {});
          }
        }
        return res;
      })
      .catch(async () => {
        const cached = await caches.match(event.request);
        if (cached) return cached;
        if (event.request.mode === 'navigate') {
          return new Response(OFFLINE_HTML, {
            status: 503,
            headers: { 'Content-Type': 'text/html; charset=utf-8' },
          });
        }
        return Response.error();
      })
  );
});

self.addEventListener('push', (event) => {
  let data = {
    title: 'Swamy Bakery Admin',
    body: 'New store update available.',
    url: '/admin/#orders',
    tag: 'admin-alert',
  };
  try {
    if (event.data) data = { ...data, ...event.data.json() };
  } catch {
    if (event.data) data.body = event.data.text();
  }

  event.waitUntil(
    self.registration.showNotification(data.title, {
      body: data.body,
      icon: data.icon || '/assets/admin-icon-192.png',
      badge: data.badge || '/assets/admin-icon-192.png',
      tag: data.tag || 'admin-alert',
      renotify: false,
      data: { url: data.url || '/admin/#orders' },
    })
  );
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const targetUrl = event.notification.data?.url || '/admin/#orders';
  event.waitUntil(
    clients.matchAll({ type: 'window', includeUncontrolled: true }).then((list) => {
      for (const client of list) {
        if (client.url.includes('/admin') && 'focus' in client) {
          client.navigate(targetUrl);
          return client.focus();
        }
      }
      if (clients.openWindow) return clients.openWindow(targetUrl);
    })
  );
});
