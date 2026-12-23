// Opens at once from this device, also offline, and fetches a newer version in the background for the next start.
const C='morse-93f3ef43ab';
self.addEventListener('install',e=>{e.waitUntil(caches.open(C).then(c=>c.addAll(['./','manifest.webmanifest','icon-192.png'])).then(()=>self.skipWaiting()))});
self.addEventListener('activate',e=>{e.waitUntil(caches.keys().then(k=>Promise.all(k.filter(x=>x.startsWith('morse-')&&x!==C).map(x=>caches.delete(x)))).then(()=>self.clients.claim()))});
self.addEventListener('fetch',e=>{const r=e.request;if(r.method!=='GET'||!r.url.startsWith('http'))return;
 const key=r.mode==='navigate'?'./':r;
 e.respondWith(caches.open(C).then(async c=>{const hit=await c.match(key);
  const net=fetch(r).then(a=>{if(a.ok||a.type==='opaque')c.put(key,a.clone());return a});
  if(hit){e.waitUntil(net.catch(()=>{}));return hit}return net}))});
