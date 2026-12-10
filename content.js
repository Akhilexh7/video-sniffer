// content.js
console.log("[Detector] Content script injected on page:", window.location.href);

// Clear the video registry in background script for this tab when page reloads/refreshes
chrome.runtime.sendMessage({ action: "clear_video_registry" }).catch(() => {});

const MEDIA_URL_PATTERN = /\.(m3u8|mpd|mp4|webm|mkv|flv|avi|mov|3gp)(?:[?#][^\s"'<>]*)?$/i;
const ABSOLUTE_MEDIA_URL_REGEX = /(?:https?:)?\/\/[^\s"'<>\\]+?\.(?:m3u8|mpd|mp4|webm|mkv|flv|avi|mov|3gp)(?:[?#][^\s"'<>\\]*)?/gi;
// Only paths that really start at "/" or "./": not the tail of "media/x.mp4".
const RELATIVE_MEDIA_URL_REGEX = /(?<![\w.\-~%/:])(?:\/|\.\.?\/)[^\s"'<>\\]+?\.(?:m3u8|mpd|mp4|webm|mkv|flv|avi|mov|3gp)(?:[?#][^\s"'<>\\]*)?/gi;
const observedVideoElements = new WeakSet();
let filterAdClips = true;

if (typeof chrome !== "undefined" && chrome.storage && chrome.storage.local) {
  chrome.storage.local.get({ filterAdClips: true }, (data) => {
    filterAdClips = data.filterAdClips !== false;
  });
  if (chrome.storage.onChanged) {
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area === "local" && changes.filterAdClips) {
        filterAdClips = changes.filterAdClips.newValue !== false;
      }
    });
  }
}

// Scan the page for video elements and sources
function scanPageForVideos() {
  const instagramFound = scanInstagramPageForVideos();

  const videos = document.querySelectorAll("video");
  videos.forEach((video) => {
    if (isInstagramHost() && instagramFound) {
      return;
    }
    handleVideoElement(video);
  });

  // Also check if there are source tags
  const sources = document.querySelectorAll("video source");
  sources.forEach((source) => {
    if (isInstagramHost() && instagramFound) {
      return;
    }
    if (source.src) {
      const parentVideo = source.closest("video");
      const thumbnail = parentVideo ? parentVideo.poster : null;
      reportVideo(source.src, "source", thumbnail);
    }
  });

  // Check iframe elements (like Vimeo/YouTube embeds)
  const iframes = document.querySelectorAll("iframe");
  iframes.forEach((iframe) => {
    if (iframe.src && (iframe.src.includes("youtube.com/embed/") || iframe.src.includes("player.vimeo.com/video/"))) {
      let thumbnail = null;
      if (iframe.src.includes("youtube.com/embed/")) {
        try {
          const match = iframe.src.match(/\/embed\/([^/?#]+)/);
          if (match && match[1]) {
            thumbnail = `https://img.youtube.com/vi/${match[1]}/mqdefault.jpg`;
          }
        } catch (e) {}
      }
      reportVideo(iframe.src, "iframe", thumbnail);
    }
  });

  scanAttributesForMediaUrls(document);
  scanPageMarkupForMediaUrls();
  scanPreloadAndScripts();
}

function primeVideoMetadata(video) {
  // Never touch MediaSource/blob players (Instagram, Facebook, ...): calling
  // load() on them detaches the stream and breaks playback on the page.
  const src = video.currentSrc || video.src || "";
  if (!src || !/^https?:/i.test(src)) return;
  if (video.preload === "none" || !video.preload) {
    video.preload = "metadata";
  }
  if (video.readyState === 0 && video.src) {
    try {
      video.load();
    } catch (e) {}
  }
}

function handleVideoElement(video) {
  if (observedVideoElements.has(video)) return;

  primeVideoMetadata(video);

  const checkAndReport = () => {
    const isInsta = isInstagramHost();

    if (filterAdClips) {
      // Skip silent looping previews (e.g. video thumbnails on hover), except on Instagram
      if (!isInsta && video.loop && video.muted && !video.controls) {
        console.log("[Detector] Skipping muted looping preview video tag.");
        return;
      }

      // Skip tiny preview cards or ad players (width/height under 200px)
      if (video.offsetWidth > 0 && video.offsetWidth < 200) {
        console.log("[Detector] Skipping small preview thumbnail video tag.");
        return;
      }

      // Skip short previews (under 8 seconds duration), except on Instagram
      if (!isInsta && video.duration && video.duration < 8) {
        console.log("[Detector] Skipping likely preview (duration < 8s).");
        return;
      }
    }

    if (video.src) {
      reportVideoFromElement(video, "video", video.poster);
    }
  };

  checkAndReport();

  video.addEventListener("loadedmetadata", checkAndReport);
  video.addEventListener("durationchange", checkAndReport);

  observedVideoElements.add(video);

  // Monitor for changes in the src attribute of this video element
  const observer = new MutationObserver((mutations) => {
    mutations.forEach((mutation) => {
      if (mutation.attributeName === "src" && video.src) {
        checkAndReport();
      }
    });
  });
  observer.observe(video, { attributes: true, attributeFilter: ["src"] });
}

function reportVideoFromElement(video, source, thumbnail) {
  const trackHints = getMediaTrackHints(video);
  reportVideo(video.src, source, thumbnail, trackHints);
}

// Reports the video to background.js
function reportVideo(url, source, thumbnail, trackHints = {}, mediaExtras = {}) {
  if (!url) return;
  
  // Ignore Blob URLs since background.js catches their underlying network requests (HLS/DASH/MP4)
  if (url.startsWith("blob:")) return;

  // Ignore DOM/markup scans on YouTube host to let native main-world sniffer register formats
  if (window.location.hostname.includes("youtube.com")) return;

  const cleanUrl = url.split('?')[0].split('#')[0].toLowerCase();
  
  let instagramDescription = null;
  if (window.location.hostname.includes("instagram.com")) {
    try {
      const ogDesc = document.querySelector('meta[property="og:description"]');
      const descMeta = document.querySelector('meta[name="description"]');
      const ogTitle = document.querySelector('meta[property="og:title"]');
      
      let rawDesc = "";
      if (ogDesc && ogDesc.content) {
        rawDesc = ogDesc.content;
      } else if (descMeta && descMeta.content) {
        rawDesc = descMeta.content;
      } else if (ogTitle && ogTitle.content) {
        rawDesc = ogTitle.content;
      }
      
      if (rawDesc) {
        const quoteMatch = rawDesc.match(/:\s*['"](.+?)['"](?:\s*|$)/s);
        if (quoteMatch && quoteMatch[1]) {
          instagramDescription = quoteMatch[1];
        } else {
          const onInstaIdx = rawDesc.indexOf("on Instagram:");
          if (onInstaIdx !== -1) {
            instagramDescription = rawDesc.substring(0, onInstaIdx).trim();
          } else {
            instagramDescription = rawDesc;
          }
        }
        
        if (instagramDescription) {
          instagramDescription = instagramDescription
            .replace(/[\\/*?:"<>|]/g, "")
            .replace(/\s+/g, " ")
            .trim();
          if (instagramDescription.length > 96) {
            instagramDescription = instagramDescription.substring(0, 96).trim();
          }
        }
      }
    } catch (e) {
      console.warn("[Detector] Failed to extract Instagram description:", e);
    }
  }

  let type = null;
  let title = "";

  if (cleanUrl.includes("cdninstagram.com") && (url.includes("bytestart=") || url.includes("byteend="))) {
    type = "mp4";
    title = "Instagram Video";
  }

  if (!type && cleanUrl.includes(".m3u8")) {
    type = "hls";
    title = "HLS Video (Multi-Quality)";
  } else if (!type && cleanUrl.includes(".mpd")) {
    type = "dash";
    title = "DASH Video (Adaptive Quality)";
  } else if (!type && cleanUrl.endsWith(".mp4")) {
    type = "mp4";
    title = "MP4 Video";
  } else if (!type && cleanUrl.endsWith(".webm")) {
    type = "webm";
    title = "WebM Video";
  } else if (!type && cleanUrl.endsWith(".mkv")) {
    type = "mkv";
    title = "MKV Video";
  } else if (!type && cleanUrl.endsWith(".flv")) {
    type = "flv";
    title = "FLV Video";
  } else if (!type && cleanUrl.endsWith(".avi")) {
    type = "avi";
    title = "AVI Video";
  } else if (!type && cleanUrl.endsWith(".mov")) {
    type = "mov";
    title = "MOV Video";
  } else if (!type && cleanUrl.endsWith(".3gp")) {
    type = "3gp";
    title = "3GP Video";
  } else if (!type && url.includes("youtube.com/embed/")) {
    type = "youtube";
    title = "YouTube Video";
  } else if (!type && url.includes("player.vimeo.com/video/")) {
    type = "vimeo";
    title = "Vimeo Video";
  }

  if (type) {
    chrome.runtime.sendMessage({
      action: "register_detected_video",
      video: {
        url: url,
        type: type,
        quality: "DOM",
        resolution: trackHints.resolution || (type === "hls" || type === "dash" ? "Auto" : "Direct"),
        title: title,
        source: source,
        thumbnail: thumbnail || null,
        audioUrl: mediaExtras.audioUrl || undefined,
        hasAudio: typeof trackHints.hasAudio === "boolean" ? trackHints.hasAudio : undefined,
        hasVideo: typeof trackHints.hasVideo === "boolean" ? trackHints.hasVideo : undefined,
        instagramDescription: instagramDescription || undefined
      }
    }).catch((err) => {
      // Suppress connection errors if background is reloading
    });
  }
}

function getMediaTrackHints(video) {
  let hasAudio;
  let hasVideo;
  let resolution;

  try {
    if (video.videoWidth || video.videoHeight) {
      hasVideo = true;
      resolution = `${video.videoWidth}x${video.videoHeight}`;
    }

    if (video.audioTracks && typeof video.audioTracks.length === "number") {
      hasAudio = video.audioTracks.length > 0;
    } else if (typeof video.webkitAudioDecodedByteCount === "number") {
      hasAudio = video.webkitAudioDecodedByteCount > 0;
    }
  } catch (e) {}

  return { hasAudio, hasVideo, resolution };
}

function reportMediaCandidate(candidate, source, thumbnail) {
  const resolvedUrl = normalizeCandidateUrl(candidate);
  if (!resolvedUrl || !isSupportedMediaUrl(resolvedUrl)) return;
  reportVideo(resolvedUrl, source, thumbnail);
}

function getInstagramEmbedUrl() {
  const href = window.location.href;
  let match = href.match(/\/p\/([^/?#]+)/);
  if (!match) match = href.match(/\/reel\/([^/?#]+)/);
  if (!match) match = href.match(/\/tv\/([^/?#]+)/);
  if (!match) match = href.match(/\/reels\/([^/?#]+)/);
  
  if (match && match[1]) {
    const shortcode = match[1];
    return `https://www.instagram.com/p/${shortcode}/embed/`;
  }
  return null;
}

function scanInstagramPageForVideos() {
  if (!isInstagramHost()) return false;

  const extracted = extractInstagramMediaUrls(document.documentElement ? document.documentElement.innerHTML : "");
  const urls = new Set(extracted.videoUrls);

  Array.from(document.scripts || []).forEach((script) => {
    if (script && script.textContent) {
      const scriptExtracted = extractInstagramMediaUrls(script.textContent);
      scriptExtracted.videoUrls.forEach((url) => urls.add(url));
    }
  });

  [
    'meta[property="og:video"]',
    'meta[property="og:video:url"]',
    'meta[property="og:video:secure_url"]',
    'meta[name="twitter:player:stream"]'
  ].forEach((selector) => {
    const meta = document.querySelector(selector);
    if (meta && meta.content) {
      const normalized = normalizeCandidateUrl(meta.content);
      if (normalized) urls.add(normalized);
    }
  });

  // Fetch the progressive MP4 URL from the Instagram embed page
  const embedUrl = getInstagramEmbedUrl();
  if (embedUrl) {
    console.log("[Detector] Found Instagram post/reel, fetching embed payload:", embedUrl);
    fetch(embedUrl)
      .then((res) => {
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return res.text();
      })
      .then((html) => {
        const embedExtracted = extractInstagramMediaUrls(html);
        console.log("[Detector] Extracted from Instagram embed HTML:", embedExtracted);
        
        const embedVideoUrls = new Set(embedExtracted.videoUrls);
        if (embedVideoUrls.size > 0) {
          embedVideoUrls.forEach((videoUrl) => {
            console.log("[Detector] Registering high-quality Instagram progressive MP4 with audio:", videoUrl);
            reportVideo(videoUrl, "instagram_embed_url", null, { hasAudio: true, hasVideo: true });
          });
        }
      })
      .catch((err) => {
        console.error("[Detector] Failed to extract from Instagram embed page:", err);
      });
    return true; // We are handling it via embed fetch
  }

  if (urls.size === 0) return false;

  Array.from(urls).forEach((url) => {
    // Keep Instagram downloads as the exact media URL exposed by the page.
    // Do not infer or attach a second audio URL for browser-side remuxing.
    reportVideo(url, "instagram_video_url", null);
  });

  return true;
}

function extractInstagramMediaUrls(text) {
  const videoUrls = new Set();
  const audioUrls = new Set();
  const sourceText = String(text || "");
  const videoRegex = /["'](?:video_url|og:video|og:video:secure_url|video_url_hd|video_versions)["']\s*:\s*(?:\[\s*)?["']([^"']+)['"]/gi;
  const audioRegex = /["'](?:audio_url|audio_url_hd|audio_versions)["']\s*:\s*(?:\[\s*)?["']([^"']+)['"]/gi;

  let match;
  while ((match = videoRegex.exec(sourceText)) !== null) {
    const value = match[1]
      .replace(/\\u0026/gi, "&")
      .replace(/\\\//g, "/")
      .replace(/&amp;/gi, "&");
    const normalized = normalizeCandidateUrl(value);
    if (normalized) videoUrls.add(normalized);
  }

  while ((match = audioRegex.exec(sourceText)) !== null) {
    const value = match[1]
      .replace(/\\u0026/gi, "&")
      .replace(/\\\//g, "/")
      .replace(/&amp;/gi, "&");
    const normalized = normalizeCandidateUrl(value);
    if (normalized) audioUrls.add(normalized);
  }

  // Support direct video/source tags in the html text (for embeds)
  const videoTagRegex = /<video[^>]+src=["']([^"']+)["']/gi;
  const sourceTagRegex = /<source[^>]+src=["']([^"']+)["']/gi;
  while ((match = videoTagRegex.exec(sourceText)) !== null) {
    const value = match[1]
      .replace(/\\u0026/gi, "&")
      .replace(/\\\//g, "/")
      .replace(/&amp;/gi, "&");
    const normalized = normalizeCandidateUrl(value);
    if (normalized) videoUrls.add(normalized);
  }
  while ((match = sourceTagRegex.exec(sourceText)) !== null) {
    const value = match[1]
      .replace(/\\u0026/gi, "&")
      .replace(/\\\//g, "/")
      .replace(/&amp;/gi, "&");
    const normalized = normalizeCandidateUrl(value);
    if (normalized) videoUrls.add(normalized);
  }

  return { videoUrls: Array.from(videoUrls), audioUrls: Array.from(audioUrls) };
}

function isInstagramHost() {
  return window.location.hostname.includes("instagram.com");
}

function isSupportedMediaUrl(url) {
  try {
    const parsed = new URL(url, window.location.href);
    if (parsed.hostname.includes("cdninstagram.com") && (parsed.searchParams.has("bytestart") || parsed.searchParams.has("byteend"))) {
      return true;
    }
    return MEDIA_URL_PATTERN.test(`${parsed.pathname}${parsed.search}`);
  } catch (e) {
    return MEDIA_URL_PATTERN.test(url.split("#")[0]) || /cdninstagram\.com/i.test(url);
  }
}

function normalizeCandidateUrl(candidate) {
  if (!candidate) return null;

  let value = String(candidate)
    .replace(/\\u0026/gi, "&")
    .replace(/&amp;/gi, "&")
    .replace(/\\\//g, "/")
    .replace(/\\&/g, "&")
    .trim();

  value = value.replace(/[),.;\]}]+$/g, "");

  try {
    return new URL(value, window.location.href).href;
  } catch (e) {
    return null;
  }
}

function scanAttributesForMediaUrls(root) {
  if (document.querySelectorAll("video").length > 0) {
    console.log("[Detector] Skipping attribute scan — standard DOM video already exists.");
    return;
  }
  const elements = root.querySelectorAll ? root.querySelectorAll("*") : [];
  elements.forEach((element) => {
    Array.from(element.attributes || []).forEach((attr) => {
      if (!attr.value || !mightContainMediaUrl(attr.value)) return;
      extractMediaUrls(attr.value).forEach((url) => {
        reportMediaCandidate(url, `attribute:${attr.name}`, element.poster || null);
      });
    });
  });
}

function scanPageMarkupForMediaUrls() {
  if (document.querySelectorAll("video").length > 0) {
    console.log("[Detector] Skipping markup scan — standard DOM video already exists.");
    return;
  }
  const root = document.documentElement;
  if (!root) return;

  const markup = root.innerHTML || "";
  if (!mightContainMediaUrl(markup)) return;

  extractMediaUrls(markup).forEach((url) => {
    reportMediaCandidate(url, "page_markup");
  });
}

function extractMediaUrls(text) {
  const normalizedText = String(text)
    .replace(/\\u0026/gi, "&")
    .replace(/&amp;/gi, "&")
    .replace(/\\\//g, "/");
  const matches = new Set();

  for (const match of normalizedText.matchAll(ABSOLUTE_MEDIA_URL_REGEX)) {
    matches.add(match[0]);
  }

  for (const match of normalizedText.matchAll(RELATIVE_MEDIA_URL_REGEX)) {
    matches.add(match[0]);
  }

  return Array.from(matches);
}

function mightContainMediaUrl(text) {
  return /\.(m3u8|mpd|mp4|webm|mkv|flv|avi|mov|3gp)/i.test(String(text));
}

function debounce(fn, delay) {
  let timer = null;
  return () => {
    clearTimeout(timer);
    timer = setTimeout(fn, delay);
  };
}

function injectEarlyMediaSnifferScript() {
  const scriptStr = `
    (function() {
      if (window.__unvdownloader_media_sniffer_injected__) return;
      window.__unvdownloader_media_sniffer_injected__ = true;

      const mediaUrlPattern = /\\.(m3u8|mpd|mp4|webm|mkv|flv|avi|mov|3gp)(?:[?#]|$)/i;

      function maybePostUrl(value, source) {
        if (!value) return;
        let url = "";

        try {
          if (typeof value === "string") {
            url = value;
          } else if (value instanceof Request) {
            url = value.url;
          } else if (value instanceof URL) {
            url = value.href;
          } else if (value && typeof value.url === "string") {
            url = value.url;
          }
        } catch (e) {}

        if (url && mediaUrlPattern.test(url)) {
          window.postMessage({
            type: "EARLY_MEDIA_URL",
            url: url,
            source: source,
            title: document.title
          }, "*");
        }
      }

      const originalFetch = window.fetch;
      if (typeof originalFetch === "function") {
        window.fetch = function(...args) {
          maybePostUrl(args[0], "fetch");
          return originalFetch.apply(this, args).then((response) => {
            maybePostUrl(response && response.url, "fetch_response");
            return response;
          });
        };
      }

      const originalOpen = XMLHttpRequest.prototype.open;
      XMLHttpRequest.prototype.open = function(method, url) {
        this.__unvdownloader_url = url;
        maybePostUrl(url, "xhr");
        return originalOpen.apply(this, arguments);
      };

      const originalSetAttribute = Element.prototype.setAttribute;
      Element.prototype.setAttribute = function(name, value) {
        if (typeof value === "string" && /^(src|href|data-src|data-hls|data-m3u8|data-url|poster)$/i.test(name)) {
          maybePostUrl(value, "setAttribute:" + name);
        }
        return originalSetAttribute.apply(this, arguments);
      };

      if (window.PerformanceObserver) {
        try {
          const observer = new PerformanceObserver((list) => {
            list.getEntries().forEach((entry) => maybePostUrl(entry.name, "performance"));
          });
          observer.observe({ entryTypes: ["resource"] });
        } catch (e) {}
      }

      try {
        performance.getEntriesByType("resource").forEach((entry) => maybePostUrl(entry.name, "performance_existing"));
      } catch (e) {}

      function hookPlayerLibraries() {
        if (window.videojs) {
          const originalVideojs = window.videojs;
          window.videojs = function(...args) {
            const player = originalVideojs.apply(this, args);
            try {
              const src = player.currentSrc?.() || player.src?.();
              if (src) maybePostUrl(src, "videojs_init");
            } catch (e) {}
            return player;
          };
        }

        if (window.jwplayer) {
          const originalSetup = window.jwplayer.prototype?.setup;
          if (originalSetup) {
            window.jwplayer.prototype.setup = function(config) {
              try {
                const sources = config?.sources || (config?.file ? [{ file: config.file }] : []);
                sources.forEach(s => {
                  if (s.file) maybePostUrl(s.file, "jwplayer_setup");
                });
              } catch (e) {}
              return originalSetup.apply(this, arguments);
            };
          }
        }

        if (window.Hls) {
          const originalLoadSource = window.Hls.prototype.loadSource;
          window.Hls.prototype.loadSource = function(url) {
            maybePostUrl(url, "hlsjs_loadsource");
            return originalLoadSource.apply(this, arguments);
          };
        }
      }

      let hookAttempts = 0;
      const hookInterval = setInterval(() => {
        hookPlayerLibraries();
        if (++hookAttempts > 20) clearInterval(hookInterval);
      }, 500);
    })();
  `;

  const script = document.createElement("script");
  script.textContent = scriptStr;
  (document.head || document.documentElement).appendChild(script);
  script.remove();
}

function scanPreloadAndScripts() {
  // 1. Scan preloads
  document.querySelectorAll('link[rel="preload"][as="video"], link[rel="preload"][as="fetch"]').forEach(link => {
    if (link.href && mightContainMediaUrl(link.href)) {
      reportMediaCandidate(link.href, "link_preload");
    }
  });

  // 2. Scan inline scripts
  Array.from(document.scripts).forEach(script => {
    if (!script.textContent || !mightContainMediaUrl(script.textContent)) return;
    
    const patterns = [
      /"?(?:file|src|source|url)"?\s*:\s*"([^"]+\.(?:m3u8|mpd|mp4|webm|mkv|flv|avi|mov|3gp)[^"]*)"/gi,
      /sources\s*:\s*\[\s*\{[^}]*?"(?:file|src)"\s*:\s*"([^"]+)"/gi
    ];
    
    patterns.forEach(pattern => {
      let match;
      while ((match = pattern.exec(script.textContent)) !== null) {
        reportMediaCandidate(match[1], "inline_script_config");
      }
    });
  });
}

injectEarlyMediaSnifferScript();

// 1. Initial scan on load
if (document.readyState === "complete" || document.readyState === "interactive") {
  scanPageForVideos();
} else {
  document.addEventListener("DOMContentLoaded", scanPageForVideos);
}



function scanPageMarkupForMediaUrlsRaw() {
  const root = document.documentElement;
  if (!root) return;
  const markup = root.innerHTML || "";
  if (!mightContainMediaUrl(markup)) return;
  extractMediaUrls(markup).forEach((url) => {
    reportMediaCandidate(url, "page_markup_deep");
  });
}

// ------------------------------------------------------------------ Deep Scan
// The automatic detector is deliberately conservative (it skips heavy scans when
// a <video> exists and filters out preview/ad clips).  Deep Scan is the user
// saying "look harder": it runs every source we have, without those shortcuts,
// and reports how much it found.

// Every <video> in the document, including ones inside open shadow roots.
function collectAllVideos(root = document, out = new Set()) {
  try {
    root.querySelectorAll("video").forEach((v) => out.add(v));
    root.querySelectorAll("*").forEach((el) => { if (el.shadowRoot) collectAllVideos(el.shadowRoot, out); });
  } catch (e) {}
  return out;
}

// Asks mse-tap.js (page world) which network files a blob:/MediaSource video
// is playing.  Returns null where the recorder isn't running.
function queryVideoStreams(video) {
  let answer = null;
  const onAnswer = (e) => { try { answer = JSON.parse(e.detail); } catch (err) {} };
  try {
    video.addEventListener("unv-streams-answer", onAnswer);
    video.dispatchEvent(new CustomEvent("unv-streams-query", { bubbles: true, composed: true }));
  } catch (e) {
  } finally {
    video.removeEventListener("unv-streams-answer", onAnswer);
  }
  return answer;
}

function collectJsonLdVideoUrls() {
  const urls = [];
  const visit = (node) => {
    if (!node || typeof node !== "object") return;
    if (Array.isArray(node)) return node.forEach(visit);
    const type = [].concat(node["@type"] || []).join(" ");
    if (/VideoObject/i.test(type)) {
      if (node.contentUrl) urls.push({ url: node.contentUrl, embed: false });
      if (node.embedUrl) urls.push({ url: node.embedUrl, embed: true });
    }
    Object.values(node).forEach((v) => { if (v && typeof v === "object") visit(v); });
  };
  document.querySelectorAll('script[type="application/ld+json"]').forEach((sc) => {
    try { visit(JSON.parse(sc.textContent)); } catch (e) {}
  });
  return urls;
}

async function runDeepScan() {
  console.log("[Detector Deep Scan] Starting manual deep scan...");
  const seen = new Set();
  const counts = { elements: 0, streams: 0, candidates: 0 };
  const report = (url, source, thumb) => {
    const resolved = normalizeCandidateUrl(url);
    if (!resolved || seen.has(resolved)) return;
    seen.add(resolved);
    counts.candidates++;
    reportVideo(resolved, source, thumb || null);
  };
  const reportCandidate = (url, source, thumb) => {
    const resolved = normalizeCandidateUrl(url);
    if (resolved && isSupportedMediaUrl(resolved)) report(resolved, source, thumb);
  };

  // 1. The regular detector (Instagram page data, <source>, embeds, ...).
  try { scanPageForVideos(); } catch (e) {}

  // 2. Every video element, shadow DOM included, without the preview/ad filter.
  for (const video of collectAllVideos()) {
    const r = video.getBoundingClientRect();
    if (r.width > 0 && r.width < 120 && r.height < 120) continue; // tiny avatars/icons
    counts.elements++;
    try { primeVideoMetadata(video); } catch (e) {}
    const src = video.currentSrc || video.src || "";
    if (/^https?:/i.test(src)) report(src, "deep_video", video.poster);
    video.querySelectorAll("source").forEach((so) => { if (so.src) report(so.src, "deep_source", video.poster); });

    // 3. MediaSource players (blob: src): the exact files they are streaming.
    const streams = queryVideoStreams(video);
    if (streams && streams.kind === "mse") {
      for (const t of streams.tracks || []) {
        if (!t.current) continue;
        const segmented = t.distinct > 3 && !/[?&]efg=/.test(t.current);
        if (segmented) continue; // HLS/DASH pieces: the playlist is caught from the network
        counts.streams++;
        report(t.current, "deep_mse", video.poster);
      }
    }
  }

  // 4. Page metadata: Open Graph / Twitter cards and schema.org VideoObject.
  ['meta[property="og:video"]', 'meta[property="og:video:url"]', 'meta[property="og:video:secure_url"]',
   'meta[name="twitter:player:stream"]', 'meta[itemprop="contentUrl"]'].forEach((sel) => {
    document.querySelectorAll(sel).forEach((m) => { if (m.content) reportCandidate(m.content, "deep_meta", getMetaPreviewImage && getMetaPreviewImage()); });
  });
  collectJsonLdVideoUrls().forEach(({ url, embed }) => {
    if (embed && /youtube\.com\/embed\/|player\.vimeo\.com\/video\//.test(url)) report(url, "deep_jsonld_embed");
    else reportCandidate(url, "deep_jsonld");
  });

  // 5. Everything the page has already downloaded (resource timing).
  try {
    performance.getEntriesByType("resource").forEach((entry) => {
      if (entry.initiatorType === "video" || entry.initiatorType === "audio" || isSupportedMediaUrl(entry.name)) {
        reportCandidate(entry.name, "deep_performance");
      }
    });
  } catch (e) {}

  // 6. Full attribute / markup / inline-config scans, with no shortcuts.
  try {
    document.querySelectorAll("*").forEach((element) => {
      for (const attr of element.attributes || []) {
        if (!attr.value || attr.value.length >= 4096) continue;
        const whole = attr.value.trim();
        if (!/\s/.test(whole) && isSupportedMediaUrl(whole)) {
          reportCandidate(whole, `deep_attribute:${attr.name}`, element.poster || null);
        } else if (mightContainMediaUrl(attr.value)) {
          extractMediaUrls(attr.value).forEach((u) => reportCandidate(u, `deep_attribute:${attr.name}`, element.poster || null));
        }
      }
    });
  } catch (e) {}
  try { scanPageMarkupForMediaUrlsRaw(); } catch (e) {}
  try { scanPreloadAndScripts(); } catch (e) {}

  console.log(`[Detector Deep Scan] Complete: ${counts.elements} players, ${counts.streams} streams, ${counts.candidates} candidate URLs.`);
  return { ok: true, ...counts, topFrame: window === window.top };
}

// Responds to queries from popup
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message.action === "get_video_duration") {
    const video = document.querySelector("video");
    sendResponse({ duration: video ? video.duration : 0 });
    return true;
  } else if (message.action === "get_page_videos") {
    // Only the top frame answers; Instagram/Facebook players live there.
    if (window !== window.top) return false;
    sendResponse(describePageVideos());
    return true;
  } else if (message.action === "run_deep_scan") {
    runDeepScan().then((res) => sendResponse(res));
    return true; // Keep channel open for async response
  } else if (message.action === "get_video_storyboard") {
    (async () => {
      const url = message.url || "";
      const frames = [];
      if (url && !url.includes(".m3u8") && !url.startsWith("blob:") && !url.startsWith("youtube://")) {
        for (const t of [0.5, 2.5, 5.0]) {
          const shot = await generateFrameThumbnail(url, t);
          if (shot && !frames.includes(shot)) frames.push(shot);
        }
      }
      if (frames.length === 0) {
        const video = findMatchingVideo(url) || getPrimaryVideo();
        const snap = getVideoPreview(video);
        if (snap) frames.push(snap);
      }
      sendResponse({ frames });
    })();
    return true;
  } else if (message.action === "get_video_preview") {
    const video = findMatchingVideo(message.url) || getPrimaryVideo();
    const preview = getVideoPreview(video);
    if (preview) {
      sendResponse({ preview: preview });
    } else {
      generateFrameThumbnail(message.url)
        .then((fallback) => {
          sendResponse({ preview: fallback });
        })
        .catch(() => {
          sendResponse({ preview: null });
        });
      return true; // Keep message channel open for async response
    }
  }
  return true;
});

// Describes every <video> on the page so the popup can tell which detected
// stream is the reel on screen.  Sites like Instagram preload the next 2-3
// reels, so several streams are detected at once; their durations tell them
// apart, and the element's position tells which one is playing.
function describePageVideos() {
  const viewportH = window.innerHeight || document.documentElement.clientHeight || 0;
  const viewportW = window.innerWidth || document.documentElement.clientWidth || 0;
  const items = [];

  document.querySelectorAll("video").forEach((video) => {
    const duration = video.duration;
    if (!isFinite(duration) || duration <= 0) return;

    const rect = video.getBoundingClientRect();
    const visibleH = Math.max(0, Math.min(rect.bottom, viewportH) - Math.max(rect.top, 0));
    const visibleW = Math.max(0, Math.min(rect.right, viewportW) - Math.max(rect.left, 0));
    const area = rect.width * rect.height;
    const visibleRatio = area > 0 ? (visibleH * visibleW) / area : 0;

    items.push({
      duration,
      currentTime: video.currentTime || 0,
      paused: video.paused,
      visibleRatio,
      top: rect.top + window.scrollY,
      left: rect.left + window.scrollX,
      thumbnail: snapshotVideo(video)
    });
  });

  // The playing reel: visible and not paused; otherwise the most visible one.
  let playingIndex = -1;
  let bestScore = 0;
  items.forEach((item, i) => {
    const score = item.visibleRatio * (item.paused ? 1 : 2);
    if (item.visibleRatio > 0.3 && score > bestScore) {
      bestScore = score;
      playingIndex = i;
    }
  });

  return { videos: items, playingIndex };
}

function snapshotVideo(video) {
  try {
    if (video.readyState < 2 || !video.videoWidth) return video.poster || null;
    const width = 160;
    const height = Math.round((video.videoHeight / video.videoWidth) * width) || 90;
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    canvas.getContext("2d").drawImage(video, 0, 0, width, height);
    return canvas.toDataURL("image/jpeg", 0.6);
  } catch (e) {
    // Cross-origin video without CORS taints the canvas.
    return video.poster || null;
  }
}

const frameQueue = [];
let activeFrameCaptures = 0;
const MAX_CONCURRENT_CAPTURES = 2;

function queueFrameCapture(videoUrl, seekTo) {
  return new Promise((resolve) => {
    frameQueue.push({ videoUrl, seekTo, resolve });
    processFrameQueue();
  });
}

function processFrameQueue() {
  if (activeFrameCaptures >= MAX_CONCURRENT_CAPTURES || frameQueue.length === 0) return;
  const { videoUrl, seekTo, resolve } = frameQueue.shift();
  activeFrameCaptures++;

  generateFrameThumbnailRaw(videoUrl, seekTo)
    .then((result) => {
      activeFrameCaptures--;
      resolve(result);
      processFrameQueue();
    })
    .catch(() => {
      activeFrameCaptures--;
      resolve(null);
      processFrameQueue();
    });
}

async function generateFrameThumbnail(videoUrl, seekTo = null) {
  return queueFrameCapture(videoUrl, seekTo);
}

async function generateFrameThumbnailRaw(videoUrl, seekTo = null) {
  if (!videoUrl || videoUrl.includes(".m3u8") || videoUrl.startsWith("blob:")) {
    return null;
  }

  return new Promise((resolve) => {
    const video = document.createElement("video");
    video.crossOrigin = "anonymous";
    video.preload = "metadata"; // triggers only a small initial range request, not full download
    video.muted = true;
    video.playsInline = true;
    video.style.display = "none";
    document.body.appendChild(video);

    let settled = false;
    const cleanup = () => {
      video.remove();
    };
    const finish = (result) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(result);
    };

    // Give up after 3.5s so a broken/slow stream never hangs the popup
    const timeout = setTimeout(() => finish(null), 3500);

    video.addEventListener("loadedmetadata", () => {
      const target = seekTo ?? Math.min(video.duration * 0.1, 3);
      video.currentTime = isFinite(target) && target > 0 ? target : 0.1;
    });

    video.addEventListener("seeked", () => {
      try {
        const canvas = document.createElement("canvas");
        canvas.width = 320;
        canvas.height = video.videoHeight
          ? Math.round((video.videoHeight / video.videoWidth) * 320)
          : 180;
        const ctx = canvas.getContext("2d");
        ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
        clearTimeout(timeout);
        finish(canvas.toDataURL("image/jpeg", 0.7));
      } catch (e) {
        clearTimeout(timeout);
        finish(null);
      }
    });

    video.addEventListener("error", () => {
      clearTimeout(timeout);
      finish(null);
    });

    video.src = videoUrl;
  });
}

function findMatchingVideo(url) {
  if (!url) return null;

  const cleanTarget = cleanMediaUrl(url);
  const videos = Array.from(document.querySelectorAll("video"));
  return videos.find((video) => {
    if (video.src && cleanMediaUrl(video.src) === cleanTarget) return true;

    return Array.from(video.querySelectorAll("source")).some((source) => {
      return source.src && cleanMediaUrl(source.src) === cleanTarget;
    });
  }) || null;
}

function getPrimaryVideo() {
  const videos = Array.from(document.querySelectorAll("video"));
  return videos.find((video) => video.offsetWidth >= 200 && video.offsetHeight >= 120) || videos[0] || null;
}

function getVideoPreview(video) {
  if (!video) return findPageImagePreview();

  const posterPreview = normalizePreviewImageUrl(video.poster);
  if (posterPreview) return posterPreview;

  try {
    if (video.videoWidth && video.videoHeight) {
      const canvas = document.createElement("canvas");
      canvas.width = 320;
      canvas.height = Math.max(1, Math.round((video.videoHeight / video.videoWidth) * canvas.width));

      const context = canvas.getContext("2d");
      context.drawImage(video, 0, 0, canvas.width, canvas.height);
      return canvas.toDataURL("image/jpeg", 0.72);
    }
  } catch (e) {
    console.warn("[Detector] Unable to capture video preview frame:", e);
  }

  return findNearbyImagePreview(video) || findPageImagePreview();
}

function findNearbyImagePreview(video) {
  const containers = [
    video.closest("article"),
    video.closest('[role="dialog"]'),
    video.closest("main"),
    video.parentElement
  ].filter(Boolean);

  for (const container of containers) {
    const preview = findBestImageInContainer(container, video);
    if (preview) return preview;
  }

  return null;
}

function findPageImagePreview() {
  const metaPreview = getMetaPreviewImage();
  if (metaPreview) return metaPreview;

  return findBestImageInContainer(document);
}

function getMetaPreviewImage() {
  const selectors = [
    'meta[property="og:image"]',
    'meta[name="twitter:image"]',
    'meta[property="twitter:image"]'
  ];

  for (const selector of selectors) {
    const meta = document.querySelector(selector);
    const preview = normalizePreviewImageUrl(meta && meta.content);
    if (preview) return preview;
  }

  return null;
}

function findBestImageInContainer(container, video) {
  const images = Array.from(container.querySelectorAll("img"));
  let best = null;
  let bestScore = 0;
  const videoRect = video ? video.getBoundingClientRect() : null;

  images.forEach((img) => {
    const src = normalizePreviewImageUrl(img.currentSrc || img.src);
    if (!src) return;

    const rect = img.getBoundingClientRect();
    const width = rect.width || img.naturalWidth || 0;
    const height = rect.height || img.naturalHeight || 0;
    if (width < 80 || height < 80) return;

    const area = width * height;
    let score = area;

    if (videoRect && rect.width && rect.height) {
      const centerDistance = Math.hypot(
        (rect.left + rect.width / 2) - (videoRect.left + videoRect.width / 2),
        (rect.top + rect.height / 2) - (videoRect.top + videoRect.height / 2)
      );
      score -= centerDistance * 25;
    }

    if (img.alt && /profile picture|avatar/i.test(img.alt)) {
      score -= area * 2;
    }

    if (score > bestScore) {
      bestScore = score;
      best = src;
    }
  });

  return best;
}

function normalizePreviewImageUrl(url) {
  if (!url) return null;
  const value = String(url).trim();
  if (!value || value.startsWith("blob:")) return null;
  if (value.startsWith("data:image/")) return value;

  try {
    const parsed = new URL(value, window.location.href);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    return parsed.href;
  } catch (e) {
    return null;
  }
}

function cleanMediaUrl(url) {
  try {
    const parsed = new URL(url);
    parsed.hash = "";
    return parsed.href;
  } catch (e) {
    return url.split("#")[0];
  }
}

// --- YouTube Sniffer Logic ---
// YouTube sniffer is executed via youtube-main.js in the MAIN world, configured in manifest.json.

function handleYouTubeResponse(response, pageTitle) {
  console.log("[YouTube Content] handleYouTubeResponse called. Page title:", pageTitle);
  const streamingData = response.streamingData;
  if (!streamingData) {
    console.log("[YouTube Content] No streamingData found in player response.");
    return;
  }

  // Extract thumbnail
  let thumbnail = null;
  if (response.videoDetails && response.videoDetails.thumbnail && response.videoDetails.thumbnail.thumbnails) {
    const thumbs = response.videoDetails.thumbnail.thumbnails;
    if (thumbs.length > 0) {
      thumbnail = thumbs[thumbs.length - 1].url;
    }
  }
  if (!thumbnail && response.videoDetails && response.videoDetails.videoId) {
    thumbnail = `https://img.youtube.com/vi/${response.videoDetails.videoId}/mqdefault.jpg`;
  }

  const title = (response.videoDetails && response.videoDetails.title) ? response.videoDetails.title : pageTitle;
  const videoId = (response.videoDetails && response.videoDetails.videoId) ? response.videoDetails.videoId : null;

  const formats = [];
  if (streamingData.formats) {
    streamingData.formats.forEach(f => {
      f.isProgressive = true;
      formats.push(f);
    });
  }
  if (streamingData.adaptiveFormats) {
    streamingData.adaptiveFormats.forEach(f => {
      f.isProgressive = false;
      formats.push(f);
    });
  }

  console.log(`[YouTube Content] Found ${formats.length} formats total.`);

  let directCount = 0;
  let sentCount = 0;

  formats.forEach((format) => {
    // Log for Bug #3
    console.log(
      "itag",
      format.itag,
      "url?",
      !!format.url,
      "cipher?",
      !!format.signatureCipher,
      "cipher2?",
      !!format.cipher
    );

    if (format.url) {
      directCount++;
      const mime = format.mimeType || "";
      const isVideo = format.isProgressive || mime.startsWith("video/");
      const isAudio = format.isProgressive || mime.startsWith("audio/");
      const container = (mime.includes("webm") || mime.includes("vp9") || mime.includes("opus")) ? "webm" : "mp4";
      const resolution = format.qualityLabel || (format.bitrate ? `${Math.round(format.bitrate / 1000)}kbps` : "Audio");

      sentCount++;
      console.log(`[YouTube Content] Sending register_youtube_format for itag ${format.itag} (${resolution}, ${container})`);
      chrome.runtime.sendMessage({
        action: "register_youtube_format",
        format: {
          url: format.url,
          itag: format.itag,
          videoId: videoId,
          title: title,
          thumbnail: thumbnail,
          hasVideo: isVideo,
          hasAudio: isAudio,
          resolution: resolution,
          container: container
        }
      }).catch(() => {});
    }
  });

  console.log("StreamingData:", !!streamingData);
  console.log("Formats:", streamingData.formats?.length || 0);
  console.log("Adaptive:", streamingData.adaptiveFormats?.length || 0);
  console.log("Direct URLs:", directCount);
  console.log("Messages sent:", sentCount);
}

// Set up listeners for messages from main world
window.addEventListener("message", (event) => {
  if (event.source !== window) return;
  if (event.data && event.data.type === "YOUTUBE_PLAYER_RESPONSE") {
    handleYouTubeResponse(event.data.response, event.data.title);
  } else if (event.data && event.data.type === "EARLY_MEDIA_URL") {
    reportMediaCandidate(event.data.url, event.data.source);
  }
});

// Native sniffer script handles YOUTUBE_PLAYER_RESPONSE posting.

// Listener for proxy fetches from the extension background/offscreen contexts
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message.action === "proxy_fetch") {
    const { url, options, responseType, requestId } = message;
    
    // Only proxy requests to the same origin as the page, or an allowed CDN domain
    const pageOrigin = window.location.origin;
    let requestOrigin;
    try {
      requestOrigin = new URL(url).origin;
    } catch (e) {
      if (requestId) {
        chrome.runtime.sendMessage({ action: "proxy_fetch_response", requestId, success: false, error: "Invalid URL" }).catch(() => {});
      } else {
        sendResponse({ success: false, error: "Invalid URL" });
      }
      return true;
    }

    const isSameOrigin = requestOrigin === pageOrigin;
    const isKnownCdn = /googlevideo\.com|cdninstagram\.com|fbcdn\.net|phncdn\.com/.test(requestOrigin);
    // Only the extension itself can send this message (web pages can't reach a
    // content script's runtime listener), so any web address is allowed: most
    // sites stream from their own CDN on another domain.
    const isWebUrl = /^https?:$/.test(new URL(url).protocol);

    if (!isWebUrl) {
      console.warn("[Proxy Fetch] Rejected — origin not allowlisted:", requestOrigin);
      if (requestId) {
        chrome.runtime.sendMessage({ action: "proxy_fetch_response", requestId, success: false, error: "Origin not permitted for proxy fetch" }).catch(() => {});
      } else {
        sendResponse({ success: false, error: "Origin not permitted for proxy fetch" });
      }
      return true;
    }

    if (requestId) {
      sendResponse({ success: true, pending: true });
    }

    // Instagram CDN requests need the current signed-in session and a page
    // referer.  Content-script fetches otherwise omit cross-site cookies.
    // Send cookies to the page's own origin and the CDNs that need them; other
    // CDNs get the request the way the site's player (hls.js etc.) sends it.
    // If that is refused, try once the other way round.
    const attemptFetch = (withCookies) => fetch(url, {
      ...options,
      credentials: withCookies ? "include" : "same-origin",
      referrer: window.location.href,
      referrerPolicy: "strict-origin-when-cross-origin"
    });
    const preferCookies = isSameOrigin || isKnownCdn;
    attemptFetch(preferCookies)
      .then((r) => (r.ok || ![401, 403, 412].includes(r.status) || isSameOrigin) ? r : attemptFetch(!preferCookies).then((r2) => (r2.ok ? r2 : r)).catch(() => r))
      .catch(() => attemptFetch(!preferCookies))
      .then(async (response) => {
        if (!response.ok) {
          if (response.status === 403) {
            console.error('[Download Diagnostics] HTTP 403 Forbidden on proxy fetch', {
              url: url,
              requestHeaders: options ? options.headers : null,
              responseHeaders: Object.fromEntries(response.headers.entries()),
              timestamp: new Date().toISOString()
            });
          }
          const failPayload = {
            success: false,
            status: response.status,
            statusText: response.statusText,
            error: `HTTP ${response.status} ${response.statusText}`
          };
          if (requestId) {
            chrome.runtime.sendMessage({ action: "proxy_fetch_response", requestId, ...failPayload }).catch(() => {});
          } else {
            sendResponse(failPayload);
          }
          return;
        }

        const headers = {};
        response.headers.forEach((val, key) => {
          const lKey = key.toLowerCase();
          if (["content-length", "content-range", "content-type", "accept-ranges"].includes(lKey)) {
            headers[lKey] = val;
          }
        });
        
        if (responseType === "arraybuffer") {
          const buffer = await response.arrayBuffer();
          const blob = new Blob([buffer]);
          const reader = new FileReader();
          reader.onloadend = () => {
            const base64 = reader.result.split(',')[1];
            if (requestId) {
              chrome.runtime.sendMessage({
                action: "proxy_fetch_response",
                requestId: requestId,
                success: true,
                status: response.status,
                headers: headers,
                data: base64,
                responseType: "base64",
                responseUrl: response.url
              }).catch(() => {});
            } else {
              sendResponse({
                success: true,
                status: response.status,
                headers: headers,
                data: base64,
                responseType: "base64",
                responseUrl: response.url
              });
            }
          };
          reader.readAsDataURL(blob);
        } else {
          const text = await response.text();
          const successPayload = {
            success: true,
            status: response.status,
            headers: headers,
            data: text,
            responseType: "text",
            responseUrl: response.url
          };
          if (requestId) {
            chrome.runtime.sendMessage({ action: "proxy_fetch_response", requestId, ...successPayload }).catch(() => {});
          } else {
            sendResponse(successPayload);
          }
        }
      })
      .catch((err) => {
        const errPayload = {
          success: false,
          error: err.message
        };
        if (requestId) {
          chrome.runtime.sendMessage({ action: "proxy_fetch_response", requestId, ...errPayload }).catch(() => {});
        } else {
          sendResponse(errPayload);
        }
      });
      
    return true; // Keep channel open for async response
  }
});
