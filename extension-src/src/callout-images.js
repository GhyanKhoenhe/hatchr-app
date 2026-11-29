/* Pictures for callouts: a small library kept on this device only (IndexedDB, never in the backup or the cloud), used by the
   callout window and by auto callouts. Pump.fun takes jpeg, png and webp up to 15 MB per picture; anything else (a GIF,
   a HEIC that Chrome can read, a huge photo) is redrawn as webp before it is kept, so what is kept can always be sent.
   The side panel adds and removes pictures; the background only reads them when a callout goes out. */
(() => {
  "use strict";
  const DB = "hatchr-callout-images", STORE = "images";
  const MAX_LIBRARY = 30;                  // pictures kept in the library
  const MAX_INPUT = 60 * 1024 * 1024;      // a file larger than this is not even opened
  const KEEP_BYTES = 4 * 1024 * 1024;      // a jpeg/png/webp up to this size is kept exactly as it is
  const SEND_BYTES = 15 * 1024 * 1024;     // pump.fun's own limit
  const MAX_SIDE = 2048;                   // larger pictures are scaled down to this
  const SCRATCH_MS = 24 * 3600 * 1000;     // pictures added only for one callout are dropped after a day
  const TYPES = ["image/jpeg", "image/png", "image/webp"];
  const listeners = new Set();
  const memory = new Map();                // where there is no IndexedDB (the tests): the same, for as long as the page lives

  let opening = null;
  function db() {
    if (typeof indexedDB === "undefined" || !indexedDB) return Promise.resolve(null);
    if (!opening) opening = new Promise((resolve, reject) => {
      const req = indexedDB.open(DB, 1);
      req.onupgradeneeded = () => { if (!req.result.objectStoreNames.contains(STORE)) req.result.createObjectStore(STORE, { keyPath: "id" }); };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error || new Error("The picture store could not be opened"));
      req.onblocked = () => reject(new Error("The picture store is busy. Close other Hatchr windows and try again."));
    }).catch(error => { opening = null; throw error; });
    return opening;
  }
  const done = req => new Promise((resolve, reject) => { req.onsuccess = () => resolve(req.result); req.onerror = () => reject(req.error); });
  async function all() {
    const d = await db();
    return d ? done(d.transaction(STORE, "readonly").objectStore(STORE).getAll()) : [...memory.values()];
  }
  async function one(id) {
    const d = await db();
    return d ? done(d.transaction(STORE, "readonly").objectStore(STORE).get(id)) : memory.get(id);
  }
  async function put(record) {
    const d = await db();
    if (d) await done(d.transaction(STORE, "readwrite").objectStore(STORE).put(record));
    else memory.set(record.id, record);
  }
  async function drop(id) {
    const d = await db();
    if (d) await done(d.transaction(STORE, "readwrite").objectStore(STORE).delete(id));
    else memory.delete(id);
  }
  const changed = () => { for (const fn of listeners) { try { fn(); } catch { /* one listener's trouble is its own */ } } };
  const newId = () => "img_" + Array.from(crypto.getRandomValues(new Uint8Array(9)), b => b.toString(16).padStart(2, "0")).join("");
  const cleanName = name => String(name || "picture").replace(/[\u0000-\u001f"\\/]/g, " ").trim().slice(0, 80) || "picture";
  const meta = r => ({ id: r.id, name: r.name, type: r.type, size: r.size, w: r.w, h: r.h, added: r.added, scratch: !!r.scratch, blob: r.blob });

  // ---------- turning a file into something pump.fun takes ----------
  async function encode(canvas, type, quality) {
    if (canvas.convertToBlob) return canvas.convertToBlob({ type, quality });
    return new Promise(resolve => canvas.toBlob(resolve, type, quality));
  }
  async function prepare(file) {
    const label = cleanName(file && file.name);
    if (!(file instanceof Blob) || !file.size) throw new Error(`${label}: this file is empty.`);
    if (file.size > MAX_INPUT) throw new Error(`${label}: too large (${Math.round(file.size / 1048576)} MB). Pick a picture under 60 MB.`);
    let bitmap;
    try { bitmap = await createImageBitmap(file); }
    catch { throw new Error(`${label}: not a picture Hatchr can read. Use a JPG, PNG, WebP or GIF.`); }
    const w = bitmap.width, h = bitmap.height;
    if (!(w > 0 && h > 0)) { bitmap.close?.(); throw new Error(`${label}: this picture has no size.`); }
    if (TYPES.includes(file.type) && file.size <= KEEP_BYTES && Math.max(w, h) <= MAX_SIDE * 1.5) {
      bitmap.close?.();
      return { blob: file, type: file.type, w, h };
    }
    // Redrawn: a GIF keeps its first frame (pump.fun takes no GIFs as pictures), a big photo is scaled down.
    const scale = Math.min(1, MAX_SIDE / Math.max(w, h));
    const cw = Math.max(1, Math.round(w * scale)), ch = Math.max(1, Math.round(h * scale));
    const canvas = typeof OffscreenCanvas === "function" ? new OffscreenCanvas(cw, ch) : Object.assign(document.createElement("canvas"), { width: cw, height: ch });
    canvas.getContext("2d").drawImage(bitmap, 0, 0, cw, ch);
    bitmap.close?.();
    for (const quality of [0.9, 0.8, 0.7, 0.55]) {
      const blob = await encode(canvas, "image/webp", quality);
      if (blob && blob.type === "image/webp" && blob.size <= KEEP_BYTES) return { blob, type: "image/webp", w: cw, h: ch };
    }
    const blob = await encode(canvas, "image/jpeg", 0.8); // a browser without webp encoding
    if (blob && blob.size <= SEND_BYTES) return { blob, type: "image/jpeg", w: cw, h: ch };
    throw new Error(`${label}: could not be made small enough for pump.fun.`);
  }

  // ---------- what the panel uses ----------
  async function list() {
    const records = await all();
    const now = Date.now();
    for (const r of records) if (r.scratch && now - r.added > SCRATCH_MS) drop(r.id).catch(() => {});
    return records.filter(r => !r.scratch).sort((a, b) => a.added - b.added).map(meta);
  }

  // Keeps a picture that is already in a form pump.fun takes. { scratch: true } = only for the callout being written now.
  async function keep({ blob, type, w, h, name }, { scratch = false } = {}) {
    if (!(blob instanceof Blob) || !TYPES.includes(type) || blob.size > SEND_BYTES) throw new Error("Not a picture pump.fun takes");
    if (!scratch && (await list()).length >= MAX_LIBRARY) throw new Error(`Your picture library is full (${MAX_LIBRARY}). Remove one first.`);
    const record = { id: newId(), name: cleanName(name), type, size: blob.size, w: w || 0, h: h || 0, added: Date.now(), scratch: !!scratch, blob };
    await put(record);
    changed();
    return meta(record);
  }

  // Adds files from a file picker or a drop. Returns what was added and what could not be (with the reason).
  async function add(files, options = {}) {
    const added = [], failed = [];
    for (const file of Array.from(files || [])) {
      try { added.push(await keep({ ...(await prepare(file)), name: file.name }, options)); }
      catch (error) { failed.push(String(error.message || error)); }
    }
    return { added, failed };
  }

  // A picture added for one callout, kept in the library after all.
  async function promote(id) {
    const r = await one(id);
    if (!r || !r.scratch) return;
    if ((await list()).length >= MAX_LIBRARY) throw new Error(`Your picture library is full (${MAX_LIBRARY}). Remove one first.`);
    await put({ ...r, scratch: false, added: Date.now() });
    changed();
  }

  async function remove(id) {
    await drop(String(id));
    changed();
  }

  // ---------- what the background uses ----------
  function base64(bytes) {
    let out = "";
    for (let i = 0; i < bytes.length; i += 0x8000) out += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    return btoa(out);
  }
  // The pictures with these ids, ready to send: { key, name, type, b64 }. Missing ones are left out.
  async function payload(ids) {
    const out = [];
    for (const id of Array.from(ids || []).slice(0, 5)) {
      const r = await one(String(id)).catch(() => null);
      if (!r || !(r.blob instanceof Blob) || !TYPES.includes(r.type)) continue;
      const bytes = new Uint8Array(await r.blob.arrayBuffer());
      if (!bytes.length || bytes.length > SEND_BYTES) continue;
      out.push({ key: r.id, name: r.name, type: r.type, b64: base64(bytes) });
    }
    return out;
  }

  // The ids an auto callout attaches: `count` of the ticked pictures, at random, taking turns, or always the same first ones.
  function choose(ids, count, pick, turn = 0, random = Math.random) {
    const pool = Array.from(ids || []);
    const n = Math.max(0, Math.min(5, count | 0, pool.length));
    if (!n) return [];
    if (pick === "same") return pool.slice(0, n);
    if (pick === "turns") return Array.from({ length: n }, (_, i) => pool[(turn * n + i) % pool.length]);
    for (let i = pool.length - 1; i > 0; i--) { const j = Math.floor(random() * (i + 1)); [pool[i], pool[j]] = [pool[j], pool[i]]; }
    return pool.slice(0, n);
  }

  const onChange = fn => { listeners.add(fn); return () => listeners.delete(fn); };

  globalThis.HatchrCalloutImages = Object.freeze({ list, add, keep, promote, remove, payload, choose, onChange, TYPES, MAX_LIBRARY });
})();
