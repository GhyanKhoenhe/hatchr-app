/* Direct Pump.fun callouts. Browser-owned session cookies never enter app storage. */
(() => {
  "use strict";
  const API = "https://frontend-api-v3.pump.fun";
  const ENDPOINT = `${API}/callout/create`;
  const IMAGE_ENDPOINT = `${API}/callout/image`;
  const ORIGINS = ["https://pump.fun/*", "https://frontend-api-v3.pump.fun/*"];
  const PUMP_PAGE = "https://pump.fun/robots.txt"; // the lightest page on pump.fun: only its address matters
  const PICTURE_TYPES = ["image/jpeg", "image/png", "image/webp"];
  const MAX_PICTURE_B64 = Math.ceil(15 * 1024 * 1024 / 3) * 4; // pump.fun takes up to 15 MB per picture
  const UPLOAD_TTL = 10 * 60 * 1000; // an uploaded picture not attached yet is used again for this long
  const inFlight = new Map();
  const uploads = new Map(); // picture key -> { at, promise }: uploaded to pump.fun, not attached to a callout yet
  const mintPattern = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
  const idPattern = /^[a-zA-Z0-9_-]{1,128}$/;
  const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  const unknown = () => ({ sent: false, reason: "unknown" });
  const storageKey = mint => `hatchr.callout.${mint}`;

  // Runs inside a pump.fun page, not in Hatchr. Pump.fun's API answers only requests that come from its own site
  // (anyone else gets "Not allowed by CORS"), so the callout has to leave from a pump.fun tab, exactly as it does when
  // you post one there yourself. Chrome copies this one function into the page, so it can use nothing from this file.
  // op: { method, url, json } for a JSON body, { method, url, form } for a multipart one (a { name, type, b64 } value
  // there is a picture), or { method: "GET", url }.
  async function pageCall(op) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), op.ms || 20000);
    try {
      const headers = { accept: "application/json", "x-pump-platform": "web", "x-pump-source": "WEB" };
      let body;
      if (op.json) {
        headers["content-type"] = "application/json";
        body = JSON.stringify(op.json);
      } else if (op.form) {
        body = new FormData(); // the browser writes its content-type with the boundary
        for (const [name, value] of Object.entries(op.form)) {
          if (value && typeof value === "object" && typeof value.b64 === "string") {
            const text = atob(value.b64), bytes = new Uint8Array(text.length);
            for (let i = 0; i < text.length; i++) bytes[i] = text.charCodeAt(i);
            body.append(name, new Blob([bytes], { type: value.type }), value.name || "picture");
          } else body.append(name, String(value));
        }
      }
      const response = await fetch(op.url, { method: op.method, credentials: "include", redirect: "error", headers, body, signal: controller.signal });
      let data = null;
      try { data = await response.json(); } catch { /* A non-JSON success is unconfirmed. */ }
      return { status: response.status, body: data };
    } catch {
      return { lost: true }; // timeout, redirect or dropped connection: it may or may not have arrived
    } finally {
      clearTimeout(timer);
    }
  }

  const onPump = url => typeof url === "string" && url.startsWith("https://pump.fun/");
  const pause = ms => new Promise(resolve => setTimeout(resolve, ms));

  // A pump.fun tab to send from: one you already have open, or a small one opened in the background for the moment.
  async function pumpTab() {
    const open = (await chrome.tabs.query({ url: "https://pump.fun/*" })).find(tab => !tab.discarded && onPump(tab.url));
    if (open) return { id: open.id, opened: false };
    const tab = await chrome.tabs.create({ url: PUMP_PAGE, active: false });
    for (let i = 0; i < 60; i++) { // up to 15 s until the tab really is on pump.fun
      const now = await chrome.tabs.get(tab.id).catch(() => null);
      if (!now) break; // closed by the user
      if (onPump(now.url)) return { id: tab.id, opened: true };
      await pause(250);
    }
    chrome.tabs.remove(tab.id).catch(() => {});
    throw new Error("pump.fun did not open");
  }
  // One tab for everything that is sending at the same moment (a callout and its pictures): a tab Hatchr opened is
  // closed once the last of them is done, never one of yours.
  let lease = null;
  async function borrowTab() {
    if (!lease) lease = { users: 0, tab: pumpTab() };
    const mine = lease;
    mine.users++;
    try { return { tab: await mine.tab, mine }; }
    catch (error) { await giveBack(mine); throw error; }
  }
  async function giveBack(mine) {
    if (--mine.users > 0) return;
    if (lease === mine) lease = null;
    try { const tab = await mine.tab; if (tab.opened) await chrome.tabs.remove(tab.id).catch(() => {}); } catch { /* it never opened */ }
  }

  // How the requests of one callout leave Hatchr. Chrome: from a pump.fun tab. Desktop app: Electron's main process,
  // which uses the cookie session of its Pump.fun login window (cookies are never copied or passed over IPC).
  // Every call answers { status, body }, { lost } when the answer never came, or { notSent } when nothing was sent.
  const formFields = payload => ({ coinMint: payload.coinMint, thesis: payload.thesis, chainId: String(payload.chainId), version: String(payload.version) });
  const bare = picture => ({ name: picture.name, type: picture.type, b64: picture.b64 });
  function chromeTransport() {
    let borrowed = null;
    async function run(op, waitMs) {
      let tab;
      try { tab = (await (borrowed ||= borrowTab())).tab; } catch { return { notSent: true }; }
      let frames, timer;
      try {
        const running = chrome.scripting.executeScript({ target: { tabId: tab.id }, world: "MAIN", func: pageCall, args: [op] });
        const tooLong = new Promise(resolve => { timer = setTimeout(() => resolve("timeout"), waitMs); });
        frames = await Promise.race([running, tooLong]);
      } catch { return { notSent: true }; } // Chrome refused to run it in that tab: nothing left Hatchr
      finally { clearTimeout(timer); }
      const reply = frames === "timeout" ? null : frames?.[0]?.result;
      if (!reply || reply.lost || typeof reply.status !== "number") return { lost: true };
      return { status: reply.status, body: reply.body ?? null };
    }
    return {
      create: (payload, picture) => picture
        ? run({ method: "POST", url: ENDPOINT, form: { ...formFields(payload), image: bare(picture) }, ms: 60000 }, 90000)
        : run({ method: "POST", url: ENDPOINT, json: payload, ms: 20000 }, 45000),
      eligibility: mint => run({ method: "GET", url: `${API}/callout/eligibility/${mint}`, ms: 8000 }, 15000),
      upload: picture => run({ method: "POST", url: IMAGE_ENDPOINT, form: { image: bare(picture) }, ms: 60000 }, 90000),
      async close() {
        if (!borrowed) return;
        const b = borrowed;
        borrowed = null;
        let got;
        try { got = await b; } catch { return; }
        await giveBack(got.mine);
      }
    };
  }
  function desktopTransport() {
    const api = chrome.hatchrCallouts;
    const extra = (name, arg) => typeof api[name] === "function" ? Promise.resolve().then(() => api[name](arg)).catch(() => ({ lost: true })) : Promise.resolve({ notSent: true });
    return {
      create: (payload, picture) => api.post(picture ? { ...payload, image: bare(picture) } : payload),
      eligibility: mint => extra("eligibility", mint),
      upload: picture => extra("image", bare(picture)),
      async close() {}
    };
  }
  const transport = () => (chrome.hatchrCallouts?.post ? desktopTransport() : chromeTransport());

  // ---------- pictures ----------
  const b64Pattern = /^[A-Za-z0-9+/]+={0,2}$/;
  function cleanPictures(images) {
    if (!Array.isArray(images)) return [];
    const seen = new Set();
    return images.filter(p => p && typeof p.key === "string" && /^[\w-]{1,64}$/.test(p.key) && !seen.has(p.key) && seen.add(p.key) &&
      PICTURE_TYPES.includes(p.type) && typeof p.b64 === "string" && p.b64.length > 0 && p.b64.length <= MAX_PICTURE_B64 && b64Pattern.test(p.b64))
      .slice(0, 5).map(p => ({ key: p.key, name: String(p.name || "picture").slice(0, 80), type: p.type, b64: p.b64 }));
  }
  const codeOf = body => String(body?.code || body?.error?.code || "").toUpperCase();
  const reasonWords = { image_unsupported: "it is not a JPG, PNG or WebP", image_too_large: "it is too large", image_too_small: "it is too small" };
  const reasonText = reason => typeof reason === "string" && reason ? `: ${reasonWords[reason] || reason.replace(/[^a-z0-9 _-]/gi, "").replace(/_/g, " ").slice(0, 60)}` : "";
  // What pump.fun said about one uploaded picture.
  function uploaded(key, reply) {
    const { status, body } = reply || {};
    if (typeof status !== "number") return { key, failed: "pump.fun did not answer the picture upload" };
    if (status >= 200 && status < 300) {
      if (body?.status === "clean" && typeof body.mediaId === "string" && uuidPattern.test(body.mediaId)) return { key, mediaId: body.mediaId };
      if (body?.status === "flagged") return { key, refused: `pump.fun did not accept a picture${reasonText(body.reason)}` };
      return { key, failed: "pump.fun's answer to the picture upload was unclear" };
    }
    if (status === 401) return { key, signedOut: true };
    const reason = body?.reason ?? body?.error?.reason;
    if (status === 413) return { key, refused: "pump.fun did not accept a picture: it is too large" };
    if (status === 429 || codeOf(body) === "MEDIA_RATE_LIMITED") return { key, refused: "pump.fun is limiting picture uploads right now" };
    const r = rejection(status, body);
    return { key, refused: `pump.fun did not accept a picture${reasonText(reason) || (r.detail ? `: ${r.detail}` : "")}` };
  }
  function uploadOne(t, picture) {
    const hit = uploads.get(picture.key);
    if (hit && Date.now() - hit.at < UPLOAD_TTL) return hit.promise;
    const entry = { at: Date.now() };
    entry.promise = Promise.resolve().then(() => t.upload(picture)).catch(() => ({ lost: true })).then(reply => {
      const result = uploaded(picture.key, reply);
      if (!result.mediaId && uploads.get(picture.key) === entry) uploads.delete(picture.key);
      return result;
    });
    uploads.set(picture.key, entry);
    return entry.promise;
  }
  async function uploadAll(t, pictures) {
    const out = new Array(pictures.length);
    let next = 0;
    const worker = async () => { while (next < pictures.length) { const i = next++; out[i] = await uploadOne(t, pictures[i]); } };
    await Promise.all([worker(), worker()]); // two at a time, as pump.fun's own page does
    return out;
  }
  const forget = keys => { for (const key of keys) uploads.delete(key); };
  // The most pictures this coin takes as a list (POST /callout/image + mediaIds), or 0 when it takes none that way.
  function listLimit(reply) {
    const max = reply?.status >= 200 && reply.status < 300 ? reply.body?.preflight?.maxImages : null;
    return Number.isInteger(max) && max >= 1 ? Math.min(max, 5) : 0;
  }
  const PICTURE_CODES = new Set(["UNSUPPORTED_IMAGE", "IMAGES_DISABLED", "INVALID_MEDIA_IDS", "MEDIA_EXPIRED", "MEDIA_NOT_CLEAN", "MEDIA_NOT_OWNED", "MEDIA_RATE_LIMITED", "IMAGE_DISABLED", "VIDEO_DISABLED"]);
  // A refusal that is about the pictures, not the callout (so the callout itself can still go out without them).
  function pictureTrouble(reply) {
    const status = reply?.status;
    if (typeof status !== "number" || status < 400 || status >= 500 || status === 401) return false;
    if (PICTURE_CODES.has(codeOf(reply.body)) || status === 413 || status === 415) return true;
    return status === 400 && /image|media|picture/i.test(rejection(status, reply.body).detail);
  }
  function troubleText(reply) {
    const code = codeOf(reply.body), r = rejection(reply.status, reply.body);
    if (code === "IMAGES_DISABLED") return "pump.fun does not take pictures on this coin right now";
    if (code === "MEDIA_RATE_LIMITED") return "pump.fun is limiting pictures right now";
    if (reply.status === 413) return "the pictures are too large for pump.fun";
    return `pump.fun refused the pictures${r.detail ? `: ${r.detail}` : ""}`;
  }
  const stop = (detail, key) => ({ result: { sent: false, reason: "picture-refused", detail: String(detail).slice(0, 300), picture: key } });
  const firstTrouble = list => list.find(u => u.refused) || list[0];
  const troubleOf = u => u.refused || u.failed || "a picture could not be uploaded";

  // Posts with pictures. Returns { reply, pictures } like a plain post, or { result } when it stops before posting.
  // optional: the callout goes out without its pictures when pump.fun will not take them (auto callouts);
  // otherwise nothing is posted and the reason comes back (the callout window, where you can change the pictures).
  async function postWithPictures(t, payload, pictures, optional) {
    const total = pictures.length;
    const textOnly = async why => ({ reply: await t.create(payload), pictures: { attached: 0, dropped: total, why } });
    const [eligibility, ups] = await Promise.all([t.eligibility(payload.coinMint), uploadAll(t, pictures)]);
    if (eligibility?.status === 401 || ups.some(u => u.signedOut)) return { result: { sent: false, reason: "not-signed-in", status: 401, detail: "" } };
    const max = listLimit(eligibility);
    const good = ups.filter(u => u.mediaId), bad = ups.filter(u => !u.mediaId);
    let why = "";
    if (max) {
      if (bad.length && !optional) return stop(troubleOf(firstTrouble(bad)), firstTrouble(bad).key);
      const use = good.slice(0, max);
      if (!use.length) return textOnly(troubleOf(firstTrouble(bad)));
      const reply = await t.create({ ...payload, mediaIds: use.map(u => u.mediaId) });
      const keys = use.map(u => u.key);
      if (!pictureTrouble(reply)) {
        // Attached, or maybe attached: those uploads are used up. A plain refusal (not holding enough yet) attached nothing.
        if (!(reply?.status >= 400 && reply.status < 500)) forget(keys);
        const dropped = total - use.length;
        return { reply, pictures: { attached: use.length, dropped, why: dropped ? (bad.length ? troubleOf(firstTrouble(bad)) : `pump.fun takes ${max} picture${max === 1 ? "" : "s"} on this coin`) : "" } };
      }
      forget(keys);
      if (codeOf(reply.body) !== "IMAGES_DISABLED") return optional ? textOnly(troubleText(reply)) : stop(troubleText(reply));
      why = "pump.fun takes only one picture on this coin right now"; // "send the post again without the list"
    }
    // One picture, sent as the image part of the callout itself: coins where pump.fun takes no picture list.
    const refused = new Set(ups.filter(u => u.refused).map(u => u.key));
    const first = pictures.find(p => !refused.has(p.key));
    if (!first) return optional ? textOnly(troubleOf(firstTrouble(bad))) : stop(troubleOf(firstTrouble(bad)), firstTrouble(bad).key);
    const reply = await t.create(payload, first);
    if (pictureTrouble(reply)) return optional ? textOnly(troubleText(reply)) : stop(troubleText(reply), first.key);
    if (!(reply?.status >= 400 && reply.status < 500)) forget([first.key]);
    return { reply, pictures: { attached: 1, dropped: total - 1, why: total > 1 ? why || "pump.fun takes one picture on this coin" : "" } };
  }

  // Starts uploading the pictures of a callout that is about to go out, so it does not wait for them (auto callouts).
  async function prepare(images) {
    const pictures = cleanPictures(images);
    if (!pictures.length) return;
    try { if (!await chrome.permissions.contains({ origins: ORIGINS })) return; } catch { return; }
    const t = transport();
    try { await uploadAll(t, pictures); } finally { await t.close(); }
  }

  function confirmedCallout(body, mint) {
    // Pump.fun's reply is not documented, so the callout and its id are accepted under the names such replies usually use
    // (callout.calloutId, callout.id, data.id, id). Without any id the post still counts as unconfirmed.
    const callout = body?.callout ?? body?.data?.callout ?? (body?.data && typeof body.data === "object" && !Array.isArray(body.data) ? body.data : body);
    if (!callout || typeof callout !== "object" || body?.success === false || body?.error) return null;
    const id = callout.calloutId ?? callout.id;
    if (typeof id !== "string" || !idPattern.test(id)) return null;
    if (callout.coinMint && callout.coinMint !== mint) return null;
    return { sent: true, url: `https://pump.fun/callouts/${mint}/${id}`, calledAt: Date.now() };
  }

  function rejection(status, body) {
    // Keep raw HTML and arbitrary server objects out of the UI and local storage.
    const code = String(body?.code || body?.error?.code || "").toUpperCase();
    const raw = body?.message ?? body?.error?.message ?? body?.error;
    const detail = (Array.isArray(raw) ? raw.filter(v => typeof v === "string").join("; ") :
      typeof raw === "string" ? raw : "").replace(/[\u0000-\u001f]/g, " ").slice(0, 300);
    let reason = "refused";
    if (status === 401) reason = "not-signed-in";
    else if (code === "DUPLICATE_CALLOUT" || status === 409 || /already.*callout|existing.callout/i.test(detail)) reason = "has-live-callout";
    else if (["INSUFFICIENT_BALANCE", "NO_ELIGIBLE_WALLET", "WALLET_NOT_LINKED"].includes(code)) reason = "cannot-call";
    else if (status === 429 || ["COOLDOWN", "ATTEMPT_LIMIT", "MEDIA_RATE_LIMITED"].includes(code)) reason = "rate-limited";
    else if (status === 403) reason = "forbidden";
    return { sent: false, reason, status, detail };
  }

  async function fingerprint(mint, text, pictures) {
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`${mint}\n${text}${pictures.length ? `\n${pictures.map(p => p.key).join(",")}` : ""}`));
    return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("");
  }

  async function submit(input, saveRecord) {
    const { id, mint, text } = input;
    // A coin launched in Hatchr, or one of the coins the wallet holds (the "Other coins you hold" list).
    const { deploys = [], heldCoins = [] } = await chrome.storage.local.get(["deploys", "heldCoins"]);
    const coin = deploys.find(item => item.id === id) || heldCoins.find(item => item.id === id);
    if (!coin || coin.mint !== mint || coin.dryRun || !coin.ok) throw new Error("Choose a successfully launched live coin.");
    if (!await chrome.permissions.contains({ origins: ORIGINS })) return { sent: false, reason: "no-permission" };

    const pictures = cleanPictures(input.images);
    const key = storageKey(mint);
    const hash = await fingerprint(mint, text, pictures);
    const prior = (await chrome.storage.session.get(key))[key];
    if (prior?.result?.sent && prior.fingerprint === hash && Date.now() - prior.result.calledAt < 60000) return prior.result;
    // A terminated worker or lost response may still have published the callout.
    // Only an explicit user check permits another attempt in that case.
    if ((prior?.state === "pending" || prior?.state === "unknown") && !input.checkedNotPosted) return unknown();

    await chrome.storage.session.set({ [key]: { state: "pending", fingerprint: hash } });
    let result, pictureNote = null;
    const t = transport();
    try {
      const payload = { coinMint: mint, thesis: text, chainId: 1399811149, version: 2 };
      let reply;
      if (pictures.length) {
        const sent = await postWithPictures(t, payload, pictures, input.imagesOptional === true);
        if (sent.result) result = sent.result;
        else { reply = sent.reply; pictureNote = sent.pictures; }
      } else reply = await t.create(payload);
      if (!result) {
        const { status, body = null } = reply || {};
        if (reply?.notSent) result = { sent: false, reason: "no-pump-page" };
        else if (typeof status !== "number") result = unknown();
        else if (status >= 200 && status < 300) result = confirmedCallout(body, mint) || unknown();
        else if (status >= 500 || status === 408) result = unknown();
        else result = rejection(status, body);
      }
    } catch {
      // Do not replay a POST after a timeout, redirect, or dropped connection.
      result = unknown();
    } finally {
      await t.close().catch(() => {});
    }
    if (pictureNote && (result.sent || result.reason === "unknown")) result.pictures = pictureNote;

    // Retain the pending marker if storage fails; never turn a successful POST
    // into a generic failure that encourages the user to send it again.
    try {
      if (result.sent || result.reason === "unknown") {
        await chrome.storage.session.set({ [key]: {
          state: result.sent ? "sent" : "unknown", fingerprint: hash, result
        } });
      } else await chrome.storage.session.remove(key);
    } catch { /* Pending state still prevents an automatic repeat. */ }
    if (result.sent) {
      try { await saveRecord(id, { calledAt: result.calledAt, calloutUrl: result.url }); }
      catch { result.historyWarning = true; }
    }
    return result;
  }

  function create(input, saveRecord) {
    if (!input || typeof input.id !== "string" || !mintPattern.test(input.mint || "")) {
      return Promise.reject(new Error("Not a coin address"));
    }
    const text = typeof input.text === "string" ? input.text.trim() : "";
    if (!text || text.length > 2000) return Promise.reject(new Error("Write a callout between 1 and 2000 characters."));
    const running = inFlight.get(input.mint);
    if (running) return running.text === text ? running.promise : Promise.resolve({ sent: false, reason: "in-progress" });
    const promise = submit({ ...input, text }, saveRecord).finally(() => inFlight.delete(input.mint));
    inFlight.set(input.mint, { text, promise });
    return promise;
  }

  globalThis.HatchrCallouts = Object.freeze({ create, prepare });
})();
