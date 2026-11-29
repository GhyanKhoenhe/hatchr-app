const { test } = require('node:test');
const assert = require('node:assert/strict');
const { postCallout } = require('../desktop-callouts.js');
const coinMint = '93p4QaYFhJyQZSwKbHXLWexVxtLr7HiR35ZdBnUzpump';

test('desktop posts through its supplied Electron session with a fixed destination and body', async () => {
  const requests = [];
  const result = await postCallout({ fetch: async (...args) => {
    requests.push(args);
    return new Response(JSON.stringify({ callout: { calloutId: 'test-id', coinMint } }), { status: 201 });
  } }, { coinMint, thesis: '  A draft  ', url: 'https://example.com', chainId: 1 });
  assert.equal(requests.length, 1);
  const [url, options] = requests[0];
  assert.equal(url, 'https://frontend-api-v3.pump.fun/callout/create');
  assert.equal(options.credentials, 'include');
  assert.equal(options.redirect, 'error');
  assert.deepEqual(JSON.parse(options.body), { coinMint, thesis: 'A draft', chainId: 1399811149, version: 2 });
  assert.equal(result.status, 201);
  assert.equal(result.body.callout.calloutId, 'test-id');
  assert.equal(Object.keys(options.headers).some(key => /cookie|authorization/i.test(key)), false);
});

test('desktop rejects invalid callout payloads before accessing the session', async () => {
  for (const payload of [null, {}, { coinMint: 'bad', thesis: 'Text' }, { coinMint, thesis: ' ' }, { coinMint, thesis: 'x'.repeat(2001) }]) {
    await assert.rejects(postCallout({ fetch: () => assert.fail('Unexpected request') }, payload), /Invalid callout/);
  }
});

test('desktop preserves API status and does not pretend HTML is a successful callout', async () => {
  const result = await postCallout({ fetch: async () => new Response('<html>Verify</html>', { status: 403 }) }, { coinMint, thesis: 'Text' });
  assert.deepEqual(result, { status: 403, body: null });
});

test('desktop propagates a lost response once without retrying', async () => {
  let requests = 0;
  await assert.rejects(postCallout({ fetch: async () => { requests++; throw new Error('Connection lost'); } }, { coinMint, thesis: 'Text' }), /Connection lost/);
  assert.equal(requests, 1);
});

// ---------- pictures ----------
const { calloutEligibility, uploadCalloutImage } = require('../desktop-callouts.js');
const png = { name: 'my "pic"/../x.png', type: 'image/png', b64: Buffer.from('PNGDATA').toString('base64') };
const ids = ['11111111-1111-4111-8111-111111111111', '22222222-2222-4222-8222-222222222222'];
const recorder = (status = 200, body = {}) => { const requests = []; return { requests, session: { fetch: async (...args) => { requests.push(args); return new Response(JSON.stringify(body), { status }); } } }; };

test('desktop attaches uploaded pictures by id in the JSON body', async () => {
  const r = recorder(201);
  await postCallout(r.session, { coinMint, thesis: 'Text', mediaIds: ids });
  assert.deepEqual(JSON.parse(r.requests[0][1].body), { coinMint, thesis: 'Text', chainId: 1399811149, version: 2, mediaIds: ids });
});

test('desktop sends one picture as the multipart image part of the callout', async () => {
  const r = recorder(201);
  await postCallout(r.session, { coinMint, thesis: 'Text', image: png });
  const [url, options] = r.requests[0];
  assert.equal(url, 'https://frontend-api-v3.pump.fun/callout/create');
  const boundary = options.headers['content-type'].match(/^multipart\/form-data; boundary=(\S+)$/)[1];
  const text = options.body.toString('latin1');
  for (const [name, value] of [['coinMint', coinMint], ['thesis', 'Text'], ['chainId', '1399811149'], ['version', '2']]) {
    assert.ok(text.includes(`--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`), name);
  }
  assert.ok(text.includes('name="image"; filename="my pic..x.png"\r\nContent-Type: image/png\r\n\r\nPNGDATA\r\n'));
  assert.ok(text.endsWith(`--${boundary}--\r\n`));
});

test('desktop refuses bad pictures and mixed attachments before any request', async () => {
  const never = { fetch: () => assert.fail('Unexpected request') };
  for (const payload of [
    { coinMint, thesis: 'Text', mediaIds: ['not-a-uuid'] },
    { coinMint, thesis: 'Text', mediaIds: [...ids, ...ids, ids[0]] },
    { coinMint, thesis: 'Text', mediaIds: [ids[0], ids[0]] },
    { coinMint, thesis: 'Text', mediaIds: ids, image: png }
  ]) await assert.rejects(postCallout(never, payload), /Invalid callout/);
  for (const image of [{ ...png, type: 'image/gif' }, { ...png, b64: 'not base64!' }, { ...png, b64: '' }]) {
    await assert.rejects(postCallout(never, { coinMint, thesis: 'Text', image }), /Invalid picture/);
    await assert.rejects(uploadCalloutImage(never, image), /Invalid picture/);
  }
  await assert.rejects(calloutEligibility(never, 'https://example.com'), /Invalid coin/);
});

test('desktop asks pump.fun how many pictures a coin takes, and uploads one picture per request', async () => {
  let r = recorder(200, { eligible: true, preflight: { maxImages: 5 } });
  const eligibility = await calloutEligibility(r.session, coinMint);
  assert.equal(r.requests[0][0], `https://frontend-api-v3.pump.fun/callout/eligibility/${coinMint}`);
  assert.equal(r.requests[0][1].method, 'GET'); assert.equal(r.requests[0][1].credentials, 'include');
  assert.equal(eligibility.body.preflight.maxImages, 5);
  r = recorder(200, { mediaId: ids[0], status: 'clean' });
  const up = await uploadCalloutImage(r.session, png);
  assert.equal(r.requests[0][0], 'https://frontend-api-v3.pump.fun/callout/image');
  assert.match(r.requests[0][1].body.toString('latin1'), /name="image"; filename="my pic\.\.x\.png"/);
  assert.equal(up.body.mediaId, ids[0]);
});
