/* Сервіс Сховку (Cloudflare Worker).
   /?url=…     прев'ю: назва, опис, сайт і адреса картинки з метаданих сторінки
   /img?url=…  картинка для прев'ю
   /sync/…     синхронізація між довіреними пристроями. Потребує сховища KV,
               підключеного до Worker під назвою SYNC. Дані приходять уже
               зашифрованими на пристрої, тож сервіс прочитати їх не може. */

/* Сайти, яким дозволено користуватися цим сервісом. */
const ORIGINS = ['https://iconservator.github.io'];

const HTML_MAX = 600 * 1024;
const IMG_MAX = 8 * 1024 * 1024;
const UA = 'Mozilla/5.0 (compatible; SxovokPreview/1.0)';

export default {
  async fetch(req, env) {
    const origin = req.headers.get('origin');
    if (!ORIGINS.includes(origin)) return new Response('Forbidden', { status: 403 });
    const head = {
      'access-control-allow-origin': origin,
      'vary': 'origin',
      'x-content-type-options': 'nosniff',
      'content-security-policy': "default-src 'none'; sandbox",
    };
    const me = new URL(req.url);
    if (me.pathname.startsWith('/sync/')) {
      try { return json(await sync(me.pathname.slice(6), req, env), 200, head); }
      catch (e) { return json({ error: e.code ? e.message : 'unavailable' }, e.code || 500, head); }
    }
    if (req.method !== 'GET') return new Response(null, { status: 405, headers: head });
    try {
      const target = check(me.searchParams.get('url'), me.hostname);
      return me.pathname === '/img' ? await image(target, me, head) : json(await page(target, me), 200, head);
    } catch (e) {
      /* сайт не віддав прев'ю: це звичайна відповідь, а не помилка сервісу */
      return json({ error: e instanceof Refused ? e.message : 'unavailable' }, e instanceof Refused ? 422 : 200, head);
    }
  },
};

class Refused extends Error {}

function json(data, status, head) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { ...head, 'content-type': 'application/json; charset=utf-8', 'cache-control': status === 200 ? 'private, max-age=3600' : 'no-store' },
  });
}

/* Лише звичайні публічні адреси: без IP, портів, паролів і локальних імен. */
function check(value, self, base) {
  let u;
  try { u = new URL(value, base); } catch { throw new Refused('bad url'); }
  const h = u.hostname.toLowerCase().replace(/\.$/, '');
  if (!/^https?:$/.test(u.protocol) || u.port || u.username || u.password) throw new Refused('bad url');
  if (h === self || !h.includes('.') || h.includes(':') || /^[\d.]+$/.test(h) || /\.(local|localhost|internal|lan|home|arpa|test|onion)$/.test(h)) throw new Refused('bad host');
  u.hash = '';
  return u;
}

/* Кожне перенаправлення перевіряється так само, як і початкова адреса. */
async function get(url, self, accept) {
  for (let i = 0; i < 6; i++) {
    const r = await fetch(url.href, {
      redirect: 'manual',
      signal: AbortSignal.timeout(9000),
      headers: { 'user-agent': UA, accept, 'accept-language': 'uk,en;q=0.8' },
    });
    const to = r.status >= 300 && r.status < 400 && r.headers.get('location');
    if (!to) {
      if (!r.ok) { await r.body?.cancel(); throw new Error('status ' + r.status); }
      return { r, url };
    }
    await r.body?.cancel();
    url = check(to, self, url);
  }
  throw new Error('too many redirects');
}

async function read(r, max, done) {
  const parts = [], reader = r.body.getReader();
  let size = 0;
  for (;;) {
    const { value, done: end } = await reader.read();
    if (end) return { parts, size, full: true };
    parts.push(value);
    size += value.length;
    if (size > max || (done && done(value))) { await reader.cancel().catch(() => {}); return { parts, size, full: false }; }
  }
}

function join({ parts, size }) {
  const all = new Uint8Array(size);
  let at = 0;
  for (const p of parts) { all.set(p, at); at += p.length; }
  return all;
}

async function image(target, me, head) {
  const { r } = await get(target, me.hostname, 'image/avif,image/webp,image/png,image/jpeg,image/*;q=0.8');
  const type = (r.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
  if (!/^image\/(jpeg|jpg|png|webp|gif|avif|x-icon|vnd\.microsoft\.icon)$/.test(type)) { await r.body?.cancel(); throw new Refused('not an image'); }
  const data = await read(r, IMG_MAX);
  if (data.size > IMG_MAX) throw new Refused('too big');
  return new Response(join(data), { headers: { ...head, 'content-type': type, 'cache-control': 'private, max-age=86400' } });
}

/* Instagram не пускає невідомі сервери до сторінок, але віддає публічну сторінку
   вбудовування, яку сайти використовують, щоб показувати дописи. */
async function instagram(target, me) {
  const m = target.pathname.match(/^\/(?:[\w.]+\/)?(p|reels?|tv)\/([\w-]{5,})/);
  if (!m) return null;
  const embed = new URL('https://www.instagram.com/' + (m[1] === 'tv' ? 'tv' : m[1] === 'p' ? 'p' : 'reel') + '/' + m[2] + '/embed/captioned/');
  const { r } = await get(embed, me.hostname, 'text/html');
  const html = new TextDecoder().decode(join(await read(r, 1024 * 1024)));
  const img = (html.match(/<img[^>]*class="EmbeddedMediaImage"[^>]*>/) || [''])[0];
  const user = text((html.match(/class="UsernameText"[^>]*>([^<]*)</) || [])[1] || '');
  let cap = (html.match(/class="Caption"[^>]*>([\s\S]*?)(?:<div class="CaptionComments"|<\/div>)/) || [])[1] || '';
  cap = text(cap.replace(/<a[^>]*class="CaptionUsername"[\s\S]*?<\/a>/, '').replace(/<br\s*\/?>/gi, ' ').replace(/<[^>]+>/g, ''));
  const src = attrs(img).src;
  if (!src && !cap) throw new Error('empty embed');
  let image = '';
  try { image = src ? check(src, me.hostname).href : ''; } catch {}
  return {
    title: (cap ? cap.slice(0, 100) + (cap.length > 100 ? '…' : '') : user ? '@' + user + ' в Instagram' : 'Instagram').slice(0, 200),
    description: (user ? '@' + user + (cap ? ': ' : '') : '') + cap.slice(0, 380),
    publisher: 'Instagram',
    image,
  };
}

async function page(target, me) {
  if (/(^|\.)instagram\.com$/.test(target.hostname)) {
    try { const ig = await instagram(target, me); if (ig) return ig; } catch {}
  }
  const { r, url } = await get(target, me.hostname, 'text/html,application/xhtml+xml,*/*;q=0.5');
  const type = (r.headers.get('content-type') || '').toLowerCase();
  if (/^image\//.test(type)) { await r.body?.cancel(); return { title: '', description: '', publisher: '', image: url.href }; }
  if (!/html|xml/.test(type)) { await r.body?.cancel(); throw new Refused('not a page'); }
  /* сторінка входу замість потрібної: її назва лише збила б з пантелику */
  if (url.href !== target.href && /\/(login|signin|sign-in|challenge|captcha|checkpoint)\b/i.test(url.pathname)) { await r.body?.cancel(); throw new Error('login wall'); }
  const ascii = new TextDecoder('latin1');
  let tail = '';
  const bytes = join(await read(r, HTML_MAX, chunk => { tail = tail.slice(-8) + ascii.decode(chunk); return /<\/head>/i.test(tail); }));
  const enc = (type.match(/charset=["']?([\w-]+)/) || ascii.decode(bytes.subarray(0, 4096)).match(/<meta[^>]+charset=["']?([\w-]+)/i) || [])[1] || 'utf-8';
  let html;
  try { html = new TextDecoder(enc).decode(bytes); } catch { html = new TextDecoder().decode(bytes); }
  return parse(html, url, me.hostname);
}

function attrs(tag) {
  const out = {};
  for (const m of tag.matchAll(/([\w:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/g)) out[m[1].toLowerCase()] ??= text(m[2] ?? m[3] ?? m[4]);
  return out;
}

const NAMED = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', laquo: '«', raquo: '»', mdash: '—', ndash: '–', hellip: '…', rsquo: '’', lsquo: '‘', ldquo: '“', rdquo: '”', bull: '•', middot: '·', copy: '©' };
function text(s) {
  return s.replace(/&(?:#(\d{1,7})|#x([\da-f]{1,6})|(\w+));/gi, (all, dec, hex, name) => {
    if (name) return NAMED[name.toLowerCase()] ?? all;
    const n = dec ? +dec : parseInt(hex, 16);
    return n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : '';
  }).replace(/\s+/g, ' ').trim();
}

function parse(html, url, self) {
  html = html.replace(/<!--[\s\S]*?-->/g, '').replace(/<(script|style|noscript)\b[\s\S]*?<\/\1>/gi, '');
  const meta = {}, icons = [];
  let shot = '';
  for (const [tag] of html.matchAll(/<meta\b(?:[^>"']|"[^"]*"|'[^']*')*>/gi)) {
    const a = attrs(tag), k = (a.property || a.name || a.itemprop || '').toLowerCase();
    if (k && a.content) meta[k] ??= a.content;
  }
  for (const [tag] of html.matchAll(/<link\b(?:[^>"']|"[^"]*"|'[^']*')*>/gi)) {
    const a = attrs(tag), rel = (a.rel || '').toLowerCase();
    if (!a.href) continue;
    if (rel === 'image_src') shot ||= a.href;
    if (/apple-touch-icon/.test(rel)) icons.push([parseInt(a.sizes) || 180, a.href]);
  }
  icons.sort((x, y) => y[0] - x[0]);
  const first = (...k) => k.map(x => meta[x]).find(Boolean) || '';
  let img = '';
  for (const c of [first('og:image:secure_url', 'og:image', 'og:image:url'), first('twitter:image', 'twitter:image:src'), shot, first('image'), icons[0]?.[1]]) {
    if (!c) continue;
    try { img = check(c, self, url).href; break; } catch {}
  }
  return {
    title: (first('og:title', 'twitter:title') || text(html.match(/<title\b[^>]*>([\s\S]*?)<\/title>/i)?.[1] || '')).slice(0, 200),
    description: first('og:description', 'twitter:description', 'description').slice(0, 400),
    publisher: first('og:site_name', 'application-name').slice(0, 80),
    image: img,
  };
}

/* ---------- синхронізація ---------- */
const VAULT_MAX = 20 * 1024 * 1024;
const fail = (code, message) => Object.assign(new Error(message), { code });
const rnd = n => btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(n)))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const hash = async s => [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s)))].map(b => b.toString(16).padStart(2, '0')).join('');
const name = v => String(v || 'Пристрій').slice(0, 40);
const ID = /^[\w-]{8,64}$/;

async function sync(path, req, env) {
  const kv = env && env.SYNC;
  if (!kv) throw fail(503, 'no storage');
  if (req.method !== 'POST') throw fail(405, 'method');
  if (+req.headers.get('content-length') > VAULT_MAX + 4096) throw fail(413, 'too big');
  let b;
  try { b = JSON.parse(await req.text()); } catch { throw fail(400, 'bad request'); }
  if (!b || typeof b !== 'object') throw fail(400, 'bad request');
  const now = Date.now();

  /* пристрій пред'являє свій токен; сервіс зберігає лише його відбиток */
  async function who() {
    if (typeof b.vid !== 'string' || !ID.test(b.vid) || typeof b.token !== 'string') throw fail(401, 'device');
    const list = await kv.get('d:' + b.vid, 'json'), h = await hash(b.token), me = list && list.find(d => d.hash === h);
    if (!me) throw fail(401, 'device');
    if (now - me.seen > 6 * 3600e3) { me.seen = now; await kv.put('d:' + b.vid, JSON.stringify(list)); }
    return { list, me };
  }
  const device = async () => { const token = rnd(32); return { token, d: { id: rnd(8), hash: await hash(token), name: name(b.name), created: now, seen: now } }; };

  switch (path) {
    case 'create': {
      const vid = rnd(16), { token, d } = await device();
      await kv.put('d:' + vid, JSON.stringify([d]));
      return { vid, token, device: d.id };
    }
    case 'get': {
      await who();
      return (await kv.get('v:' + b.vid, 'json')) || { ver: 0 };
    }
    case 'put': {
      await who();
      if (typeof b.data !== 'string' || b.data.length > VAULT_MAX) throw fail(413, 'too big');
      const cur = await kv.get('v:' + b.vid, 'json'), ver = cur ? cur.ver : 0;
      if (b.ver !== ver) throw fail(409, 'changed');
      await kv.put('v:' + b.vid, JSON.stringify({ ver: ver + 1, data: b.data, at: now }));
      return { ver: ver + 1 };
    }
    case 'invite': {
      const { me } = await who();
      if (typeof b.id !== 'string' || !/^[0-9a-f]{64}$/.test(b.id) || typeof b.blob !== 'string' || b.blob.length > 4096) throw fail(400, 'bad request');
      await kv.put('i:' + b.id, JSON.stringify({ vid: b.vid, blob: b.blob, by: me.id }), { expirationTtl: 600 });
      return { expires: now + 600e3 };
    }
    case 'join': {
      if (typeof b.id !== 'string' || !/^[0-9a-f]{64}$/.test(b.id)) throw fail(400, 'bad request');
      const inv = await kv.get('i:' + b.id, 'json');
      if (!inv) throw fail(404, 'code');
      await kv.delete('i:' + b.id);
      const list = await kv.get('d:' + inv.vid, 'json');
      if (!list) throw fail(404, 'code');
      if (list.length >= 20) throw fail(409, 'too many devices');
      const { token, d } = await device();
      list.push(d);
      await kv.put('d:' + inv.vid, JSON.stringify(list));
      return { vid: inv.vid, token, device: d.id, blob: inv.blob };
    }
    case 'devices': {
      const { list } = await who();
      return { devices: list.map(({ id, name, created, seen }) => ({ id, name, created, seen })) };
    }
    case 'revoke': {
      const { list } = await who();
      const rest = list.filter(d => d.id !== b.device);
      if (rest.length) await kv.put('d:' + b.vid, JSON.stringify(rest));
      else { await kv.delete('d:' + b.vid); await kv.delete('v:' + b.vid); }
      return { ok: true };
    }
  }
  throw fail(404, 'unknown');
}
