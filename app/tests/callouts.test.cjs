const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { webcrypto } = require('node:crypto');
const MINT = '93p4QaYFhJyQZSwKbHXLWexVxtLr7HiR35ZdBnUzpump';
const ID = 'test-callout-id';
const INPUT = { id: 'launch-1', mint: MINT, text: 'My own callout text' };
const source = fs.readFileSync([path.join(__dirname, '../callout-client.js'), path.join(__dirname, '../../src/callout-client.js')].find(p => fs.existsSync(p)), 'utf8');
const success = () => new Response(JSON.stringify({ callout: { calloutId: ID, coinMint: MINT } }), { status: 201 });

function harness({ response = success, permission = true, storageFailure = false, historyFailure = false, timeout = false, tabs = [], injectFailure = false } = {}) {
  const session = {};
  const created = [], removed = [], injected = [];
  const requests = [];
  const records = [];
  const deploys = [{ id: INPUT.id, mint: MINT, ok: true, dryRun: false }];
  const context = vm.createContext({
    crypto: webcrypto, TextEncoder, AbortController, FormData, Blob, atob, btoa,
    setTimeout: timeout ? fn => setTimeout(fn, 1) : setTimeout, clearTimeout,
    fetch: async (url, options) => { requests.push({ url, options }); return response(url, options); },
    chrome: {
      // The request is made inside a pump.fun tab: an open one, or a background tab opened and closed for it.
      tabs: {
        query: async () => tabs,
        create: async options => { created.push(options); return { id: 7, url: options.url }; },
        get: async id => ({ id, url: created.at(-1)?.url }),
        remove: async id => { removed.push(id); }
      },
      scripting: { executeScript: async ({ target, world, func, args }) => {
        injected.push({ tabId: target.tabId, world });
        if (injectFailure) throw new Error('Cannot access contents of the page');
        return [{ result: await func(...args) }];
      } },
      permissions: { contains: async ({ origins }) => {
        assert.deepEqual(Array.from(origins), ['https://pump.fun/*', 'https://frontend-api-v3.pump.fun/*']);
        return permission;
      } },
      storage: {
        local: { get: async () => ({ deploys }) },
        session: {
          get: async key => ({ [key]: session[key] }),
          set: async values => { if (storageFailure) throw new Error('Storage unavailable'); Object.assign(session, values); },
          remove: async key => { delete session[key]; }
        }
      }
    }
  });
  vm.runInContext(source, context);
  const save = async (id, record) => { if (historyFailure) throw new Error('History unavailable'); records.push({ id, record }); };
  return { context, requests, records, session, deploys, created, removed, injected, create: input => context.HatchrCallouts.create(input || INPUT, save) };
}

test('posts the replay payload with browser credentials and records the confirmed URL', async () => {
  const h = harness();
  const result = await h.create({ ...INPUT, text: '  My own callout text  ' });
  assert.equal(result.sent, true);
  assert.equal(result.url, `https://pump.fun/callouts/${MINT}/${ID}`);
  assert.equal(h.requests.length, 1);
  const { url, options } = h.requests[0];
  assert.equal(url, 'https://frontend-api-v3.pump.fun/callout/create');
  assert.equal(options.method, 'POST');
  assert.equal(options.credentials, 'include');
  assert.equal(options.redirect, 'error');
  assert.deepEqual(JSON.parse(options.body), { coinMint: MINT, thesis: INPUT.text, chainId: 1399811149, version: 2 });
  assert.equal(options.headers['x-pump-platform'], 'web');
  assert.equal(options.headers['x-pump-source'], 'WEB');
  assert.equal(Object.keys(options.headers).some(k => /cookie|authorization|origin|referer|sec-/i.test(k)), false);
  assert.equal(h.records[0].id, INPUT.id);
  assert.equal(h.records[0].record.calloutUrl, result.url);
  assert.equal(JSON.stringify(h.session).includes(INPUT.text), false);
});

test('a confirmed post is recognised whichever common name the reply uses for the callout id', async () => {
  const reply = body => () => new Response(JSON.stringify(body), { status: 201 });
  for (const body of [{ id: ID }, { calloutId: ID }, { callout: { id: ID } }, { data: { id: ID, coinMint: MINT } }, { data: { callout: { calloutId: ID } } }]) {
    const result = await harness({ response: reply(body) }).create();
    assert.equal(result.sent, true, JSON.stringify(body));
    assert.equal(result.url, `https://pump.fun/callouts/${MINT}/${ID}`);
  }
  for (const body of [{}, { ok: true }, { id: 'not a valid id!' }, { id: ID, error: 'nope' }, { success: false, id: ID }, { callout: { id: ID, coinMint: 'AnotherMint' } }]) {
    const result = await harness({ response: reply(body) }).create();
    assert.equal(result.sent, false, JSON.stringify(body));
    assert.equal(result.reason, 'unknown', 'an unclear success is never reported as sent');
  }
});

test('rejects invalid input and test or mismatched launches without requesting the API', async () => {
  for (const input of [
    { ...INPUT, mint: '../bad' }, { ...INPUT, text: '' }, { ...INPUT, text: 'x'.repeat(2001) },
    { ...INPUT, id: 'missing' }, { ...INPUT, mint: '11111111111111111111111111111111' }
  ]) {
    const h = harness(); await assert.rejects(h.create(input)); assert.equal(h.requests.length, 0);
  }
  const h = harness(); h.deploys[0].dryRun = true;
  await assert.rejects(h.create()); assert.equal(h.requests.length, 0);
});

test('permission denial and unavailable preflight storage never post', async () => {
  const h = harness({ permission: false });
  assert.equal((await h.create()).reason, 'no-permission'); assert.equal(h.requests.length, 0);
  const failed = harness({ storageFailure: true });
  await assert.rejects(failed.create()); assert.equal(failed.requests.length, 0);
});

for (const [status, body, reason] of [
  [401, { message: 'Unauthorized' }, 'not-signed-in'],
  [403, { message: 'Forbidden' }, 'forbidden'],
  [409, { message: 'Already exists' }, 'has-live-callout'],
  [400, { code: 'DUPLICATE_CALLOUT' }, 'has-live-callout'],
  [400, { code: 'INSUFFICIENT_BALANCE' }, 'cannot-call'],
  [400, { code: 'NO_ELIGIBLE_WALLET' }, 'cannot-call'],
  [429, { message: 'Slow down' }, 'rate-limited'],
  [400, { code: 'COOLDOWN' }, 'rate-limited'],
  [400, { message: ['Bad text', 'Try a shorter thesis'] }, 'refused']
]) test(`handles ${status} ${body.code || body.message} without success or retry`, async () => {
  const h = harness({ response: () => new Response(JSON.stringify(body), { status }) });
  const result = await h.create();
  assert.equal(result.sent, false); assert.equal(result.reason, reason);
  assert.equal(h.requests.length, 1); assert.equal(h.records.length, 0);
});

test('does not expose HTML challenge content', async () => {
  const h = harness({ response: () => new Response('<html><script>secret()</script></html>', { status: 403 }) });
  const result = await h.create();
  assert.equal(result.reason, 'forbidden'); assert.equal(result.detail, '');
});

test('coalesces double clicks and blocks different drafts while posting', async () => {
  let resolveResponse;
  const response = new Promise(resolve => { resolveResponse = resolve; });
  const h = harness({ response: () => response });
  const first = h.create(); const second = h.create();
  assert.equal(first, second);
  assert.equal((await h.create({ ...INPUT, text: 'Different text' })).reason, 'in-progress');
  resolveResponse(success());
  assert.equal((await first).sent, true);
  assert.equal((await second).sent, true);
  assert.equal((await h.create()).sent, true);
  assert.equal(h.requests.length, 1);
});

for (const [label, response] of [
  ['network loss', () => { throw new TypeError('Network error'); }],
  ['server error', () => new Response('{}', { status: 500 })],
  ['empty success', () => new Response(null, { status: 204 })],
  ['malformed success', () => new Response('<html>OK</html>')],
  ['unconfirmed success', () => new Response('{"success":true}')],
  ['mismatched coin', () => new Response(JSON.stringify({ callout: { calloutId: ID, coinMint: 'wrong' } }))],
  ['unsafe ID', () => new Response(JSON.stringify({ callout: { calloutId: '../wrong', coinMint: MINT } }))]
]) test(`${label} is unconfirmed and cannot silently retry`, async () => {
  const h = harness({ response });
  const result = await h.create();
  assert.equal(result.reason, 'unknown'); assert.equal(result.sent, false);
  assert.equal((await h.create()).reason, 'unknown');
  assert.equal(h.requests.length, 1); assert.equal(h.records.length, 0);
  await h.create({ ...INPUT, checkedNotPosted: true });
  assert.equal(h.requests.length, 2);
});

test('timeout aborts the request and does not replay it', async () => {
  const h = harness({ timeout: true, response: (_, { signal }) => new Promise((_, reject) => {
    signal.addEventListener('abort', () => reject(new Error('Abort')), { once: true });
  }) });
  assert.equal((await h.create()).reason, 'unknown');
  assert.equal(h.requests[0].options.signal.aborted, true);
  assert.equal(h.requests.length, 1);
});

test('pending state survives a worker restart and needs a user check', async () => {
  const h = harness();
  h.session[`hatchr.callout.${MINT}`] = { state: 'pending' };
  assert.equal((await h.create()).reason, 'unknown'); assert.equal(h.requests.length, 0);
  assert.equal((await h.create({ ...INPUT, checkedNotPosted: true })).sent, true);
  assert.equal(h.requests.length, 1);
});

test('a history storage failure does not misreport a successful post', async () => {
  const h = harness({ historyFailure: true });
  const result = await h.create();
  assert.equal(result.sent, true); assert.equal(result.historyWarning, true);
  await h.create(); assert.equal(h.requests.length, 1);
});

test('desktop uses the fixed IPC transport instead of a renderer request', async () => {
  const h = harness();
  const posted = [];
  h.context.chrome.hatchrCallouts = { post: async payload => {
    posted.push(JSON.parse(JSON.stringify(payload)));
    return { status: 201, body: { callout: { calloutId: ID, coinMint: MINT } } };
  } };
  const result = await h.create();
  assert.equal(result.sent, true);
  assert.equal(h.requests.length, 0);
  assert.deepEqual(posted, [{ coinMint: MINT, thesis: INPUT.text, chainId: 1399811149, version: 2 }]);
});

test('sends from inside a pump.fun tab: an open one is used as is, otherwise a background tab is opened and closed again', async () => {
  let h = harness({ tabs: [{ id: 3, url: 'https://pump.fun/board', discarded: false }] });
  let result = await h.create();
  assert.equal(result.sent, true);
  assert.deepEqual(h.injected, [{ tabId: 3, world: 'MAIN' }]);
  assert.equal(h.created.length, 0, 'no extra tab when pump.fun is already open');
  assert.equal(h.removed.length, 0, 'your own tab is never closed');

  h = harness({ tabs: [{ id: 4, url: 'https://pump.fun/board', discarded: true }] });
  result = await h.create();
  assert.equal(result.sent, true);
  assert.equal(h.created.length, 1);
  assert.equal(h.created[0].active, false, 'the tab opens in the background');
  assert.match(h.created[0].url, /^https:\/\/pump\.fun\//);
  assert.deepEqual(h.injected, [{ tabId: 7, world: 'MAIN' }]);
  assert.deepEqual(h.removed, [7], 'the tab Hatchr opened is closed afterwards');
});

test('when Chrome cannot run in the pump.fun tab nothing is sent, and it can be tried again right away', async () => {
  const h = harness({ injectFailure: true });
  const result = await h.create();
  assert.deepEqual({ sent: result.sent, reason: result.reason }, { sent: false, reason: 'no-pump-page' });
  assert.equal(h.requests.length, 0);
  assert.deepEqual(h.removed, [7]);
  assert.equal(Object.keys(h.session).length, 0, 'no "maybe posted" marker is left behind');
});

// ---------- pictures ----------
const MEDIA = ['11111111-1111-4111-8111-111111111111', '22222222-2222-4222-8222-222222222222', '33333333-3333-4333-8333-333333333333'];
const pic = (key, bytes = 'picture bytes ' + key) => ({ key, name: `${key}.png`, type: 'image/png', b64: Buffer.from(bytes).toString('base64') });
// A pump.fun that serves maxImages (or not) and answers uploads in order with the given media ids (or "flagged").
function pump({ maxImages = 5, uploads = MEDIA, create = () => success() } = {}) {
  let n = 0;
  return (url, options) => {
    if (url.includes('/callout/eligibility/')) return new Response(JSON.stringify({ eligible: true, preflight: maxImages ? { maxImages } : {} }), { status: 200 });
    if (url.endsWith('/callout/image')) {
      const id = uploads[n++];
      return id === 'flagged' ? new Response(JSON.stringify({ status: 'flagged', reason: 'image_unsupported' }), { status: 200 })
        : new Response(JSON.stringify({ mediaId: id, status: 'clean', width: 10, height: 10 }), { status: 200 });
    }
    return create(url, options);
  };
}
const creates = h => h.requests.filter(r => r.url.endsWith('/callout/create'));
const imageUploads = h => h.requests.filter(r => r.url.endsWith('/callout/image'));

test('pictures: uploaded one by one as an image part, then attached to the callout by their ids', async () => {
  const h = harness({ response: pump() });
  const result = await h.create({ ...INPUT, images: [pic('img_aa1111'), pic('img_bb2222')] });
  assert.equal(result.sent, true);
  assert.deepEqual({ ...result.pictures }, { attached: 2, dropped: 0, why: '' });
  const ups = imageUploads(h);
  assert.equal(ups.length, 2);
  for (const u of ups) {
    assert.equal(u.options.method, 'POST'); assert.equal(u.options.credentials, 'include');
    assert.ok(u.options.body instanceof FormData);
    const file = u.options.body.get('image');
    assert.equal(file.type, 'image/png');
    assert.equal('content-type' in u.options.headers, false, 'the browser writes the multipart boundary itself');
  }
  assert.equal(Buffer.from(await ups[0].options.body.get('image').arrayBuffer()).toString(), 'picture bytes img_aa1111');
  const [c] = creates(h);
  assert.deepEqual(JSON.parse(c.options.body), { coinMint: MINT, thesis: INPUT.text, chainId: 1399811149, version: 2, mediaIds: MEDIA.slice(0, 2) });
  assert.equal(h.requests.filter(r => r.url === `https://frontend-api-v3.pump.fun/callout/eligibility/${MINT}`).length, 1);
  assert.equal(h.created.length, 1, 'one background tab for the whole callout'); assert.deepEqual(h.removed, [7]);
});

test('pictures: never more than the coin takes', async () => {
  const h = harness({ response: pump({ maxImages: 2 }) });
  const result = await h.create({ ...INPUT, images: [pic('img_aa1111'), pic('img_bb2222'), pic('img_cc3333')] });
  assert.equal(result.sent, true);
  assert.equal(JSON.parse(creates(h)[0].options.body).mediaIds.length, 2);
  assert.equal(result.pictures.attached, 2); assert.equal(result.pictures.dropped, 1); assert.match(result.pictures.why, /takes 2 pictures/);
});

test('pictures: a coin without picture lists gets the first picture as the image part of the callout', async () => {
  const h = harness({ response: pump({ maxImages: 0 }) });
  const result = await h.create({ ...INPUT, images: [pic('img_aa1111'), pic('img_bb2222')] });
  assert.equal(result.sent, true);
  const [c] = creates(h);
  assert.ok(c.options.body instanceof FormData);
  assert.equal(c.options.body.get('coinMint'), MINT); assert.equal(c.options.body.get('thesis'), INPUT.text);
  assert.equal(c.options.body.get('version'), '2'); assert.equal(c.options.body.get('mediaIds'), null);
  assert.equal(Buffer.from(await c.options.body.get('image').arrayBuffer()).toString(), 'picture bytes img_aa1111');
  assert.deepEqual({ ...result.pictures }, { attached: 1, dropped: 1, why: 'pump.fun takes one picture on this coin' });
});

test('pictures in the callout window: a refused picture stops the callout, nothing is posted', async () => {
  const h = harness({ response: pump({ uploads: [MEDIA[0], 'flagged'] }) });
  const result = await h.create({ ...INPUT, images: [pic('img_aa1111'), pic('img_bb2222')] });
  assert.equal(result.sent, false); assert.equal(result.reason, 'picture-refused');
  assert.match(result.detail, /not a JPG, PNG or WebP/); assert.equal(result.picture, 'img_bb2222');
  assert.equal(creates(h).length, 0);
  assert.equal(Object.keys(h.session).length, 0, 'no "maybe posted" marker');
  // without that picture it goes out, reusing the upload that was fine
  const again = await h.create({ ...INPUT, images: [pic('img_aa1111')] });
  assert.equal(again.sent, true);
  assert.equal(imageUploads(h).length, 2, 'the clean picture was not uploaded twice');
  assert.deepEqual(JSON.parse(creates(h)[0].options.body).mediaIds, [MEDIA[0]]);
});

test('pictures on auto callouts: when pump.fun will not take them the callout goes out without them', async () => {
  let h = harness({ response: pump({ uploads: ['flagged', 'flagged'] }) });
  let result = await h.create({ ...INPUT, images: [pic('img_aa1111'), pic('img_bb2222')], imagesOptional: true });
  assert.equal(result.sent, true);
  assert.deepEqual(JSON.parse(creates(h)[0].options.body), { coinMint: MINT, thesis: INPUT.text, chainId: 1399811149, version: 2 });
  assert.equal(result.pictures.attached, 0); assert.equal(result.pictures.dropped, 2);

  // IMAGES_DISABLED: "send the post again without the list" — one picture as the image part, then (refused too) the text alone
  let tries = 0;
  h = harness({ response: pump({ create: () => {
    tries++;
    if (tries === 1) return new Response(JSON.stringify({ code: 'IMAGES_DISABLED', message: 'Image lists are off' }), { status: 400 });
    if (tries === 2) return new Response(JSON.stringify({ code: 'UNSUPPORTED_IMAGE', message: 'Image upload refused' }), { status: 400 });
    return success();
  } }) });
  result = await h.create({ ...INPUT, images: [pic('img_aa1111')], imagesOptional: true });
  assert.equal(result.sent, true);
  const cs = creates(h);
  assert.equal(cs.length, 3);
  assert.ok(JSON.parse(cs[0].options.body).mediaIds);
  assert.ok(cs[1].options.body instanceof FormData);
  assert.equal(JSON.parse(cs[2].options.body).mediaIds, undefined);
  assert.equal(result.pictures.attached, 0);
});

test('pictures: a lost answer is never sent again, with or without pictures', async () => {
  const h = harness({ response: pump({ create: () => { throw new TypeError('Network error'); } }) });
  const result = await h.create({ ...INPUT, images: [pic('img_aa1111')], imagesOptional: true });
  assert.equal(result.reason, 'unknown');
  assert.equal(creates(h).length, 1);
  assert.equal((await h.create({ ...INPUT, images: [pic('img_aa1111')], imagesOptional: true })).reason, 'unknown');
  assert.equal(creates(h).length, 1);
});

test('pictures: a callout refused for not holding enough yet keeps its uploads for the next try', async () => {
  let tries = 0;
  const h = harness({ response: pump({ create: () => ++tries === 1 ? new Response(JSON.stringify({ code: 'INSUFFICIENT_BALANCE' }), { status: 403 }) : success() }) });
  const images = [pic('img_aa1111')];
  assert.equal((await h.create({ ...INPUT, images, imagesOptional: true })).reason, 'cannot-call');
  assert.equal((await h.create({ ...INPUT, images, imagesOptional: true })).sent, true);
  assert.equal(imageUploads(h).length, 1);
  // once attached, an upload is used up: the next callout uploads the picture again
  await h.create({ ...INPUT, id: INPUT.id, text: 'Another text', images, imagesOptional: true, checkedNotPosted: true });
  assert.equal(imageUploads(h).length, 2);
});

test('pictures: signed out on pump.fun stops before anything is posted', async () => {
  const h = harness({ response: url => url.includes('/eligibility/') ? new Response('{}', { status: 401 }) : pump()(url) });
  const result = await h.create({ ...INPUT, images: [pic('img_aa1111')] });
  assert.equal(result.reason, 'not-signed-in');
  assert.equal(creates(h).length, 0);
});

test('pictures: bad picture data is left out instead of being sent', async () => {
  const h = harness({ response: pump() });
  const result = await h.create({ ...INPUT, images: [{ key: 'img_aa1111', name: 'x.gif', type: 'image/gif', b64: 'R0lG' }, { key: '../x', type: 'image/png', b64: 'AAAA' }, { key: 'img_cc3333', type: 'image/png', b64: 'not base64!' }] });
  assert.equal(result.sent, true);
  assert.equal(imageUploads(h).length, 0);
  assert.equal(result.pictures, undefined);
});

test('prepare uploads the pictures ahead, so the callout itself only posts', async () => {
  const h = harness({ response: pump() });
  const images = [pic('img_aa1111'), pic('img_bb2222')];
  await h.context.HatchrCallouts.prepare(images);
  assert.equal(imageUploads(h).length, 2);
  const result = await h.create({ ...INPUT, images, imagesOptional: true });
  assert.equal(result.sent, true);
  assert.equal(imageUploads(h).length, 2);
  assert.deepEqual(JSON.parse(creates(h)[0].options.body).mediaIds, MEDIA.slice(0, 2));
});

test('desktop: pictures go through the engine-only IPC calls, never as a renderer request', async () => {
  const h = harness();
  const calls = [];
  h.context.chrome.hatchrCallouts = {
    post: async payload => { calls.push(['post', JSON.parse(JSON.stringify(payload))]); return { status: 201, body: { callout: { calloutId: ID, coinMint: MINT } } }; },
    eligibility: async mint => { calls.push(['eligibility', mint]); return { status: 200, body: { eligible: true, preflight: { maxImages: 5 } } }; },
    image: async image => { calls.push(['image', image.type, image.name]); return { status: 200, body: { mediaId: MEDIA[calls.filter(c => c[0] === 'image').length - 1], status: 'clean' } }; }
  };
  const result = await h.create({ ...INPUT, images: [pic('img_aa1111'), pic('img_bb2222')] });
  assert.equal(result.sent, true);
  assert.equal(h.requests.length, 0);
  assert.deepEqual(calls.filter(c => c[0] !== 'post').map(c => c[0]).sort(), ['eligibility', 'image', 'image']);
  assert.deepEqual(calls.find(c => c[0] === 'post')[1], { coinMint: MINT, thesis: INPUT.text, chainId: 1399811149, version: 2, mediaIds: MEDIA.slice(0, 2) });
});
