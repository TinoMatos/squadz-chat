// Service worker mínimo: é o que deixa instalar o site como app (PWA) no celular e mostra um
// aviso quando estiver sem internet. NÃO guarda o site em cache: quem atualiza é o evento app-version.
const CACHE = 'squadz-offline-v1';
const OFFLINE = '/offline.html';

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.add(OFFLINE)));
  self.skipWaiting();
});

self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys()
    .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
    .then(() => self.clients.claim()));
});

// só a abertura de página passa por aqui; o resto (socket, imagens, scripts) vai direto para a rede
self.addEventListener('fetch', (e) => {
  if (e.request.mode !== 'navigate') return;
  e.respondWith(fetch(e.request).catch(() => caches.match(OFFLINE)));
});
