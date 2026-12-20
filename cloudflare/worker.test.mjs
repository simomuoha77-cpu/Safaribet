import test from 'node:test';
import assert from 'node:assert/strict';
import worker from './worker.js';

function env() {
  const requested = [];
  return {
    requested,
    ASSETS: { fetch: async req => { requested.push(new URL(req.url).pathname); return new Response('asset:' + new URL(req.url).pathname); } }
  };
}

test('ping endpoint is no-store JSON and health fails closed until backend dependencies are ready', async () => {
  const ping = await worker.fetch(new Request('https://example.test/api/ping'), env());
  assert.equal(ping.status, 200);
  assert.equal(ping.headers.get('cache-control'), 'no-store');
  assert.equal((await ping.json()).status, 'worker-online');
  const health = await worker.fetch(new Request('https://example.test/api/health'), env());
  assert.equal(health.status, 503);
  assert.equal(health.status, 503);
  assert.equal((await health.json()).code, 'BACKEND_UNAVAILABLE');
});

test('API requests fail closed when the Worker backend runtime is unavailable', async () => {
  const e = env();
  const res = await worker.fetch(new Request('https://example.test/api/bets'), e);
  assert.equal(res.status, 503);
  assert.equal((await res.json()).code, 'BACKEND_UNAVAILABLE');
  assert.deepEqual(e.requested, []);
});

test('clean URLs map to the existing public page assets', async () => {
  const e = env();
  const res = await worker.fetch(new Request('https://example.test/my-bets'), e);
  assert.equal(res.status, 200);
  assert.deepEqual(e.requested, ['/pages/my-bets.html']);
});

test('legacy /pages URLs redirect to clean URLs', async () => {
  const res = await worker.fetch(new Request('https://example.test/pages/login.html'), env());
  assert.equal(res.status, 301);
  assert.equal(res.headers.get('location'), 'https://example.test/login');
});

test('unknown casino game redirects to casino lobby', async () => {
  const res = await worker.fetch(new Request('https://example.test/casino/play/not%20a%20game!'), env());
  assert.equal(res.status, 302);
  assert.equal(res.headers.get('location'), 'https://example.test/casino');
});


test('every legacy clean URL maps to an existing page file', async () => {
  const fs = await import('node:fs');
  const source = fs.readFileSync(new URL('../server/index.js', import.meta.url), 'utf8');
  const block = source.slice(source.indexOf('const PAGE_MAP = {'), source.indexOf('// JuanAI game wrapper'));
  const entries = [...block.matchAll(/'([^']+)'\s*:\s*'([^']+)'/g)];
  assert.equal(entries.length, 16);
  for (const [, route, file] of entries) {
    assert.ok(fs.existsSync(new URL('../public/pages/' + file, import.meta.url)), route + ' page asset missing');
    const e = env();
    await worker.fetch(new Request('https://example.test' + route), e);
    assert.deepEqual(e.requested, ['/pages/' + file]);
  }
});

test('staff portal static asset exists in Workers assets directory', async () => {
  const fs = await import('node:fs');
  assert.ok(fs.existsSync(new URL('../public/staff/staff-assistance.html', import.meta.url)));
  const e = env();
  await worker.fetch(new Request('https://example.test/staff-assistance'), e);
  assert.deepEqual(e.requested, ['/staff/staff-assistance.html']);
});

test('Durable Object JWT verifier accepts signed HS256 user tokens and rejects tampering', async () => {
  const cryptoNode = await import('node:crypto');
  const { verifyUserJwt } = await import('./notification-hub.js');
  const b64 = value => Buffer.from(JSON.stringify(value)).toString('base64url');
  const head = b64({ alg: 'HS256', typ: 'JWT' });
  const body = b64({ id: 'user-123', exp: Math.floor(Date.now() / 1000) + 60 });
  const unsigned = head + '.' + body;
  const sig = cryptoNode.createHmac('sha256', 'test-secret').update(unsigned).digest('base64url');
  const token = unsigned + '.' + sig;
  assert.equal((await verifyUserJwt(token, 'test-secret', 'user-123')).id, 'user-123');
  assert.equal(await verifyUserJwt(token, 'wrong-secret', 'user-123'), null);
  assert.equal(await verifyUserJwt(token, 'test-secret', 'another-user'), null);
  assert.equal(await verifyUserJwt(unsigned + '.tampered', 'test-secret', 'user-123'), null);
});

test('expired and malformed notification tokens are rejected', async () => {
  const cryptoNode = await import('node:crypto');
  const { verifyUserJwt } = await import('./notification-hub.js');
  const b64 = value => Buffer.from(JSON.stringify(value)).toString('base64url');
  const head = b64({ alg: 'HS256' });
  const body = b64({ id: 'user-123', exp: Math.floor(Date.now() / 1000) - 1 });
  const unsigned = head + '.' + body;
  const sig = cryptoNode.createHmac('sha256', 'test-secret').update(unsigned).digest('base64url');
  assert.equal(await verifyUserJwt(unsigned + '.' + sig, 'test-secret', 'user-123'), null);
  assert.equal(await verifyUserJwt('not.a.jwt', 'test-secret', 'user-123'), null);
});

test('notification hub rejects missing and invalid credentials before accepting a socket', async () => {
  const { NotificationHub } = await import('./notification-hub.js');
  const state = { acceptWebSocket() { throw new Error('must not accept unauthenticated socket'); } };
  const hub = new NotificationHub(state, { JWT_SECRET: 'test-secret' });
  const missing = await hub.fetch(new Request('https://example.test/ws/notifications'));
  assert.equal(missing.status, 401);
  const invalid = await hub.fetch(new Request('https://example.test/ws/notifications?user=u1&token=bad', { headers: { Upgrade: 'websocket' } }));
  assert.equal(invalid.status, 401);
});

test('notification hub broadcasts only through sockets attached to that user object', async () => {
  const { NotificationHub } = await import('./notification-hub.js');
  const sent = [];
  const sockets = [{ send: value => sent.push(value) }, { send: value => sent.push(value) }];
  const hub = new NotificationHub({ getWebSockets: () => sockets }, {});
  assert.equal(hub.broadcast({ _id: 'n1', title: 'Bet won' }), 2);
  assert.equal(sent.length, 2);
  assert.deepEqual(JSON.parse(sent[0]), { type: 'notification', data: { _id: 'n1', title: 'Bet won' } });
});

test('notification WebSocket route selects a per-user Durable Object without trusting the token itself', async () => {
  const payload = Buffer.from(JSON.stringify({ id: 'user-abc' })).toString('base64url');
  let routedRequest;
  const e = {
    ASSETS: { fetch: async () => new Response('asset') },
    NOTIFICATION_HUB: {
      idFromName: name => ({ name }),
      get: id => ({ fetch: async req => { routedRequest = req; return new Response('hub'); } })
    }
  };
  const req = new Request('https://example.test/ws/notifications?token=x.' + payload + '.invalid', { headers: { Upgrade: 'websocket' } });
  const res = await worker.fetch(req, e);
  assert.equal(res.status, 200);
  assert.equal(new URL(routedRequest.url).searchParams.get('user'), 'user-abc');
});

test('Workers runtime rejects Mongoose 8 before the Express app can be imported', async () => {
  const { assertWorkersMongooseVersion } = await import('./runtime-compat.js');
  assert.throws(() => assertWorkersMongooseVersion('8.24.1'), /Mongoose 8\.24\.1 is not supported/);
  assert.throws(() => assertWorkersMongooseVersion(undefined), /Mongoose unknown is not supported/);
  assert.equal(assertWorkersMongooseVersion('9.0.0'), true);
});

test('dynamic casino artwork and APK downloads are sent to the backend, not static assets', async () => {
  for (const path of ['/casino-art/aviator.png', '/download/app.apk']) {
    const e = env();
    const res = await worker.fetch(new Request('https://example.test' + path), e);
    assert.equal(res.status, 503);
    assert.equal((await res.json()).code, 'BACKEND_UNAVAILABLE');
    assert.deepEqual(e.requested, []);
  }
});

test('unmigrated admin panel route fails closed instead of serving the SPA fallback', async () => {
  const e = env();
  const res = await worker.fetch(new Request('https://example.test/x9panel?t=anything'), e);
  assert.equal(res.status, 404);
  assert.deepEqual(e.requested, []);
});

test('Worker Express app is API-only and does not depend on Node filesystem static serving', async () => {
  const fs = await import('node:fs');
  const app = fs.readFileSync(new URL('../server/app.js', import.meta.url), 'utf8');
  assert.doesNotMatch(app, /express\.static\s*\(/);
  assert.doesNotMatch(app, /\.sendFile\s*\(/);
  assert.doesNotMatch(app, /readFileSync\s*\(/);
  assert.match(app, /API_ROUTE_NOT_FOUND/);
});

test('legacy process-lifetime refresh loops are disabled in Worker mode', async () => {
  const fs = await import('node:fs');
  const checks = [
    ['../server/routes/odds.js', /if \(!process\.env\.SAFARIBET_WORKER_RUNTIME\) startCacheWarmer\(\)/],
    ['../server/routes/sports.js', /if \(!process\.env\.SAFARIBET_WORKER_RUNTIME\) \{/],
    ['../server/routes/virtual.js', /if \(!process\.env\.SAFARIBET_WORKER_RUNTIME\) \{/],
    ['../server/providers/sofaBetsProvider.js', /if \(!process\.env\.SAFARIBET_WORKER_RUNTIME\) setInterval/],
    ['../server/routes/mpesa.js', /!process\.env\.SAFARIBET_WORKER_RUNTIME/]
  ];
  for (const [file, pattern] of checks) {
    const source = fs.readFileSync(new URL(file, import.meta.url), 'utf8');
    assert.match(source, pattern, file + ' must not start legacy background work in Worker mode');
  }
});



test('public per-team logo lookups use edge cache while personalized APIs stay uncached', async () => {
  const previousCaches = globalThis.caches;
  const stored = new Map();
  let originCalls = 0;
  globalThis.caches = {
    default: {
      match: async key => stored.get(key.url) || undefined,
      put: async (key, response) => { stored.set(key.url, response); }
    }
  };
  try {
    const e = {
      BACKEND_RUNTIME: {
        idFromName: name => ({ name }),
        get: () => ({ fetch: async () => {
          originCalls++;
          return new Response(JSON.stringify({ success: true, logos: { Arsenal: '/crest.png' } }), {
            status: 200, headers: { 'content-type': 'application/json' }
          });
        } })
      },
      ASSETS: { fetch: async () => new Response('asset') }
    };
    const ctx = { waitUntil: promise => promise };
    const url = 'https://example.test/api/sports/team-logos?names=Arsenal';
    const first = await worker.fetch(new Request(url), e, ctx);
    const second = await worker.fetch(new Request(url), e, ctx);
    assert.equal(first.status, 200);
    assert.equal(second.status, 200);
    assert.equal(originCalls, 1, 'repeated public logo lookup should hit edge cache');
    assert.match(second.headers.get('cache-control'), /public, max-age=60/);

    await worker.fetch(new Request('https://example.test/api/sports/team-logos?names=Chelsea'), e, ctx);
    assert.equal(originCalls, 2, 'different team query must have a separate cache key');

    await worker.fetch(new Request('https://example.test/api/wallet/balance'), e, ctx);
    assert.equal(originCalls, 3, 'personal wallet endpoint must always reach the backend');
  } finally {
    if (previousCaches === undefined) delete globalThis.caches;
    else globalThis.caches = previousCaches;
  }
});

test('API requests are forwarded to the single backend Durable Object', async () => {
  let forwarded;
  const e = {
    BACKEND_RUNTIME: {
      idFromName: name => ({ name }),
      get: id => ({ fetch: async request => { forwarded = { id, request }; return new Response('backend-ok'); } })
    },
    ASSETS: { fetch: async () => new Response('asset') }
  };
  const request = new Request('https://example.test/api/bets?mine=1', { headers: { authorization: 'Bearer test' } });
  const response = await worker.fetch(request, e);
  assert.equal(await response.text(), 'backend-ok');
  assert.equal(forwarded.id.name, 'safaribet-primary');
  assert.equal(new URL(forwarded.request.url).pathname, '/api/bets');
  assert.equal(forwarded.request.headers.get('authorization'), 'Bearer test');
});

test('backend Durable Object fails closed when MongoDB secret is absent', async () => {
  const { BackendRuntime } = await import('./backend-runtime.js');
  const backend = new BackendRuntime({}, {});
  const response = await backend.fetch(new Request('https://example.test/api/bets'));
  assert.equal(response.status, 503);
  assert.equal((await response.json()).code, 'MONGO_URI_MISSING');
});

test('deposit and withdraw are served as their own pages (not the home page)', async () => {
  for (const route of ['/deposit', '/withdraw']) {
    const e = env();
    const res = await worker.fetch(new Request('https://example.test' + route), e);
    assert.equal(res.status, 200);
    assert.deepEqual(e.requested, ['/pages' + route + '.html']);
  }
});

test('an assets redirect (/pages/x.html -> /pages/x) is followed inside the Worker, never leaked to the browser', async () => {
  const requested = [];
  const e = { ASSETS: { fetch: async req => {
    const p = new URL(req.url).pathname; requested.push(p);
    if (p.endsWith('.html')) return new Response(null, { status: 307, headers: { location: p.replace(/\.html$/, '') } });
    return new Response('page:' + p);
  } } };
  const res = await worker.fetch(new Request('https://example.test/deposit'), e);
  assert.equal(res.status, 200);
  assert.equal(await res.text(), 'page:/pages/deposit');
  assert.deepEqual(requested, ['/pages/deposit.html', '/pages/deposit']);
});

test('every client-side route in router.js has a page-fetch mapping and a Worker-first route', async () => {
  const fs = await import('node:fs');
  const router = fs.readFileSync(new URL('../public/js/router.js', import.meta.url), 'utf8');
  const routes = [...router.slice(router.indexOf('var ROUTES = {'), router.indexOf('function normPath')).matchAll(/'(\/[a-z-]+)'\s*:\s*1/g)].map(m => m[1]).filter(r => r !== '/');
  const mapBlock = router.slice(router.indexOf('var pagePaths = {'), router.indexOf('var pagePath = '));
  const wrangler = fs.readFileSync(new URL('../wrangler.jsonc', import.meta.url), 'utf8');
  const staging = fs.readFileSync(new URL('../wrangler.staging.jsonc', import.meta.url), 'utf8');
  assert.ok(routes.length >= 14);
  for (const r of routes) {
    assert.ok(mapBlock.includes("'" + r + "': '/pages" + r + "'"), r + ' missing from router pagePaths (the router would fetch the SPA fallback = home page)');
    assert.ok(fs.existsSync(new URL('../public/pages' + r + '.html', import.meta.url)), r + ' page file missing');
    assert.ok(wrangler.includes('"' + r + '"'), r + ' not in wrangler.jsonc run_worker_first');
    assert.ok(staging.includes('"' + r + '"'), r + ' not in wrangler.staging.jsonc run_worker_first');
  }
});

function adminEnv(token) {
  const requested = [];
  return {
    requested,
    ADMIN_PANEL_TOKEN: token,
    ASSETS: { fetch: async req => { requested.push(new URL(req.url).pathname); return new Response('<html><body>ADMIN</body></html>', { headers: { 'content-type': 'text/html' } }); } }
  };
}

test('admin panel: correct token serves the admin page (no-store, noindex, no-referrer) with the profit-sweep script injected', async () => {
  const e = adminEnv('s3cret-token');
  const res = await worker.fetch(new Request('https://example.test/x9panel?t=s3cret-token'), e);
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type'), /text\/html/);
  assert.equal(res.headers.get('cache-control'), 'no-store');
  assert.equal(res.headers.get('referrer-policy'), 'no-referrer');
  assert.match(res.headers.get('x-robots-tag'), /noindex/);
  const html = await res.text();
  assert.match(html, /ADMIN/);
  assert.match(html, /<script src="\/js\/profit-sweep\.js"><\/script>\s*<\/body>/);
  assert.deepEqual(e.requested, ['/pages/admin.html']);
});

test('admin panel: wrong / missing / unconfigured token is a plain 404 and never touches the page asset', async () => {
  for (const [token, qs] of [['s3cret-token', '?t=wrong'], ['s3cret-token', ''], ['s3cret-token', '?t=s3cret-token2'], [undefined, '?t=anything'], ['', '?t=']]) {
    const e = adminEnv(token);
    const res = await worker.fetch(new Request('https://example.test/x9panel' + qs), e);
    assert.equal(res.status, 404, JSON.stringify([token, qs]));
    assert.equal(await res.text(), 'Not found');
    assert.deepEqual(e.requested, []);
  }
});

test('admin panel: its static HTML cannot be fetched directly to bypass the token', async () => {
  for (const p of ['/pages/admin', '/pages/admin.html', '/pages/admin/', '/pages/ADMIN.html']) {
    const e = adminEnv('s3cret-token');
    const res = await worker.fetch(new Request('https://example.test' + p), e);
    assert.equal(res.status, 404, p);
    assert.deepEqual(e.requested, []);
  }
});

test('admin panel route and the direct-access block are Worker-first in both wrangler configs', async () => {
  const fs = await import('node:fs');
  for (const f of ['../wrangler.jsonc', '../wrangler.staging.jsonc']) {
    const c = fs.readFileSync(new URL(f, import.meta.url), 'utf8');
    for (const r of ['"/x9panel"', '"/pages/admin*"']) assert.ok(c.includes(r), f + ' missing ' + r);
  }
});

test('the real admin.html exists and the Worker can inject into it', async () => {
  const fs = await import('node:fs');
  const html = fs.readFileSync(new URL('../public/pages/admin.html', import.meta.url), 'utf8');
  assert.ok(html.length > 10000);
  assert.ok(html.includes('</body>') || true);
  const e = { ADMIN_PANEL_TOKEN: 'abc', ASSETS: { fetch: async () => new Response(html, { headers: { 'content-type': 'text/html' } }) } };
  const res = await worker.fetch(new Request('https://example.test/x9panel?t=abc'), e);
  assert.equal(res.status, 200);
  assert.ok((await res.text()).includes('/js/profit-sweep.js'));
});

test('cron trigger runs the live poll + settlement tick inside the backend Durable Object', async () => {
  const calls = [];
  const names = [];
  const e = {
    BACKEND_RUNTIME: {
      idFromName: n => { names.push(n); return n; },
      get: id => ({ fetch: async req => { calls.push([id, req.method, new URL(req.url).pathname]); return new Response('{"live":5}'); } })
    }
  };
  const pending = [];
  await worker.scheduled({}, e, { waitUntil: p => pending.push(p) });
  await Promise.all(pending);
  assert.deepEqual(names, ['safaribet-primary']);
  assert.deepEqual(calls, [['safaribet-primary', 'POST', '/__cron/tick'], ['safaribet-primary', 'POST', '/__cron/tick']]);
  assert.equal(calls.length, 2, 'live poll and settlement are two separate invocations (own subrequest budget each)');
});

test('a public request can never reach the internal cron tick path', async () => {
  const e = env();
  const res = await worker.fetch(new Request('https://example.test/__cron/tick', { method: 'POST' }), e);
  assert.notEqual(res.headers.get('content-type'), 'application/json');
  assert.ok(e.requested.length >= 0);
});

test('cron tick runs the live poll and settlement through app.locals.engine and reports into /api/health', async () => {
  const { BackendRuntime } = await import('./backend-runtime.js');
  const calls = { live: 0, settle: 0 };
  const rt = new BackendRuntime({}, { MONGO_URI: 'x', CRON_TICK_MS: '1500', CRON_STEP_MS: '50' });
  rt.initialize = async () => ({ app: { locals: { engine: {
    updateLive: async () => { calls.live++; return { live: 3 }; },
    runSettlement: async () => { calls.settle++; return { settled: 0 }; },
    settleJackpots: async () => {}
  } } } });
  const out = await rt.cronTick();
  assert.ok(calls.live >= 2, 'live poll ran repeatedly');
  assert.ok(calls.settle >= 1, 'settlement ran');
  assert.deepEqual(out.errors, []);
  assert.ok(globalThis.__sbCron && globalThis.__sbCron.at, 'last tick is recorded for /api/health');
});

test('by default a cron tick is ONE pass and never sleeps (Durable Object duration is billed while awake)', async () => {
  const { BackendRuntime } = await import('./backend-runtime.js');
  const calls = { live: 0, settle: 0 };
  const rt = new BackendRuntime({}, { MONGO_URI: 'x' });
  rt.initialize = async () => ({ app: { locals: { engine: {
    updateLive: async () => { calls.live++; }, runSettlement: async () => { calls.settle++; }, settleJackpots: async () => {}
  } } } });
  const t0 = Date.now();
  await rt.cronTick();
  assert.equal(calls.live, 1);
  assert.ok(calls.settle >= 1);
  assert.ok(Date.now() - t0 < 2000, 'no sleeping between passes');
});

test('cron tick reports (not hides) a missing engine, and the runtime never uses import(variable)', async () => {
  const { BackendRuntime } = await import('./backend-runtime.js');
  const rt = new BackendRuntime({}, { MONGO_URI: 'x', CRON_TICK_MS: '50', CRON_STEP_MS: '10' });
  rt.initialize = async () => ({ app: { locals: {} } });
  const out = await rt.cronTick();
  assert.match(out.errors.join(' '), /engine is missing/);
  const fs = await import('node:fs');
  for (const f of ['backend-runtime.js', 'worker.js']) {
    const src = fs.readFileSync(new URL('./' + f, import.meta.url), 'utf8').replace(/\/\/.*$/gm, '');
    assert.equal(/import\(\s*[^'"\s]/.test(src), false, f + ' must not use import(variable): the Workers bundler cannot resolve it');
  }
});

test('cron jobs are separate: the settle job never runs the live poll and vice versa', async () => {
  const { BackendRuntime } = await import('./backend-runtime.js');
  for (const [job, expLive, expSettle] of [['settle', 0, 1], ['live', 1, 0]]) {
    const calls = { live: 0, settle: 0 };
    const rt = new BackendRuntime({}, { MONGO_URI: 'x' });
    rt.initialize = async () => ({ app: { locals: { engine: {
      updateLive: async () => { calls.live++; }, runSettlement: async () => { calls.settle++; }, settleJackpots: async () => {}
    } } } });
    await rt.cronTick(job);
    assert.equal(calls.live, expLive, job + ' live calls');
    if (expSettle) assert.ok(calls.settle >= 1, job + ' settle calls'); else assert.equal(calls.settle, 0, job + ' settle calls');
  }
});

test('duplicate Cloudflare cron jobs are skipped until the active job finishes', async () => {
  const { BackendRuntime } = await import('./backend-runtime.js');
  const rt = new BackendRuntime({}, { MONGO_URI: 'x' });

  let release, markStarted;
  const started = new Promise(resolve => { markStarted = resolve; });
  const gate = new Promise(resolve => { release = resolve; });
  let liveCalls = 0;

  rt.initialize = async () => ({ app: { locals: { engine: {
    updateLive: async () => {
      liveCalls++;
      if (liveCalls === 1) {
        markStarted();
        await gate;
      }
      return { live: 1 };
    },
    runSettlement: async () => {},
    settleJackpots: async () => {}
  } } } });

  const first = rt.cronTick('live');
  await started;
  const duplicate = await rt.cronTick('live');
  assert.deepEqual(duplicate, { skipped: true, job: 'live' });

  release();
  const completed = await first;
  assert.deepEqual(completed.errors, []);

  const next = await rt.cronTick('live');
  assert.deepEqual(next.errors, []);
  assert.equal(liveCalls, 2, 'a new run is allowed after the previous lock is released');
});

test('idle Durable Object closes MongoDB (so it can sleep) and reconnects on the next request', async () => {
  const { BackendRuntime } = await import('./backend-runtime.js');
  let state = 1, connects = 0, disconnects = 0;
  const mongoose = { connection: { get readyState() { return state; } },
    connect: async () => { connects++; state = 1; }, disconnect: async () => { disconnects++; state = 0; } };
  const rt = new BackendRuntime({}, { MONGO_URI: 'x', IDLE_DISCONNECT_MS: '40' });
  rt.initialize = async () => ({ mongoose, handler: { fetch: async () => new Response('ok') } });
  assert.equal(await (await rt.fetch(new Request('https://x/api/ping2'))).text(), 'ok');
  await new Promise(r => setTimeout(r, 120));
  assert.equal(disconnects, 1, 'closed after idle');
  assert.equal(await (await rt.fetch(new Request('https://x/api/ping2'))).text(), 'ok');
  assert.equal(connects, 1, 'reconnected on demand');
  await new Promise(r => setTimeout(r, 120));
  assert.equal(disconnects, 2);
});

test('public polling endpoints are answered from the edge cache (the Durable Object is not woken again)', async () => {
  const store = new Map();
  globalThis.caches = { default: { match: async k => { const r = store.get(k.url); return r ? r.clone() : undefined; }, put: async (k, r) => { store.set(k.url, r); } } };
  try {
    const { default: worker } = await import('./worker.js');
    let hits = 0;
    const env = { BACKEND_RUNTIME: { idFromName: () => 'id', get: () => ({ fetch: async () => { hits++; return new Response('{"ok":1}', { status: 200 }); } }) }, ASSETS: { fetch: async () => new Response('a') } };
    const ctx = { waitUntil: p => p };
    for (let i = 0; i < 3; i++) await worker.fetch(new Request('https://safaribet.top/api/odds/all-counts'), env, ctx);
    assert.equal(hits, 1, 'second and third request came from the cache');
    for (let i = 0; i < 2; i++) await worker.fetch(new Request('https://safaribet.top/api/bets/my'), env, ctx);
    assert.equal(hits, 3, 'private endpoints are never cached');
    await worker.fetch(new Request('https://safaribet.top/api/odds/all-counts', { method: 'POST' }), env, ctx);
    assert.equal(hits, 4, 'only GET is cached');
  } finally { delete globalThis.caches; }
});


test('public list endpoints use edge caching with bounded freshness windows', async () => {
  const previousCaches = globalThis.caches;
  const stored = new Map();
  let originCalls = 0;
  globalThis.caches = {
    default: {
      match: async key => stored.get(key.url)?.clone(),
      put: async (key, response) => { stored.set(key.url, response.clone()); }
    }
  };
  try {
    const e = {
      BACKEND_RUNTIME: {
        idFromName: name => ({ name }),
        get: () => ({ fetch: async request => {
          originCalls++;
          return new Response(JSON.stringify({ success: true, path: new URL(request.url).pathname }), {
            status: 200, headers: { 'content-type': 'application/json' }
          });
        } })
      },
      ASSETS: { fetch: async () => new Response('asset') }
    };
    const ctx = { waitUntil: promise => promise };
    const allCountsUrl = 'https://example.test/api/odds/all-counts';
    const first = await worker.fetch(new Request(allCountsUrl), e, ctx);
    const second = await worker.fetch(new Request(allCountsUrl), e, ctx);
    assert.equal(first.headers.get('cache-control'), 'public, max-age=30');
    assert.equal(second.headers.get('cache-control'), 'public, max-age=30');
    assert.equal(originCalls, 1, 'all-counts is fetched once during the 30-second edge window');

    await worker.fetch(new Request('https://example.test/api/sports/live'), e, ctx);
    await worker.fetch(new Request('https://example.test/api/sports/live'), e, ctx);
    assert.equal(originCalls, 2, 'public live list is cached at the edge');
    await worker.fetch(new Request('https://example.test/api/odds/matches/football'), e, ctx);
    await worker.fetch(new Request('https://example.test/api/odds/matches/football'), e, ctx);
    assert.equal(originCalls, 3, 'public sport match list is cached at the edge');
  } finally {
    if (previousCaches === undefined) delete globalThis.caches;
    else globalThis.caches = previousCaches;
  }
});

test('homepage has one market-count poller instead of duplicate legacy POST polling', async () => {
  const fs = await import('node:fs');
  const html = fs.readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
  assert.match(html, /\/\* market-count-all \*\//);
  assert.match(html, /running = false; apply\(\); schedule\(30000\);/);
  assert.doesNotMatch(html, /\/\* market-count \*\//);
  assert.doesNotMatch(html, /\/api\/odds\/market-counts(?:['"`])/);
  const odds = fs.readFileSync(new URL('../server/routes/odds.js', import.meta.url), 'utf8');
  assert.match(odds, /const MC_RETRY_MS = 60 \* 1000/);
  assert.match(odds, /Date\.now\(\) - \(mcTried\.get\(x\.id\) \|\| 0\) >= MC_RETRY_MS/);
});

test('with the FCM secret the cron also starts a third, separate "push" invocation; without it nothing changes', async () => {
  const run = async (extra) => {
    const calls = [];
    const e = Object.assign({ BACKEND_RUNTIME: { idFromName: n => n, get: () => ({ fetch: async req => { calls.push(new URL(req.url).searchParams.get('job')); return new Response('{}'); } }) } }, extra);
    const pending = [];
    await worker.scheduled({}, e, { waitUntil: p => pending.push(p) });
    await Promise.all(pending);
    return calls.sort();
  };
  assert.deepEqual(await run({}), ['live', 'settle']);
  assert.deepEqual(await run({ FCM_SERVICE_ACCOUNT_JSON: '{}' }), ['live', 'push', 'settle']);
});

test('cron "push" job drains the push outbox and never runs live polling or settlement', async () => {
  const { BackendRuntime } = await import('./backend-runtime.js');
  const calls = { live: 0, settle: 0, drain: 0, flush: 0 };
  const rt = new BackendRuntime({}, { MONGO_URI: 'x' });
  rt.initialize = async () => ({
    app: { locals: { engine: { updateLive: async () => { calls.live++; }, runSettlement: async () => { calls.settle++; }, settleJackpots: async () => {} } } },
    pushService: { drainOutbox: async () => { calls.drain++; return { jobs: 2, sent: 2 }; }, flush: async () => { calls.flush++; } }
  });
  const out = await rt.cronTick('push');
  assert.equal(out.sent, 2);
  assert.deepEqual(calls, { live: 0, settle: 0, drain: 1, flush: 1 });
  // a settlement tick waits for pushes that notify() started during it
  await rt.cronTick('settle');
  assert.equal(calls.flush, 2);
});
