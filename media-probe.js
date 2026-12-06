// media-probe.js
// Identifies what a detected MP4 stream actually contains (video only, audio
// only, or both) and finds the matching audio stream for a video-only one.
//
// Sites such as Instagram, Facebook and Reddit play DASH: the picture and the
// sound are two separate MP4 files, and both are often served with a
// "video/mp4" content type.  Downloading only the picture stream gives a file
// with no sound, so we look inside the file header (the MP4 "hdlr" boxes) to
// tell the two apart and then pair them for merging.

const PROBE_HEAD_BYTES = 256 * 1024;      // first request: ftyp + moov (+ sidx) for DASH files
const PROBE_MAX_MOOV_BYTES = 6 * 1024 * 1024; // never pull more than this to read a moov box
const PROBE_TIMEOUT_MS = 10000;

// ---------------------------------------------------------------------------
// URL hints (Instagram / Facebook CDN "efg" parameter)
// ---------------------------------------------------------------------------

// Meta CDN URLs carry an "efg" query parameter: base64 JSON that names the
// encoding ("vencode_tag") and the asset the stream belongs to.  Audio and
// video representations of the same post share the same xpv_asset_id.
export function decodeEfgHints(urlStr) {
  try {
    const efg = new URL(urlStr).searchParams.get("efg");
    if (!efg) return null;
    let b64 = efg.replace(/-/g, "+").replace(/_/g, "/").replace(/\s/g, "");
    while (b64.length % 4) b64 += "=";
    const data = JSON.parse(atob(b64));
    const tag = String(data.vencode_tag || "").toLowerCase();
    let kind = null;
    if (tag.includes("audio")) kind = "audio";
    else if (tag.includes("dash")) kind = "video"; // DASH video representation = picture only
    const assetId = data.xpv_asset_id != null ? String(data.xpv_asset_id)
      : (data.video_id != null ? String(data.video_id) : null);
    const durationSec = typeof data.duration_s === "number" && data.duration_s > 0 ? data.duration_s : null;
    return { kind, assetId, durationSec, tag };
  } catch (e) {
    return null;
  }
}

export function stripRangeParams(urlStr) {
  try {
    const url = new URL(urlStr);
    ["bytestart", "byteend", "range", "rn", "obufp", "index", "sq"].forEach((p) => url.searchParams.delete(p));
    return url.href;
  } catch (e) {
    return urlStr;
  }
}

// ---------------------------------------------------------------------------
// MP4 box parsing
// ---------------------------------------------------------------------------

function boxType(bytes, offset) {
  return String.fromCharCode(bytes[offset + 4], bytes[offset + 5], bytes[offset + 6], bytes[offset + 7]);
}

// Reads the box header at `offset`.  `fileOffset` is where `bytes` starts in
// the file (used so that sizes larger than the buffer are still reported).
function readBoxHeader(view, bytes, offset) {
  if (offset + 8 > bytes.length) return null;
  let size = view.getUint32(offset);
  let headerSize = 8;
  if (size === 1) {
    if (offset + 16 > bytes.length) return null;
    size = view.getUint32(offset + 8) * 0x100000000 + view.getUint32(offset + 12);
    headerSize = 16;
  }
  return { type: boxType(bytes, offset), size, headerSize };
}

function childBoxes(view, bytes, start, end) {
  const out = [];
  let offset = start;
  while (offset + 8 <= end) {
    const h = readBoxHeader(view, bytes, offset);
    if (!h) break;
    const size = h.size === 0 ? end - offset : h.size;
    if (size < h.headerSize || offset + size > end) break;
    out.push({ type: h.type, start: offset, payload: offset + h.headerSize, end: offset + size });
    offset += size;
  }
  return out;
}

function readFullBoxTimescaleDuration(view, payload) {
  const version = view.getUint8(payload);
  if (version === 1) {
    const timescale = view.getUint32(payload + 20);
    const duration = view.getUint32(payload + 24) * 0x100000000 + view.getUint32(payload + 28);
    return { timescale, duration };
  }
  return { timescale: view.getUint32(payload + 12), duration: view.getUint32(payload + 16) };
}

// Parses a complete moov box. Returns { hasVideo, hasAudio, durationSec }.
export function parseMoov(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const top = childBoxes(view, bytes, 0, bytes.length);
  const moov = top.find((b) => b.type === "moov");
  if (!moov) return null;

  let hasVideo = false;
  let hasAudio = false;
  let durationSec = null;
  let movieTimescale = 0;

  const moovChildren = childBoxes(view, bytes, moov.payload, moov.end);
  const mvhd = moovChildren.find((b) => b.type === "mvhd");
  if (mvhd) {
    const { timescale, duration } = readFullBoxTimescaleDuration(view, mvhd.payload);
    movieTimescale = timescale;
    if (timescale && duration && duration !== 0xffffffff) durationSec = duration / timescale;
  }

  // Fragmented files often leave mvhd.duration at 0 and put it in mvex.mehd.
  if (!durationSec && movieTimescale) {
    const mvex = moovChildren.find((b) => b.type === "mvex");
    if (mvex) {
      const mehd = childBoxes(view, bytes, mvex.payload, mvex.end).find((b) => b.type === "mehd");
      if (mehd) {
        const version = view.getUint8(mehd.payload);
        const d = version === 1
          ? view.getUint32(mehd.payload + 4) * 0x100000000 + view.getUint32(mehd.payload + 8)
          : view.getUint32(mehd.payload + 4);
        if (d) durationSec = d / movieTimescale;
      }
    }
  }

  for (const trak of moovChildren.filter((b) => b.type === "trak")) {
    const mdia = childBoxes(view, bytes, trak.payload, trak.end).find((b) => b.type === "mdia");
    if (!mdia) continue;
    const mdiaChildren = childBoxes(view, bytes, mdia.payload, mdia.end);
    const hdlr = mdiaChildren.find((b) => b.type === "hdlr");
    if (!hdlr || hdlr.payload + 12 > hdlr.end) continue;
    const handler = boxType(bytes, hdlr.payload + 4); // version/flags(4) + pre_defined(4) -> handler_type
    if (handler === "vide") hasVideo = true;
    if (handler === "soun") hasAudio = true;

    if (!durationSec) {
      const mdhd = mdiaChildren.find((b) => b.type === "mdhd");
      if (mdhd) {
        const { timescale, duration } = readFullBoxTimescaleDuration(view, mdhd.payload);
        if (timescale && duration && duration !== 0xffffffff) durationSec = duration / timescale;
      }
    }
  }

  return { hasVideo, hasAudio, durationSec };
}

// Sums the subsegment durations of a sidx box (DASH segment index).
export function parseSidxDuration(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const sidx = childBoxes(view, bytes, 0, bytes.length).find((b) => b.type === "sidx");
  if (!sidx) return null;
  let p = sidx.payload;
  const version = view.getUint8(p);
  p += 4; // version + flags
  p += 4; // reference_ID
  const timescale = view.getUint32(p); p += 4;
  p += version === 0 ? 8 : 16; // earliest_presentation_time + first_offset
  p += 2; // reserved
  const count = view.getUint16(p); p += 2;
  let total = 0;
  for (let i = 0; i < count && p + 12 <= sidx.end; i++) {
    total += view.getUint32(p + 4);
    p += 12;
  }
  return timescale && total ? total / timescale : null;
}

// ---------------------------------------------------------------------------
// Network probing
// ---------------------------------------------------------------------------

// Fetches at most `maxBytes` starting at `start`.  Reads the body as a stream
// and aborts early, so a server that ignores Range never makes us download a
// whole video just to look at its header.
async function fetchPartial(url, start, maxBytes, fetchImpl) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), PROBE_TIMEOUT_MS);
  try {
    const res = await fetchImpl(url, {
      headers: { Range: `bytes=${start}-${start + maxBytes - 1}` },
      signal: controller.signal
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    if (start > 0 && res.status !== 206) throw new Error("Range not supported");

    let totalSize = null;
    const cr = res.headers.get("content-range");
    const m = cr && cr.match(/bytes\s+\d+-\d+\/(\d+)/i);
    if (m) totalSize = parseInt(m[1], 10);
    else if (res.status === 200) {
      const len = parseInt(res.headers.get("content-length") || "", 10);
      if (len > 0) totalSize = len;
    }

    const out = new Uint8Array(maxBytes);
    let length = 0;
    if (res.body && res.body.getReader) {
      const reader = res.body.getReader();
      while (length < maxBytes) {
        const { done, value } = await reader.read();
        if (done) break;
        const take = Math.min(value.length, maxBytes - length);
        out.set(value.subarray(0, take), length);
        length += take;
      }
      try { reader.cancel(); } catch (e) {}
    } else {
      const buf = new Uint8Array(await res.arrayBuffer());
      const take = Math.min(buf.length, maxBytes);
      out.set(buf.subarray(0, take));
      length = take;
    }
    controller.abort();
    return { bytes: out.subarray(0, length), totalSize, contentType: res.headers.get("content-type") || "" };
  } finally {
    clearTimeout(timer);
  }
}

// Inspects an MP4 URL. Resolves to
//   { kind: "video" | "audio" | "muxed" | null, hasVideo, hasAudio, durationSec, totalSize }
// kind === null means "could not tell" (not an MP4, moov not reachable, network error).
export async function probeMp4Tracks(url, fetchImpl = (u, o) => fetch(u, o)) {
  const result = { kind: null, hasVideo: false, hasAudio: false, durationSec: null, totalSize: null };
  const head = await fetchPartial(url, 0, PROBE_HEAD_BYTES, fetchImpl);
  result.totalSize = head.totalSize;

  let bytes = head.bytes;
  let base = 0; // file offset of bytes[0]
  let moovBytes = null;
  let sidxDuration = null;

  for (let hop = 0; hop < 4 && !moovBytes; hop++) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    let offset = 0;
    let nextFileOffset = null;
    let sawFtyp = false;
    while (offset + 8 <= bytes.length) {
      const h = readBoxHeader(view, bytes, offset);
      if (!h || !/^[a-zA-Z0-9 ]{4}$/.test(h.type)) break;
      if (h.type === "ftyp") sawFtyp = true;
      const size = h.size === 0 ? (result.totalSize ? result.totalSize - (base + offset) : bytes.length - offset) : h.size;
      if (size < h.headerSize) break;

      if (h.type === "moov") {
        if (offset + size <= bytes.length) {
          moovBytes = bytes.subarray(offset, offset + size);
        } else if (size <= PROBE_MAX_MOOV_BYTES) {
          const part = await fetchPartial(url, base + offset, size, fetchImpl);
          if (part.bytes.length >= size) moovBytes = part.bytes;
        }
        // A sidx usually follows the moov in DASH files; peek at it for the duration.
        if (moovBytes && offset + size + 8 <= bytes.length) {
          sidxDuration = parseSidxDuration(bytes.subarray(offset + size));
        }
        break;
      }

      if (offset + size > bytes.length) {
        nextFileOffset = base + offset + size; // box (e.g. mdat) runs past what we have: skip over it
        break;
      }
      offset += size;
    }

    if (hop === 0 && !sawFtyp && !moovBytes) return result; // not an MP4 file
    if (moovBytes || nextFileOffset === null) break;
    if (result.totalSize && nextFileOffset >= result.totalSize) break;
    const tail = await fetchPartial(url, nextFileOffset, 64 * 1024, fetchImpl);
    bytes = tail.bytes;
    base = nextFileOffset;
  }

  if (!moovBytes) return result;
  const info = parseMoov(moovBytes);
  if (!info) return result;

  result.hasVideo = info.hasVideo;
  result.hasAudio = info.hasAudio;
  result.durationSec = info.durationSec || sidxDuration || null;
  if (info.hasVideo && info.hasAudio) result.kind = "muxed";
  else if (info.hasVideo) result.kind = "video";
  else if (info.hasAudio) result.kind = "audio";
  return result;
}

// ---------------------------------------------------------------------------
// Pairing
// ---------------------------------------------------------------------------

function baseDomain(urlStr) {
  try {
    const parts = new URL(urlStr).hostname.split(".");
    return parts.slice(-2).join(".");
  } catch (e) {
    return "";
  }
}

function sharedPathPrefix(url1, url2) {
  try {
    const u1 = new URL(url1);
    const u2 = new URL(url2);
    if (u1.origin !== u2.origin) return -1;
    const p1 = u1.pathname.split("/");
    const p2 = u2.pathname.split("/");
    let n = 0;
    while (n < Math.min(p1.length, p2.length) && p1[n] === p2[n]) n++;
    return n;
  } catch (e) {
    return -1;
  }
}

// Scores how likely `audio` is the sound track of `video`.  Returns -1 when
// they must not be paired.  Higher is better.
//   - same asset id (Meta CDNs): certain match
//   - different asset ids: never
//   - otherwise durations must agree, and the streams must come from the same site
export function scoreAudioMatch(video, audio, { allowUrlOnly = false, now = Date.now() } = {}) {
  if (!video || !audio || !video.url || !audio.url || video.url === audio.url) return -1;
  if (video.assetId && audio.assetId) return video.assetId === audio.assetId ? 1000 : -1;
  if (baseDomain(video.url) !== baseDomain(audio.url)) return -1;

  let score = 0;
  const vd = video.durationSec;
  const ad = audio.durationSec;
  if (vd && ad) {
    const diff = Math.abs(vd - ad);
    if (diff > Math.max(1.5, vd * 0.03)) return -1;
    score += 500 - diff * 100;
  } else if (!allowUrlOnly) {
    return -1;
  }

  const prefix = sharedPathPrefix(video.url, audio.url);
  if (!(vd && ad) && prefix < 1) return -1;
  score += Math.max(0, prefix) * 10;

  // Prefer the audio stream that loaded closest in time to the video.
  if (audio.timestamp) {
    const ageSec = Math.abs(now - audio.timestamp) / 1000;
    score += Math.max(0, 60 - ageSec) / 10;
  }
  return score;
}

export function findBestAudio(video, audios, options = {}) {
  let best = null;
  let bestScore = -1;
  for (const audio of audios || []) {
    const score = scoreAudioMatch(video, audio, options);
    if (score > bestScore) {
      bestScore = score;
      best = audio;
    }
  }
  return best ? { audio: best, score: bestScore } : null;
}
