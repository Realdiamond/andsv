const { chromium } = require('playwright');
const BASE = 'http://localhost:4100';
const H = (t) => ({ 'content-type': 'application/json', ...(t ? { authorization: 'Bearer ' + t } : {}) });
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
let failed = 0;
const check = (cond, msg) => { console.log((cond ? 'PASS  ' : 'FAIL  ') + msg); if (!cond) failed++; };

async function post(path, token, body) {
  const r = await fetch(BASE + path, { method: 'POST', headers: H(token), body: JSON.stringify(body) });
  return { status: r.status, json: await r.json().catch(() => ({})) };
}

async function seed() {
  const email = `e2e${Date.now()}@example.com`, password = 'supersecret123';
  const acct = (await post('/v1/accounts', null, { email, password })).json.token;
  const { deviceId, pairCode } = (await post('/v1/devices', acct, { name: 'Kid phone' })).json;
  const dtok = (await post('/v1/pairing', null, { pairCode, deviceName: 'Kid phone', platform: 'android', appVersion: '0.8.0', consentAcceptedAt: new Date().toISOString() })).json.deviceToken;
  const now = Date.now();
  const iso = (minsAgo) => new Date(now - minsAgo * 60000).toISOString();

  // Chats: 2 conversations, ~300 each (exercise pagination), with in-app appTime.
  const convs = ['Sis Mercy', '🥳👸Mi Amor💍👑 a long name to test truncation on the row'];
  for (let c = 0; c < convs.length; c++) {
    let batch = [];
    for (let m = 0; m < 300; m++) {
      batch.push({ kind: 'message', capturedAt: iso(c * 300 + m), clientId: `c${c}m${m}`,
        payload: { app: 'com.whatsapp', text: `message ${m} that is long enough to wrap in the bubble nicely`,
          sender: m % 2 ? 'You' : convs[c], source: 'chat', direction: m % 2 ? 'out' : 'in', conversation: convs[c], appTime: `${(m%12)+1}:${String(m%60).padStart(2,'0')} p.m.` } });
      if (batch.length === 200) { await post('/v1/events/batch', dtok, { events: batch }); batch = []; }
    }
    if (batch.length) await post('/v1/events/batch', dtok, { events: batch });
  }
  // DEDUP check: send the SAME chat message twice (different clientId) -> second must be deduped.
  const dupMsg = { kind: 'message', capturedAt: iso(5), payload: { app: 'com.whatsapp', text: 'duplicate line', sender: 'You', source: 'chat', direction: 'out', conversation: 'Sis Mercy', appTime: '3:03 p.m.' } };
  const d1 = await post('/v1/events', dtok, { ...dupMsg, clientId: 'dupA' });
  const d2 = await post('/v1/events', dtok, { ...dupMsg, clientId: 'dupB' });
  check(d1.json.deduped === false && d2.json.deduped === true, 'dedup: identical chat message (same text+appTime+chat) stored once');

  // Alerts (notifications), calls, location, app_usage, status
  await post('/v1/events/batch', dtok, { events: Array.from({ length: 6 }, (_, i) => ({ kind: 'message', capturedAt: iso(i), clientId: `n${i}`, payload: { app: 'com.whatsapp', text: `alert number ${i}`, sender: 'Mum', source: 'notification' } })) });
  await post('/v1/events/batch', dtok, { events: Array.from({ length: 4 }, (_, i) => ({ kind: 'call', capturedAt: iso(i * 10), clientId: `call${i}`, payload: { name: `Caller ${i}`, number: `+234800000000${i}`, direction: i % 2 ? 'out' : 'in', durationSec: 30 + i } })) });
  // A WhatsApp (VoIP) call — no number, app-tagged, missed — to prove in-app calls show in Calls.
  await post('/v1/events', dtok, { kind: 'call', capturedAt: iso(3), clientId: 'wacall1', payload: { name: 'Sis Mercy', direction: 'missed', durationSec: 0, app: 'com.whatsapp' } });
  await post('/v1/events/batch', dtok, { events: Array.from({ length: 8 }, (_, i) => ({ kind: 'location', capturedAt: iso(i * 5), clientId: `loc${i}`, payload: { lat: 7.26 + i * 0.001, lon: 5.15 + i * 0.001, accuracyM: 12, ...(i === 0 ? { place: 'Ikeja, Lagos' } : {}) } })) });
  await post('/v1/events/batch', dtok, { events: [{ kind: 'app_usage', capturedAt: iso(1), clientId: 'u1', payload: { packageName: 'com.whatsapp', foregroundMs: 600000 } }] });
  await post('/v1/events', dtok, { kind: 'status', capturedAt: iso(1), payload: { appVersion: '0.8.0', permissions: { accessibilityRunning: true, notificationsRunning: true, timeZone: 'Africa/Lagos', country: 'NG' } } });
  // Watchlist: a term that matches the "Sis Mercy" conversation (today's chats), so the nav badge
  // and the all-terms browse view have something to show.
  await post(`/v1/devices/${deviceId}/watch-terms`, acct, { term: 'Mercy' });

  // Geofence: a "School" zone, then an outside fix (seeds state) and an inside fix (fires "enter").
  // Sent as two ordered single POSTs so detection sees outside -> inside.
  await post(`/v1/devices/${deviceId}/geofences`, acct, { name: 'School', lat: 6.5244, lon: 3.3792, radiusM: 200 });
  await post('/v1/events', dtok, { kind: 'location', capturedAt: iso(20), clientId: 'gloc_out', payload: { lat: 6.60, lon: 3.35 } });
  await post('/v1/events', dtok, { kind: 'location', capturedAt: iso(2), clientId: 'gloc_in', payload: { lat: 6.5244, lon: 3.3792, place: 'School, Lagos' } });

  // Second device with a distinct conversation, for the device-switch state-leak regression:
  // switching devices in the SPA must never show the first device's chats on the second.
  const second = (await post('/v1/devices', acct, { name: 'Second phone' })).json;
  const dtok2 = (await post('/v1/pairing', null, { pairCode: second.pairCode, deviceName: 'Second phone', platform: 'android', appVersion: '0.8.0', consentAcceptedAt: new Date().toISOString() })).json.deviceToken;
  await post('/v1/events', dtok2, { kind: 'message', capturedAt: iso(1), clientId: 'second1',
    payload: { app: 'com.whatsapp', text: 'only on the second device', sender: 'Second Contact', source: 'chat', direction: 'in', conversation: 'Second Contact', appTime: '4:04 p.m.' } });
  return { email, password, deviceId, secondDeviceId: second.deviceId, acct, dtok };
}

async function noOverflow(page, label) {
  const o = await page.evaluate(() => ({ sw: document.documentElement.scrollWidth, iw: window.innerWidth }));
  check(o.sw <= o.iw + 1, `${label}: no horizontal overflow (${o.sw} <= ${o.iw})`);
}

(async () => {
  const { email, password, deviceId, secondDeviceId, acct, dtok } = await seed();

  // Media pipeline round-trip: the device uploads a file, the parent streams it back byte-for-byte.
  const sample = Buffer.from('ANDSV-TEST-AUDIO-BYTES-\u0001\u0002\u0003', 'utf8');
  const up = await fetch(BASE + '/v1/media', {
    method: 'POST',
    headers: { 'content-type': 'application/octet-stream', authorization: 'Bearer ' + dtok, 'x-media-type': 'call', 'x-name': 'Sis Mercy', 'x-app': 'com.whatsapp', 'x-client-id': 'media1' },
    body: sample,
  });
  const upJson = await up.json().catch(() => ({}));
  check(up.status === 201 && !!upJson.id, 'media: device upload is accepted and stored');
  const back = await fetch(BASE + `/v1/devices/${deviceId}/media/${upJson.id}`, { headers: { authorization: 'Bearer ' + acct } });
  const backBuf = Buffer.from(await back.arrayBuffer());
  check(back.status === 200 && backBuf.equals(sample), 'media: parent streams the exact file back');
  // A media event shows up in the device event stream (so the dashboard can list it).
  const mediaEvents = await (await fetch(BASE + `/v1/devices/${deviceId}/events?kind=media`, { headers: { authorization: 'Bearer ' + acct } })).json();
  check((mediaEvents.events || []).some(e => e.payload.mediaType === 'call' && e.payload.name === 'Sis Mercy'), 'media: a media event is recorded with its metadata');
  // Another account cannot fetch this device's media.
  const other = (await post('/v1/accounts', null, { email: `x${Date.now()}@example.com`, password: 'supersecret123' })).json.token;
  const denied = await fetch(BASE + `/v1/devices/${deviceId}/media/${upJson.id}`, { headers: { authorization: 'Bearer ' + other } });
  check(denied.status === 404, 'media: another account is denied (404)');

  const b = await chromium.launch({ args: ['--no-sandbox'] });
  const page = await b.newPage({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2 });
  const errs = []; page.on('pageerror', e => errs.push('' + e));

  // Login (server selector comes only from the owner-signed list: a tampered
  // higher-version list served by every known server must be rejected, the bundled
  // Cloudflare + AWS list stays, and there is no add/remove server UI)
  await page.route('**/v1/server-list', (route) => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({
      version: 99,
      servers: [{ id: 'evil', name: 'Evil (main)', url: 'https://evil.example.com', role: 'main' }],
      signature: 'QOyIPAPJB6yH9eM6u/N90rqxeojggAvHAu0UBkkLv/hISCD2gVKnFE8vM1L3/8h3BUINJyQYHIRB59+ADqonAQ==',
    }),
  }));
  await page.goto(BASE + '/login', { waitUntil: 'networkidle' });
  await sleep(800);
  check(await page.locator('[data-testid=server-select]').count() === 1, 'server: selector shows on login');
  const serverOptions = await page.locator('[data-testid=server-select] option').evaluateAll(
    (opts) => opts.map((o) => `${o.value}:${o.textContent.trim()}`));
  check(serverOptions.join('|') === 'cloudflare:Cloudflare (main)|aws:AWS (mirror)',
    `server: switcher shows only the signed Cloudflare + AWS list, tampered list rejected (${serverOptions.join('|')})`);
  check(await page.locator('[data-testid=server-add-open], [data-testid=server-add], [data-testid=server-remove]').count() === 0,
    'server: no add/remove server UI on login');
  await page.unroute('**/v1/server-list');
  // AWS choice persists across reload, then back to Cloudflare.
  await page.selectOption('[data-testid=server-select]', 'aws');
  await page.reload({ waitUntil: 'networkidle' });
  check(await page.locator('[data-testid=server-select]').inputValue() === 'aws', 'server: AWS selection persists across reload');
  await page.selectOption('[data-testid=server-select]', 'cloudflare');
  await page.fill('input[name=email]', email); await page.fill('input[name=password]', password);
  await page.click('button[type=submit]');
  await page.waitForURL('**/devices', { timeout: 10000 }).catch(() => {});
  check(page.url().includes('/devices'), 'login: reaches the devices list');
  await page.waitForSelector('.device-card', { timeout: 8000 }).catch(() => {});
  check(await page.locator('.device-card').count() >= 1, 'devices: the paired device card shows');
  // A freshly-active device must NOT raise the "gone quiet" alert (no false alarms).
  check(await page.locator('[data-testid=quiet-banner]').count() === 0, 'check-in: active device shows no quiet banner');

  // Chats: masthead hidden, list from the top
  await page.goto(BASE + `/devices/${deviceId}?tab=chats`, { waitUntil: 'networkidle' });
  let n = 0; for (let i = 0; i < 40; i++) { n = await page.locator('[data-testid=conv-list] .conv-row').count(); if (n >= 2) break; await sleep(500); }
  check(n >= 2, `chats: conversations load (${n})`);
  check(await page.locator('.masthead').count() === 0, 'chats: device masthead is hidden');
  await noOverflow(page, 'chats list');

  // Open a thread -> messages + header divider + URL
  await page.locator('[data-testid=conv-list] .conv-row').first().click();
  await page.waitForSelector('[data-testid=chat-thread]', { timeout: 5000 }).catch(() => {});
  check(page.url().includes('conv='), 'chats: opening a chat sets conv in the URL');
  const hdrBorder = await page.evaluate(() => { const h = document.querySelector('.thread-head'); return h ? getComputedStyle(h).borderBottomWidth : '0px'; });
  check(hdrBorder !== '0px', `chats: thread header has a divider (${hdrBorder})`);
  check(await page.locator('[data-testid=chat-thread] .msg-text, [data-testid=chat-thread] .bubble').count() > 0, 'chats: thread shows messages');
  await noOverflow(page, 'chat thread');
  await page.goBack(); await sleep(600);
  check(await page.locator('[data-testid=conv-list]').count() > 0 && !page.url().includes('conv='), 'chats: Back returns to the chat list');

  // Device-switch regression: switch via the drawer (SPA navigation, no page reload) and make
  // sure none of the first device's conversations leak into the second device's chat list.
  await page.locator('.m-hamburger').click();
  await page.waitForSelector('.m-drawer', { timeout: 3000 }).catch(() => {});
  await page.locator('.m-drawer-device', { hasText: 'Second phone' }).click();
  await page.waitForURL(`**/devices/${secondDeviceId}**`, { timeout: 5000 }).catch(() => {});
  let secondLoaded = false;
  for (let i = 0; i < 20; i++) {
    if (await page.locator('[data-testid=conv-list]').getByText('Second Contact').count() > 0) { secondLoaded = true; break; }
    await sleep(500);
  }
  check(secondLoaded, 'device switch: second device chats load');
  check(await page.locator('[data-testid=conv-list]').getByText('Sis Mercy').count() === 0,
    'device switch: first device chats do not leak into second device');
  // Switch back for the rest of the suite.
  await page.locator('.m-hamburger').click();
  await page.waitForSelector('.m-drawer', { timeout: 3000 }).catch(() => {});
  await page.locator('.m-drawer-device', { hasText: 'Kid phone' }).click();
  await page.waitForURL(`**/devices/${deviceId}**`, { timeout: 5000 }).catch(() => {});

  // Mobile nav: hamburger drawer
  await page.goto(BASE + `/devices/${deviceId}?tab=today`, { waitUntil: 'networkidle' });
  await sleep(500);
  check(await page.locator('.m-hamburger').isVisible().catch(() => false), 'mobile: hamburger top bar shows');
  check((await page.locator('.m-topbar').evaluate(el => getComputedStyle(el).position).catch(() => '')) === 'fixed', 'mobile: top bar is fixed');
  check(!(await page.locator('.device-nav-more').first().isVisible().catch(() => false)), 'mobile: More button is gone from the bottom bar');
  check(!(await page.locator('.masthead').first().isVisible().catch(() => false)), 'mobile: device masthead hidden');
  await page.locator('.m-hamburger').click();
  await page.waitForSelector('.m-drawer', { timeout: 3000 }).catch(() => {});
  check(await page.locator('.m-drawer').isVisible().catch(() => false), 'mobile: hamburger opens the drawer');
  check(await page.locator('.m-drawer').getByText('Sign out').count() > 0, 'drawer: has Sign out');
  check(await page.locator('.m-drawer').getByText('Watchlist').count() > 0, 'drawer: has secondary sections');
  check(await page.locator('.m-drawer-device').count() >= 1, 'drawer: device switcher lists the device');
  await page.locator('.m-drawer-item', { hasText: 'Setup' }).first().click();
  await sleep(500);
  check(page.url().includes('tab=setup'), 'drawer: tapping Setup navigates to that section');


  // Alerts
  await page.goto(BASE + `/devices/${deviceId}?tab=notifications`, { waitUntil: 'networkidle' });
  await sleep(1500);
  check(await page.locator('[data-testid=notif-list] .message-item, [data-testid=notifications] .message-item').count() > 0, 'alerts: notifications show');
  await noOverflow(page, 'alerts');

  // Calls
  await page.goto(BASE + `/devices/${deviceId}?tab=calls`, { waitUntil: 'networkidle' });
  await sleep(800);
  check((await page.locator('text=Caller').count()) > 0 || (await page.locator('.panel').count()) > 0, 'calls: calls panel renders');
  check(await page.locator('.call-app', { hasText: 'WhatsApp call' }).count() > 0, 'calls: WhatsApp (VoIP) call shows with its app label');
  await noOverflow(page, 'calls');

  // Location
  await page.goto(BASE + `/devices/${deviceId}?tab=location`, { waitUntil: 'networkidle' });
  await sleep(800);
  check(await page.locator('.panel').count() > 0, 'location: panel renders');
  const locText = await page.locator('[data-testid=latest-loc]').innerText().catch(() => '');
  check(/Ikeja, Lagos/.test(locText), 'location: shows the reverse-geocoded place name');
  check(/within 12 m/.test(locText), 'location: shows the accuracy radius');
  check(await page.locator('[data-testid=latest-loc] .maps-link').count() > 0, 'location: has an Open in Google Maps link');
  check(await page.locator('.map-expand').count() > 0, 'location: map has a full-screen button');
  check(await page.locator('[data-testid=loc-history] .loc-hist-main').count() > 0, 'location: history rows are clickable (show on map)');
  // Geofences: detection via API, plus the safe-zones panel and the activity log.
  const gf = await (await fetch(BASE + `/v1/devices/${deviceId}/events?kind=geofence`, { headers: H(acct) })).json();
  check((gf.events || []).some(x => x.payload.transition === 'enter' && x.payload.zoneName === 'School'),
    'geofence: entering a zone is detected and logged server-side');
  check(await page.locator('[data-testid=safe-zones]').count() > 0, 'geofence: safe-zones panel renders');
  check(await page.locator('.zone-item', { hasText: 'School' }).count() > 0, 'geofence: the created zone is listed');
  check(await page.locator('[data-testid=zone-activity] .zone-enter').count() > 0, 'geofence: activity log shows the enter');
  check(await page.locator('[data-testid=zone-banner]').count() > 0, 'geofence: a recent crossing shows a banner');
  await noOverflow(page, 'location');

  // Media tab: the uploaded call recording shows in the gallery.
  await page.goto(BASE + `/devices/${deviceId}?tab=media`, { waitUntil: 'networkidle' });
  await sleep(800);
  check(await page.locator('[data-testid=media]').count() > 0, 'media: panel renders');
  check(await page.locator('[data-testid=media-subtabs] .media-subtab').count() === 5, 'media: has Photos / Videos / Voice / Call / Documents sub-tabs');
  // The seeded call recording lives under the "Call recordings" sub-tab now.
  await page.locator('.media-subtab', { hasText: 'Call recordings' }).click();
  await sleep(400);
  check(await page.locator('[data-testid=media-audio]').getByText('Sis Mercy').count() > 0, 'media: call recording shows under its own sub-tab');
  check(await page.locator('[data-testid=recordings-warn]').count() === 0, 'media: no "missing recordings" warning when a recording exists');
  await noOverflow(page, 'media');

  // Capture settings: defaults, parent update, and the phone reads them back.
  const devBefore = await (await fetch(BASE + `/v1/devices/${deviceId}`, { headers: H(acct) })).json();
  check(devBefore.device?.captureSettings?.mediaWifiOnly === true, 'capture: device has default settings (wifi-only on)');
  const putJson = await (await fetch(BASE + `/v1/devices/${deviceId}/rules`, { method: 'PUT', headers: H(acct), body: JSON.stringify({ captureSettings: { mediaWifiOnly: false, capturePhotos: true, captureVoice: false, captureCalls: true, captureDocuments: true, maxMediaMb: 10 } }) })).json();
  check(putJson.captureSettings?.mediaWifiOnly === false && putJson.captureSettings?.maxMediaMb === 10, 'capture: a settings update persists');
  const rules = await (await fetch(BASE + '/v1/rules', { headers: { authorization: 'Bearer ' + dtok } })).json();
  check(rules.captureSettings?.captureVoice === false, 'capture: the phone reads updated settings via /v1/rules');
  await page.goto(BASE + `/devices/${deviceId}?tab=settings`, { waitUntil: 'networkidle' });
  await sleep(600);
  check(await page.locator('[data-testid=capture-settings]').count() > 0, 'capture: settings panel renders in the Settings tab');
  check(await page.locator('[data-testid=hidden-notifications]').count() > 0, 'settings: hidden notifications panel renders in the Settings tab');
  await page.goto(BASE + `/devices/${deviceId}?tab=device`, { waitUntil: 'networkidle' });
  await sleep(600);
  check(await page.locator('[data-testid=capture-settings]').count() === 0, 'device: capture settings no longer on the Device tab');
  // Signed server list is read-only here: both servers with roles, no mirror add/remove.
  check(await page.locator('[data-testid=server-list]').count() === 1, 'server: read-only signed server list panel renders');
  check((await page.locator('[data-testid=server-row-cloudflare]').innerText()).includes('Cloudflare (main)'),
    'server: panel lists Cloudflare as main');
  check((await page.locator('[data-testid=server-row-aws]').innerText()).includes('AWS (mirror)'),
    'server: panel lists AWS as mirror');
  check(await page.locator('[data-testid=mirror-add], [data-testid=mirror-name], [data-testid=mirror-url], [data-testid=mirror-code], [data-testid^=mirror-remove-], [data-testid=server-add-open]').count() === 0,
    'server: no mirror add/remove UI in the Device tab');
  check(await page.locator('[data-testid=local-cache]').count() > 0, 'cache: local cache panel renders (on by default)');
  await sleep(1500);
  await page.reload({ waitUntil: 'networkidle' });
  await sleep(800);
  check(await page.locator('[data-testid=local-cache]').getByText('Saved in this browser').count() > 0, 'cache: snapshot saved and restored after reload');
  await noOverflow(page, 'device');

  // Today + reload-stays-on-tab
  await page.goto(BASE + `/devices/${deviceId}?tab=today`, { waitUntil: 'networkidle' });
  await sleep(800);
  check(await page.locator('[data-testid=today]').count() > 0, 'today: panel renders');
  await noOverflow(page, 'today');
  await page.goto(BASE + `/devices/${deviceId}?tab=alerts`, { waitUntil: 'networkidle' });
  await page.reload({ waitUntil: 'networkidle' });
  check(page.url().includes('tab=alerts'), 'reload: stays on the same tab');

  // Watchlist: all-terms API union + badge + day filter
  const wmAll = await (await fetch(BASE + `/v1/devices/${deviceId}/watch-matches`, { headers: H(acct) })).json();
  check(wmAll.totalMatches > 0, `watchlist: all-terms query returns matches (${wmAll.totalMatches})`);
  const firstMatch = (wmAll.groups || []).flatMap(g => g.matches)[0];
  check(!!firstMatch && firstMatch.term === 'Mercy', 'watchlist: each match carries the term it hit');

  await page.goto(BASE + `/devices/${deviceId}?tab=watchlist`, { waitUntil: 'networkidle' });
  await sleep(800);
  check(await page.locator('[data-testid=watchlist]').count() > 0, 'watchlist: panel renders');
  check(await page.locator('.wl-chip.all').count() === 1, 'watchlist: an "All" terms chip is present');
  // Day filter present and defaulting to a specific day (today), not "all".
  const daySel = page.locator('[data-testid=watchlist] .day-select select');
  check(await daySel.count() === 1, 'watchlist: a day filter is present');
  check((await daySel.inputValue()) !== 'all', 'watchlist: day filter defaults to a day (today), not All days');
  // Matches visible for today, then still visible after switching to All days (browse, no reset).
  for (let i = 0; i < 20 && await page.locator('[data-testid=wl-results]').count() === 0; i++) await sleep(300);
  check(await page.locator('[data-testid=wl-results] .wl-group').count() > 0, 'watchlist: today\'s matches show in the All view');
  await daySel.selectOption('all');
  await sleep(400);
  check(await page.locator('[data-testid=wl-results] .wl-group').count() > 0, 'watchlist: All days keeps matches browsable');
  await noOverflow(page, 'watchlist');
  // Badge: the Watchlist nav item shows today's count (seen via the mobile drawer).
  await page.locator('.m-hamburger').click();
  await page.waitForSelector('.m-drawer', { timeout: 3000 }).catch(() => {});
  const wlItem = page.locator('.m-drawer-item', { hasText: 'Watchlist' }).first();
  check(await wlItem.locator('.nav-count').count() > 0, 'watchlist: nav badge shows today\'s match count');
  await page.keyboard.press('Escape').catch(() => {});

  // Cache guard: a failed seed checkpoint must not persist an empty snapshot.
  await page.evaluate(() => new Promise((res) => { const r = indexedDB.deleteDatabase('andsv-dashboard-cache'); r.onsuccess = r.onerror = r.onblocked = () => res(); }));
  await page.route('**/sync?checkpoint=1*', (route) => route.abort());
  await page.goto(BASE + `/devices/${deviceId}?tab=device`, { waitUntil: 'networkidle' });
  await sleep(2500);
  check(await page.locator('[data-testid=local-cache]').getByText('Saved in this browser').count() === 0, 'cache: failed seed is not saved as a valid cache');
  await page.unroute('**/sync?checkpoint=1*');
  await page.reload({ waitUntil: 'networkidle' });
  await sleep(2500);
  check(await page.locator('[data-testid=local-cache]').getByText('Saved in this browser').count() > 0, 'cache: re-seeds and saves after checkpoint recovers');

  check(errs.length === 0, 'no uncaught page errors' + (errs.length ? ': ' + errs.join(' | ') : ''));
  await b.close();
  console.log('\n' + (failed ? `=== FULL E2E FAILED (${failed}) ===` : '=== FULL E2E PASSED ==='));
  process.exit(failed ? 1 : 0);
})();
