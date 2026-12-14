/* Робота без інтернету: спершу мережа (щоб оновлення приходили самі), інакше збережена копія. */
const CACHE='sxovok-1',FILES=['./','manifest.webmanifest','icon-180.png','icon-192.png','icon-512.png'];
self.addEventListener('install',e=>e.waitUntil(caches.open(CACHE).then(c=>c.addAll(FILES)).then(()=>self.skipWaiting())));
self.addEventListener('activate',e=>e.waitUntil(caches.keys().then(ks=>Promise.all(ks.filter(k=>k.startsWith('sxovok-')&&k!==CACHE).map(k=>caches.delete(k)))).then(()=>self.clients.claim())));
self.addEventListener('fetch',e=>{
 const r=e.request;if(r.method!=='GET'||new URL(r.url).origin!==location.origin)return;
 const key=r.mode==='navigate'?'./':r;
 const net=fetch(r).then(async x=>{if(x.ok&&!x.redirected){const copy=x.clone();await (await caches.open(CACHE)).put(key,copy)}return x});
 e.waitUntil(net.catch(()=>{}));
 const saved=()=>caches.match(key);
 /* повільна мережа: через 3 секунди показуємо збережене */
 const slow=new Promise(ok=>setTimeout(async()=>{const c=await saved();if(c)ok(c)},3000));
 e.respondWith(Promise.race([net.catch(async err=>{const c=await saved();if(c)return c;throw err}),slow]));
});
