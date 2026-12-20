// ═══════════════════════════════════════════════════════════
// BC Electric — Cloudflare Worker v4.1
// • الكرون (كل دقيقة): يرسل إشعارات Firebase الجديدة عبر FCM v1
// • POST /call      : إشعار مكالمة واردة فوري (رسالة data فقط، رنين واهتزاز طويل)
// • POST /call-end  : إذا أغلق المتصل قبل الرد → «مكالمة فائتة» تستبدل إشعار الرنين
// • POST /cloudinary/delete : حذف ملفات المحادثات من Cloudinary مباشرة (يحتاج السرّين أدناه)
//
// المتغيرات المطلوبة (Settings ← Variables):
//   FIREBASE_URL         مثال: https://faddi-410e9-default-rtdb.firebaseio.com
//   FIREBASE_PRIVATE_KEY المفتاح الخاص لحساب الخدمة (Secret)
//   CLOUDINARY_API_KEY    مفتاح Cloudinary API (Settings ← Variables ← Secret) — لحذف الملفات فقط
//   CLOUDINARY_API_SECRET سرّ Cloudinary API (Secret) — لا يوضع في التطبيق أبداً
//   DIRECTOR_PIN          رمز دخول المدير (Secret) — يُفحص هنا فقط؛ نسيته؟ عدّله من Cloudflare ← Settings ← Variables and Secrets
// اختياري:
//   ALLOWED_ORIGIN       افتراضياً https://chadistil.github.io
// ═══════════════════════════════════════════════════════════

const FIREBASE_PROJECT = 'faddi-410e9';
const CLIENT_EMAIL = 'firebase-adminsdk-fbsvc@faddi-410e9.iam.gserviceaccount.com';
const FCM_URL = `https://fcm.googleapis.com/v1/projects/${FIREBASE_PROJECT}/messages:send`;

const APP_BASE = 'https://chadistil.github.io/bse';
const APP_URL = `${APP_BASE}/BCElectric.html`;
const ICON = `${APP_BASE}/icon-192.png`;
const BADGE = `${APP_BASE}/icon-72.png`;

const CALL_FRESH_MS = 45 * 1000;          // أقدم مكالمة نقبل إرسال رنين لها
const MISSED_FRESH_MS = 10 * 60 * 1000;   // أقدم مكالمة نرسل لها «فائتة»
const NOTIF_MAX_AGE_MS = 6 * 3600 * 1000; // لا نرسل إشعارات أقدم من 6 ساعات (حماية عند ضياع lastSentKey)
const WORKER_ORIGIN = 'https://bc-electric-push.jawrab.workers.dev';
const CALL_ID_RE = /^[A-Za-z0-9_-]{3,80}$/;

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const origin = env.ALLOWED_ORIGIN || 'https://chadistil.github.io';

    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: corsHeaders(origin) });

    if (url.pathname === '/health') return new Response('BC Electric Worker Running v7.4', { status: 200, headers: corsHeaders(origin) });

    // صورة الموظف كأيقونة للإشعار (مخزّنة base64 في قاعدة البيانات)
    if (request.method === 'GET' && url.pathname.startsWith('/avatar/')) {
      const id = decodeURIComponent(url.pathname.slice(8));
      if (/^[A-Za-z0-9_-]{1,60}$/.test(id)) {
        const img = await fbGet(env, `employees/${id}/img`);
        if (typeof img === 'string' && /^https:\/\/res\.cloudinary\.com\//.test(img)) {
          const small = img.replace('/image/upload/', '/image/upload/c_fill,w_256,h_256,q_auto/');
          return new Response(null, { status: 302, headers: { Location: small, 'Cache-Control': 'public, max-age=3600', 'Access-Control-Allow-Origin': '*' } });
        }
        const m = typeof img === 'string' && img.match(/^data:(image\/[a-z+.-]+);base64,(.+)$/s);
        if (m) {
          const bin = Uint8Array.from(atob(m[2]), c => c.charCodeAt(0));
          return new Response(bin, { headers: { 'Content-Type': m[1], 'Cache-Control': 'public, max-age=3600', 'Access-Control-Allow-Origin': '*' } });
        }
      }
      return Response.redirect(ICON, 302);
    }

    // أيقونة موقع: نبحث عن <link rel="icon"> ونحوّل إليها (تُخزَّن أسبوعًا)
    if (request.method === 'GET' && url.pathname === '/favicon') {
      const host = (url.searchParams.get('host') || '').toLowerCase();
      if (!/^[a-z0-9.-]+\.[a-z]{2,}$/.test(host)) return new Response('', { status: 404 });
      const hdr = { 'Cache-Control': 'public, max-age=604800', 'Access-Control-Allow-Origin': '*' };
      try {
        const r = await fetch('https://' + host + '/', { redirect: 'follow', headers: { 'User-Agent': 'Mozilla/5.0 (compatible; Twitterbot/1.0)' }, cf: { cacheTtl: 86400, cacheEverything: true } });
        const reader = r.body.getReader(); const dec = new TextDecoder(); let html = '', n = 0;
        while (n < 200000) { const { value, done } = await reader.read(); if (done) break; n += value.length; html += dec.decode(value, { stream: true }); if (/<\/head>/i.test(html)) break; }
        try { reader.cancel(); } catch (e) {}
        let best = null, bs = -1;
        for (const m of html.matchAll(/<link\b[^>]*>/gi)) {
          const t = m[0]; const rel = (t.match(/rel\s*=\s*["']([^"']+)["']/i) || [])[1] || '';
          if (!/icon/i.test(rel) || /mask-icon/i.test(rel)) continue;
          const href = (t.match(/href\s*=\s*["']([^"']+)["']/i) || [])[1]; if (!href) continue;
          const sz = parseInt(((t.match(/sizes\s*=\s*["'](\d+)/i) || [])[1]) || '0', 10);
          const sc = /apple-touch/i.test(rel) ? 60 : (sz || 16);
          if (sc > bs) { bs = sc; best = href; }
        }
        const target = best ? new URL(best.replace(/&amp;/g, '&'), r.url).href : 'https://' + host + '/favicon.ico';
        return new Response(null, { status: 302, headers: Object.assign({ Location: target }, hdr) });
      } catch (e) { return new Response(null, { status: 302, headers: Object.assign({ Location: 'https://' + host + '/favicon.ico' }, hdr) }); }
    }

    // معاينة الروابط (عنوان/وصف/صورة) من وسوم Open Graph، مع بطاقة خاصة لمتجر Google Play
    if (request.method === 'GET' && url.pathname === '/link-preview') {
      const h = Object.assign({ 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=86400' }, corsHeaders(origin), { 'Access-Control-Allow-Origin': '*' });
      const bad = () => new Response('{}', { status: 200, headers: Object.assign({}, h, { 'Cache-Control': 'no-store' }) });
      let target; try { target = new URL(url.searchParams.get('url') || ''); } catch (e) { return bad(); }
      if (!/^https?:$/.test(target.protocol)) return bad();
      const host = target.hostname.toLowerCase();
      if (host === 'localhost' || host.endsWith('.local') || host.endsWith('.internal') || /^(\d{1,3}\.){3}\d{1,3}$/.test(host) || host.includes(':') || !host.includes('.')) return bad();

      // فك الكيانات (أسماء + أرقام عشرية وست عشرية) وتنظيف النص من الرموز الغريبة
      const NAMED = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', hellip: '…', ndash: '–', mdash: '—', laquo: '«', raquo: '»', rsquo: '’', lsquo: '‘', ldquo: '“', rdquo: '”', middot: '·', copy: '©' };
      const ent = t => String(t == null ? '' : t)
        .replace(/&#x([0-9a-f]+);/gi, (m, x) => { try { return String.fromCodePoint(parseInt(x, 16)); } catch (e) { return ''; } })
        .replace(/&#(\d+);/g, (m, d) => { try { return String.fromCodePoint(parseInt(d, 10)); } catch (e) { return ''; } })
        .replace(/&([a-z]+);/gi, (m, n) => (n.toLowerCase() in NAMED ? NAMED[n.toLowerCase()] : m))
        .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F�​-‏‪-‮﻿]/g, '')
        .replace(/(\*\*|__)/g, '').replace(/\s+/g, ' ').trim();
      const clean = (t, n) => { t = ent(t); const letters = (t.match(/[\p{L}\p{N}]/gu) || []).length; if (t && letters < t.length * 0.35) return ''; return t.slice(0, n); };

      // خرائط جوجل: تتبّع الروابط المختصرة (maps.app.goo.gl) للحصول على الرابط الكامل الحاوي للإحداثيات
      if (host === 'maps.app.goo.gl' || host === 'goo.gl' || host === 'g.co' || (/(^|\.)google\.[a-z.]+$/.test(host) && /^\/maps/.test(target.pathname))) {
        try {
          let cur = target.href;
          for (let i = 0; i < 6; i++) {
            const r = await fetch(cur, { redirect: 'manual', headers: { 'User-Agent': 'Mozilla/5.0 (Linux; Android 13; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120 Mobile Safari/537.36', 'Accept-Language': 'ar,en;q=0.8', 'Cookie': 'CONSENT=YES+1; SOCS=CAI' }, cf: { cacheTtl: 86400, cacheEverything: true } });
            const loc = r.headers.get('location');
            if (r.status >= 300 && r.status < 400 && loc) {
              let nx = new URL(loc, cur);
              if (/^consent\./.test(nx.hostname) && nx.searchParams.get('continue')) nx = new URL(nx.searchParams.get('continue'));
              cur = nx.href; continue;
            }
            break;
          }
          const hasXY = u => /@-?\d+\.\d+,-?\d+\.\d+|!3d-?\d+\.\d+!4d-?\d+\.\d+|[?&](?:q|ll|query|destination|center)=-?\d+\.\d+(?:,|%2C)-?\d+\.\d+/i.test(u);
          let lat = null, lng = null, title = '';
          if (!hasXY(cur)) {
            try {
              const pr = await fetch(cur, { redirect: 'follow', headers: { 'User-Agent': 'Mozilla/5.0 (Linux; Android 13; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120 Mobile Safari/537.36', 'Accept-Language': 'ar,en;q=0.8', 'Cookie': 'CONSENT=YES+1; SOCS=CAI' }, cf: { cacheTtl: 86400, cacheEverything: true } });
              const txt = (await pr.text()).slice(0, 600000);
              const m = txt.match(/center=(-?\d+\.\d+)(?:%2C|,)(-?\d+\.\d+)/i) || txt.match(/@(-?\d+\.\d+),(-?\d+\.\d+)/) || txt.match(/!3d(-?\d+\.\d+)!4d(-?\d+\.\d+)/) || txt.match(/\[null,null,(-?\d+\.\d+),(-?\d+\.\d+)\]/);
              if (m) { lat = parseFloat(m[1]); lng = parseFloat(m[2]); }
              const ot = txt.match(/<meta[^>]+property=["']og:title["'][^>]+content=["']([^"']*)["']/i) || txt.match(/<meta[^>]+content=["']([^"']*)["'][^>]+property=["']og:title["']/i);
              if (ot) title = clean(ot[1], 120);
              if (/^google maps$/i.test(title)) title = '';
            } catch (e) {}
          }
          return new Response(JSON.stringify({ kind: 'map', url: cur, title, lat, lng, dbg: { hops: cur === target.href ? 0 : 1, found: lat != null } }), { status: 200, headers: h });
        } catch (e) { return bad(); }
      }

      // Google Play: بطاقة تطبيق
      if (host === 'play.google.com' && /\/store\/apps\/details/.test(target.pathname) && target.searchParams.get('id')) {
        try {
          const id = target.searchParams.get('id');
          const pu = 'https://play.google.com/store/apps/details?id=' + encodeURIComponent(id) + '&hl=' + (url.searchParams.get('hl') || 'ar');
          const r = await fetch(pu, { redirect: 'follow', headers: { 'User-Agent': 'Mozilla/5.0 (Linux; Android 13; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120 Mobile Safari/537.36', 'Accept-Language': 'ar,en;q=0.8', 'Cookie': 'CONSENT=YES+1; SOCS=CAI' }, cf: { cacheTtl: 86400, cacheEverything: true } });
          const html = r.ok ? await r.text() : '';
          let ld = null;
          for (const m of html.matchAll(/<script[^>]*application\/ld\+json[^>]*>([\s\S]*?)<\/script>/gi)) { try { const j = JSON.parse(m[1]); const o = Array.isArray(j) ? j[0] : j; if (o && /Application/i.test(String(o['@type']))) { ld = o; break; } } catch (e) {} }
          const og = k => { const m = html.match(new RegExp('<meta[^>]+(?:property|name)=["\']' + k + '["\'][^>]*content=["\']([^"\']*)["\']', 'i')) || html.match(new RegExp('<meta[^>]+content=["\']([^"\']*)["\'][^>]*(?:property|name)=["\']' + k + '["\']', 'i')); return m ? m[1] : ''; };
          let name = ld && ld.name ? ent(ld.name) : ent(og('og:title')).replace(/\s[-–]\s.*$/, '');
          if (name) {
            const icon = (ld && ld.image) || og('og:image') || '';
            const dev = ld && ld.author ? ent(ld.author.name || ld.author) : '';
            const rv = ld && ld.aggregateRating ? Number(ld.aggregateRating.ratingValue) : 0;
            const out = { kind: 'app', title: name.slice(0, 100), dev: dev.slice(0, 80), icon: ent(icon), rating: rv ? Math.round(rv * 10) / 10 : 0, cat: ld && ld.applicationCategory ? String(ld.applicationCategory).replace(/_/g, ' ').toLowerCase() : '', desc: clean(og('og:description'), 160), site: 'Google Play', url: target.href };
            return new Response(JSON.stringify(out), { status: 200, headers: h });
          }
        } catch (e) {}
        return new Response(JSON.stringify({ kind: 'app', title: '', site: 'Google Play', url: target.href }), { status: 200, headers: h });
      }

      // يوتيوب وفيميو: واجهة oEmbed الرسمية
      const yt = /(^|\.)(youtube\.com|youtu\.be|youtube-nocookie\.com)$/.test(host);
      // قنوات يوتيوب: oEmbed لا يدعمها، نقرأ الصفحة (مع موافقة الكوكيز) لاستخراج الصورة والاسم
      if (yt && /^\/(@|channel\/|c\/|user\/)/.test(target.pathname)) {
        try {
          const pr = await fetch(target.href, { redirect: 'follow', headers: { 'User-Agent': 'Mozilla/5.0 (Linux; Android 13; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120 Mobile Safari/537.36', 'Accept-Language': 'en-US,en;q=0.8', 'Cookie': 'SOCS=CAI; CONSENT=YES+1' }, cf: { cacheTtl: 3600, cacheEverything: true } });
          const txt = (await pr.text()).slice(0, 900000);
          const mt = (p) => { const a = txt.match(new RegExp('<meta[^>]+(?:property|name)=["\']' + p + '["\'][^>]+content=["\']([^"\']*)["\']', 'i')) || txt.match(new RegExp('<meta[^>]+content=["\']([^"\']*)["\'][^>]+(?:property|name)=["\']' + p + '["\']', 'i')); return a ? ent(a[1]) : ''; };
          let img = mt('og:image') || mt('twitter:image');
          if (!img) { const m2 = txt.match(/"avatar":\{"thumbnails":\[\{"url":"([^"]+)"/) || txt.match(/<link[^>]+rel=["']image_src["'][^>]+href=["']([^"']+)["']/i); if (m2) img = m2[1].replace(/\\u0026/g, '&'); }
          if (img) img = img.replace(/=s\d+-/, '=s240-');
          const title = clean(mt('og:title') || ((txt.match(/<title[^>]*>([\s\S]*?)<\/title>/i) || [])[1] || ''), 160).replace(/\s*-\s*YouTube$/i, '');
          if (title || img) return new Response(JSON.stringify({ kind: 'channel', title, desc: clean(mt('og:description') || mt('description'), 200), image: img, site: 'YouTube', url: target.href }), { status: 200, headers: h });
          return new Response(JSON.stringify({ dbg: { status: pr.status, final: pr.url, len: txt.length, head: txt.slice(0, 160).replace(/\s+/g, ' ') } }), { status: 200, headers: Object.assign({}, h, { 'Cache-Control': 'no-store' }) });
        } catch (e) { return new Response(JSON.stringify({ dbg: { err: String(e).slice(0, 120) } }), { status: 200, headers: Object.assign({}, h, { 'Cache-Control': 'no-store' }) }); }
        return bad();
      }
      if (yt || /(^|\.)vimeo\.com$/.test(host)) {
        try {
          const oe = yt ? 'https://www.youtube.com/oembed?format=json&url=' : 'https://vimeo.com/api/oembed.json?url=';
          const jr = await fetch(oe + encodeURIComponent(target.href), { headers: { 'User-Agent': 'Mozilla/5.0 (compatible; BCElectricPreview)' } });
          if (jr.ok) {
            const j = await jr.json();
            let img = j.thumbnail_url || '';
            const vid = yt && (target.hostname === 'youtu.be' ? target.pathname.slice(1) : (target.searchParams.get('v') || (target.pathname.match(/\/(?:shorts|embed|live)\/([\w-]{6,})/) || [])[1]));
            if (yt && vid) img = 'https://i.ytimg.com/vi/' + vid + '/hqdefault.jpg';
            return new Response(JSON.stringify({ kind: 'video', title: clean(j.title, 160), desc: j.author_name ? clean(j.author_name, 120) : '', image: img, site: yt ? 'YouTube' : 'Vimeo', url: target.href }), { status: 200, headers: h });
          }
        } catch (e) {}
      }
      try {
        const r = await fetch(target.href, { redirect: 'follow', headers: { 'User-Agent': 'Mozilla/5.0 (compatible; Twitterbot/1.0; BCElectricPreview)', 'Accept': 'text/html,application/xhtml+xml', 'Accept-Language': 'ar,en;q=0.8,fr;q=0.6', 'Cookie': 'CONSENT=YES+1; SOCS=CAI' }, cf: { cacheTtl: 86400, cacheEverything: true } });
        const ct = r.headers.get('content-type') || '';
        if (!r.ok || !/text\/html|xhtml/i.test(ct)) return bad();
        const reader = r.body.getReader(); const chunks = []; let n = 0, head = '';
        while (n < 300000) { const { value, done } = await reader.read(); if (done) break; chunks.push(value); n += value.length; head += new TextDecoder('latin1').decode(value); if (/<\/head>/i.test(head)) break; }
        try { reader.cancel(); } catch (e) {}
        const buf = new Uint8Array(n); let o = 0; for (const c of chunks) { buf.set(c, o); o += c.length; }
        let cs = ((ct.match(/charset=([\w-]+)/i) || [])[1]) || ((head.slice(0, 4096).match(/<meta[^>]+charset=["']?([\w-]+)/i) || [])[1]) || 'utf-8';
        let html; try { html = new TextDecoder(cs, { fatal: false }).decode(buf); } catch (e) { html = new TextDecoder('utf-8').decode(buf); }
        const meta = {};
        for (const m of html.matchAll(/<meta\b[^>]*>/gi)) {
          const tag = m[0];
          const k = (tag.match(/(?:property|name)\s*=\s*["']([^"']+)["']/i) || [])[1];
          const v = (tag.match(/content\s*=\s*"([^"]*)"/i) || tag.match(/content\s*=\s*'([^']*)'/i) || [])[1];
          if (k && v != null && !(k.toLowerCase() in meta)) meta[k.toLowerCase()] = v;
        }
        const tt = (html.match(/<title[^>]*>([\s\S]*?)<\/title>/i) || [])[1];
        let img = meta['og:image'] || meta['og:image:url'] || meta['twitter:image'] || meta['twitter:image:src'] || '';
        if (img) { try { img = new URL(ent(img), r.url).href; } catch (e) { img = ''; } }
        // تطبيقات الويب (PWA) بلا og:image: نستخرج أيقونة التطبيق من apple-touch-icon / manifest / link rel=icon
        let icon = '', mfName = '', mfDesc = '';
        if (!img) {
          try {
            const attr = (tag, n) => { const m = tag.match(new RegExp('[\\s"\']' + n + '\\s*=\\s*(?:"([^"]*)"|\'([^\']*)\')', 'i')); return m ? ent(m[1] != null ? m[1] : m[2]) : ''; };
            const szOf = s => { const p = String(s || '').split(/\s+/).map(x => parseInt(x.split('x')[0], 10) || 0); return p.length ? Math.max(...p) : 0; };
            const cand = []; let manifest = '';
            for (const lm of html.matchAll(/<link\b[^>]*>/gi)) {
              const l = lm[0], rel = attr(l, 'rel').toLowerCase(), href = attr(l, 'href'); if (!href) continue;
              if (/apple-touch-icon/.test(rel)) cand.push({ href, sz: szOf(attr(l, 'sizes')) || 180 });
              else if (/(^|\s)icon(\s|$)/.test(rel)) cand.push({ href, sz: szOf(attr(l, 'sizes')) });
              else if (rel === 'manifest') manifest = href;
            }
            if (manifest) {
              try {
                const mu = new URL(manifest, r.url).href;
                const mr = await fetch(mu, { headers: { 'User-Agent': 'Mozilla/5.0 (compatible; BCElectricPreview)', 'Accept': 'application/json' }, cf: { cacheTtl: 3600, cacheEverything: true } });
                if (mr.ok) {
                  const mj = JSON.parse((await mr.text()).slice(0, 200000));
                  mfName = clean(mj.name || mj.short_name, 100); mfDesc = clean(mj.description, 240);
                  for (const ic of (mj.icons || [])) if (ic && ic.src && !/maskable/i.test(ic.purpose || '')) cand.push({ href: new URL(ic.src, mu).href, sz: szOf(ic.sizes) });
                }
              } catch (e) {}
            }
            const ok = cand.filter(c => c.sz <= 512).sort((a, b) => b.sz - a.sz)[0] || cand.sort((a, b) => b.sz - a.sz)[0];
            if (ok) icon = new URL(ok.href, r.url).href;
          } catch (e) {}
        }
        const out = {
          icon,
          title: clean(meta['og:title'] || meta['twitter:title'] || tt || mfName, 160),
          desc: clean(meta['og:description'] || meta['twitter:description'] || meta['description'] || mfDesc, 240),
          image: img,
          site: ent(meta['og:site_name'] || target.hostname.replace(/^www\./, '')).slice(0, 60),
          url: r.url,
        };
        return new Response(JSON.stringify(out), { status: 200, headers: h });
      } catch (e) { return bad(); }
    }

    if (request.method === 'POST' && url.pathname === '/admin-change-pin') {
      try { return await handleAdminChangePin(request, env, origin); }
      catch (e) { console.error('[admin-change-pin]', e); return json({ ok: false, error: 'server error' }, 500, origin); }
    }
    if (request.method === 'POST' && url.pathname === '/admin-login') {
      try { return await handleAdminLogin(request, env, origin); }
      catch (e) { console.error('[admin-login]', e); return json({ ok: false, error: 'server error' }, 500, origin); }
    }

    if (request.method === 'POST' && url.pathname === '/login') {
      try { return await handleLogin(request, env, origin); }
      catch (e) { console.error('[login]', e); return json({ ok: false, error: 'server error' }, 500, origin); }
    }
    if (request.method === 'POST' && url.pathname === '/auth-token') {
      try { return await handleAuthToken(request, env, origin); }
      catch (e) { console.error('[auth-token]', e); return json({ ok: false, error: 'server error' }, 500, origin); }
    }

    if (url.pathname === '/send-test') {
      const result = await checkAndSendNotifications(env);
      return new Response('Test done: ' + result, { status: 200 });
    }

    if (request.method === 'POST' && (url.pathname === '/call' || url.pathname === '/call-end')) {
      let body = {};
      try { body = await request.json(); } catch (e) {}
      const callId = String(body.callId || '');
      if (!CALL_ID_RE.test(callId)) return json({ ok: false, error: 'bad callId' }, 400, origin);
      try {
        const out = url.pathname === '/call' ? await handleCall(env, callId) : await handleCallEnd(env, callId);
        return json(out, out.ok ? 200 : 409, origin);
      } catch (e) {
        console.error('[call error]', e);
        return json({ ok: false, error: String(e.message || e) }, 500, origin);
      }
    }

    if (request.method === 'POST' && url.pathname === '/cloudinary/delete') {
      let body = {};
      try { body = JSON.parse(await request.text()); } catch (e) {}
      try {
        const out = await handleCloudinaryDelete(env, body && body.urls);
        return json(out, out.ok ? 200 : (out.status || 400), origin);
      } catch (e) {
        console.error('[cloudinary delete]', e);
        return json({ ok: false, error: String(e.message || e) }, 500, origin);
      }
    }

    return new Response('BC Electric Worker v4.1', { status: 200, headers: corsHeaders(origin) });
  },

  async scheduled(event, env, ctx) {
    ctx.waitUntil(checkAndSendNotifications(env));
    ctx.waitUntil(cleanupStaleTokens(env).catch(e => console.log('cleanup error', e && e.message)));
    ctx.waitUntil(autoRecordAttendance(env).catch(e => console.log('auto attendance error', e && e.message)));
    ctx.waitUntil(remindUnreadMessages(env).then(r => { if (r !== 'not yet') console.log('reminder:', r); }).catch(e => console.log('reminder error', e && e.message)));
  }
};

// ═══════════════════════════════════════════════════════════
// دخول المدير: الرمز محفوظ كسرّ في Cloudflare ولا يظهر في التطبيق أبداً
// ═══════════════════════════════════════════════════════════
const _enc = new TextEncoder();
async function _sha(s) { return new Uint8Array(await crypto.subtle.digest('SHA-256', _enc.encode(s))); }
function _ctEq(a, b) { if (a.length !== b.length) return false; let d = 0; for (let i = 0; i < a.length; i++) d |= a[i] ^ b[i]; return d === 0; }
function _b64u(buf) { let s = ''; new Uint8Array(buf).forEach(x => { s += String.fromCharCode(x); }); return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''); }
async function _hmacKey(env) {
  return crypto.subtle.importKey('raw', _enc.encode('bc-admin|' + env.DIRECTOR_PIN + '|' + String(env.FIREBASE_PRIVATE_KEY || '').slice(-80)), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
}
async function signAdminToken(env, role, ttlMs) {
  const exp = Date.now() + ttlMs;
  const p = _b64u(_enc.encode(JSON.stringify({ r: role, exp })));
  return { token: p + '.' + _b64u(await crypto.subtle.sign('HMAC', await _hmacKey(env), _enc.encode(p))), exp };
}
// للاستعمال لاحقًا في المسارات المحمية (تغيير الرمز يُبطل كل الرموز السابقة تلقائيًا)
async function verifyAdminToken(env, tok) {
  try {
    if (!env.DIRECTOR_PIN || !tok) return null;
    const [p, sig] = String(tok).split('.'); if (!p || !sig) return null;
    const good = _b64u(await crypto.subtle.sign('HMAC', await _hmacKey(env), _enc.encode(p)));
    if (!_ctEq(_enc.encode(good), _enc.encode(sig))) return null;
    const o = JSON.parse(atob(p.replace(/-/g, '+').replace(/_/g, '/')));
    return o && o.exp > Date.now() ? o : null;
  } catch (e) { return null; }
}
// رمز المدير: المخزَّن في secrets/director (بعد تغييره من التطبيق) له الأولوية، وإلا السر DIRECTOR_PIN
async function directorPinOk(env, pin) {
  let rec = null; try { rec = await fbGet(env, 'secrets/director'); } catch (e) {}
  if (rec && rec.salt && rec.h) return _ctEq(await _sha('cmp|' + _b64u(await _sha('dpin|' + rec.salt + '|' + pin))), await _sha('cmp|' + String(rec.h)));
  if (!env.DIRECTOR_PIN) return false;
  return _ctEq(await _sha('pin|' + pin), await _sha('pin|' + env.DIRECTOR_PIN));
}
async function directorConfigured(env) {
  if (env.DIRECTOR_PIN) return true;
  try { const rec = await fbGet(env, 'secrets/director'); return !!(rec && rec.h); } catch (e) { return false; }
}
async function handleAdminChangePin(request, env, origin) {
  if (!(await directorConfigured(env))) return json({ ok: false, error: 'not configured' }, 501, origin);
  const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
  const key = new Request('https://rl.bc-internal/' + _b64u(await _sha('adm|' + ip)));
  const cache = caches.default, hit = await cache.match(key);
  let st = { n: 0, until: 0 }; if (hit) { try { st = await hit.json(); } catch (e) {} }
  const now = Date.now();
  if (st.until > now) return json({ ok: false, error: 'locked', retry: Math.ceil((st.until - now) / 1000) }, 429, origin);
  let body = {}; try { body = JSON.parse(await request.text()); } catch (e) {}
  const oldPin = String(body.old == null ? '' : body.old).slice(0, 64), np = String(body.new == null ? '' : body.new);
  if (!/^[0-9]{6}$/.test(np)) return json({ ok: false, error: 'bad format' }, 400, origin);
  if (!(await directorPinOk(env, oldPin))) {
    st.n = (st.n || 0) + 1; st.until = 0;
    if (st.n % 5 === 0) st.until = now + Math.min(30, 5 * Math.pow(2, Math.floor(st.n / 5) - 1)) * 60000;
    await cache.put(key, new Response(JSON.stringify(st), { headers: { 'Cache-Control': 'max-age=3600' } }));
    await new Promise(r => setTimeout(r, 500));
    return json({ ok: false, error: 'wrong' }, 401, origin);
  }
  await cache.delete(key);
  const salt = _b64u(crypto.getRandomValues(new Uint8Array(16)).buffer);
  const h = _b64u(await _sha('dpin|' + salt + '|' + np));
  const r = await fbPut(env, 'secrets/director', { salt, h, t: Date.now() });
  if (!r || r.ok === false) return json({ ok: false, error: 'store failed' }, 500, origin);
  return json({ ok: true }, 200, origin);
}
async function handleAdminLogin(request, env, origin) {
  if (!(await directorConfigured(env))) return json({ ok: false, error: 'not configured' }, 501, origin);
  const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
  const key = new Request('https://rl.bc-internal/' + _b64u(await _sha('adm|' + ip)));
  const cache = caches.default, hit = await cache.match(key);
  let st = { n: 0, until: 0 }; if (hit) { try { st = await hit.json(); } catch (e) {} }
  const now = Date.now();
  if (st.until > now) return json({ ok: false, error: 'locked', retry: Math.ceil((st.until - now) / 1000) }, 429, origin);
  let body = {}; try { body = JSON.parse(await request.text()); } catch (e) {}
  const pin = String(body.pin == null ? '' : body.pin).slice(0, 64);
  const ok = await directorPinOk(env, pin);
  if (ok) {
    await cache.delete(key);
    const t = await signAdminToken(env, 'director', 30 * 24 * 3600 * 1000);
    let ft = ''; try { ft = await mintFirebaseToken(env, 'director', { role: 'director' }); } catch (e) { console.error('[ft]', e); }
    const st = await signSession(env, { u: 'director', c: { role: 'director' } }, 30 * 24 * 3600 * 1000);
    return json({ ok: true, token: t.token, exp: t.exp, ft, st }, 200, origin);
  }
  st.n = (st.n || 0) + 1; st.until = 0;
  if (st.n % 5 === 0) st.until = now + Math.min(30, 5 * Math.pow(2, Math.floor(st.n / 5) - 1)) * 60000;
  await cache.put(key, new Response(JSON.stringify(st), { headers: { 'Cache-Control': 'max-age=3600' } }));
  await new Promise(r => setTimeout(r, 500));
  return json({ ok: false, error: 'wrong', left: st.until ? 0 : 5 - (st.n % 5) }, 401, origin);
}

// ─── تحديد المحاولات (Cache API: لا يستطيع العملاء كتابته) ───
function _rlReq(key) { return new Request('https://rl.bc-internal/' + key); }
async function rlKey(...parts) { return _b64u(await _sha(parts.join('|'))); }
async function rlRead(key) { const h = await caches.default.match(_rlReq(key)); if (!h) return { n: 0, until: 0 }; try { return await h.json(); } catch (e) { return { n: 0, until: 0 }; } }
async function rlFail(key, every, baseMin) {
  const st = await rlRead(key); st.n = (st.n || 0) + 1; st.until = 0;
  if (st.n % every === 0) st.until = Date.now() + Math.min(30, baseMin * Math.pow(2, Math.floor(st.n / every) - 1)) * 60000;
  await caches.default.put(_rlReq(key), new Response(JSON.stringify(st), { headers: { 'Cache-Control': 'max-age=3600' } }));
  return st;
}
// ─── رمز دخول Firebase المخصص (JWT موقّع بمفتاح حساب الخدمة) ───
async function mintFirebaseToken(env, uid, claims) {
  const privateKey = String(env.FIREBASE_PRIVATE_KEY || '').replace(/\\n/g, '\n');
  const now = Math.floor(Date.now() / 1000);
  const header = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const payload = b64url(JSON.stringify({
    iss: CLIENT_EMAIL, sub: CLIENT_EMAIL,
    aud: 'https://identitytoolkit.googleapis.com/google.identity.identitytoolkit.v1.IdentityToolkit',
    iat: now, exp: now + 3600, uid, claims: claims || {}
  }));
  const data = `${header}.${payload}`;
  const key = await crypto.subtle.importKey('pkcs8', pemToArrayBuffer(privateKey), { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key, _enc.encode(data));
  return `${data}.${arrayToBase64url(sig)}`;
}
async function signSession(env, obj, ttlMs) {
  const p = _b64u(_enc.encode(JSON.stringify(Object.assign({}, obj, { exp: Date.now() + ttlMs }))));
  return p + '.' + _b64u(await crypto.subtle.sign('HMAC', await _hmacKey(env), _enc.encode(p)));
}
async function readSession(env, tok) { return verifyAdminToken(env, tok); }
const _supNorm = p => String(p || '').replace(/\D/g, '').slice(-9);

// POST /login  {mode:'supervisor'|'employee', phone, pin} → رمز Firebase + رمز جلسة
async function handleLogin(request, env, origin) {
  if (!env.DIRECTOR_PIN) return json({ ok: false, error: 'not configured' }, 501, origin);
  let body = {}; try { body = JSON.parse(await request.text()); } catch (e) {}
  const mode = String(body.mode || ''); if (mode !== 'supervisor' && mode !== 'employee') return json({ ok: false, error: 'bad mode' }, 400, origin);
  const phone = String(body.phone || '').trim().slice(0, 32), pin = String(body.pin == null ? '' : body.pin).slice(0, 64);
  const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
  const kPhone = await rlKey('login', mode, ip, _supNorm(phone)), kIp = await rlKey('login-ip', ip);
  const now = Date.now();
  for (const k of [kPhone, kIp]) { const st = await rlRead(k); if (st.until > now) return json({ ok: false, error: 'locked', retry: Math.ceil((st.until - now) / 1000) }, 429, origin); }
  let uid = '', claims = null, extra = {};
  if (phone && pin) {
    if (mode === 'supervisor') {
      const all = await fbGet(env, 'supervisors') || {};
      const secs = await fbGet(env, 'secrets/sup') || {};
      const me = Object.values(all).find(u => u && _supNorm(u.phone) === _supNorm(phone) && String(secs[u.id] != null ? secs[u.id] : (u.pin == null ? '' : u.pin)) === pin);
      if (me) { uid = 's_' + me.id; claims = { role: 'supervisor' }; extra = { id: me.id, name: me.name || '' }; }
    } else {
      const q = await fbGet(env, 'employees', 'orderBy=' + encodeURIComponent('"phone"') + '&equalTo=' + encodeURIComponent(JSON.stringify(phone)));
      let emp = null;
      for (const e of Object.values(q || {})) {
        if (!e || e.phone !== phone) continue;
        const sec = await fbGet(env, 'secrets/emp/' + encodeURIComponent(e.id));
        if (String(sec != null ? sec : (e.empCode == null ? '' : e.empCode)) === pin) { emp = e; break; }
      }
      if (emp) { uid = 'e_' + emp.id; claims = { role: 'employee', empId: String(emp.id) }; extra = { id: emp.id, hidden: !!emp.hidden }; }
    }
  }
  if (!uid) {
    await rlFail(kPhone, 5, 5); await rlFail(kIp, 30, 15);
    await new Promise(r => setTimeout(r, 500));
    return json({ ok: false, error: 'wrong' }, 401, origin);
  }
  const ft = await mintFirebaseToken(env, uid, claims);
  const st = await signSession(env, { u: uid, c: claims }, 30 * 24 * 3600 * 1000);
  return json(Object.assign({ ok: true, ft, st, role: claims.role, uid }, extra), 200, origin);
}
// POST /auth-token {st} → رمز Firebase جديد بدون إعادة إدخال الرمز السري
async function handleAuthToken(request, env, origin) {
  let body = {}; try { body = JSON.parse(await request.text()); } catch (e) {}
  const s = await readSession(env, body.st);
  if (!s || !s.u) return json({ ok: false, error: 'invalid session' }, 401, origin);
  if (s.c && s.c.role === 'employee') {
    const ex = await fbGet(env, 'employees/' + encodeURIComponent(String(s.c.empId)) + '/id');
    if (ex == null) return json({ ok: false, error: 'gone' }, 401, origin);
  }
  return json({ ok: true, ft: await mintFirebaseToken(env, s.u, s.c || {}) }, 200, origin);
}

function corsHeaders(origin) {
  return {
    'Access-Control-Allow-Origin': origin,
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Access-Control-Max-Age': '86400'
  };
}
function json(obj, status, origin) {
  return new Response(JSON.stringify(obj), { status, headers: { 'Content-Type': 'application/json', ...corsHeaders(origin) } });
}

// ═══════════════════════════════════════════════════════════
// Firebase Realtime Database (REST)
// ═══════════════════════════════════════════════════════════
function fbBase(env) { return String(env.FIREBASE_URL || '').replace(/\/+$/, ''); }
async function dbHeaders(env, extra) {
  const t = await getGoogleToken(env, DB_SCOPE);
  return Object.assign({}, extra || {}, t ? { Authorization: 'Bearer ' + t } : {});
}
async function fbGet(env, path, query) {
  const res = await fetch(`${fbBase(env)}/${path}.json${query ? '?' + query : ''}`, { headers: await dbHeaders(env) });
  return res.ok ? res.json() : null;
}
async function fbPatch(env, path, data) {
  return fetch(`${fbBase(env)}/${path}.json`, {
    method: 'PATCH', headers: await dbHeaders(env, { 'Content-Type': 'application/json' }), body: JSON.stringify(data)
  });
}
async function fbPut(env, path, data) {
  return fetch(`${fbBase(env)}/${path}.json`, {
    method: 'PUT', headers: await dbHeaders(env, { 'Content-Type': 'application/json' }), body: JSON.stringify(data)
  });
}
async function fbDelete(env, path) {
  return fetch(`${fbBase(env)}/${path}.json`, { method: 'DELETE', headers: await dbHeaders(env) });
}

// ═══════════════════════════════════════════════════════════
// المشتركون: fcm_tokens (الصفحة الحالية) + pushSubscriptions (قديم)
// ═══════════════════════════════════════════════════════════
async function loadSubscribers(env) {
  const [tokens, legacy] = await Promise.all([fbGet(env, 'fcm_tokens'), fbGet(env, 'pushSubscriptions')]);
  const list = [];
  const seen = new Set();

  for (const [uid, v] of Object.entries(tokens || {})) {
    if (!v || !v.token || seen.has(v.token)) continue;
    seen.add(v.token);
    const isAdmin = v.role === 'admin' || uid === 'admin' || uid.startsWith('admin_');
    list.push({
      token: v.token,
      isAdmin,
      employeeId: isAdmin ? null : (v.empId != null ? v.empId : uid),
      lang: v.lang || 'ar',
      path: `fcm_tokens/${uid}`
    });
  }
  for (const [key, s] of Object.entries(legacy || {})) {
    if (!s || !s.endpoint) continue;
    const token = extractFCMToken(s.endpoint);
    if (!token || seen.has(token)) continue;
    seen.add(token);
    list.push({ token, isAdmin: !!s.isAdmin, employeeId: s.employeeId, lang: s.lang || 'ar', path: `pushSubscriptions/${key}`, legacy: true });
  }
  return list;
}

function extractFCMToken(endpoint) {
  const parts = String(endpoint).split('/');
  return parts[parts.length - 1] || null;
}

// ═══════════════════════════════════════════════════════════
// الكرون: إشعارات Firebase الجديدة
// ═══════════════════════════════════════════════════════════
async function checkAndSendNotifications(env) {
  try {
    const lastSentKey = await fbGet(env, 'workerState/lastSentKey');

    // نقرأ الجديد فقط (لا نحمّل كل عقدة notifications كل دقيقة)
    const q = lastSentKey
      ? `orderBy=${encodeURIComponent('"$key"')}&startAt=${encodeURIComponent(JSON.stringify(lastSentKey))}`
      : `orderBy=${encodeURIComponent('"$key"')}&limitToLast=5`;
    const notifications = await fbGet(env, 'notifications', q);
    if (!notifications) return 'no notifications in firebase';

    const newNotifs = Object.entries(notifications)
      .sort((a, b) => (a[0] > b[0] ? 1 : -1))
      .filter(([key]) => !lastSentKey || key > lastSentKey);
    if (newNotifs.length === 0) return 'no new notifs';

    const subscribers = await loadSubscribers(env);
    if (!subscribers.length) {
      // لا نتقدّم بالمؤشر حتى لا نفقد إشعارات قبل أن يسجّل أحد توكنه
      return 'no subscriptions saved - open app first';
    }

    const accessToken = await getFCMToken(env);
    if (!accessToken) return 'token failed';

    let sent = 0, skipped = 0;
    // نحفظ المؤشر قبل الإرسال: لا يمكن أن يُعاد إرسال إشعار حتى لو استُنفدت طلبات Cloudflare أثناء الإرسال
    const newLastSent = newNotifs[newNotifs.length - 1][0];
    try {
      const pr = await fbPut(env, 'workerState/lastSentKey', newLastSent);
      if (!pr.ok) return 'pointer save failed ' + pr.status;
    } catch (e) { return 'pointer save error: ' + e.message; }

    // نسجّل الموظفين الذين وصلتهم/أرسلوا رسائل: التذكير يفحص هؤلاء فقط (workerState/pending)
    const pend = {};
    for (const [, n] of newNotifs) if (n && n.type === 'new_message' && n.employeeId != null) pend[String(n.employeeId)] = Date.now();
    if (Object.keys(pend).length) { try { await fbPatch(env, 'workerState/pending', pend); } catch (e) {} }

    // رسالة محادثة قُرئت قبل وصول دورة الـ Worker (التأخر حتى دقيقة): لا نرسل إشعارًا متأخرًا لها
    const readCache = new Map();
    async function alreadyRead(n) {
      if (!n || n.type !== 'new_message' || n.employeeId == null || !n.timestamp) return false;
      const ck = n.employeeId + ':' + n.timestamp;
      if (readCache.has(ck)) return readCache.get(ck);
      let res = false;
      try {
        // معرّف الرسالة يبدأ بـ msg-{timestamp}: نستعلم بالمفتاح (لا يحتاج فهرسًا)
        const pre = 'msg-' + n.timestamp;
        const q = `orderBy=${encodeURIComponent('"$key"')}&startAt=${encodeURIComponent(JSON.stringify(pre))}&endAt=${encodeURIComponent(JSON.stringify(pre + '\uf8ff'))}`;
        const msgs = await fbGet(env, `employees/${n.employeeId}/messages`, q);
        if (msgs && typeof msgs === 'object') {
          const arr = Object.values(msgs).filter(m => m && typeof m === 'object');
          if (arr.length && arr.every(m => m.read === true || m.delivered === true)) res = true;
        }
      } catch (e) {}
      readCache.set(ck, res);
      return res;
    }

    for (const [notifKey, notif] of newNotifs) {
      if (!notif || notif.type === 'incoming_call') continue;                 // المكالمات لها مسار /call
      if (notif.timestamp && Date.now() - notif.timestamp > NOTIF_MAX_AGE_MS) { skipped++; continue; }
      if (await alreadyRead(notif)) { skipped++; console.log('skip (read/delivered)', notifKey); continue; }

      for (const sub of subscribers) {
        const shouldSend =
          (notif.forAdmin && sub.isAdmin) ||
          (notif.forEmployee && !sub.isAdmin && String(sub.employeeId) === String(notif.employeeId)) ||
          // رسائل المجموعات: أعضاء المجموعة غير المرسِل
          (notif.type === 'group_message' && !sub.isAdmin && Object.values(notif.forEmployees || {}).map(String).includes(String(sub.employeeId)));
        if (!shouldSend) continue;

        let { title, body, hash } = getLocalizedNotif(notif, sub.lang);
        let icon = '';
        // للإدارة: اسم الموظف في العنوان وصورته كأيقونة (رسائل وطلبات الموظفين)
        if (sub.isAdmin && notif.employeeId && ((notif.type === 'new_message' && notif.sender === 'employee') || notif.type === 'new_request')) {
          const nm = notif.employeeName || await empName(env, notif.employeeId);
          const rl = nm ? await empRole(env, notif.employeeId) : '';
          if (nm) title = `${title.split(' ')[0]} ${nm}${rl ? ' · ' + rl : ''}`;
          icon = `${WORKER_ORIGIN}/avatar/${encodeURIComponent(notif.employeeId)}?v=${Math.floor(Date.now() / 3600000)}`;
        }
        try {
          // رسائل المحادثة: بيانات تتيح الرد المباشر من الإشعار (sw.js يكتبه في المحادثة)
          const extra = notif.type === 'new_message' && notif.employeeId != null
            ? { kind: 'msg', empId: String(notif.employeeId), as: sub.isAdmin ? 'admin' : 'employee' }
            : (notif.type === 'group_message' && notif.groupId ? { kind: 'gmsg', gid: String(notif.groupId), as: sub.isAdmin ? 'admin' : 'employee', members: groupAvatarIds(notif) } : null);
          if (extra) extra.txt = String(notif.fileKind === 'image' ? (sub.lang === 'ar' ? 'صورة' : (sub.lang === 'fr' ? 'Photo' : 'Photo')) : (notif.message || '')).slice(0, 200);
          await sendFCM(accessToken, sub.token, title, body, notifKey, hash, icon, extra);
          sent++;
        } catch (e) {
          await handleSendError(env, sub, e);
        }
      }
    }

    return `sent ${sent}, new ${newNotifs.length}, old-skipped ${skipped}, subscribers ${subscribers.length}`;
  } catch (err) {
    console.error('[Worker Error]', err);
    return 'error: ' + err.message;
  }
}

// معرّفات حتى أربعة أعضاء لدمج صورهم في أيقونة المجموعة
function groupAvatarIds(notif) {
  const ids = [];
  const sid = String(notif.senderId == null ? '' : notif.senderId);
  if (/^\d+$/.test(sid)) ids.push(sid);
  Object.values(notif.forEmployees || {}).forEach(v => { const x = String(v); if (/^\d+$/.test(x) && !ids.includes(x)) ids.push(x); });
  return ids.slice(0, 4).join(',');
}

async function handleSendError(env, sub, e) {
  // توكن منتهٍ أو غير مسجَّل → احذفه
  if ((e.status === 404 || e.status === 410) && sub.path) {
    await fbDelete(env, sub.path);
  } else {
    console.error('[FCM send failed]', sub.path, e.status, e.detail || e.message);
  }
}

// ═══════════════════════════════════════════════════════════
// حذف ملفات Cloudinary (Admin API) — لا يُقبل إلا روابط حسابك أنت
// ═══════════════════════════════════════════════════════════
// https://res.cloudinary.com/<cloud>/<image|video|raw>/upload/[transformations/][v123/]<public_id>[.ext]
function parseCloudinaryUrl(u, cloud) {
  let x; try { x = new URL(u); } catch (e) { return null; }
  if (x.protocol !== 'https:' || x.hostname !== 'res.cloudinary.com') return null;
  const m = x.pathname.match(/^\/([^/]+)\/(image|video|raw)\/upload\/(.+)$/);
  if (!m || m[1] !== cloud) return null;
  const vm = m[3].match(/^(?:.*?\/)?v\d+\/(.+)$/);   // يتجاوز التحويلات والإصدار إن وُجدا
  let id = decodeURIComponent(vm ? vm[1] : m[3]);
  if (m[2] !== 'raw') id = id.replace(/\.[A-Za-z0-9]{2,5}$/, '');   // image/video: المعرّف بلا امتداد
  return id ? { type: m[2], id } : null;
}
async function handleCloudinaryDelete(env, urls) {
  if (!env.CLOUDINARY_API_KEY || !env.CLOUDINARY_API_SECRET) return { ok: false, status: 501, error: 'CLOUDINARY_API_KEY / CLOUDINARY_API_SECRET not set in worker' };
  if (!Array.isArray(urls) || !urls.length) return { ok: false, error: 'no urls' };
  const cfg = await fbGet(env, 'settings/cloudinary');
  const cloud = cfg && cfg.cloud ? String(cfg.cloud) : '';
  if (!cloud) return { ok: false, status: 409, error: 'cloudinary not configured in app' };
  const groups = { image: [], video: [], raw: [] }; let rejected = 0;
  urls.slice(0, 100).forEach(u => { const p = parseCloudinaryUrl(String(u), cloud); if (p) groups[p.type].push(p.id); else rejected++; });
  const auth = 'Basic ' + btoa(env.CLOUDINARY_API_KEY + ':' + env.CLOUDINARY_API_SECRET);
  let deleted = 0, notFound = 0; const errors = [];
  for (const type of Object.keys(groups)) {
    const ids = groups[type]; if (!ids.length) continue;
    const form = new URLSearchParams(); ids.forEach(i => form.append('public_ids[]', i)); form.set('invalidate', 'true');
    const r = await fetch(`https://api.cloudinary.com/v1_1/${encodeURIComponent(cloud)}/resources/${type}/upload`, { method: 'DELETE', headers: { Authorization: auth, 'Content-Type': 'application/x-www-form-urlencoded' }, body: form.toString() });
    let j = {}; try { j = await r.json(); } catch (e) {}
    if (!r.ok) { errors.push((j.error && j.error.message) || ('HTTP ' + r.status)); continue; }
    Object.values(j.deleted || {}).forEach(v => { if (v === 'deleted') deleted++; else notFound++; });
  }
  if (errors.length && !deleted && !notFound) return { ok: false, status: 502, error: errors.join('; ') };
  return { ok: true, deleted, notFound, rejected, errors };
}

// ═══════════════════════════════════════════════════════════
// مكالمة واردة (فورية)
// ═══════════════════════════════════════════════════════════
async function handleCall(env, callId) {
  const call = await fbGet(env, `calls/${callId}`);
  if (!call) return { ok: false, error: 'call not found' };
  if (call.status !== 'ringing') return { ok: false, error: 'call is not ringing' };
  if (Date.now() - (call.timestamp || 0) > CALL_FRESH_MS) return { ok: false, error: 'call too old' };
  if (call.pushed) return { ok: true, already: true };

  // علّم المكالمة قبل الإرسال حتى لا تتكرر (الجهة المستقبلة تُحدَّد من قاعدة البيانات لا من الطلب)
  await fbPatch(env, `calls/${callId}`, { pushed: true });

  const targets = await targetsFor(env, call.receiverId);
  if (!targets.length) return { ok: true, sent: 0, note: 'receiver has no push token' };

  const accessToken = await getFCMToken(env);
  if (!accessToken) return { ok: false, error: 'token failed' };

  let sent = 0;
  for (const sub of targets) {
    const L = CALL_TEXT[sub.lang] || CALL_TEXT.ar;
    const callerName = call.callerRole === 'admin' ? L.admin : String(call.callerName || L.unknown);
    try {
      await sendCallData(accessToken, sub.token, {
        kind: 'call',
        callId,
        callType: call.type === 'video' ? 'video' : 'audio',
        callerName,
        title: `${callerName}`,
        body: call.type === 'video' ? L.video : L.audio,
        answerLabel: L.answer,
        rejectLabel: L.reject,
        ts: String(call.timestamp || Date.now()),
        tag: `call-${callId}`,
        url: APP_URL
      }, { ttl: 60 });
      sent++;
    } catch (e) { await handleSendError(env, sub, e); }
  }
  return { ok: true, sent };
}

// المتصل أغلق قبل الرد → حوّل إشعار الرنين إلى «مكالمة فائتة»
async function handleCallEnd(env, callId) {
  const call = await fbGet(env, `calls/${callId}`);
  if (!call) return { ok: false, error: 'call not found' };
  if (call.answer) return { ok: true, note: 'call was answered' };
  if (call.status !== 'ended') return { ok: false, error: 'call not ended' };
  if (!call.pushed) return { ok: true, note: 'no ring push was sent' };
  if (call.missedPushed) return { ok: true, already: true };
  if (Date.now() - (call.timestamp || 0) > MISSED_FRESH_MS) return { ok: false, error: 'call too old' };

  await fbPatch(env, `calls/${callId}`, { missedPushed: true });

  const targets = await targetsFor(env, call.receiverId);
  if (!targets.length) return { ok: true, sent: 0 };
  const accessToken = await getFCMToken(env);
  if (!accessToken) return { ok: false, error: 'token failed' };

  let sent = 0;
  for (const sub of targets) {
    const L = CALL_TEXT[sub.lang] || CALL_TEXT.ar;
    const callerName = call.callerRole === 'admin' ? L.admin : String(call.callerName || L.unknown);
    try {
      await sendCallData(accessToken, sub.token, {
        kind: 'call_missed',
        callId,
        callerName,
        title: `${L.missed}`,
        body: callerName,
        ts: String(Date.now()),
        tag: `call-${callId}`,       // نفس الوسم → يستبدل إشعار الرنين
        url: APP_URL
      }, { ttl: 300 });
      sent++;
    } catch (e) { await handleSendError(env, sub, e); }
  }
  return { ok: true, sent };
}

async function targetsFor(env, receiverId) {
  const subs = await loadSubscribers(env);
  return String(receiverId) === 'admin'
    ? subs.filter(s => s.isAdmin)
    : subs.filter(s => !s.isAdmin && String(s.employeeId) === String(receiverId));
}

const CALL_TEXT = {
  ar: { admin: 'الإدارة', audio: 'مكالمة صوتية واردة', video: 'مكالمة فيديو واردة', answer: 'رد', reject: 'رفض', missed: 'مكالمة فائتة', unknown: 'مكالمة واردة' },
  en: { admin: 'Management', audio: 'Incoming voice call', video: 'Incoming video call', answer: 'Answer', reject: 'Decline', missed: 'Missed call', unknown: 'Incoming call' },
  fr: { admin: 'La direction', audio: 'Appel vocal entrant', video: 'Appel vidéo entrant', answer: 'Répondre', reject: 'Refuser', missed: 'Appel manqué', unknown: 'Appel entrant' }
};

// ═══════════════════════════════════════════════════════════
// إرسال FCM v1
// ═══════════════════════════════════════════════════════════
async function postFCM(accessToken, message) {
  const res = await fetch(FCM_URL, {
    method: 'POST',
    headers: { 'Authorization': `Bearer ${accessToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ message })
  });
  if (!res.ok) {
    const err = new Error(`FCM failed: ${res.status}`);
    err.status = res.status;
    err.detail = await res.text();
    throw err;
  }
  return res.json();
}

// إشعار عادي: رسالة data فقط — sw.js هو الوحيد الذي يعرضه (وسم موحّد = مفتاح الإشعار)
// حتى لا يعرضه المتصفح تلقائياً مرة ثانية ولا يتكرر مع إشعار الصفحة المحلي.
const _empNames = new Map();
const _empRoles = new Map();
async function empRole(env, id) {
  if (_empRoles.has(id)) return _empRoles.get(id);
  let r = '';
  try { r = (await fbGet(env, `employees/${id}/role`)) || ''; } catch (e) {}
  _empRoles.set(id, String(r));
  return String(r);
}
async function empName(env, id) {
  if (_empNames.has(id)) return _empNames.get(id);
  let n = '';
  try { n = (await fbGet(env, `employees/${id}/name`)) || ''; } catch (e) {}
  _empNames.set(id, String(n));
  return String(n);
}

function sendFCM(accessToken, fcmToken, title, body, tag, hash, icon, extra) {
  const link = APP_URL + (hash || '');
  return postFCM(accessToken, {
    token: fcmToken,
    data: Object.assign({ tag: String(tag), url: link, title: String(title), body: String(body), icon: String(icon || '') }, extra || {}),
    // مدة بقاء الإشعار في خوادم Google إن كان الهاتف دون اتصال: يصل عند عودة الشبكة (حتى 24 ساعة)
    android: { priority: 'high', ttl: '86400s' },
    webpush: { headers: { Urgency: 'high', TTL: '86400' }, fcm_options: { link } }
  });
}

// رسالة data فقط: يتحكم sw.js بالعرض (رنين، أزرار رد/رفض، اهتزاز طويل)
function sendCallData(accessToken, fcmToken, data, { ttl }) {
  const str = {};
  for (const [k, v] of Object.entries(data)) str[k] = String(v);
  return postFCM(accessToken, {
    token: fcmToken,
    data: str,
    android: { priority: 'high', ttl: `${ttl}s` },
    webpush: { headers: { Urgency: 'high', TTL: String(ttl) } },
    apns: { headers: { 'apns-priority': '10', 'apns-expiration': String(Math.floor(Date.now() / 1000) + ttl) } }
  });
}

// ═══════════════════════════════════════════════════════════
// Access Token عبر Service Account (مع تخزين مؤقت)
// ═══════════════════════════════════════════════════════════
const _tokenCache = {};
const FCM_SCOPE = 'https://www.googleapis.com/auth/firebase.messaging';
const DB_SCOPE = 'https://www.googleapis.com/auth/firebase.database https://www.googleapis.com/auth/userinfo.email';
async function getFCMToken(env) { return getGoogleToken(env, FCM_SCOPE); }

async function getGoogleToken(env, scope) {
  try {
    const nowMs = Date.now();
    const cached = _tokenCache[scope];
    if (cached && cached.value && cached.exp - nowMs > 5 * 60 * 1000) return cached.value;

    const privateKey = String(env.FIREBASE_PRIVATE_KEY || '').replace(/\\n/g, '\n');
    const now = Math.floor(nowMs / 1000);

    const header = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
    const payload = b64url(JSON.stringify({
      iss: CLIENT_EMAIL,
      scope,
      aud: 'https://oauth2.googleapis.com/token',
      exp: now + 3600,
      iat: now
    }));
    const data = `${header}.${payload}`;

    const cryptoKey = await crypto.subtle.importKey(
      'pkcs8', pemToArrayBuffer(privateKey),
      { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
      false, ['sign']
    );
    const sig = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', cryptoKey, new TextEncoder().encode(data));
    const jwt = `${data}.${arrayToBase64url(sig)}`;

    const tokenRes = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: `grant_type=urn:ietf:params:oauth:grant-type:jwt-bearer&assertion=${jwt}`
    });
    const tokenData = await tokenRes.json();
    if (!tokenData.access_token) { console.error('Token response:', JSON.stringify(tokenData)); return null; }
    _tokenCache[scope] = { value: tokenData.access_token, exp: nowMs + (tokenData.expires_in || 3600) * 1000 };
    return tokenData.access_token;
  } catch (e) {
    console.error('Token error:', e);
    return null;
  }
}

function pemToArrayBuffer(pem) {
  const b64 = pem.replace(/-----BEGIN PRIVATE KEY-----|-----END PRIVATE KEY-----|\s+/g, '');
  const binary = atob(b64);
  const buf = new ArrayBuffer(binary.length);
  const view = new Uint8Array(buf);
  for (let i = 0; i < binary.length; i++) view[i] = binary.charCodeAt(i);
  return buf;
}
function b64url(str) {
  return btoa(str).replace(/\+/g, '-').replace(/\//g, '_').replace(/=/g, '');
}
function arrayToBase64url(buf) {
  let s = '';
  const bytes = new Uint8Array(buf);
  for (let i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=/g, '');
}

// ═══════════════════════════════════════════════════════════
// ترجمات الإشعارات
// ═══════════════════════════════════════════════════════════
const POPUP_TITLES = {
  ar: {
    warning: 'تحذير بخصوص السلوك في العمل', praise: 'أحسنت! عمل مميز', reminder: 'تذكير من الإدارة',
    attendance: 'تنبيه حول الحضور والمواعيد', meeting: 'مطلوب مقابلة الإدارة', challenge: 'تحدٍّ جديد لك'
  },
  en: {
    warning: 'Warning about conduct at work', praise: 'Well done! Great work', reminder: 'Reminder from management',
    attendance: 'Attendance and timing notice', meeting: 'Please see management', challenge: 'A new challenge for you'
  },
  fr: {
    warning: 'Avertissement sur le comportement', praise: 'Bravo ! Excellent travail', reminder: 'Rappel de la direction',
    attendance: 'Avis sur la présence et les horaires', meeting: 'Merci de voir la direction', challenge: 'Un nouveau défi pour vous'
  }
};

const short = (s, n = 140) => { s = String(s == null ? '' : s); return s.length > n ? s.slice(0, n - 1) + '…' : s; };

const TRANSLATIONS = {
  ar: {
    titles: {
      attendance_recorded: 'تم تسجيل الحضور', attendance_edited: 'تعديل سجل الحضور', attendance_deleted: 'حذف سجل الحضور',
      payment_recorded: 'دفعة جديدة', payment_edited: 'تعديل دفعة', payment_deleted: 'حذف دفعة',
      bonus_granted: 'مكافأة جديدة', account_closed: 'تم إغلاق الشهر',
      new_message: 'رسالة جديدة', new_request: 'طلب جديد', request_response: 'رد على طلبك',
      special_work_added: 'عمل خاص مضاف', share_new: 'حصة بانتظار موافقتك', share_proposed: 'اقتراح توزيع حصص',
      share_settled: 'توزيع الحصص', share_edited_by_admin: 'تعديل حصتك', share_rejected: 'رفض اقتراح الحصص',
      negative_points_warning: 'تحذير: نقاط سالبة', admin_popup: 'رسالة من الإدارة', service_resumed: 'استئناف النشاط',
      susp_msg_new: 'رسالة من موظف معلّق', susp_act_new: 'طلب تفعيل', susp_msg_accepted: 'قبول التواصل', susp_msg_rejected: 'رد الإدارة', susp_act_rejected: 'رد على طلب التفعيل',
      default: 'BC Electric'
    },
    bodies: {
      attendance_recorded: n => `تم تسجيل حضورك بتاريخ ${n.date || ''}`,
      attendance_edited: n => `تم تعديل سجل حضورك بتاريخ ${n.date || ''}`,
      attendance_deleted: n => `تم حذف سجل حضورك بتاريخ ${n.date || ''}`,
      payment_recorded: n => `تم تسجيل دفعة ${n.amount || ''} دج`,
      payment_edited: n => `تم تعديل دفعة ${n.amount || ''} دج`,
      payment_deleted: n => `تم حذف دفعة بتاريخ ${n.date || ''}`,
      bonus_granted: n => `مكافأة ${n.amount || ''} دج${n.reason ? ' — ' + n.reason : ''}`,
      account_closed: n => `تم إغلاق حساب ${n.month || ''}${n.amount ? ' — المدفوع ' + n.amount + ' دج' : ''}`,
      new_message: n => n.fileKind === 'image' ? 'صورة' : (short(n.message) || 'لديك رسالة جديدة'),
      service_resumed: () => 'تم استئناف نشاطك والحاجة إلى خدماتك مجدداً. يمكنك تسجيل الدخول الآن.',
      susp_msg_new: n => `رسالة من ${n.employeeName || ''}: ${short(n.message)}`, susp_act_new: n => `طلب تفعيل من ${n.employeeName || ''}${n.message ? ': ' + short(n.message) : ''}`, susp_msg_accepted: () => 'قبلت الإدارة التواصل، يمكنك الآن فتح المحادثة', susp_msg_rejected: () => 'رفضت الإدارة التواصل حالياً', susp_act_rejected: () => 'تم رفض طلب التفعيل',
      new_request: n => `طلب جديد من ${n.employeeName || ''}: ${n.requestType || ''}`,
      request_response: n => n.status === 'approved' ? 'تم قبول طلبك' : `تم رفض طلبك${n.rejectReason ? ': ' + n.rejectReason : ''}`,
      special_work_added: n => `عمل خاص بتاريخ ${n.date || ''} — حصتك ${n.myShare || 0} دج`,
      share_new: n => `حصتك ${n.amount || 0} دج من عمل خاص بتاريخ ${n.date || ''} بانتظار موافقتك`,
      share_proposed: n => `${n.senderName || ''} اقترح حصتك ${n.proposedAmount || 0} دج (${n.proposedPct || 0}%)`,
      share_settled: n => `تم تثبيت حصتك ${n.finalAmount || 0} دج — عمل ${n.date || ''}`,
      share_edited_by_admin: n => `تم تعديل حصتك: ${n.newAmount || 0} دج`,
      share_rejected: n => `${n.rejectorName || 'أحد المشاركين'} رفض اقتراح توزيع الحصص`,
      negative_points_warning: n => `رصيد نقاطك ${n.points || ''} — يرجى مراجعة الإدارة`,
      default: n => short(n.message) || 'لديك إشعار جديد من BC Electric'
    }
  },
  en: {
    titles: {
      attendance_recorded: 'Attendance Recorded', attendance_edited: 'Attendance Updated', attendance_deleted: 'Attendance Deleted',
      payment_recorded: 'New Payment', payment_edited: 'Payment Edited', payment_deleted: 'Payment Deleted',
      bonus_granted: 'New Bonus', account_closed: 'Month Closed',
      new_message: 'New Message', new_request: 'New Request', request_response: 'Request Response',
      special_work_added: 'Special Work Added', share_new: 'Share Awaiting Approval', share_proposed: 'Share Proposal',
      share_settled: 'Shares Distributed', share_edited_by_admin: 'Your Share Updated', share_rejected: 'Share Proposal Rejected',
      negative_points_warning: 'Negative Points Warning', admin_popup: 'Message from management', service_resumed: 'Activity Resumed',
      susp_msg_new: 'Suspended employee message', susp_act_new: 'Activation request', susp_msg_accepted: 'Contact accepted', susp_msg_rejected: 'Management reply', susp_act_rejected: 'Activation reply',
      default: 'BC Electric'
    },
    bodies: {
      attendance_recorded: n => `Attendance recorded on ${n.date || ''}`,
      attendance_edited: n => `Attendance updated on ${n.date || ''}`,
      attendance_deleted: n => `Attendance deleted on ${n.date || ''}`,
      payment_recorded: n => `Payment of ${n.amount || ''} DZD recorded`,
      payment_edited: n => `Payment of ${n.amount || ''} DZD was edited`,
      payment_deleted: n => `A payment was deleted on ${n.date || ''}`,
      bonus_granted: n => `Bonus: ${n.amount || ''} DZD${n.reason ? ' — ' + n.reason : ''}`,
      account_closed: n => `Account closed for ${n.month || ''}${n.amount ? ' — paid ' + n.amount + ' DZD' : ''}`,
      new_message: n => n.fileKind === 'image' ? 'Photo' : (short(n.message) || 'You have a new message'),
      service_resumed: () => 'Your activity has resumed and your services are needed again. You can log in now.',
      susp_msg_new: n => `Message from ${n.employeeName || ''}: ${short(n.message)}`, susp_act_new: n => `Activation request from ${n.employeeName || ''}${n.message ? ': ' + short(n.message) : ''}`, susp_msg_accepted: () => 'Management accepted contact, you can open the chat now', susp_msg_rejected: () => 'Management declined contact for now', susp_act_rejected: () => 'Your activation request was rejected',
      new_request: n => `New request from ${n.employeeName || ''}: ${n.requestType || ''}`,
      request_response: n => n.status === 'approved' ? 'Request approved' : `Request rejected${n.rejectReason ? ': ' + n.rejectReason : ''}`,
      special_work_added: n => `Special work on ${n.date || ''} — your share ${n.myShare || 0} DZD`,
      share_new: n => `Your share ${n.amount || 0} DZD for special work on ${n.date || ''} awaits approval`,
      share_proposed: n => `${n.senderName || ''} proposed your share: ${n.proposedAmount || 0} DZD (${n.proposedPct || 0}%)`,
      share_settled: n => `Your share ${n.finalAmount || 0} DZD confirmed — work on ${n.date || ''}`,
      share_edited_by_admin: n => `Your share was updated: ${n.newAmount || 0} DZD`,
      share_rejected: n => `${n.rejectorName || 'A participant'} rejected the share proposal`,
      negative_points_warning: n => `Points balance: ${n.points || ''} — contact management`,
      default: n => short(n.message) || 'New notification from BC Electric'
    }
  },
  fr: {
    titles: {
      attendance_recorded: 'Présence Enregistrée', attendance_edited: 'Présence Modifiée', attendance_deleted: 'Présence Supprimée',
      payment_recorded: 'Nouveau Paiement', payment_edited: 'Paiement Modifié', payment_deleted: 'Paiement Supprimé',
      bonus_granted: 'Nouvelle Prime', account_closed: 'Mois Clôturé',
      new_message: 'Nouveau Message', new_request: 'Nouvelle Demande', request_response: 'Réponse à votre demande',
      special_work_added: 'Travail Spécial Ajouté', share_new: 'Part en attente', share_proposed: 'Proposition de parts',
      share_settled: 'Parts Distribuées', share_edited_by_admin: 'Votre part modifiée', share_rejected: 'Proposition refusée',
      negative_points_warning: 'Avertissement Points Négatifs', admin_popup: 'Message de la direction', service_resumed: 'Activité reprise',
      susp_msg_new: 'Message d\'un employé suspendu', susp_act_new: 'Demande d\'activation', susp_msg_accepted: 'Contact accepté', susp_msg_rejected: 'Réponse de la direction', susp_act_rejected: 'Réponse à la demande',
      default: 'BC Electric'
    },
    bodies: {
      attendance_recorded: n => `Présence enregistrée le ${n.date || ''}`,
      attendance_edited: n => `Présence modifiée le ${n.date || ''}`,
      attendance_deleted: n => `Présence supprimée le ${n.date || ''}`,
      payment_recorded: n => `Paiement de ${n.amount || ''} DZD enregistré`,
      payment_edited: n => `Paiement de ${n.amount || ''} DZD modifié`,
      payment_deleted: n => `Un paiement a été supprimé le ${n.date || ''}`,
      bonus_granted: n => `Prime: ${n.amount || ''} DZD${n.reason ? ' — ' + n.reason : ''}`,
      account_closed: n => `Compte clôturé pour ${n.month || ''}${n.amount ? ' — payé ' + n.amount + ' DZD' : ''}`,
      new_message: n => n.fileKind === 'image' ? 'Photo' : (short(n.message) || 'Vous avez un nouveau message'),
      service_resumed: () => 'Votre activité reprend et vos services sont à nouveau requis. Vous pouvez vous connecter maintenant.',
      susp_msg_new: n => `Message de ${n.employeeName || ''}: ${short(n.message)}`, susp_act_new: n => `Demande d\'activation de ${n.employeeName || ''}${n.message ? ': ' + short(n.message) : ''}`, susp_msg_accepted: () => 'La direction accepte le contact, vous pouvez ouvrir la discussion', susp_msg_rejected: () => 'La direction a refusé le contact pour le moment', susp_act_rejected: () => 'Votre demande d\'activation a été refusée',
      new_request: n => `Nouvelle demande de ${n.employeeName || ''}: ${n.requestType || ''}`,
      request_response: n => n.status === 'approved' ? 'Demande approuvée' : `Demande rejetée${n.rejectReason ? ': ' + n.rejectReason : ''}`,
      special_work_added: n => `Travail spécial le ${n.date || ''} — votre part ${n.myShare || 0} DZD`,
      share_new: n => `Votre part ${n.amount || 0} DZD (travail du ${n.date || ''}) attend votre approbation`,
      share_proposed: n => `${n.senderName || ''} propose votre part: ${n.proposedAmount || 0} DZD (${n.proposedPct || 0}%)`,
      share_settled: n => `Votre part ${n.finalAmount || 0} DZD confirmée — travail du ${n.date || ''}`,
      share_edited_by_admin: n => `Votre part a été modifiée: ${n.newAmount || 0} DZD`,
      share_rejected: n => `${n.rejectorName || 'Un participant'} a refusé la proposition de parts`,
      negative_points_warning: n => `Solde de points: ${n.points || ''} — contactez la direction`,
      default: n => short(n.message) || 'Nouvelle notification de BC Electric'
    }
  }
};

// الصفحة التي يفتحها النقر على الإشعار (الصفحة تفهم #messages و #requests إن كانت مفتوحة)
const HASH_BY_TYPE = { new_message: '#messages', new_request: '#requests' };

function getLocalizedNotif(notif, lang) {
  const L = TRANSLATIONS[lang] || TRANSLATIONS.ar;
  const type = notif.type || 'default';
  const title = L.titles[type] || L.titles.default;
  let body;
  if (type === 'group_message') {
    const pv = notif.fileKind === 'image' ? '' : short(notif.message);
    return { title: '' + (notif.groupName || ''), body: (notif.senderName ? notif.senderName + ': ' : '') + pv, hash: '#messages' };
  }
  if (type === 'admin_popup') {
    const tpl = (POPUP_TITLES[lang] || POPUP_TITLES.ar)[notif.popupType];
    body = (notif.tplTitle && tpl) ? tpl : short(notif.message);
  } else {
    body = (L.bodies[type] || L.bodies.default)(notif);
  }
  return { title, body, hash: HASH_BY_TYPE[type] || '' };
}


// ═══════════════════════════════════════════════════════════
// تذكير كل 3 ساعات بالرسائل غير المقروءة (للإدارة: أسماء الموظفين وعدد رسائل كل واحد)
// ═══════════════════════════════════════════════════════════
const REMIND_EVERY_MS = 3 * 3600 * 1000;
const QUIET_FROM = 22, QUIET_TO = 7;   // لا تذكير من 22:00 إلى 07:00 (توقيت الجزائر)
const REMIND_MAX_EMP = 8;             // حد الموظفين في الدورة الواحدة (حد طلبات Cloudflare)
const REMIND_TXT = {
  ar: { aT: n => `${n} رسالة غير مقروءة`, eT: n => `لديك ${n} رسالة غير مقروءة`, from: 'من الإدارة', more: n => `و${n} آخرين` },
  en: { aT: n => `${n} unread messages`, eT: n => `You have ${n} unread messages`, from: 'From management', more: n => `+${n} more` },
  fr: { aT: n => `${n} messages non lus`, eT: n => `Vous avez ${n} messages non lus`, from: 'De la direction', more: n => `+${n} autres` }
};

async function remindUnreadMessages(env) {
  const hDz = new Date(Date.now() + 3600 * 1000).getUTCHours();        // توقيت الجزائر
  if (QUIET_FROM > QUIET_TO ? (hDz >= QUIET_FROM || hDz < QUIET_TO) : (hDz >= QUIET_FROM && hDz < QUIET_TO)) return 'not yet'; // ساعات الهدوء
  const last = Number(await fbGet(env, 'workerState/lastReminder')) || 0;
  if (Date.now() - last < REMIND_EVERY_MS - 60000) return 'not yet';
  // نحجز الموعد أولًا: حتى لو فشل ما بعده لا يُعاد التشغيل كل دقيقة
  await fbPut(env, 'workerState/lastReminder', Date.now());
  // نفحص فقط الموظفين الذين لديهم رسائل قيد المتابعة (workerState/pending) بدل الجميع
  const pending = await fbGet(env, 'workerState/pending');
  const subscribers = await loadSubscribers(env);
  if (!subscribers.length) return 'no subscribers';
  const ids = {};
  if (pending && typeof pending === 'object') {
    Object.keys(pending).slice(0, REMIND_MAX_EMP).forEach(k => { ids[k] = true; });
  } else {
    // أول تشغيل بعد التحديث: نبدأ بالموظفين المسجَّلين مرة واحدة
    for (const sub of subscribers) if (!sub.isAdmin && sub.employeeId != null && Object.keys(ids).length < REMIND_MAX_EMP) ids[String(sub.employeeId)] = true;
  }
  if (!Object.keys(ids).length) return 'nothing pending';

  const forAdmin = [];            // [{name, n}]
  const forEmp = new Map();       // empId -> {n, last}
  const clear = {};               // موظفون قرؤوا كل رسائلهم → نحذفهم من pending
  await Promise.all(Object.keys(ids).map(async id => {
    // الاستعلام المرتَّب يحتاج فهرسًا في قواعد Firebase؛ إن رُفض نقرأ الرسائل كاملة
    let msgs = await fbGet(env, `employees/${id}/messages`, 'orderBy="timestamp"&limitToLast=60');
    if (!msgs) msgs = await fbGet(env, `employees/${id}/messages`);
    if (!msgs) return;
    let toAdmin = 0, toEmp = 0, lastTxt = '';
    for (const m of Object.values(msgs)) {
      if (!m || m.read || m.type === 'call') continue;
      if (m.sender === 'employee') toAdmin++;
      else if (m.sender === 'admin') { toEmp++; lastTxt = m.text || ''; }
    }
    if (!toAdmin && !toEmp) clear[id] = null;
    if (toAdmin) forAdmin.push({ id, n: toAdmin });
    if (toEmp) forEmp.set(String(id), { n: toEmp, last: lastTxt });
  }));
  if (Object.keys(clear).length) { try { await fbPatch(env, 'workerState/pending', clear); } catch (e) {} }
  console.log('reminder unread: admin-side', JSON.stringify(forAdmin), 'emp-side', forEmp.size);
  if (!forAdmin.length && !forEmp.size) return 'nothing unread';

  const names = {};
  await Promise.all(forAdmin.map(async x => { names[x.id] = (await fbGet(env, `employees/${x.id}/name`)) || ''; }));
  const accessToken = await getFCMToken(env);
  if (!accessToken) return 'token failed';

  let rsent = 0;
  const tag = 'unread-' + Math.floor(Date.now() / REMIND_EVERY_MS);
  for (const sub of subscribers) {
    const L = REMIND_TXT[sub.lang] || REMIND_TXT.ar;
    let title, body;
    if (sub.isAdmin) {
      if (!forAdmin.length) continue;
      forAdmin.sort((a, b) => b.n - a.n);
      const total = forAdmin.reduce((s, x) => s + x.n, 0);
      const shown = forAdmin.slice(0, 5).map(x => `${names[x.id] || x.id} (${x.n})`);
      title = L.aT(total);
      body = shown.join('، ') + (forAdmin.length > 5 ? ' ' + L.more(forAdmin.length - 5) : '');
    } else {
      const e = forEmp.get(String(sub.employeeId));
      if (!e) continue;
      title = L.eT(e.n);
      body = e.n === 1 && e.last ? `${L.from}: ${short(e.last)}` : L.from;
    }
    try { await sendFCM(accessToken, sub.token, title, body, tag, '#messages'); rsent++; console.log('reminder sent to', sub.isAdmin ? 'admin' : 'emp ' + sub.employeeId); }
    catch (e) { console.log('reminder send failed', sub.path, e && e.message); await handleSendError(env, sub, e); }
  }
  return 'reminded ' + rsent;
}


// ═══════════════════════════════════════════════════════════
// التسجيل التلقائي للحضور (للموظفين المفعّل لهم employees/{id}/autoAtt)
// يعمل مرة يوميًا بعد الساعة 05:00 بتوقيت الجزائر (UTC+1)، ويعوّض الأيام الفائتة (حتى 7 أيام).
// لا يستبدل أي سجل موجود. يوم العطلة يُسجَّل 'h'، والأيام غير المحددة تُتخطى.
// ═══════════════════════════════════════════════════════════
async function autoRecordAttendance(env) {
  const off = Date.now() + 3600 * 1000;                 // الجزائر UTC+1 بدون توقيت صيفي
  const nowDz = new Date(off);
  if (nowDz.getUTCHours() < 5) return 'too early';
  const ymd = d => d.toISOString().slice(0, 10);
  const today = ymd(nowDz);
  const last = await fbGet(env, 'workerState/lastAutoAtt');
  if (last === today) return 'done today';

  const ids = await fbGet(env, 'employees', 'shallow=true');
  if (!ids) return 'no employees';
  const dates = [];
  const start = last ? new Date(last + 'T00:00:00Z') : new Date(today + 'T00:00:00Z');
  if (last) start.setUTCDate(start.getUTCDate() + 1);
  for (let d = start, n = 0; ymd(d) <= today && n < 7; d.setUTCDate(d.getUTCDate() + 1), n++) dates.push(ymd(d));

  let written = 0;
  await Promise.all(Object.keys(ids).map(async id => {
    const au = await fbGet(env, `employees/${id}/autoAtt`);
    if (!au || !au.on) return;
    if (await fbGet(env, `employees/${id}/hidden`)) return;
    for (const date of dates) {
      if (au.since && date < au.since) continue;
      const wd = new Date(date + 'T00:00:00Z').getUTCDay();
      let s;
      if (au.holiday != null && Number(au.holiday) === wd) s = 'h';
      else if (Array.isArray(au.work) && au.work.includes(wd)) s = au.status === '0.5' ? '0.5' : '1';
      else continue;
      const ex = await fbGet(env, `employees/${id}/attendance/${date}/s`);
      if (ex) continue;
      await fbPut(env, `employees/${id}/attendance/${date}`, { s, ot: 0, ex: 0, rating: 0, date, auto: true });
      written++;
    }
  }));
  await fbPut(env, 'workerState/lastAutoAtt', today);
  return 'auto recorded ' + written;
}


// ═══════════════════════════════════════════════════════════
// تنظيف التوكنات القديمة (مرة يوميًا): أجهزة المدير غير النشطة 30 يومًا، والموظفين 90 يومًا.
// updatedAt يتجدد كلما فتح صاحب الجهاز التطبيق.
// ═══════════════════════════════════════════════════════════
async function cleanupStaleTokens(env) {
  const day = new Date().toISOString().slice(0, 10);
  if ((await fbGet(env, 'workerState/lastCleanup')) === day) return 'done today';
  const all = await fbGet(env, 'fcm_tokens');
  let removed = 0;
  if (all) {
    for (const [key, v] of Object.entries(all)) {
      if (!v || !v.updatedAt) continue;                       // بدون تاريخ: لا نلمسه
      const age = (Date.now() - Date.parse(v.updatedAt)) / 864e5;
      const isAdm = v.role === 'admin' || key.startsWith('admin_');
      if (age > (isAdm ? 30 : 90)) { await fbDelete(env, `fcm_tokens/${key}`); removed++; }
    }
  }
  await fbPut(env, 'workerState/lastCleanup', day);
  return 'cleaned ' + removed;
}
