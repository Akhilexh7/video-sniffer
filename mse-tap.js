// mse-tap.js
// Runs in the page's MAIN world at document_start, in every frame.
//
// Sites such as Instagram and Facebook play video through Media Source
// Extensions: the <video> only has a blob: address, and the player fetches the
// real files itself and feeds them in with SourceBuffer.appendBuffer().  That
// leaves the download button guessing which detected stream belongs to which
// video.  This script records, per MediaSource, the network address of every
// chunk appended to it, so overlay.js can ask "which files is THIS <video>
// playing?" and get an exact answer.
//
// It is read-only: it never changes what the page fetches, appends or plays,
// and every hook falls back to the original behaviour on any error.
(() => {
  if (window.__unvMseTap) return;
  try { Object.defineProperty(window, "__unvMseTap", { value: true }); } catch (e) { return; }

  const RANGE_PARAMS = ["bytestart", "byteend", "range", "rn", "obufp", "index", "sq"];
  const MAX_URLS_PER_TRACK = 24;

  const bufferUrl = new WeakMap();   // ArrayBuffer -> url it was downloaded from
  const blobUrl = new WeakMap();     // Blob -> url (Response.blob())
  const xhrUrl = new WeakMap();      // XMLHttpRequest -> requested url
  const sourceOf = new Map();        // blob: URL -> MediaSource
  const tracksOf = new WeakMap();    // MediaSource -> [track]
  const trackOf = new WeakMap();     // SourceBuffer -> track

  const isHttp = (u) => typeof u === "string" && /^https?:/i.test(u);
  const strip = (u) => {
    try {
      const url = new URL(u);
      RANGE_PARAMS.forEach((p) => url.searchParams.delete(p));
      return url.href;
    } catch (e) {
      return u;
    }
  };
  const tag = (buf, url) => {
    try { if (buf && isHttp(url)) bufferUrl.set(buf, url); } catch (e) {}
  };

  // Players often copy what they download into a new buffer before appending
  // it, which loses the tag above.  So we also remember the first bytes of
  // every response and recognise an append by the bytes it starts with.
  const HEAD = 24;
  const heads = new Map();           // first bytes (hex) -> url
  const headKey = (u8) => {
    if (!u8 || u8.byteLength < HEAD) return null;
    let k = "";
    for (let i = 0; i < HEAD; i++) k += (u8[i] < 16 ? "0" : "") + u8[i].toString(16);
    return k;
  };
  const viewOf = (d) => {
    try {
      if (d instanceof ArrayBuffer) return new Uint8Array(d, 0, Math.min(HEAD, d.byteLength));
      if (d && d.buffer instanceof ArrayBuffer) return new Uint8Array(d.buffer, d.byteOffset, Math.min(HEAD, d.byteLength));
    } catch (e) {}
    return null;
  };
  const rememberHead = (data, url) => {
    try {
      if (!isHttp(url)) return;
      const k = headKey(viewOf(data));
      if (!k) return;
      heads.delete(k);
      heads.set(k, url);
      if (heads.size > 600) heads.delete(heads.keys().next().value);
    } catch (e) {}
  };

  const wrap = (obj, name, make) => {
    try {
      const orig = obj && obj[name];
      if (typeof orig !== "function") return;
      const wrapped = make(orig);
      Object.defineProperty(wrapped, "name", { value: orig.name });
      wrapped.toString = () => orig.toString();
      obj[name] = wrapped;
    } catch (e) {}
  };

  // -------------------------------------------------- where buffers come from
  if (window.Response) {
    wrap(Response.prototype, "arrayBuffer", (orig) => function () {
      const url = this.url;
      return orig.apply(this, arguments).then((buf) => { tag(buf, url); rememberHead(buf, url); return buf; });
    });
    wrap(Response.prototype, "blob", (orig) => function () {
      const url = this.url;
      return orig.apply(this, arguments).then((b) => {
        try { if (isHttp(url)) blobUrl.set(b, url); } catch (e) {}
        return b;
      });
    });
  }
  // Streamed downloads: response.body.getReader().read() chunk by chunk.
  const streamUrl = new WeakMap();   // ReadableStream -> url
  const readerUrl = new WeakMap();   // reader -> { url, first }
  try {
    const bodyDesc = window.Response && Object.getOwnPropertyDescriptor(Response.prototype, "body");
    if (bodyDesc && bodyDesc.get) {
      Object.defineProperty(Response.prototype, "body", {
        configurable: true,
        enumerable: bodyDesc.enumerable,
        get() {
          const st = bodyDesc.get.call(this);
          try { if (st && isHttp(this.url) && !streamUrl.has(st)) streamUrl.set(st, this.url); } catch (e) {}
          return st;
        }
      });
    }
  } catch (e) {}
  if (window.ReadableStream) {
    wrap(ReadableStream.prototype, "getReader", (orig) => function () {
      const reader = orig.apply(this, arguments);
      try { const url = streamUrl.get(this); if (url && reader) readerUrl.set(reader, { url, first: true }); } catch (e) {}
      return reader;
    });
  }
  if (window.ReadableStreamDefaultReader) {
    wrap(ReadableStreamDefaultReader.prototype, "read", (orig) => function () {
      const p = orig.apply(this, arguments);
      const st = readerUrl.get(this);
      if (!st) return p;
      return p.then((r) => {
        try {
          const v = r && r.value;
          if (v && v.buffer instanceof ArrayBuffer) {
            tag(v.buffer, st.url);
            if (st.first && v.byteLength >= HEAD) { st.first = false; rememberHead(v, st.url); }
          }
        } catch (e) {}
        return r;
      });
    });
  }

  if (window.Blob) {
    wrap(Blob.prototype, "arrayBuffer", (orig) => function () {
      const url = blobUrl.get(this);
      const p = orig.apply(this, arguments);
      return url ? p.then((buf) => { tag(buf, url); return buf; }) : p;
    });
  }
  if (window.XMLHttpRequest) {
    wrap(XMLHttpRequest.prototype, "open", (orig) => function (method, url) {
      try { xhrUrl.set(this, String(url)); } catch (e) {}
      return orig.apply(this, arguments);
    });
    try {
      const desc = Object.getOwnPropertyDescriptor(XMLHttpRequest.prototype, "response");
      if (desc && desc.get) {
        Object.defineProperty(XMLHttpRequest.prototype, "response", {
          configurable: true,
          enumerable: desc.enumerable,
          get() {
            const res = desc.get.call(this);
            if (res instanceof ArrayBuffer && !bufferUrl.has(res)) {
              let url = "";
              try { url = this.responseURL || xhrUrl.get(this) || ""; } catch (e) {}
              if (url && !isHttp(url)) { try { url = new URL(url, location.href).href; } catch (e) {} }
              tag(res, url);
              rememberHead(res, url);
            }
            return res;
          }
        });
      }
    } catch (e) {}
  }

  // -------------------------------------------------- MediaSource bookkeeping
  if (window.URL && URL.createObjectURL) {
    wrap(URL, "createObjectURL", (orig) => function (obj) {
      const out = orig.apply(this, arguments);
      try {
        if ((window.MediaSource && obj instanceof MediaSource) ||
            (window.ManagedMediaSource && obj instanceof window.ManagedMediaSource)) {
          sourceOf.set(out, obj);
          if (sourceOf.size > 200) sourceOf.delete(sourceOf.keys().next().value);
        }
      } catch (e) {}
      return out;
    });
  }

  const MS = window.MediaSource;
  if (MS) {
    wrap(MS.prototype, "addSourceBuffer", (orig) => function (mime) {
      const sb = orig.apply(this, arguments);
      try {
        const track = { mime: String(mime || ""), urls: new Map(), appended: 0, untagged: 0, last: "" };
        trackOf.set(sb, track);
        const list = tracksOf.get(this) || [];
        list.push(track);
        tracksOf.set(this, list);
      } catch (e) {}
      return sb;
    });
  }

  const SB = window.SourceBuffer;
  if (SB) {
    wrap(SB.prototype, "appendBuffer", (orig) => function (data) {
      try {
        const track = trackOf.get(this);
        if (track) {
          const buf = data instanceof ArrayBuffer ? data : (data && data.buffer);
          let url = buf ? bufferUrl.get(buf) : null;
          if (!url) { const k = headKey(viewOf(data)); if (k) url = heads.get(k) || null; }
          track.appended++;
          if (url) {
            const key = strip(url);
            const rec = track.urls.get(key) || { url: key, count: 0, at: 0 };
            rec.count++;
            rec.at = Date.now();
            track.urls.set(key, rec);
            track.last = key;
            if (track.urls.size > MAX_URLS_PER_TRACK) {
              const oldest = [...track.urls.values()].sort((a, b) => a.at - b.at)[0];
              track.urls.delete(oldest.url);
            }
          } else {
            track.untagged++;
          }
        }
      } catch (e) {}
      return orig.apply(this, arguments);
    });
  }

  // -------------------------------------------------- answer overlay.js
  // overlay.js (isolated world) dispatches "unv-streams-query" on a <video>; we
  // answer synchronously with "unv-streams-answer" on the same element.  Only a
  // JSON string crosses between the two worlds.
  function describe(video) {
    const src = video.currentSrc || video.src || "";
    const out = { src: isHttp(src) ? src : "", kind: "none", tracks: [] };
    if (isHttp(src)) { out.kind = "file"; return out; }
    const ms = sourceOf.get(src);
    if (!ms) { out.kind = src.startsWith("blob:") ? "blob" : "none"; return out; }
    out.kind = "mse";
    for (const t of tracksOf.get(ms) || []) {
      const urls = [...t.urls.values()].sort((a, b) => b.at - a.at);
      out.tracks.push({
        mime: t.mime,
        current: t.last,
        urls: urls.map((u) => u.url),
        distinct: urls.length,
        appended: t.appended,
        untagged: t.untagged
      });
    }
    return out;
  }

  document.addEventListener("unv-streams-query", (e) => {
    try {
      const video = (e.composedPath && e.composedPath()[0]) || e.target; // may sit in a shadow root
      if (!video || video.tagName !== "VIDEO") return;
      video.dispatchEvent(new CustomEvent("unv-streams-answer", { detail: JSON.stringify(describe(video)) }));
    } catch (err) {}
  }, true);
})();
