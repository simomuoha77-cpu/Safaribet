'use strict';
// Admin image uploads (banner / popup / thumbnails): big images are shrunk before sending, and failures show their real reason.
// Run: node server/tests/adminImageUpload.test.js
const fs = require('fs'), path = require('path');
const html = fs.readFileSync(path.join(__dirname, '../../public/pages/admin.html'), 'utf8');
const a = html.indexOf('const SB_IMG_MAX'), b = html.indexOf('async function addBannerToCarousel');
if (a < 0 || b < 0) { console.log('FAIL helpers not found in admin.html'); process.exit(1); }
const code = html.slice(a, b);
let pass = 0, fail = 0; const ok = (c, m) => { if (c) { pass++; console.log('PASS ' + m); } else { fail++; console.log('FAIL ' + m); } };

function build({ webp = true, bytesPerPixel = 0.6, fetchImpl } = {}) {
  const env = {
    ADMIN_TOKEN: 'tok-123',
    createImageBitmap: async f => ({ width: f.__w, height: f.__h }),
    fetch: fetchImpl || (async () => ({ status: 200, json: async () => ({ success: true }) })),
    document: { createElement: () => { const c = { width: 0, height: 0, getContext: () => ({ drawImage() {}, fillRect() {} }),
      toBlob: (cb, type, q) => { const wantWebp = type === 'image/webp' && webp; const size = Math.round(c.width * c.height * bytesPerPixel * (q || 1)); const bl = new Blob([new Uint8Array(Math.min(size, 20e6))], { type: wantWebp ? 'image/webp' : (type === 'image/webp' ? 'image/png' : type) }); cb(bl); } }; return c; } },
  };
  env.window = env;
  return new Function('ADMIN_TOKEN', 'createImageBitmap', 'fetch', 'document', 'window', 'File', 'Blob', 'Image', 'URL', code + '\nreturn { sbPrepareImage, sbUploadForm };')(env.ADMIN_TOKEN, env.createImageBitmap, env.fetch, env.document, env.window, File, Blob, function () {}, URL);
}
const mkFile = (name, type, size, w, h) => { const f = new File([new Uint8Array(size)], name, { type }); f.__w = w; f.__h = h; return f; };

(async () => {
  let h = build();
  const small = mkFile('a.png', 'image/png', 1.2e6, 800, 600);
  ok((await h.sbPrepareImage(small)) === small, 'a normal image (under 3.5 MB) is sent exactly as it is');
  const gif = mkFile('anim.gif', 'image/gif', 9e6, 500, 500);
  ok((await h.sbPrepareImage(gif)) === gif, 'a big GIF is left alone (animation must not break)');
  ok((await h.sbPrepareImage(null)) === null, 'no file -> nothing happens');

  const big = mkFile('1000801546.png', 'image/png', 6.5e6, 3000, 4000);
  const out = await h.sbPrepareImage(big);
  ok(out !== big && out.size <= 3.5 * 1024 * 1024 && out.type === 'image/webp' && out.name === '1000801546.webp', 'a 6.5 MB PNG is shrunk to a WEBP under 3.5 MB (what the server accepts is 4 MB)');
  ok(out instanceof File, '  and stays a File so the form upload works');

  h = build({ webp: false });
  const out2 = await h.sbPrepareImage(big);
  ok(out2.type === 'image/jpeg' && out2.size <= 3.5 * 1024 * 1024 && out2.name.endsWith('.jpg'), 'browser without WEBP writing: falls back to JPEG, still under the limit');

  h = build({ bytesPerPixel: 500 });
  let msg = ''; try { await h.sbPrepareImage(big); } catch (e) { msg = e.message; }
  ok(/too big even after shrinking/.test(msg), 'an impossible image gives a clear message instead of a silent failure');

  // upload helper
  let seen = null;
  h = build({ fetchImpl: async (url, init) => { seen = { url, init }; return { status: 200, json: async () => ({ success: true, url: '/x' }) }; } });
  let r = await h.sbUploadForm('/api/admin/upload-image', new FormData());
  ok(r.success && seen.url === '/api/admin/upload-image' && seen.init.method === 'POST' && seen.init.headers.Authorization === 'Bearer tok-123', 'upload sends the admin login and returns the server answer');
  h = build({ fetchImpl: async () => { throw new TypeError('Failed to fetch'); } });
  r = await h.sbUploadForm('/x', new FormData()); ok(r.success === false && /Could not reach the server/.test(r.message), 'dropped connection -> readable message, no exception');
  h = build({ fetchImpl: async () => ({ status: 502, json: async () => { throw new SyntaxError('Unexpected token <'); } }) });
  r = await h.sbUploadForm('/x', new FormData()); ok(r.success === false && /HTTP 502/.test(r.message), 'non-JSON answer (e.g. 502 page) -> says the HTTP status');
  h = build({ fetchImpl: async () => ({ status: 401, json: async () => ({ success: false, message: 'Session expired or invalid — please log in again.' }) }) });
  r = await h.sbUploadForm('/x', new FormData()); ok(r.message.startsWith('Session expired'), 'server messages (e.g. session expired) are passed through unchanged');

  // wiring: every image upload site uses the helpers and no longer swallows the reason
  ok((html.match(/await sbPrepareImage\(file\)/g) || []).length === 4, 'all 4 image upload buttons (carousel, banner, Aviator picture, popup) use the shrink step');
  ok((html.match(/await sbUploadForm\(/g) || []).length === 4, 'all 4 use the readable-result upload');
  ok(!/fetch\('\/api\/admin\/upload-image'/.test(html) && !/fetch\('\/api\/admin\/banners'/.test(html), 'no image upload still bypasses the helper');
  ok(/fetch\('\/api\/admin\/upload-apk'/.test(html), 'APK upload is untouched');

  console.log('\n' + pass + ' passed, ' + fail + ' failed'); process.exit(fail ? 1 : 0);
})().catch(e => { console.error('CRASH', e); process.exit(2); });
