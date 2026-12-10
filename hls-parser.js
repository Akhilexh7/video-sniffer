// hls-parser.js

/**
 * Parses an M3U8 index file to extract resolutions and qualities.
 * @param {string} m3u8Url The URL of the manifest file
 * @returns {Promise<Array<{quality: string, url: string}>>}
 */
// Optional hook the background installs so a direct fetch carries the page's
// Referer/Origin (via a declarativeNetRequest rule) before it is attempted.
let prepareDirectFetch = null;
export function setDirectFetchPreparer(fn) { prepareDirectFetch = typeof fn === "function" ? fn : null; }

// Fetch through the page itself: same cookies, Referer and origin as the site's
// own player, which is what CDNs that answer 403/412 to strangers check.
function fetchViaTab(url, tabId, frameId) {
  const canTalkToTab = typeof chrome !== "undefined" && chrome.tabs && typeof chrome.tabs.sendMessage === "function";
  if (canTalkToTab) {
    // Service worker / popup: message the page directly.  (A service worker's
    // runtime.sendMessage never reaches its own listeners.)
    const attempt = (fid) => new Promise((resolve, reject) => {
      const opts = typeof fid === "number" ? { frameId: fid } : {};
      chrome.tabs.sendMessage(tabId, { action: "proxy_fetch", url, responseType: "text" }, opts, (r) => {
        if (chrome.runtime.lastError) return reject(new Error(chrome.runtime.lastError.message));
        if (r && r.success) return resolve({ text: r.data, finalUrl: r.responseUrl || url });
        const err = new Error((r && r.error) || "Page fetch failed");
        err.status = r && r.status;
        reject(err);
      });
    });
    // The frame the video was seen in first, then the top page.
    const frames = [frameId, 0].filter((f, i, arr) => typeof f === "number" && arr.indexOf(f) === i);
    return (async () => {
      let best = null; // prefer an HTTP error (it explains more) over "no receiver"
      for (const fid of frames) {
        try {
          return await attempt(fid);
        } catch (e) {
          if (!best || (e.status && !best.status)) best = e;
        }
      }
      throw best || new Error("Page fetch failed");
    })();
  }
  // Offscreen document: only runtime messaging is available; background relays.
  return new Promise((resolve, reject) => {
    chrome.runtime.sendMessage({ action: "background_proxy_fetch", tabId, frameId, url, responseType: "text" }, (r) => {
      if (chrome.runtime.lastError) return reject(new Error(chrome.runtime.lastError.message));
      if (r && r.success) return resolve({ text: r.data, finalUrl: r.responseUrl || url });
      const err = new Error((r && r.error) || "Failed proxy fetch");
      err.status = r && r.status;
      reject(err);
    });
  });
}

async function fetchText(url, tabId, frameId = null) {
  let tabError = null;
  if (tabId && typeof chrome !== "undefined" && chrome.runtime) {
    try {
      return await fetchViaTab(url, tabId, frameId);
    } catch (e) {
      tabError = e;
      console.warn(`[Parser] Page fetch failed (${e.message}); trying a direct fetch.`);
    }
  }

  if (prepareDirectFetch && tabId) {
    try { await prepareDirectFetch(url, tabId, frameId); } catch (e) {}
  }
  let response;
  try {
    response = await fetch(url, { credentials: "include" });
    if (!response.ok && [401, 403, 412].includes(response.status)) {
      // Some CDNs reject cross-site cookies: try once without them.
      const bare = await fetch(url, { credentials: "omit" }).catch(() => null);
      if (bare && bare.ok) response = bare;
    }
  } catch (e) {
    throw new Error(tabError ? `${tabError.message}; direct: ${e.message}` : e.message);
  }
  if (!response.ok) {
    const status = `HTTP ${response.status}${response.statusText ? " " + response.statusText : ""}`;
    const hint = [401, 403, 412].includes(response.status)
      ? " (the site refused the request; play the video on the page, then Deep Scan)"
      : "";
    throw new Error(`${status}${hint}`);
  }
  const text = await response.text();
  return { text, finalUrl: response.url || url };
}

export async function parseM3U8(m3u8Url, tabId = null, frameId = null) {
  console.log(`[Parser] Fetching manifest: ${m3u8Url} for tab: ${tabId}`);
  const res = await fetchText(m3u8Url, tabId, frameId);
  const text = String(res.text || "").replace(/^\uFEFF/, "").trimStart();
  const finalUrl = res.finalUrl;

  if (!text.startsWith("#EXTM3U")) {
    throw new Error("Invalid M3U8 playlist format");
  }

  const lines = text.split("\n");
  const streams = [];
  const audioGroups = {};

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();

    if (line.startsWith("#EXT-X-MEDIA:")) {
      const media = parseAttributeList(line.substring("#EXT-X-MEDIA:".length));
      if (media.TYPE === "AUDIO" && media["GROUP-ID"] && media.URI) {
        const groupId = media["GROUP-ID"];
        if (!audioGroups[groupId]) audioGroups[groupId] = [];
        audioGroups[groupId].push({
          groupId,
          name: media.NAME || "Audio",
          language: media.LANGUAGE || "",
          default: media.DEFAULT === "YES",
          autoselect: media.AUTOSELECT === "YES",
          url: resolveUrl(finalUrl, media.URI)
        });
      }
      continue;
    }
    
    // Check for Master Playlist Stream Info
    if (line.startsWith("#EXT-X-STREAM-INF:")) {
      const metadata = parseStreamInf(line);
      
      // The actual stream playlist URL resides on the next non-empty line
      let urlLine = "";
      for (let j = i + 1; j < lines.length; j++) {
        const nextLine = lines[j].trim();
        if (nextLine && !nextLine.startsWith("#")) {
          urlLine = nextLine;
          i = j; // Move outer loop index forward
          break;
        }
      }

      if (urlLine) {
        const fullUrl = resolveUrl(finalUrl, urlLine);
        let quality = "Unknown";
        let height = 0;
        if (metadata.resolution) {
          const parts = metadata.resolution.toLowerCase().split("x");
          const width = parseInt(parts[0], 10);
          const h = parseInt(parts[1], 10);
          if (!isNaN(width) && !isNaN(h)) {
            height = Math.min(width, h);
            quality = `${height}p`;
            // 50/60 fps variants are a different quality from the 25/30 fps ones.
            if (metadata.frameRate && metadata.frameRate > 40) quality += Math.round(metadata.frameRate);
          } else {
            quality = `${parts[1] || parts[0]}p`;
          }
        } else if (metadata.audioOnly) {
          quality = "Audio only";
        } else if (metadata.bandwidth) {
          quality = metadata.bandwidth >= 1e6
            ? `${(metadata.bandwidth / 1e6).toFixed(1)} Mbps`
            : `${Math.round(metadata.bandwidth / 1000)} kbps`;
        }

        streams.push({
          quality: quality,
          url: fullUrl,
          resolution: metadata.resolution || "Auto",
          bandwidth: metadata.bandwidth || 0,
          height,
          frameRate: metadata.frameRate || null,
          codecs: metadata.codecs || "",
          audioGroupId: metadata.audioGroupId || null
        });
      }
    }
  }

  // Get any fallback default audio URL in case there's no audioGroupId linked to the stream
  let fallbackAudioUrl = null;
  const audioGroupKeys = Object.keys(audioGroups);
  if (audioGroupKeys.length > 0) {
    const firstGroup = audioGroups[audioGroupKeys[0]];
    fallbackAudioUrl = selectDefaultAudioRendition(firstGroup)?.url || null;
  }

  streams.forEach((stream) => {
    if (stream.quality === "Audio only") { stream.audioUrl = null; stream.audioRenditions = []; return; }
    const renditions = stream.audioGroupId ? (audioGroups[stream.audioGroupId] || []) : [];
    if (renditions.length === 0 && fallbackAudioUrl) {
      stream.audioUrl = fallbackAudioUrl;
    } else {
      stream.audioUrl = selectDefaultAudioRendition(renditions)?.url || null;
    }
    stream.audioRenditions = renditions;
  });

  // Sort streams by resolution/bandwidth descending (highest quality first)
  // Highest picture first (bitrate alone can rank a 720p60 above a 1080p30).
  const fps = (s) => s.frameRate || 0;
  streams.sort((a, b) => (b.height - a.height) || (fps(b) - fps(a)) || (b.bandwidth - a.bandwidth));

  // One entry per label.  Same label, different codecs: keep H.264 (plays and
  // merges everywhere), otherwise the higher bitrate.
  const isAvc = (s) => /avc1|avc3/i.test(s.codecs) || !s.codecs;
  const byLabel = new Map();
  for (const st of streams) {
    const prev = byLabel.get(st.quality);
    if (!prev || (isAvc(st) && !isAvc(prev)) || (isAvc(st) === isAvc(prev) && st.bandwidth > prev.bandwidth)) {
      byLabel.set(st.quality, st);
    }
  }
  const unique = streams.filter((st) => byLabel.get(st.quality) === st);

  console.log(`[Parser] Qualities extracted:`, unique);
  return unique;
}

// Parses attributes of #EXT-X-STREAM-INF
function parseStreamInf(line) {
  const result = {};
  const attributes = parseAttributeList(line.substring("#EXT-X-STREAM-INF:".length));
  
  // Extract RESOLUTION=1920x1080
  if (attributes.RESOLUTION) {
    result.resolution = attributes.RESOLUTION;
  }

  // Extract BANDWIDTH=5000000
  if (attributes.BANDWIDTH) {
    result.bandwidth = parseInt(attributes.BANDWIDTH);
  }

  if (attributes.AUDIO) {
    result.audioGroupId = attributes.AUDIO;
  }

  if (attributes["FRAME-RATE"]) {
    const fr = parseFloat(attributes["FRAME-RATE"]);
    if (fr > 0) result.frameRate = fr;
  }

  if (attributes.CODECS) {
    result.codecs = attributes.CODECS;
    if (!attributes.RESOLUTION && /mp4a|ac-3|ec-3|opus/i.test(attributes.CODECS) && !/avc|hvc|hev|av01|vp0?9/i.test(attributes.CODECS)) {
      result.audioOnly = true;
    }
  }

  return result;
}

function parseAttributeList(text) {
  const attributes = {};
  const regex = /([A-Z0-9-]+)=("[^"]*"|[^,]*)/gi;
  let match;

  while ((match = regex.exec(text)) !== null) {
    const rawValue = match[2].trim();
    attributes[match[1].toUpperCase()] = rawValue.startsWith('"') && rawValue.endsWith('"')
      ? rawValue.slice(1, -1)
      : rawValue;
  }

  return attributes;
}

function selectDefaultAudioRendition(renditions) {
  return renditions.find((rendition) => rendition.default) || renditions[0] || null;
}

function resolveUrl(baseUrl, relativeUrl) {
  if (relativeUrl.startsWith("http://") || relativeUrl.startsWith("https://")) {
    return relativeUrl;
  }
  try {
    const baseObj = new URL(baseUrl);
    const resolvedObj = new URL(relativeUrl, baseUrl);
    
    // Carry the master's token over only to children without a query of their
    // own; adding it to a signed child URL breaks the signature (403/412).
    if (baseObj.search && !resolvedObj.search) {
      const baseParams = new URLSearchParams(baseObj.search);
      const resolvedParams = new URLSearchParams(resolvedObj.search);
      for (const [key, val] of baseParams.entries()) {
        if (!resolvedParams.has(key)) {
          resolvedParams.set(key, val);
        }
      }
      resolvedObj.search = resolvedParams.toString();
    }
    return resolvedObj.href;
  } catch (e) {
    const baseParts = baseUrl.split("/");
    baseParts.pop(); // remove filename
    
    let urlWithParams = relativeUrl;
    if (!relativeUrl.includes("?")) {
      const baseQueryIndex = baseUrl.indexOf("?");
      if (baseQueryIndex !== -1) {
        urlWithParams += baseUrl.substring(baseQueryIndex);
      }
    }
    
    if (relativeUrl.startsWith("/")) {
      const domainMatch = baseUrl.match(/^(https?:\/\/[^\/]+)/);
      const domain = domainMatch ? domainMatch[1] : "";
      return domain + urlWithParams;
    }
    
    return baseParts.join("/") + "/" + urlWithParams;
  }
}
