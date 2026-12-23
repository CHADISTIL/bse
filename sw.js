// BC Electric Service Worker v5.3 (iOS Web Push fallback)
importScripts('https://www.gstatic.com/firebasejs/8.10.1/firebase-app.js');
importScripts('https://www.gstatic.com/firebasejs/8.10.1/firebase-messaging.js');

firebase.initializeApp({
    apiKey: "AIzaSyC4MIj9F4OVgT-MztP5Kycl3GIBYM7QrEE",
    databaseURL: "https://faddi-410e9-default-rtdb.firebaseio.com",
    projectId: "faddi-410e9",
    messagingSenderId: "115948785424078163751",
    appId: "1:382118183727:web:eb24c113ffaccee25b97da"
});

const APP_URL = 'https://chadistil.github.io/bse/BCElectric.html';
const DB_URL  = 'https://faddi-410e9-default-rtdb.firebaseio.com';
const ICON    = 'https://chadistil.github.io/bse/icon-192.png';
const BADGE   = 'https://chadistil.github.io/bse/icon-72.png';

const CALL_RING_MS   = 60000;   // مدة بقاء إشعار الرنين
const CALL_STALE_MS  = 70000;   // رسالة وصلت متأخرة عن هذا → تُعرض كمكالمة فائتة لا كرنين
// اهتزاز طويل متكرر يشبه الرنين (اهتزاز/إيقاف بالمللي ثانية)
const CALL_VIBRATE = [700, 300, 700, 300, 700, 300, 700, 300, 700, 300, 700, 300, 700];

const IS_IOS = /iPhone|iPad|iPod/.test(self.navigator.userAgent || '');
// على iOS تُعرض كل دفعة كإشعار دائمًا (Safari يلغي الاشتراك إن وصلت دفعات بلا إشعار)
let _fcmOk = false;
let messaging = null;
try { messaging = firebase.messaging(); _fcmOk = true; } catch (e) { /* متصفح لا تدعمه نسخة Firebase هذه (iOS) → نستخدم مستمع push الأصلي */ }

// ─── إشعارات الخلفية ───
function handlePayload(payload) {
    payload = payload || {};
    const data = payload.data || {};

    // مكالمة واردة / مكالمة فائتة (رسائل data فقط من الـ Worker)
    // التطبيق مفتوح أمام المستخدم: الصفحة نفسها تعرض الرنين، فلا إشعار ولا نغمة مكرّرة
    if (data.kind === 'call' || data.kind === 'call_missed') {
        return self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(list => {
            const visible = !IS_IOS && list.some(c => c.visibilityState === 'visible');
            if (data.kind === 'call') return Promise.all([visible ? null : showCallNotification(data), callDeliveredSW(data.callId)]);
            return visible ? null : showMissedCall(data);
        });
    }

    // إشعار عادي
    const title = payload.notification?.title || data.title || 'BC Electric';
    const body  = payload.notification?.body  || data.body  || '';

    const shown = showUnique(title, {
        body,
        tag:   data.tag || 'bc-fcm',
        // رسائل المحادثة تبقى ظاهرة حتى يتفاعل معها المستخدم (أعلى أولوية عرض يسمح بها الويب)
        requireInteraction: data.requireInteraction === 'true' || data.kind === 'msg',
        ...(data.kind === 'msg' ? { vibrate: [300, 150, 300, 150, 300] } : {}),
        timestamp: Date.now(),
        icon: data.icon || ICON,
        data: {
            url:        data.url        || APP_URL,
            tag:        data.tag        || '',
            callId:     data.callId     || '',
            callType:   data.callType   || '',
            callerName: data.callerName || '',
            employeeId: data.employeeId || '',
            kind:       data.kind       || '',
            empId:      data.empId      || '',
            as:         data.as         || ''
        },
        // رسائل المحادثة: رد مباشر من الإشعار (Chrome على أندرويد؛ غيره يفتح التطبيق)
        actions: (data.kind === 'msg' && data.empId && data.as && self.Notification && Notification.maxActions > 0)
            ? [{ action: 'reply', type: 'text', title: 'رد', placeholder: 'اكتب ردك…' }] : undefined
    });
    // وصل الإشعار إلى الهاتف (وهو متصل): نعلّم رسائل الطرف الآخر «وصلت» ✓ زرقاء عند المُرسِل
    return (data.kind === 'msg' && data.empId && data.as) ? Promise.all([shown, markDeliveredSW(data)]) : shown;
}
if (_fcmOk) {
    messaging.onBackgroundMessage(handlePayload);
} else {
    // iOS: دفعة Web Push الواردة من FCM بصيغة {data, notification, from, fcmMessageId}
    self.addEventListener('push', event => {
        let payload = {};
        try { payload = event.data ? event.data.json() : {}; } catch (e) { try { payload = { data: { body: event.data.text() } }; } catch (e2) {} }
        event.waitUntil(Promise.resolve(handlePayload(payload)).catch(() =>
            self.registration.showNotification('BC Electric', { body: '', tag: 'bc-fallback', icon: ICON })));
    });
}

// «وصل»: يخبر المتصل أن هاتف المستقبل استلم الرنين
async function callDeliveredSW(callId) {
    try {
        if (!callId) return;
        await fetch(`${DB_URL}/calls/${encodeURIComponent(callId)}/delivered.json`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: 'true' });
    } catch (e) {}
}

async function markDeliveredSW(data) {
    try {
        const other = data.as === 'admin' ? 'employee' : 'admin';
        const base = `${DB_URL}/employees/${encodeURIComponent(data.empId)}/messages`;
        let r = await fetch(`${base}.json?orderBy="timestamp"&limitToLast=30`);
        if (!r.ok) r = await fetch(`${base}.json`);
        const ms = await r.json(), up = {};
        Object.entries(ms || {}).forEach(([k, m]) => { if (m && typeof m === 'object' && m.sender === other && !m.delivered && !m.read && m.type !== 'call') up[k + '/delivered'] = true; });
        if (Object.keys(up).length) {
            const pr = await fetch(`${base}.json`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(up) });
            if (!pr.ok) await Promise.all(Object.keys(up).map(p => fetch(`${base}/${p}.json`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: 'true' })));
        }
    } catch (e) {}
}

// إشعار موحّد: نفس الوسم = إشعار واحد فقط. إن كان معروضاً مسبقاً (من الصفحة أو من الـ push)
// نحدّثه بصمت بدل تنبيه جديد، فلا يتكرر الصوت/الاهتزاز ولا يظهر مرتان.
async function showUnique(title, opts) {
    const tag = opts.tag || 'bc-notif';
    let exists = false;
    try { exists = (await self.registration.getNotifications({ tag })).length > 0; } catch (e) {}
    const full = Object.assign({
        icon: ICON, badge: BADGE, dir: 'rtl', tag,
        renotify: false, silent: exists,
        vibrate: exists ? undefined : [200, 100, 200]
    }, opts);
    try {
        return await self.registration.showNotification(title, full);
    } catch (err) {
        // إن رفض المتصفح الأزرار/الخيارات نعرض إشعارًا عاديًا بدلها حتى لا يضيع الإشعار
        const plain = Object.assign({}, full); delete plain.actions;
        try { return await self.registration.showNotification(title, plain); }
        catch (e2) {
            return self.registration.showNotification(title, { body: full.body || '', tag, icon: ICON, data: full.data });
        }
    }
}

// ─── مكالمة واردة: اهتزاز طويل + أزرار رد/رفض + إغلاق تلقائي ───
async function showCallNotification(d) {
    const ts  = Number(d.ts) || Date.now();
    const age = Date.now() - ts;
    if (age > CALL_STALE_MS) return showMissedCall(d);   // وصلت متأخرة جداً

    const tag = d.tag || ('call-' + d.callId);
    await self.registration.showNotification(d.title || 'BC Electric', {
        body: d.body || '',
        icon: ICON,
        badge: BADGE,
        tag,
        renotify: true,
        requireInteraction: true,
        silent: false,
        dir: 'rtl',
        vibrate: CALL_VIBRATE,
        timestamp: ts,
        actions: [
            { action: 'answer', title: d.answerLabel || 'Answer' },
            { action: 'reject', title: d.rejectLabel || 'Decline' }
        ],
        data: {
            kind: 'call', url: d.url || APP_URL, tag,
            callId: d.callId || '', callType: d.callType || 'audio', callerName: d.callerName || ''
        }
    });

    // أغلق الإشعار بعد انتهاء مهلة الرنين إن بقي (أفضل جهد؛ قد يوقف المتصفح الـ SW قبلها)
    await new Promise(r => setTimeout(r, Math.max(1000, CALL_RING_MS - age)));
    const left = await self.registration.getNotifications({ tag });
    left.forEach(n => { if (n.data && n.data.kind === 'call') n.close(); });
}

// ─── مكالمة فائتة: تستبدل إشعار الرنين (نفس الوسم) ───
function showMissedCall(d) {
    return self.registration.showNotification(d.kind === 'call_missed' ? d.title : ('' + (d.callerName || '')), {
        body: d.kind === 'call_missed' ? (d.body || '') : '',
        icon: ICON,
        badge: BADGE,
        tag: d.tag || ('call-' + d.callId),
        renotify: true,
        requireInteraction: false,
        dir: 'rtl',
        vibrate: [200, 100, 200],
        data: { kind: 'call_missed', url: d.url || APP_URL }
    });
}

// ─── نقر على الإشعار أو أحد أزراره ───
self.addEventListener('notificationclick', e => {
    const data = e.notification.data || {};
    e.notification.close();

    // زر «رفض»: لا نفتح التطبيق، نكتب الرفض في Firebase مباشرة
    if (data.kind === 'call' && e.action === 'reject') {
        e.waitUntil(rejectCallFromSW(data.callId));
        return;
    }
    // رد نصي مباشر من إشعار رسالة
    if (data.kind === 'msg' && e.action === 'reply' && e.reply && String(e.reply).trim()) {
        e.waitUntil(replyFromSW(data, String(e.reply).trim().slice(0, 1000), e.notification.title));
        return;
    }
    e.waitUntil(openApp(data));
});

// يكتب الرد في المحادثة ويُعلِم الطرف الآخر، ثم يُظهر تأكيدًا قصيرًا
async function replyFromSW(data, text, title) {
    const empId = data.empId, mine = data.as === 'admin' ? 'admin' : 'employee', other = mine === 'admin' ? 'employee' : 'admin';
    const idVal = /^\d+$/.test(empId) ? Number(empId) : empId;
    const now = new Date(), pad = n => String(n).padStart(2, '0');
    const today = now.getFullYear() + '-' + pad(now.getMonth() + 1) + '-' + pad(now.getDate());
    const time = now.toLocaleTimeString('en-GB');
    const mid = 'msg-' + now.getTime();
    const tag = data.tag || 'bc-reply';
    let ok = false, errCode = '';
    try {
        const base = `${DB_URL}/employees/${encodeURIComponent(empId)}/messages`;
        // الشبكة قد لا تكون جاهزة فور استيقاظ العامل في الخلفية: نعيد المحاولة حتى 4 مرات
        for (let i = 0; i < 4 && !ok; i++) {
            if (i) await new Promise(r => setTimeout(r, 1200 * i));
            try {
                const put = await fetch(`${base}/${mid}.json`, {
                    method: 'PUT', headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ id: mid, text, sender: mine, time, timestamp: now.getTime(), read: false })
                });
                ok = put.ok;
                if (!ok) errCode = 'HTTP ' + put.status;
            } catch (err) { errCode = (err && err.name) || 'net'; }
        }
        if (ok) {
            await fetch(`${DB_URL}/notifications.json`, {
                method: 'POST', headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ type: 'new_message', employeeId: idVal, message: text, sender: mine, date: today, time, read: false, timestamp: now.getTime(), forEmployee: mine === 'admin', forAdmin: mine === 'employee' })
            });
            // الرد يعني أن رسائل الطرف الآخر قُرئت
            try {
                let r = await fetch(`${base}.json?orderBy="timestamp"&limitToLast=40`);
                if (!r.ok) r = await fetch(`${base}.json`);   // بدون فهرس في القواعد
                const ms = await r.json();
                const up = {};
                // نستعمل مفتاح العقدة نفسه (لا حقل id) فيعمل مع كل الرسائل
                Object.entries(ms || {}).forEach(([k, m]) => { if (m && typeof m === 'object' && m.sender === other && !m.read && m.type !== 'call') up[k + '/read'] = true; });
                if (Object.keys(up).length) {
                    const pr = await fetch(`${base}.json`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(up) });
                    if (!pr.ok) await Promise.all(Object.keys(up).map(p => fetch(`${base}/${p}.json`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: 'true' })));
                }
            } catch (err) {}
        }
    } catch (err) { ok = false; }
    // تأكيد قصير يزيل مؤشّر الانتظار ثم يُغلق تلقائيًا
    await self.registration.showNotification(title || 'BC Electric', {
        body: ok ? ('' + text) : ('تعذّر إرسال الردّ (' + (errCode || '?') + ') — افتح التطبيق'), tag, icon: ICON, badge: BADGE, dir: 'rtl',
        silent: true, renotify: false, data: { url: data.url || APP_URL }
    });
    if (ok) {
        await new Promise(r => setTimeout(r, 4000));
        try { (await self.registration.getNotifications({ tag })).forEach(n => n.close()); } catch (err) {}
    }
}

async function rejectCallFromSW(callId) {
    if (!callId) return;
    try {
        const u = `${DB_URL}/calls/${encodeURIComponent(callId)}`;
        const st = await (await fetch(`${u}/status.json`)).json();
        // لا نكتب إلا إن كانت لا تزال ترنّ (حتى لا ننشئ عقدة فارغة لمكالمة انتهت)
        if (st === 'ringing') {
            await fetch(`${u}.json`, {
                method: 'PATCH',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ status: 'rejected' })
            });
        }
    } catch (err) { /* لا شيء — انتهت المكالمة أو لا اتصال */ }
}

async function openApp(data) {
    const url = data.url || APP_URL;
    const isCall = data.kind === 'call' && data.callId;
    const cs = await clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const c of cs) {
        if (c.url.includes('BCElectric')) {
            try { await c.focus(); } catch (err) {}
            c.postMessage({ type: 'NOTIF_CLICK', url, callId: isCall ? data.callId : '', data });
            return;
        }
    }
    // التطبيق مغلق: افتحه مع بيانات المكالمة في الرابط (الصفحة تقرأ ?callId)
    const openUrl = isCall
        ? `${url.split('#')[0]}?callId=${encodeURIComponent(data.callId)}&callType=${encodeURIComponent(data.callType || '')}&callerName=${encodeURIComponent(data.callerName || '')}`
        : url;
    return clients.openWindow(openUrl);
}

// ─── رسائل من الصفحة ───
self.addEventListener('message', e => {
    if (e.data?.type === 'SHOW_NOTIFICATION') {
        const { title, body, tag, requireInteraction, icon } = e.data;
        e.waitUntil(showUnique(title, { body, tag: tag || 'bc-notif', requireInteraction: requireInteraction || false, icon: icon || ICON, data: { url: APP_URL } }));
    }
});

self.addEventListener('install',  () => self.skipWaiting());

// ─── وضع بدون إنترنت: نحفظ آخر نسخة من الصفحة، وإن انقطع الاتصال نفتحها بدل الصفحة البيضاء ───
const SHELL_CACHE = 'bc-shell-v1';
const OFFLINE_HTML = '<!doctype html><html dir="rtl"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>body{margin:0;min-height:100vh;display:flex;flex-direction:column;align-items:center;justify-content:center;background:linear-gradient(160deg,#1A3178,#2348AA);color:#fff;font-family:sans-serif;text-align:center;padding:24px}h1{font-size:22px;margin:0 0 10px}p{opacity:.85;line-height:1.8;margin:0 0 24px}button{background:#fff;color:#1A3178;border:0;border-radius:14px;padding:14px 36px;font-size:16px;font-weight:700}</style></head><body><h1>لا يوجد اتصال بالإنترنت</h1><p>تحقق من الشبكة ثم أعد المحاولة.<br>No internet connection.</p><button onclick="location.reload()">إعادة المحاولة / Retry</button></body></html>';
const STATIC_CACHE = 'bc-static-v1';
const STATIC_HOSTS = ['www.gstatic.com', 'cdnjs.cloudflare.com', 'cdn.jsdelivr.net', 'fonts.googleapis.com', 'fonts.gstatic.com'];
// الصفحة: نعرض النسخة المحفوظة فورًا (حتى بلا إنترنت) ونحدّثها في الخلفية؛ إن تغيّرت نُبلغ الصفحة لتعرض شريط التحديث
async function shellRevalidate(r, cached) {
    try {
        const res = await fetch(r);
        if (res && res.ok) {
            const c = res.clone();
            let changed = false;
            try { changed = !cached || (await cached.clone().text()) !== (await res.clone().text()); } catch (e) { changed = true; }
            const ca = await caches.open(SHELL_CACHE); await ca.put(r, c);
            if (changed && cached) { const cl = await self.clients.matchAll({ type: 'window' }); cl.forEach(w => w.postMessage({ type: 'SHELL_UPDATED' })); }
        }
        return res;
    } catch (e) { return null; }
}
self.addEventListener('fetch', e => {
    const r = e.request;
    if (r.method !== 'GET') return;
    if (r.mode === 'navigate') {
        e.respondWith((async () => {
            const cached = await caches.match(r, { ignoreSearch: true });
            if (cached) { e.waitUntil(shellRevalidate(r, cached)); return cached; }
            const res = await shellRevalidate(r, null);
            return res || new Response(OFFLINE_HTML, { status: 200, headers: { 'Content-Type': 'text/html;charset=utf-8' } });
        })());
        return;
    }
    let u; try { u = new URL(r.url); } catch (x) { return; }
    if (STATIC_HOSTS.includes(u.hostname) || (u.origin === self.location.origin && /\.(png|jpe?g|webp|svg|ico|woff2?)$/i.test(u.pathname))) {
        e.respondWith((async () => {
            const ca = await caches.open(STATIC_CACHE);
            const hit = await ca.match(r);
            const net = fetch(r).then(res => { if (res && (res.ok || res.type === 'opaque')) ca.put(r, res.clone()).catch(() => {}); return res; }).catch(() => null);
            if (hit) { e.waitUntil(net); return hit; }
            return (await net) || Response.error();
        })());
    }
});
self.addEventListener('activate', e => e.waitUntil(clients.claim()));
