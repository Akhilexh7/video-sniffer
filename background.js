import { parseM3U8, setDirectFetchPreparer } from './hls-parser.js';
import { probeMp4Tracks, decodeEfgHints, stripRangeParams, findBestAudio, scoreAudioMatch } from './media-probe.js';
import { matchCardsToPageVideos } from './reel-matcher.js';

const DEFAULT_MIN_DIRECT_MEDIA_SIZE = 1 * 1024 * 1024; // 1MB — filters out small media files, tracking assets, and ad clips
const extensionSettings = {
  minMediaSizeBytes: DEFAULT_MIN_DIRECT_MEDIA_SIZE,
  filterAdClips: true,
  showBadgeCount: true,
  backendUrl: "http://localhost:3000"
};

function getBackendBaseUrl() {
  return (extensionSettings.backendUrl || "http://localhost:3000").replace(/\/+$/, "");
}

if (chrome.storage && chrome.storage.local) {
  chrome.storage.local.get({
    minMediaSizeBytes: DEFAULT_MIN_DIRECT_MEDIA_SIZE,
    filterAdClips: true,
    showBadgeCount: true,
    backendUrl: "http://localhost:3000"
  }, (data) => {
    extensionSettings.minMediaSizeBytes = typeof data.minMediaSizeBytes === "number" ? data.minMediaSizeBytes : DEFAULT_MIN_DIRECT_MEDIA_SIZE;
    extensionSettings.filterAdClips = data.filterAdClips !== false;
    extensionSettings.showBadgeCount = data.showBadgeCount !== false;
    extensionSettings.backendUrl = data.backendUrl || "http://localhost:3000";
  });

  if (chrome.storage.onChanged) {
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area !== "local") return;
      if (changes.minMediaSizeBytes) {
        const val = changes.minMediaSizeBytes.newValue;
        extensionSettings.minMediaSizeBytes = typeof val === "number" ? val : DEFAULT_MIN_DIRECT_MEDIA_SIZE;
      }
      if (changes.filterAdClips) {
        extensionSettings.filterAdClips = changes.filterAdClips.newValue !== false;
      }
      if (changes.showBadgeCount) {
        extensionSettings.showBadgeCount = changes.showBadgeCount.newValue !== false;
        for (const tId of tabVideoRegistry.keys()) {
          updateBadgeCount(tId);
        }
      }
      if (changes.backendUrl) {
        extensionSettings.backendUrl = changes.backendUrl.newValue || "http://localhost:3000";
      }
    });
  }
}
const MP4_LIKE_TYPES = new Set(["mp4", "m4a", "m4v", "x-m4v", "mov", "quicktime", "3gp", "3gpp"]);
const AUDIO_PAIR_TTL_URL_ONLY = 30 * 1000;     // audio matched only by URL similarity: must be recent
const AUDIO_PAIR_TTL_VERIFIED = 10 * 60 * 1000; // audio with asset id / duration: keep longer

const YOUTUBE_ITAGS = {
  18: { resolution: "360p (MP4)", type: "mp4", title: "YouTube Video (with Audio)", hasAudio: true, hasVideo: true },
  22: { resolution: "720p (MP4)", type: "mp4", title: "YouTube Video (with Audio)", hasAudio: true, hasVideo: true },
  37: { resolution: "1080p (MP4)", type: "mp4", title: "YouTube Video (with Audio)", hasAudio: true, hasVideo: true },
  38: { resolution: "3072p (MP4)", type: "mp4", title: "YouTube Video (with Audio)", hasAudio: true, hasVideo: true },
  
  // Video only (MP4 / AVC)
  137: { resolution: "1080p (MP4)", type: "mp4", title: "YouTube Video (Video Only)", hasAudio: false, hasVideo: true },
  136: { resolution: "720p (MP4)", type: "mp4", title: "YouTube Video (Video Only)", hasAudio: false, hasVideo: true },
  135: { resolution: "480p (MP4)", type: "mp4", title: "YouTube Video (Video Only)", hasAudio: false, hasVideo: true },
  134: { resolution: "360p (MP4)", type: "mp4", title: "YouTube Video (Video Only)", hasAudio: false, hasVideo: true },
  133: { resolution: "240p (MP4)", type: "mp4", title: "YouTube Video (Video Only)", hasAudio: false, hasVideo: true },
  160: { resolution: "144p (MP4)", type: "mp4", title: "YouTube Video (Video Only)", hasAudio: false, hasVideo: true },
  
  // Video only (WebM / VP9)
  248: { resolution: "1080p (WebM)", type: "webm", title: "YouTube Video (Video Only)", hasAudio: false, hasVideo: true },
  247: { resolution: "720p (WebM)", type: "webm", title: "YouTube Video (Video Only)", hasAudio: false, hasVideo: true },
  244: { resolution: "480p (WebM)", type: "webm", title: "YouTube Video (Video Only)", hasAudio: false, hasVideo: true },
  243: { resolution: "360p (WebM)", type: "webm", title: "YouTube Video (Video Only)", hasAudio: false, hasVideo: true },
  271: { resolution: "1440p (WebM)", type: "webm", title: "YouTube Video (Video Only)", hasAudio: false, hasVideo: true },
  313: { resolution: "2160p (4K, WebM)", type: "webm", title: "YouTube Video (Video Only)", hasAudio: false, hasVideo: true },
  
  // Video only (AV1)
  399: { resolution: "1080p (AV1)", type: "mp4", title: "YouTube Video (Video Only)", hasAudio: false, hasVideo: true },
  398: { resolution: "720p (AV1)", type: "mp4", title: "YouTube Video (Video Only)", hasAudio: false, hasVideo: true },
  397: { resolution: "480p (AV1)", type: "mp4", title: "YouTube Video (Video Only)", hasAudio: false, hasVideo: true },
  396: { resolution: "360p (AV1)", type: "mp4", title: "YouTube Video (Video Only)", hasAudio: false, hasVideo: true },
  
  // Audio only
  140: { resolution: "128kbps (M4A)", type: "m4a", title: "YouTube Audio", hasAudio: true, hasVideo: false },
  251: { resolution: "160kbps (WebM)", type: "webm", title: "YouTube Audio", hasAudio: true, hasVideo: false },
  139: { resolution: "48kbps (M4A)", type: "m4a", title: "YouTube Audio", hasAudio: true, hasVideo: false },
  171: { resolution: "128kbps (WebM)", type: "webm", title: "YouTube Audio", hasAudio: true, hasVideo: false },
  249: { resolution: "50kbps (WebM)", type: "webm", title: "YouTube Audio", hasAudio: true, hasVideo: false },
  250: { resolution: "70kbps (WebM)", type: "webm", title: "YouTube Audio", hasAudio: true, hasVideo: false }
};

function cleanYoutubeUrl(urlStr) {
  try {
    const url = new URL(urlStr);
    url.searchParams.delete("range");
    url.searchParams.delete("rn");
    url.searchParams.delete("obufp");
    url.searchParams.delete("index");
    url.searchParams.delete("sq");
    return url.href;
  } catch (e) {
    return urlStr;
  }
}

console.log("[Background] Service worker (re)started at", new Date().toISOString());

let nativePort = null;
const recentlyActiveTabIds = new Set();
const activeTabTimeouts = new Map();

function markTabAsActive(tabId) {
  if (!tabId || tabId < 0) return;
  recentlyActiveTabIds.add(tabId);
  if (activeTabTimeouts.has(tabId)) {
    clearTimeout(activeTabTimeouts.get(tabId));
  }
  const timeoutId = setTimeout(() => {
    recentlyActiveTabIds.delete(tabId);
    activeTabTimeouts.delete(tabId);
  }, 10 * 60 * 1000); // 10 min window to be safe
  activeTabTimeouts.set(tabId, timeoutId);
}

// Mark active tabs at startup
chrome.tabs.query({ active: true }, (tabs) => {
  if (tabs) {
    tabs.forEach(t => markTabAsActive(t.id));
  }
});

chrome.tabs.onActivated.addListener(({ tabId }) => {
  markTabAsActive(tabId);
});

chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  if (tab.active) {
    markTabAsActive(tabId);
  }
});

// Tab-based video database
// tabId -> Array of detected video objects
let tabVideoRegistry = new Map();
let lastTabUrls = new Map();
let dnrRuleMap = new Map();
let dnrUrlRegistry = new Map();
let nextDnrRuleId = 100000;

async function loadRegistryFromStorage() {
  try {
    const stored = await chrome.storage.session.get([
      "tabVideoRegistry", 
      "lastTabUrls", 
      "dnrRuleMap", 
      "dnrUrlRegistry",
      "nextDnrRuleId"
    ]);
    if (stored) {
      if (stored.tabVideoRegistry) {
        tabVideoRegistry = new Map(Object.entries(stored.tabVideoRegistry).map(([k, v]) => [Number(k), v]));
        console.log("[Background] Restored tabVideoRegistry from session storage:", tabVideoRegistry.size, "tabs");
      }
      if (stored.lastTabUrls) {
        lastTabUrls = new Map(Object.entries(stored.lastTabUrls).map(([k, v]) => [Number(k), v]));
      }
      if (stored.dnrRuleMap) {
        dnrRuleMap = new Map(Object.entries(stored.dnrRuleMap));
      }
      if (stored.dnrUrlRegistry) {
        dnrUrlRegistry = new Map(Object.entries(stored.dnrUrlRegistry).map(([k, v]) => [Number(k), v]));
      }
      if (stored.nextDnrRuleId) {
        nextDnrRuleId = stored.nextDnrRuleId;
      }
    }
  } catch (e) {
    console.error("[Background] Failed to load registry from session storage:", e);
  }
}

// Debounce helper with maxWait to satisfy Optimization 4
function debounceWithMaxWait(fn, delay, maxWait) {
  let timer = null;
  let maxTimer = null;
  let lastCall = 0;

  const flush = async (...args) => {
    if (timer) clearTimeout(timer);
    if (maxTimer) clearTimeout(maxTimer);
    timer = null;
    maxTimer = null;
    lastCall = 0;
    await fn(...args);
  };

  return (...args) => {
    const now = Date.now();
    if (!lastCall) {
      lastCall = now;
    }

    if (timer) clearTimeout(timer);

    if (now - lastCall >= maxWait) {
      flush(...args);
    } else {
      timer = setTimeout(() => flush(...args), delay);
      if (!maxTimer) {
        maxTimer = setTimeout(() => flush(...args), maxWait - (now - lastCall));
      }
    }
  };
}

const persistRegistry = async () => {
  try {
    const tabVideoRegistryObj = Object.fromEntries(tabVideoRegistry);
    const lastTabUrlsObj = Object.fromEntries(lastTabUrls);
    const dnrRuleMapObj = Object.fromEntries(dnrRuleMap);
    const dnrUrlRegistryObj = Object.fromEntries(dnrUrlRegistry);
    
    await chrome.storage.session.set({ 
      tabVideoRegistry: tabVideoRegistryObj, 
      lastTabUrls: lastTabUrlsObj,
      dnrRuleMap: dnrRuleMapObj,
      dnrUrlRegistry: dnrUrlRegistryObj,
      nextDnrRuleId
    });
  } catch (e) {
    console.error("[Background] Failed to persist registry to session storage:", e);
  }
};

const persistDebounced = debounceWithMaxWait(persistRegistry, 250, 2000);

// Initialize registry load immediately
loadRegistryFromStorage();

// Flush pending writes on suspend
chrome.runtime.onSuspend.addListener(() => {
  console.log("[Background] Service worker suspending, flushing pending writes.");
  persistRegistry();
});

// Active downloads: tabId -> { url | videoUrl/audioUrl, title, qualityTitle, progress, source, updatedAt }
// Kept in session storage too, so the popup and the on-video button still see a
// running download after Chrome restarts this service worker.
const lastDownloadMeta = {};   // tabId -> the latest download's description (kept after it ends)
let persistDownloadsTimer = null;
function persistDownloads() {
  clearTimeout(persistDownloadsTimer);
  persistDownloadsTimer = setTimeout(() => {
    chrome.storage.session.set({ activeDownloads: JSON.parse(JSON.stringify(activeDownloadsStore)) }).catch(() => {});
  }, 250);
}
const activeDownloadsStore = {};
const activeDownloads = new Proxy(activeDownloadsStore, {
  set(target, key, value) {
    if (value && typeof value === "object") {
      value.updatedAt = Date.now();
      if (!value.startedAt) value.startedAt = Date.now();
      lastDownloadMeta[key] = value;
    }
    target[key] = value;
    persistDownloads();
    return true;
  },
  deleteProperty(target, key) {
    delete target[key];
    persistDownloads();
    return true;
  }
});
chrome.storage.session.get("activeDownloads").then((stored) => {
  const saved = stored && stored.activeDownloads;
  if (!saved) return;
  for (const [k, v] of Object.entries(saved)) {
    // A download that has not reported for 2 minutes died with the worker.
    if (v && Date.now() - (v.updatedAt || 0) < 120000 && !activeDownloadsStore[k]) activeDownloadsStore[k] = v;
  }
}).catch(() => {});

// What the popup and the button need to show a download: a title and the media
// addresses (so the right card / the right video can show the progress).
function describeActiveDownload(tabId) {
  const d = activeDownloads[tabId] || lastDownloadMeta[tabId];
  if (!d) return null;
  return {
    title: d.title || "",
    qualityTitle: d.qualityTitle || "",
    source: d.source || "popup",
    media: { url: d.url || null, videoUrl: d.videoUrl || null, audioUrl: d.audioUrl || null }
  };
}

let creatingOffscreen; // Global promise for offscreen lifecycle
const tabRecentAudios = {}; // tabId -> Array of { url, contentType, timestamp, assetId, durationSec, sizeBytes }

// ---------------------------------------------------------------------------
// Separate audio/video stream detection (DASH sites: Instagram, Facebook, Reddit...)
// ---------------------------------------------------------------------------
// These sites play picture and sound from two different MP4 files, often both
// labelled "video/mp4".  We read each stream's MP4 header once to learn what it
// holds, keep the audio-only ones aside, and attach them to the matching
// video-only stream so the download can be merged with sound.

const trackProbeCache = new Map(); // normalized url -> Promise<trackInfo>
const TRACK_PROBE_CACHE_LIMIT = 300;

function getTrackInfo(url) {
  const key = stripRangeParams(url);
  if (trackProbeCache.has(key)) return trackProbeCache.get(key);

  const hints = decodeEfgHints(key);
  const promise = probeMp4Tracks(key)
    .catch((err) => {
      console.warn(`[Tracks] Could not inspect stream header (${err.message}): ${key}`);
      return { kind: null, hasVideo: false, hasAudio: false, durationSec: null, totalSize: null };
    })
    .then((info) => {
      const merged = { ...info, assetId: null };
      if (hints) {
        if (!merged.kind && hints.kind) merged.kind = hints.kind;
        merged.assetId = hints.assetId || null;
        if (!merged.durationSec && hints.durationSec) merged.durationSec = hints.durationSec;
      }
      console.log(`[Tracks] ${merged.kind || "unknown"} stream (duration: ${merged.durationSec ? merged.durationSec.toFixed(2) + "s" : "?"}, asset: ${merged.assetId || "-"}): ${key}`);
      return merged;
    });

  trackProbeCache.set(key, promise);
  if (trackProbeCache.size > TRACK_PROBE_CACHE_LIMIT) {
    trackProbeCache.delete(trackProbeCache.keys().next().value);
  }
  return promise;
}

function isMetaCdnUrl(url) {
  return /cdninstagram\.com|fbcdn\.net/i.test(url || "");
}

function isPairableVideo(video) {
  if (!video || !video.url) return false;
  if (["youtube", "youtube_stream", "hls", "dash", "ytdlp", "spotify", "vimeo"].includes(video.type)) return false;
  if (video.itag || /googlevideo\.com|youtube\.com/i.test(video.url)) return false;
  return true;
}

function needsTrackCheck(video) {
  if (video._trackChecked || !isPairableVideo(video)) return false;
  // Files already known to carry both tracks are still checked: the header
  // gives their exact duration, which the popup uses to spot the playing reel.
  const type = String(video.type || "").toLowerCase();
  return MP4_LIKE_TYPES.has(type) || /\.(mp4|m4a|m4v|mov)(?:$|[?#])/i.test(video.url);
}

function pruneRecentAudios(tabId) {
  const now = Date.now();
  const list = (tabRecentAudios[tabId] || []).filter((a) => {
    const ttl = (a.assetId || a.durationSec) ? AUDIO_PAIR_TTL_VERIFIED : AUDIO_PAIR_TTL_URL_ONLY;
    return now - a.timestamp < ttl;
  });
  tabRecentAudios[tabId] = list;
  return list;
}

function applyAudioPairing(video, audio) {
  video.audioUrl = audio.url;
  video.audioPairing = audio.assetId && video.assetId ? "asset" : (audio.durationSec && video.durationSec ? "duration" : "url");
  video.title = `${String(video.title || "Video").replace(/ \+ Audio$/, "")} + Audio`;
}

function findAudioForVideo(tabId, video) {
  const audios = pruneRecentAudios(tabId);
  if (audios.length === 0) return null;
  // URL-only matching (no asset id, no duration) is the old heuristic: allowed for
  // generic sites, but never on Meta CDNs where every stream shares one host.
  const match = findBestAudio(video, audios, { allowUrlOnly: !isMetaCdnUrl(video.url) });
  return match ? match.audio : null;
}

// Called whenever an audio-only stream is seen: attaches it to any already
// registered video-only card that it belongs to.
function attachAudioToRegisteredVideos(tabId, audio) {
  const list = tabVideoRegistry.get(tabId) || [];
  let changed = false;
  list.forEach((v) => {
    if (!isPairableVideo(v) || v.audioUrl || v.hasAudio === true) return;
    const allowUrlOnly = v.hasAudio === false && !isMetaCdnUrl(v.url);
    if (scoreAudioMatch(v, audio, { allowUrlOnly }) >= 0) {
      applyAudioPairing(v, audio);
      changed = true;
      console.log(`[Tracks] Attached audio stream to video card. Video: ${v.url} Audio: ${audio.url}`);
    }
  });

  // A stream that turned out to be audio must not stay listed as a video card.
  const filtered = list.filter((v) => !v.url || stripRangeParams(v.url) !== audio.url);
  if (filtered.length !== list.length) {
    tabVideoRegistry.set(tabId, filtered);
    changed = true;
  }

  if (changed) {
    updateBadgeCount(tabId);
    persistDebounced();
    chrome.runtime.sendMessage({ action: "video_registry_updated", tabId }).catch(() => {});
  }
}

function rememberAudioTrack(tabId, entry) {
  if (!tabRecentAudios[tabId]) tabRecentAudios[tabId] = [];
  const list = tabRecentAudios[tabId];
  let stored = list.find((a) => a.url === entry.url);
  if (stored) {
    stored.timestamp = Date.now();
    if (!stored.assetId && entry.assetId) stored.assetId = entry.assetId;
    if (!stored.durationSec && entry.durationSec) stored.durationSec = entry.durationSec;
    if (!stored.sizeBytes && entry.sizeBytes) stored.sizeBytes = entry.sizeBytes;
  } else {
    stored = { timestamp: Date.now(), ...entry };
    list.push(stored);
    if (list.length > 30) list.shift();
    console.log(`[Detector] Logged audio stream for tab ${tabId}: ${entry.url}`);
  }
  attachAudioToRegisteredVideos(tabId, stored);
  return stored;
}

console.log("[Detector] Service Worker initialized.");

// Register declarativeNetRequest rules to inject Origin/Referer headers for the extension's fetches
// When a playlist has to be fetched directly (not through the page), send it
// with the page's Referer/Origin like the site's own player does.
setDirectFetchPreparer(async (url, tabId) => {
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  const pageUrl = getFrameUrlForVideo(tabId, url) || (tab && tab.url);
  if (pageUrl) await registerDnrRulesForDownload(tabId, pageUrl, url);
});

async function registerDnrRulesForDownload(tabId, pageUrl, mediaUrl = pageUrl) {
  if (!chrome.declarativeNetRequest) {
    console.warn("[DNR] declarativeNetRequest API not available.");
    return;
  }
  
  if (!pageUrl || (!pageUrl.startsWith("http://") && !pageUrl.startsWith("https://"))) {
    return;
  }
  
  dnrUrlRegistry.set(tabId, pageUrl);
  
  try {
    const pageUrlObj = new URL(pageUrl);
    const mediaUrlObj = new URL(mediaUrl);
    const origin = pageUrlObj.origin;
    const mediaHost = mediaUrlObj.hostname;
    const key = `${tabId}:${mediaUrlObj.origin}`;
    
    let ruleId = dnrRuleMap.get(key);
    if (!ruleId) {
      ruleId = nextDnrRuleId++;
      dnrRuleMap.set(key, ruleId);
      persistDebounced();
    }
    
    const rules = [
      {
        id: ruleId,
        priority: 1,
        action: {
          type: 'modifyHeaders',
          requestHeaders: [
            {
              header: 'Referer',
              operation: 'set',
              value: pageUrl
            },
            {
              header: 'Origin',
              operation: 'set',
              value: origin
            }
          ],
          responseHeaders: [
            {
              header: 'Access-Control-Allow-Origin',
              operation: 'set',
              value: `chrome-extension://${chrome.runtime.id}`
            },
            {
              header: 'Access-Control-Allow-Credentials',
              operation: 'set',
              value: 'true'
            },
            {
              header: 'Access-Control-Allow-Headers',
              operation: 'set',
              value: '*'
            },
            {
              header: 'Access-Control-Allow-Methods',
              operation: 'set',
              value: '*'
            }
          ]
        },
        condition: {
          initiatorDomains: [chrome.runtime.id],
          urlFilter: `||${mediaHost}^`,
          // "media" covers the popup's <video>/<audio> previews, which would
          // otherwise reach the CDN without the page's Referer and be refused.
          resourceTypes: ['xmlhttprequest', 'media']
        }
      }
    ];
    
    await chrome.declarativeNetRequest.updateSessionRules({
      removeRuleIds: [ruleId],
      addRules: rules
    });
    
    // Verify it actually stuck
    const active = await chrome.declarativeNetRequest.getSessionRules();
    const confirmed = active.some(r => r.id === ruleId);
    if (!confirmed) {
      console.warn(`[DNR] Rule for tab ${tabId} (origin ${origin}) did not confirm active, retrying once...`);
      await chrome.declarativeNetRequest.updateSessionRules({
        removeRuleIds: [ruleId],
        addRules: rules
      });
    }
    console.log(`[DNR] Registered headers rules for Tab ${tabId}: ${mediaHost} with referer ${origin}. RuleId: ${ruleId}`);
  } catch (e) {
    console.error("[DNR] Failed to register declarativeNetRequest rules:", e);
  }
}

async function unregisterDnrRulesForDownload(tabId) {
  if (!chrome.declarativeNetRequest) return;
  try {
    const ruleIdsToRemove = [];
    const keysToRemove = [];
    
    for (const [key, ruleId] of dnrRuleMap.entries()) {
      if (key.startsWith(`${tabId}:`)) {
        ruleIdsToRemove.push(ruleId);
        keysToRemove.push(key);
      }
    }
    
    if (ruleIdsToRemove.length > 0) {
      await chrome.declarativeNetRequest.updateSessionRules({
        removeRuleIds: ruleIdsToRemove
      });
      keysToRemove.forEach(k => dnrRuleMap.delete(k));
      persistDebounced();
      console.log(`[DNR] Unregistered headers rules for Tab ${tabId}: rules ${ruleIdsToRemove.join(', ')}`);
    }
  } catch (e) {
    console.error("[DNR] Failed to unregister rules:", e);
  }
}

const tabYoutubeMediaState = {};

function processYoutubeMedia(tabId, item, pageTitle) {
  console.log(`[Background] processYoutubeMedia called for tab ${tabId}. itag: ${item.itag}, videoId: ${item.videoId}, url: ${item.url ? item.url.substring(0, 120) : "none"}`);
  
  if (!tabYoutubeMediaState[tabId] || (item.videoId && tabYoutubeMediaState[tabId].videoId !== item.videoId)) {
    console.log(`[Background] New YouTube video detected (videoId: ${item.videoId}). Resetting media state for Tab ${tabId}.`);
    if (tabVideoRegistry.has(tabId)) {
      tabVideoRegistry.set(tabId, tabVideoRegistry.get(tabId).filter(v => v.type !== "youtube"));
    }
    tabYoutubeMediaState[tabId] = {
      videoId: item.videoId || null,
      title: pageTitle || "YouTube Video",
      thumbnail: item.thumbnail || null,
      videoUrls: {},
      audioUrls: {}
    };
  }

  const state = tabYoutubeMediaState[tabId];
  if (item.title && (!state.title || state.title === "YouTube Video")) state.title = item.title;
  if (item.thumbnail && !state.thumbnail) state.thumbnail = item.thumbnail;

  const itag = Number(item.itag);
  let isVideo = item.hasVideo;
  let isAudio = item.hasAudio;
  let resolution = item.resolution;
  let container = item.container;

  // Fallback to YOUTUBE_ITAGS if properties are not directly provided (e.g. from network interception)
  if (typeof isVideo === "undefined" || typeof isAudio === "undefined") {
    const itagInfo = YOUTUBE_ITAGS[itag];
    if (itagInfo) {
      isVideo = itagInfo.hasVideo;
      isAudio = itagInfo.hasAudio;
      resolution = itagInfo.resolution;
      container = itagInfo.type;
    } else {
      console.log(`[Background] Unknown YouTube itag without metadata: ${itag}`);
      return;
    }
  }

  const isProgressive = isVideo && isAudio;

  if (isProgressive) {
    state.videoUrls[itag] = { url: cleanYoutubeUrl(item.url), resolution, container, isProgressive: true };
    console.log(`[Background] Registered progressive video itag ${itag} for tab ${tabId}. Total video urls:`, Object.keys(state.videoUrls));
  } else if (isVideo && !isAudio) {
    state.videoUrls[itag] = { url: cleanYoutubeUrl(item.url), resolution, container, isProgressive: false };
    console.log(`[Background] Registered video itag ${itag} for tab ${tabId}. Total video urls:`, Object.keys(state.videoUrls));
  } else if (isAudio && !isVideo) {
    state.audioUrls[itag] = { url: cleanYoutubeUrl(item.url), resolution, container };
    console.log(`[Background] Registered audio itag ${itag} for tab ${tabId}. Total audio urls:`, Object.keys(state.audioUrls));
  }

  // Log counts for Bug #4
  console.log(`[Background] Videos total: ${Object.keys(state.videoUrls).length}`);
  console.log(`[Background] Audios total: ${Object.keys(state.audioUrls).length}`);

  // Re-evaluate pairings
  const pairedQualities = [];
  Object.keys(state.videoUrls).forEach((videoItagStr) => {
    const videoItag = Number(videoItagStr);
    const videoObj = state.videoUrls[videoItag];

    if (videoObj.isProgressive) {
      pairedQualities.push({
        resolution: videoObj.resolution,
        videoUrl: videoObj.url,
        audioUrl: null,
        container: videoObj.container,
        videoItag: videoItag,
        audioItag: null,
        isProgressive: true
      });
      return;
    }

    const isWebmVideo = videoObj.container === "webm";
    let audioUrl = null;
    let bestAudioItag = null;
    let bestAudioBitrate = 0;

    Object.keys(state.audioUrls).forEach((audioItagStr) => {
      const audioItag = Number(audioItagStr);
      const audioObj = state.audioUrls[audioItag];
      const isWebmAudio = audioObj.container === "webm";
      if (isWebmVideo !== isWebmAudio) return;

      const bitrate = parseInt(audioObj.resolution) || (audioItag === 140 || audioItag === 251 || audioItag === 171 ? 128 : 50);
      if (bitrate > bestAudioBitrate) {
        bestAudioBitrate = bitrate;
        audioUrl = audioObj.url;
        bestAudioItag = audioItag;
      }
    });

    if (!audioUrl) {
      const firstAudioItag = Object.keys(state.audioUrls)[0];
      if (firstAudioItag) {
        audioUrl = state.audioUrls[firstAudioItag].url;
        bestAudioItag = Number(firstAudioItag);
      }
    }

    if (audioUrl) {
      pairedQualities.push({
        resolution: videoObj.resolution,
        videoUrl: videoObj.url,
        audioUrl: audioUrl,
        container: videoObj.container,
        videoItag: videoItag,
        audioItag: bestAudioItag,
        isProgressive: false
      });
    }
  });

  console.log(`[Background] Pairing summary for tab ${tabId}. Paired count: ${pairedQualities.length}`);

  if (pairedQualities.length > 0) {
    pairedQualities.sort((a, b) => {
      const resA = parseInt(a.resolution) || 0;
      const resB = parseInt(b.resolution) || 0;
      return resB - resA;
    });

    console.log(`[Background] Registering unified YouTube card for tab ${tabId} with ${pairedQualities.length} qualities.`);
    registerVideo(tabId, {
      url: "youtube://multi",
      type: "youtube",
      quality: "YouTube",
      resolution: "Multi Quality",
      title: state.title,
      thumbnail: state.thumbnail,
      qualities: pairedQualities,
      pageTitle: state.title
    });
  }
}

// 1. Network Interception via webRequest API (equivalent to shouldInterceptRequest in Android)
// Inspects response headers to confirm content types while ignoring HTML pages and HLS .ts segments
chrome.webRequest.onHeadersReceived.addListener(
  (details) => {
    const { url, tabId, type, responseHeaders, statusCode } = details;
    if (tabId < 0) return;


    // Check resourceType FIRST (cheapest early-exit, no string/URL parsing)
    if (type === "image" || type === "stylesheet" || type === "font" || type === "script") {
      return;
    }

    // Intercept YouTube streams and prevent them from falling through to generic detection
    if (url.includes("googlevideo.com") || url.includes("youtube.com")) {
      if (url.includes("/videoplayback")) {
        try {
          const urlObj = new URL(url);
          const itagStr = urlObj.searchParams.get("itag");
          if (itagStr) {
            const itag = parseInt(itagStr);
            console.log(`[Background Network] Intercepted googlevideo playback request. itag: ${itag}`);
            chrome.tabs.get(tabId, (tab) => {
              let title = "YouTube Video";
              let favIconUrl = null;
              if (chrome.runtime.lastError || !tab) {
                console.warn("[Background Network] Failed to get tab info for tabId:", tabId, "using fallbacks.");
              } else {
                title = tab.title || "YouTube Video";
                favIconUrl = tab.favIconUrl || null;
              }
              processYoutubeMedia(tabId, {
                url: url,
                itag: itag,
                thumbnail: favIconUrl
              }, title);
            });
          }
        } catch (e) {
          console.error("[Detector] Error intercepting YouTube stream:", e);
        }
      }
      return; // Always return early for YouTube/googlevideo URLs to bypass generic detectors
    }

    // Filter out navigation frames (which represent HTML pages)
    if (type === "main_frame" || type === "sub_frame") {
      return;
    }

    // Filter out common ad/analytics scripts
    if (url.includes("google-analytics") || url.includes("doubleclick") || url.includes("applovin") || url.includes("mbridge")) {
      return;
    }

    // Filter out obvious preview/teaser/ad video keywords when enabled
    if (extensionSettings.filterAdClips) {
      const urlLower = url.toLowerCase();
      if (
        urlLower.includes("preview") || 
        urlLower.includes("teaser") || 
        urlLower.includes("/ad/") || 
        urlLower.includes("/ads/") || 
        urlLower.includes("advertisement") ||
        urlLower.includes("promo") || 
        urlLower.includes("thumbnail") || 
        urlLower.includes("intro") || 
        urlLower.includes("outro")
      ) {
        return;
      }
    }

    const contentTypeHeader = responseHeaders.find(
      (h) => h.name.toLowerCase() === "content-type"
    );

    if (contentTypeHeader) {
      const contentType = contentTypeHeader.value.toLowerCase();

      // EXPLICITLY REJECT and ignore standard webpage text/resource payloads
      if (
        contentType.includes("text/html") || 
        contentType.includes("application/xhtml+xml") ||
        contentType.includes("text/css") ||
        contentType.includes("application/javascript") ||
        contentType.includes("application/x-javascript") ||
        contentType.startsWith("image/") ||
        contentType.startsWith("font/")
      ) {
        return;
      }

      // Intercept audio content types for video/audio pairing
      const cleanUrl = url.split('?')[0].split('#')[0].toLowerCase();
      if (contentType.startsWith("audio/") || cleanUrlEndsWith(url, ".m4a") || cleanUrlEndsWith(url, ".aac") || cleanUrlEndsWith(url, ".mp3")) {
        // Store the whole-file URL (without byte-range params), otherwise the
        // merge step would only download one small slice of the audio.
        const audioUrl = normalizeRangedMediaUrl(url);
        const hints = decodeEfgHints(audioUrl);
        const stored = rememberAudioTrack(tabId, {
          url: audioUrl,
          contentType: contentType,
          assetId: hints && hints.assetId ? hints.assetId : null,
          durationSec: hints && hints.durationSec ? hints.durationSec : null
        });
        const isMp4Audio = contentType.includes("mp4") || contentType.includes("m4a") || cleanUrlEndsWith(url, ".m4a");
        if (isMp4Audio && !stored.durationSec) {
          getTrackInfo(audioUrl).then((info) => {
            if (info.durationSec || info.assetId) {
              rememberAudioTrack(tabId, { url: audioUrl, assetId: info.assetId, durationSec: info.durationSec, sizeBytes: info.totalSize });
            }
          });
        }
        return;
      }

      // EXPLICITLY IGNORE HLS segment stream chunks (video/mp2t) to prevent flooding the list
      if (contentType.includes("video/mp2t") || cleanUrlEndsWith(url, ".ts")) {
        return;
      }
      const isManifest = contentType.includes("mpegurl") || contentType.includes("dash+xml") || cleanUrl.includes(".m3u8") || cleanUrl.includes(".mpd");
      const normalizedMediaUrl = isManifest ? url : normalizeRangedMediaUrl(url);
      const normalizedRangeUrl = normalizedMediaUrl !== url;
      const contentRangeHeader = responseHeaders.find(
        (h) => h.name.toLowerCase() === "content-range"
      );
      const contentRangeInfo = contentRangeHeader ? parseContentRange(contentRangeHeader.value) : null;
      const isPartialMedia = !isManifest && (statusCode === 206 || !!contentRangeInfo || hasRangeQueryParams(url));

      // Check Content-Length size constraint (must be at least 500 KB for direct media)
      const contentLengthHeader = responseHeaders.find(
        (h) => h.name.toLowerCase() === "content-length"
      );
      let sizeBytes = null;
      let smallTrackCandidate = false;
      if (contentRangeInfo && contentRangeInfo.total) {
        sizeBytes = contentRangeInfo.total;
      }
      if (!isManifest) {
        let size = null;
        if (contentLengthHeader) {
          size = parseInt(contentLengthHeader.value);
        }
        const comparableSize = sizeBytes || size;
        if (comparableSize !== null && !isNaN(comparableSize)) {
          if (comparableSize < extensionSettings.minMediaSizeBytes) {
            // DASH sites fetch each stream in small byte-range slices, and the
            // audio stream of a short clip is often under 1MB in total.  Keep
            // such responses long enough to check whether they are audio tracks.
            const mayBeSplitTrack = isPartialMedia || /[?&]efg=/.test(url) || /audio/i.test(cleanUrl);
            if (!mayBeSplitTrack) {
              console.log(`[Detector] Skipping small network media (${comparableSize} bytes): ${url}`);
              return;
            }
            smallTrackCandidate = true;
          }
          if (!sizeBytes) {
            sizeBytes = comparableSize;
          }
        } else if (extensionSettings.filterAdClips) {
          // If size is completely unknown, filter out obvious ad/promo/loop keywords
          const lowerUrl = url.toLowerCase();
          if (lowerUrl.includes("ad") || lowerUrl.includes("promo") || lowerUrl.includes("loop") || lowerUrl.includes("badge") || lowerUrl.includes("icon") || lowerUrl.includes("/ad/")) {
            console.log(`[Detector] Skipping ad/loop network media with unknown size: ${url}`);
            return;
          }
        }
      }

      let mediaType = null;
      let mediaTitle = "";

      // 1. Detect HLS & DASH streams by mime-type or manifest extensions
      if (contentType.includes("application/x-mpegurl") || contentType.includes("application/vnd.apple.mpegurl") || cleanUrl.includes(".m3u8")) {
        mediaType = "hls";
        mediaTitle = "HLS Video (Multi-Quality)";
      } else if (contentType.includes("application/dash+xml") || cleanUrl.includes(".mpd")) {
        mediaType = "dash";
        mediaTitle = "DASH Video (Adaptive Quality)";
      } 
      // 2. Detect direct videos by video/* mime-type
      else if (contentType.startsWith("video/")) {
        mediaType = contentType.split("/")[1];
        mediaTitle = `${mediaType.toUpperCase()} Video`;
      }
      // 3. Fallback: Extension matching for generic octet-stream/text/plain files
      else if (contentType.includes("octet-stream") || contentType.includes("text/plain")) {
        if (cleanUrl.endsWith(".mp4")) {
          mediaType = "mp4";
          mediaTitle = "MP4 Video";
        } else if (cleanUrl.endsWith(".webm")) {
          mediaType = "webm";
          mediaTitle = "WebM Video";
        } else if (cleanUrl.endsWith(".mkv")) {
          mediaType = "mkv";
          mediaTitle = "MKV Video";
        } else if (cleanUrl.endsWith(".flv")) {
          mediaType = "flv";
          mediaTitle = "FLV Video";
        } else if (cleanUrl.endsWith(".avi")) {
          mediaType = "avi";
          mediaTitle = "AVI Video";
        } else if (cleanUrl.endsWith(".mov")) {
          mediaType = "mov";
          mediaTitle = "MOV Video";
        } else if (cleanUrl.endsWith(".3gp")) {
          mediaType = "3gp";
          mediaTitle = "3GP Video";
        }
      }

      if (mediaType) {
        if (isPartialMedia && !normalizedRangeUrl && !contentRangeInfo) {
          console.log(`[Detector] Skipping partial media response without a full-file URL: ${url}`);
          return;
        }

        let bytestartVal = undefined;
        try {
          const urlObj = new URL(url);
          const bs = urlObj.searchParams.get("bytestart");
          if (bs) bytestartVal = parseInt(bs, 10);
        } catch (e) {}

        // Small responses are only kept to check whether they are audio tracks.
        if (smallTrackCandidate && !MP4_LIKE_TYPES.has(mediaType)) {
          return;
        }

        registerVideo(tabId, {
          url: normalizedMediaUrl,
          type: mediaType,
          quality: "Network",
          resolution: mediaType === "hls" || mediaType === "dash" ? "Auto" : "Direct",
          title: mediaTitle,
          sizeBytes,
          bytestart: bytestartVal,
          _smallCandidate: smallTrackCandidate || undefined
        });
      }
    }
  },
  { 
    urls: ["<all_urls>"],
    types: ["media", "xmlhttprequest", "object"]
  },
  ["responseHeaders"]
);

function cleanUrlEndsWith(url, ext) {
  const clean = url.split('?')[0].split('#')[0].toLowerCase();
  return clean.endsWith(ext);
}

function calculateUrlSimilarity(url1, url2) {
  try {
    const u1 = new URL(url1);
    const u2 = new URL(url2);
    if (u1.origin !== u2.origin) return -1;
    
    const p1 = u1.pathname.split('/');
    const p2 = u2.pathname.split('/');
    let matchCount = 0;
    for (let i = 0; i < Math.min(p1.length, p2.length); i++) {
      if (p1[i] === p2[i]) {
        matchCount++;
      } else {
        break;
      }
    }
    return matchCount;
  } catch (e) {
    return -1;
  }
}

function hasRangeQueryParams(urlStr) {
  try {
    const url = new URL(urlStr);
    return ["bytestart", "byteend", "range"].some((param) => url.searchParams.has(param));
  } catch (e) {
    return false;
  }
}

function normalizeRangedMediaUrl(urlStr) {
  try {
    const url = new URL(urlStr);
    [
      "bytestart",
      "byteend",
      "range",
      "rn",
      "obufp",
      "index",
      "sq"
    ].forEach((param) => url.searchParams.delete(param));
    return url.href;
  } catch (e) {
    return urlStr;
  }
}

function parseContentRange(value) {
  const match = String(value).match(/bytes\s+(\d+)-(\d+)\/(\d+|\*)/i);
  if (!match) return null;

  return {
    start: parseInt(match[1], 10),
    end: parseInt(match[2], 10),
    total: match[3] === "*" ? null : parseInt(match[3], 10)
  };
}

function isPlayableDetectedVideo(video) {
  if (!video) return false;
  if (video.hasAudio === false && !video.audioUrl) return false;
  return !!video.url || video.type === "youtube" || video.type === "hls" || video.type === "dash";
}

// Limits memory growth by evicting oldest DOM-source video entries first
function pruneRegistry(tabId) {
  const MAX_REGISTRY_SIZE = 60;
  const list = tabVideoRegistry.get(tabId);
  if (!list || list.length <= MAX_REGISTRY_SIZE) return;
  
  const domEntries = list.filter(v => v.quality === "DOM");
  if (domEntries.length > 0) {
    const oldest = domEntries[0];
    tabVideoRegistry.set(tabId, list.filter(v => v !== oldest));
  } else {
    list.shift();
  }
}

async function probeSize(url) {
  const controller = new AbortController();
  try {
    const res = await fetch(url, {
      method: "GET",
      headers: { Range: "bytes=0-0" },
      signal: controller.signal
    });
    let size = null;
    const contentRange = res.headers.get("content-range");
    if (contentRange) {
      const match = contentRange.match(/bytes\s+\d+-\d+\/(\d+)/i);
      if (match) size = parseInt(match[1], 10);
    }
    if (!size) {
      const len = res.headers.get("content-length");
      if (len) size = parseInt(len, 10);
    }
    controller.abort();
    return size;
  } catch (e) {
    controller.abort();
    // Try HEAD request as fallback
    try {
      const res = await fetch(url, { method: "HEAD" });
      const len = res.headers.get("content-length");
      if (len) return parseInt(len, 10);
    } catch (_) {}
    return null;
  }
}

// Registers the detected video, ensuring uniqueness and computing exact options count
function registerVideo(tabId, video) {
  if (!tabVideoRegistry.has(tabId)) {
    tabVideoRegistry.set(tabId, []);
  }

  if (video.url && !video.assetId) {
    const hints = decodeEfgHints(video.url);
    if (hints && hints.assetId) video.assetId = hints.assetId;
  }

  if (video.bytestart === undefined && video.url) {
    try {
      const urlObj = new URL(video.url);
      const bs = urlObj.searchParams.get("bytestart");
      if (bs) video.bytestart = parseInt(bs, 10);
    } catch (e) {}
  }

  // Look inside MP4 streams once to learn whether they carry picture, sound or
  // both.  Audio-only streams are kept aside for merging instead of becoming
  // a (silent-looking) video card; video-only streams get their audio attached.
  if (needsTrackCheck(video)) {
    video._trackChecked = true;
    getTrackInfo(video.url).then((info) => {
      if (info.totalSize && (!video.sizeBytes || info.totalSize > video.sizeBytes)) {
        video.sizeBytes = info.totalSize;
      }
      if (info.assetId && !video.assetId) video.assetId = info.assetId;
      if (info.durationSec) video.durationSec = info.durationSec;

      if (info.kind === "audio") {
        rememberAudioTrack(tabId, {
          url: stripRangeParams(video.url),
          contentType: "audio/mp4",
          assetId: video.assetId || null,
          durationSec: video.durationSec || null,
          sizeBytes: video.sizeBytes || null
        });
        return;
      }
      if (info.kind === "video") {
        video.hasVideo = true;
        video.hasAudio = false;
      } else if (info.kind === "muxed") {
        video.hasVideo = true;
        video.hasAudio = true;
      }
      // A small slice we only kept to look for audio: register it only if the
      // full stream turned out to be a real (large enough) video.
      if (video._smallCandidate && !(info.totalSize && info.totalSize >= extensionSettings.minMediaSizeBytes)) {
        return;
      }
      delete video._smallCandidate;
      registerVideo(tabId, video);
    });
    return;
  }

  // Attach the matching audio stream to a video that has no sound of its own.
  if (isPairableVideo(video) && !video.audioUrl && video.hasAudio !== true) {
    const audio = findAudioForVideo(tabId, video);
    if (audio) {
      applyAudioPairing(video, audio);
      console.log(`[Detector] Paired video with its audio stream (${video.audioPairing}). Video: ${video.url}, Audio: ${audio.url}`);
    }
  }

  if (video.type === "youtube") {
    const registryList = tabVideoRegistry.get(tabId);
    const idx = registryList.findIndex(v => v.type === "youtube");
    if (idx !== -1) {
      registryList[idx] = video;
    } else {
      pruneRegistry(tabId);
      registryList.push(video);
    }
    updateBadgeCount(tabId);
    persistDebounced();
    chrome.runtime.sendMessage({ action: "video_registry_updated", tabId: tabId }).catch(() => {});
    return;
  }

  if (video.url && video.type !== "hls" && video.type !== "dash") {
    video.url = normalizeRangedMediaUrl(video.url);
  }

  const isYoutube = (video.url && (video.url.includes("googlevideo.com/videoplayback") || video.url.includes("youtube.com/videoplayback"))) || video.type === "youtube_stream" || video.itag;
  const isManifest = video.type === "hls" || video.type === "dash" || (video.url && (video.url.includes(".m3u8") || video.url.includes(".mpd")));

  const doRegister = () => {

    let exists = false;
    let existingVideo = null;
    if (isYoutube) {
      const itag = video.itag || (video.url ? new URL(video.url).searchParams.get("itag") : null);
      existingVideo = tabVideoRegistry.get(tabId).find(v => {
        const vIsYoutube = (v.url && (v.url.includes("googlevideo.com/videoplayback") || v.url.includes("youtube.com/videoplayback"))) || v.type === "youtube_stream" || v.itag;
        if (vIsYoutube) {
          const vItag = v.itag || (v.url ? new URL(v.url).searchParams.get("itag") : null);
          return String(vItag) === String(itag);
        }
        return false;
      });
      exists = !!existingVideo;
    } else {
      const getCleanUrl = (url) => url.split('?')[0].split('#')[0];
      const videoCleanUrl = getCleanUrl(video.url);
      
      const getUrlPath = (urlStr) => {
        try {
          const urlObj = new URL(urlStr);
          return urlObj.pathname;
        } catch (e) {
          return urlStr;
        }
      };
      const videoPath = getUrlPath(video.url);

      const isGenericTitle = (t) => {
        const lower = String(t || "").toLowerCase();
        return !lower || 
          lower.includes("video stream") ||
          lower.includes("hls video") ||
          lower.includes("dash video") ||
          lower.includes("mp4 video") ||
          lower.includes("webm video") ||
          lower.includes("mkv video") ||
          lower.includes("youtube video") ||
          lower.includes("vimeo video") ||
          lower.includes("instagram video");
      };

      const getContentFingerprint = (v) => {
        if (isGenericTitle(v.title)) return null;
        return `${v.title || ''}|${v.resolution || ''}|${v.type || ''}`.toLowerCase();
      };
      
      const videoFingerprint = getContentFingerprint(video);
      
      existingVideo = tabVideoRegistry.get(tabId).find(v => {
        if (getCleanUrl(v.url) === videoCleanUrl) return true;

        // Other qualities of the same post (Meta CDN asset id).
        if (video.assetId && v.assetId && v.assetId === video.assetId) return true;

        const vPath = getUrlPath(v.url);
        if (videoPath && videoPath.length > 5 && videoPath === vPath) {
          return true;
        }
        
        const vFingerprint = getContentFingerprint(v);
        if (videoFingerprint && vFingerprint && videoFingerprint === vFingerprint) {
          return true;
        }
        
        // Match Instagram videos by caption (pageTitle) to find duplicate qualities
        const isNewInstagram = video.url && video.url.includes("cdninstagram.com");
        const vIsInstagram = v.url && v.url.includes("cdninstagram.com");
        if (isNewInstagram && vIsInstagram && video.pageTitle && video.pageTitle !== "Video Stream") {
          return v.pageTitle === video.pageTitle;
        }
        
        return false;
      });
      exists = !!existingVideo;
    }

    chrome.tabs.get(tabId, async (tab) => {
      let tabUrl = null;
      let tabTitle = "Video Stream";
      if (chrome.runtime.lastError || !tab) {
        console.warn("[Detector] Failed to get tab info during registerVideo for tabId:", tabId, "using fallbacks.");
      } else {
        tabUrl = tab.url;
        tabTitle = tab.title || "Video Stream";
      }
      
      const currentTitle = video.instagramDescription || tabTitle;

      if (!exists) {
        const ruleUrl = video.frameUrl || tabUrl;
        if (ruleUrl) {
          await registerDnrRulesForDownload(tabId, ruleUrl);
        }
        
        // If it's YouTube, normalize properties using YOUTUBE_ITAGS
        if (isYoutube) {
          const itag = video.itag || (video.url ? new URL(video.url).searchParams.get("itag") : null);
          if (itag) {
            const itagInt = parseInt(itag);
            const itagInfo = YOUTUBE_ITAGS[itagInt];
            if (itagInfo) {
              video.type = itagInfo.type;
              video.quality = "YouTube";
              video.resolution = itagInfo.resolution;
              video.title = itagInfo.title;
              video.itag = itagInt;
              video.hasAudio = !!itagInfo.hasAudio;
              video.hasVideo = !!itagInfo.hasVideo;
              if (!video.hasAudio || !video.hasVideo) {
                console.log(`[Detector] Ignoring YouTube adaptive stream without both audio and video. itag=${itagInt}`);
                return;
              }
              if (video.url) {
                video.url = cleanYoutubeUrl(video.url);
              }
            }
          }
        }

        video.pageTitle = currentTitle;
        
        // Fetch HLS qualities in background immediately to calculate options count
        if (video.type === "hls") {
          try {
            console.log("[Detector] Parsing HLS qualities in background...");
            const qualities = await parseM3U8(video.url, tabId, video.frameId);
            video.qualities = qualities || [];
            video.isHlsMaster = video.qualities.length > 0;
            video.hasSeparateAudio = video.qualities.some((quality) => !!quality.audioUrl);
          } catch (e) {
            console.error(`[Detector] HLS parse failed for ${video.url}:`, e.message);
            video.qualities = [];
            video.isHlsMaster = false;
            video.hasSeparateAudio = false;
            video.parseError = e.message;
          }

          if (video.isHlsMaster) {
            const list = tabVideoRegistry.get(tabId);
            const beforeCount = list.length;
            const filtered = list.filter((v) => {
              return v.type !== "hls" || (v.qualities && v.qualities.length > 0);
            });
            tabVideoRegistry.set(tabId, filtered);
            if (filtered.length !== beforeCount) {
              console.log("[Detector] Replaced video-only HLS media playlists with master HLS playlist.");
            }
          } else {
            const hasMasterHls = tabVideoRegistry.get(tabId).some((v) => {
              return v.type === "hls" && v.qualities && v.qualities.length > 0;
            });
            if (hasMasterHls) {
              console.log(`[Detector] Ignoring HLS media playlist because a master playlist is already registered: ${video.url}`);
              updateBadgeCount(tabId);
              return;
            }
          }
        }

        pruneRegistry(tabId);
        tabVideoRegistry.get(tabId).push(video);
        console.log(`[Detector] Video registered for Tab ${tabId}: ${video.url}`);
        
        updateBadgeCount(tabId);
        persistDebounced();

        if (tabUrl && video.type !== "youtube" && video.type !== "spotify" && video.type !== "ytdlp") {
          checkYtdlpSupportInBackground(tabId, tabUrl, currentTitle);
        }
      } else if (existingVideo) {
        let enriched = false;
        
        // Same post seen in another quality (Instagram, or any stream sharing an asset id):
        // keep the best one.  A version with sound always beats a silent one.
        const isInstagramMatch = video.url && video.url.includes("cdninstagram.com") &&
                                 existingVideo.url && existingVideo.url.includes("cdninstagram.com");
        const isSameAsset = !!(video.assetId && existingVideo.assetId && video.assetId === existingVideo.assetId);

        if (isInstagramMatch || isSameAsset) {
          const hasSound = (v) => v.hasAudio === true || !!v.audioUrl;
          const newSound = hasSound(video);
          const oldSound = hasSound(existingVideo);
          const newSize = video.sizeBytes || 0;
          const oldSize = existingVideo.sizeBytes || 0;
          const isBetter = (newSound && !oldSound) || (newSound === oldSound && newSize > oldSize);
          if (isBetter && video.url !== existingVideo.url) {
            const keptAudioUrl = video.hasAudio === true ? null : (video.audioUrl || (isSameAsset ? existingVideo.audioUrl : null));
            existingVideo.url = video.url;
            existingVideo.sizeBytes = video.sizeBytes;
            existingVideo.hasAudio = video.hasAudio;
            existingVideo.hasVideo = video.hasVideo;
            existingVideo.durationSec = video.durationSec || existingVideo.durationSec;
            existingVideo.assetId = video.assetId || existingVideo.assetId;
            existingVideo.thumbnail = video.thumbnail || existingVideo.thumbnail;
            if (keptAudioUrl) {
              existingVideo.audioUrl = keptAudioUrl;
              existingVideo.title = video.title || existingVideo.title;
            } else {
              delete existingVideo.audioUrl;
              existingVideo.title = String(video.title || existingVideo.title || "Video").replace(/ \+ Audio$/, "");
            }
            enriched = true;
            console.log(`[Detector] Replaced Instagram/asset video (${oldSize} bytes, sound: ${oldSound}) with better one (${newSize} bytes, sound: ${newSound})`);
          } else if (video.audioUrl && !existingVideo.audioUrl && existingVideo.hasAudio !== true) {
            existingVideo.audioUrl = video.audioUrl;
            existingVideo.title = video.title || existingVideo.title;
            enriched = true;
          }
          if (video.durationSec && !existingVideo.durationSec) {
            existingVideo.durationSec = video.durationSec;
            enriched = true;
          }
        } else {
          // Standard enrichment for other videos
          if (video.thumbnail && !existingVideo.thumbnail) {
            existingVideo.thumbnail = video.thumbnail;
            enriched = true;
          }
          if (video.sizeBytes && !existingVideo.sizeBytes) {
            existingVideo.sizeBytes = video.sizeBytes;
            enriched = true;
          }
          if (video.audioUrl && !existingVideo.audioUrl) {
            existingVideo.audioUrl = video.audioUrl;
            enriched = true;
          }
        }
        
        if (video.instagramDescription && existingVideo.pageTitle !== video.instagramDescription) {
          existingVideo.pageTitle = video.instagramDescription;
          enriched = true;
        }
        
        // Reel preloading shift fix: if this is a subsequent chunk fetch, it means it is playing,
        // so we update its title to the current tab title/caption!
        const isInstagramUrl = (video.url && video.url.includes("cdninstagram.com")) || (existingVideo.url && existingVideo.url.includes("cdninstagram.com"));
        if (isInstagramUrl && video.bytestart !== undefined && video.bytestart > 0) {
          if (existingVideo.pageTitle !== currentTitle) {
            existingVideo.pageTitle = currentTitle;
            enriched = true;
            console.log(`[Detector] Updated preloaded Reel title to current tab title: ${currentTitle}`);
          }
        }

        if (enriched) {
          console.log(`[Detector] Enriched existing video metadata: ${video.url}`);
          updateBadgeCount(tabId);
          persistDebounced();
        }
      }
    });
  };

  // If it's a DOM-detected direct video, check its size first
  if (video.quality === "DOM" && !isYoutube && !isManifest && video.url) {
    probeSize(video.url)
      .then((size) => {
        if (size !== null && !isNaN(size)) {
          if (size < extensionSettings.minMediaSizeBytes) {
            console.log(`[Detector] Skipping small DOM media (${size} bytes): ${video.url}`);
            return;
          }
          video.sizeBytes = size;
        } else if (extensionSettings.filterAdClips) {
          // If size is completely unknown, filter out obvious ad/promo/loop keywords to avoid junk cards
          const lowerUrl = video.url.toLowerCase();
          if (lowerUrl.includes("ad") || lowerUrl.includes("promo") || lowerUrl.includes("loop") || lowerUrl.includes("badge") || lowerUrl.includes("icon") || lowerUrl.includes("/ad/")) {
            console.log(`[Detector] Skipping DOM media ad/loop with unknown size: ${video.url}`);
            return;
          }
        }
        doRegister();
      })
      .catch(() => {
        // Fallback: register anyway if probe throws
        doRegister();
      });
  } else {
    doRegister();
  }
}

// Recalculates total downloading options available and updates badge text
function updateBadgeCount(tabId) {
  if (!extensionSettings.showBadgeCount) {
    chrome.action.setBadgeText({ tabId, text: "" });
    return;
  }

  const registry = (tabVideoRegistry.get(tabId) || []).filter(isPlayableDetectedVideo);
  let totalOptions = 0;
  
  registry.forEach((v) => {
    if (v.type === "hls") {
      totalOptions += (v.qualities && v.qualities.length > 0) ? v.qualities.length : 1;
    } else {
      totalOptions += 1;
    }
  });

  chrome.action.setBadgeText({ tabId, text: String(totalOptions) });
  chrome.action.setBadgeBackgroundColor({ tabId, color: "#4f46e5" });
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  const activeTabId = sender.tab ? sender.tab.id : (message.tabId || null);
  if (activeTabId) {
    markTabAsActive(activeTabId);
  }

  if (message.action === "proxy_fetch_response") {
    chrome.runtime.sendMessage(message).catch(() => {});
    return false;
  }

  if (message.action === "background_proxy_fetch") {
    const options = {};
    if (typeof message.frameId === "number") {
      options.frameId = message.frameId;
    }
    chrome.tabs.sendMessage(message.tabId, {
      action: "proxy_fetch",
      url: message.url,
      options: message.options,
      responseType: message.responseType,
      requestId: message.requestId
    }, options, (response) => {
      if (chrome.runtime.lastError) {
        sendResponse({ success: false, error: chrome.runtime.lastError.message });
      } else {
        sendResponse(response);
      }
    });
    return true; // Keep message channel open
  }

  const tabId = sender.tab ? sender.tab.id : null;

  if (message.action === "start_backend") {
    if (nativePort) {
      sendResponse({ success: true, running: true });
      return;
    }
    
    try {
      console.log("[Background] Attempting to connect to native backend...");
      nativePort = chrome.runtime.connectNative("com.unvdownloader.backend");
      
      let disconnected = false;
      let responseSent = false;

      nativePort.onMessage.addListener((msg) => {
        console.log("[Background] Native backend message:", msg);
      });
      
      nativePort.onDisconnect.addListener(() => {
        const errMsg = chrome.runtime.lastError ? chrome.runtime.lastError.message : "Disconnected immediately";
        console.log("[Background] Native backend disconnected. Last error:", errMsg);
        nativePort = null;
        disconnected = true;
        
        if (!responseSent) {
          responseSent = true;
          sendResponse({ success: false, error: errMsg });
        }
        chrome.runtime.sendMessage({ action: "backend_status_changed", running: false }).catch(() => {});
      });
      
      // Wait for Express server to boot up and verify via fetch polling
      let attempts = 0;
      const checkInterval = setInterval(() => {
        attempts++;
        if (disconnected) {
          clearInterval(checkInterval);
          return;
        }
        
        fetch(`${getBackendBaseUrl()}/api/ping`)
          .then(res => {
            if (res.ok) {
              clearInterval(checkInterval);
              if (!responseSent) {
                responseSent = true;
                sendResponse({ success: true, running: true });
              }
              chrome.runtime.sendMessage({ action: "backend_status_changed", running: true }).catch(() => {});
            }
          })
          .catch(() => {
            if (attempts > 8) { // 8 attempts * 500ms = 4 seconds timeout
              clearInterval(checkInterval);
              if (!responseSent) {
                responseSent = true;
                // If it's taking longer but port is still open, assume success
                sendResponse({ success: nativePort !== null, running: nativePort !== null });
              }
            }
          });
      }, 500);
      
      return true; // Keep channel open for async response
    } catch (e) {
      console.error("[Background] Failed to connect to native backend:", e);
      nativePort = null;
      sendResponse({ success: false, error: e.message });
    }
    
  } else if (message.action === "stop_backend") {
    if (nativePort) {
      console.log("[Background] Stopping native backend...");
      nativePort.disconnect();
      nativePort = null;
    }
    chrome.runtime.sendMessage({ action: "backend_status_changed", running: false }).catch(() => {});
    sendResponse({ success: true, running: false });
    
  } else if (message.action === "get_backend_status") {
    fetch(`${getBackendBaseUrl()}/api/ping`)
      .then(res => {
        sendResponse({ running: res.ok });
      })
      .catch(() => {
        sendResponse({ running: nativePort !== null });
      });
    return true; // async
  }

  if (message.action === "clear_video_registry") {
    const targetTabId = message.tabId || tabId;
    if (targetTabId) {
      console.log(`[Detector] Tab ${targetTabId} requested registry clear.`);
      tabVideoRegistry.set(targetTabId, []);
      delete tabYoutubeMediaState[targetTabId];
      unregisterDnrRulesForDownload(targetTabId);
      chrome.action.setBadgeText({ tabId: targetTabId, text: "" });
      persistDebounced();
      chrome.runtime.sendMessage({ action: "video_registry_cleared", tabId: targetTabId }).catch(() => {});
    }
    sendResponse({ success: true });
  } else if (message.action === "register_youtube_format") {
    console.log("[Background Message] Received register_youtube_format. Format:", message.format);
    if (tabId) {
      processYoutubeMedia(tabId, message.format, message.format.title);
    }
    sendResponse({ success: true });
  } else if (message.action === "register_detected_video") {
    // Media URL detected via DOM/MutationObserver or API hook
    if (tabId) {
      if (sender.url) {
        message.video.frameUrl = sender.url;
      }
      if (typeof sender.frameId !== "undefined") {
        message.video.frameId = sender.frameId;
      }
      registerVideo(tabId, message.video);
    }
  } else if (message.action === "unregister_detected_video") {
    if (tabId && message.url) {
      const list = tabVideoRegistry.get(tabId);
      if (list) {
        const beforeCount = list.length;
        const cleanUrl = message.url.split('?')[0].split('#')[0].toLowerCase();
        const filtered = list.filter(v => {
          const vCleanUrl = v.url.split('?')[0].split('#')[0].toLowerCase();
          return vCleanUrl !== cleanUrl;
        });
        tabVideoRegistry.set(tabId, filtered);
        if (filtered.length !== beforeCount) {
          console.log(`[Detector] Unregistered video due to DOM removal: ${message.url}`);
          updateBadgeCount(tabId);
          persistDebounced();
          chrome.runtime.sendMessage({ action: "video_registry_updated", tabId: tabId }).catch(() => {});
        }
      }
    }
    sendResponse({ success: true });
  } else if (message.action === "register_ytdlp_card") {
    const { tabId, card } = message;
    if (tabId && card) {
      if (!tabVideoRegistry.has(tabId)) {
        tabVideoRegistry.set(tabId, []);
      }
      const list = tabVideoRegistry.get(tabId);
      if (!list.some(v => v.type === card.type)) {
        list.push(card);
        updateBadgeCount(tabId);
        persistDebounced();
      }
    }
    sendResponse({ success: true });
  } else if (message.action === "get_detected_videos") {
    // Popup requesting detected list
    const targetTabId = message.tabId || (sender.tab ? sender.tab.id : null);
    if (targetTabId) {
      chrome.tabs.get(targetTabId, (tab) => {
        if (chrome.runtime.lastError || !tab) {
          const videos = (tabVideoRegistry.get(targetTabId) || []).filter(isPlayableDetectedVideo);
          sendResponse({ videos });
          return;
        }

        const url = tab.url || "";
        const isYoutubeWatchPage = url.includes("youtube.com/watch") || url.includes("youtu.be/");
        
        if (isYoutubeWatchPage) {
          if (!tabVideoRegistry.has(targetTabId)) {
            tabVideoRegistry.set(targetTabId, []);
          }
          const registry = tabVideoRegistry.get(targetTabId);
          const hasYoutubeCard = registry.some(v => v.type === "youtube");
          
          if (!hasYoutubeCard) {
            console.log(`[Background] Auto-injecting YouTube card for active watch tab: ${url}`);
            let videoId = null;
            try {
              const urlObj = new URL(url);
              videoId = urlObj.searchParams.get("v");
              if (!videoId && url.includes("youtu.be/")) {
                videoId = urlObj.pathname.slice(1).split("/")[0];
              }
            } catch (e) {}

            const thumbnail = videoId ? `https://img.youtube.com/vi/${videoId}/mqdefault.jpg` : null;
            const title = tab.title || "YouTube Video";
            
            const dummyVideo = {
              url: url,
              type: "youtube",
              quality: "YouTube",
              resolution: "Multi Quality",
              title: title,
              thumbnail: thumbnail,
              qualities: [], // Popup will render standard yt-dlp qualities
              pageTitle: title
            };

            tabYoutubeMediaState[targetTabId] = {
              videoId: videoId,
              title: title,
              thumbnail: thumbnail,
              videoUrls: {},
              audioUrls: {}
            };

            registry.push(dummyVideo);
            updateBadgeCount(targetTabId);
            persistDebounced();
          }
        }

        const videos = (tabVideoRegistry.get(targetTabId) || []).filter(isPlayableDetectedVideo);
        sendResponse({ videos });
      });
      return true; // Keep message channel open
    } else {
      sendResponse({ videos: [] });
    }
  } else if (message.action === "get_download_progress") {
    // Popup requesting active download state
    const info = activeDownloads[message.tabId];
    if (info && Date.now() - (info.updatedAt || 0) > 120000) delete activeDownloads[message.tabId];
    if (activeDownloads[message.tabId]) {
      sendResponse({ downloading: true, progress: info.progress, ...describeActiveDownload(message.tabId) });
    } else {
      sendResponse({ downloading: false });
    }
  } else if (message.action === "start_hls_download") {
    // Delegate HLS download to offscreen document
    handleHlsDownload(message.tabId, message.url, message.qualityTitle, message.frameId);
    sendResponse({ success: true });
  } else if (message.action === "start_combined_media_download") {
    // Delegate combined media download to offscreen document
    handleCombinedMediaDownload(message.tabId, message.videoUrl, message.audioUrl, message.pageTitle, message.frameId);
    sendResponse({ success: true });
  } else if (message.action === "start_direct_download") {
    // Delegate direct media download to offscreen document
    handleDirectDownload(message.tabId, message.url, message.pageTitle, message.expectedSize, message.frameId);
    sendResponse({ success: true });
  } else if (message.action === "start_youtube_download") {
    // Delegate YouTube video download to offscreen document
    handleYoutubeDownload(message.tabId, message.videoUrl, message.audioUrl, message.pageTitle, message.resolution, message.frameId, message.youtubeUrl);
    sendResponse({ success: true });
  } else if (message.action === "start_spotify_download") {
    // Delegate Spotify track download to offscreen document
    handleSpotifyDownload(message.tabId, message.spotifyUrl, message.pageTitle, message.quality);
    sendResponse({ success: true });
  } else if (message.action === "overlay_get_options") {
    // The on-video download button asks what can be downloaded for its video.
    if (!tabId) {
      sendResponse({ options: [] });
      return false;
    }
    buildOverlayOptions(tabId, sender, message.info || {})
      .then((result) => sendResponse(result))
      .catch((err) => sendResponse({ options: [], error: err.message }));
    return true;
  } else if (message.action === "overlay_start_download") {
    if (!tabId) {
      sendResponse({ success: false, error: "No tab" });
      return false;
    }
    startOverlayDownload(tabId, sender.frameId || 0, message.optionId)
      .then((result) => sendResponse(result))
      .catch((err) => sendResponse({ success: false, error: err.message }));
    return true;
  } else if (message.action === "overlay_cancel_download") {
    if (tabId) {
      chrome.runtime.sendMessage({ action: "cancel_offscreen_hls_download", tabId }).catch(() => {});
      delete activeDownloads[tabId];
      closeOffscreenDocument();
    }
    sendResponse({ success: true });
  } else if (message.action === "cancel_hls_download") {
    // Cancel download in offscreen document
    chrome.runtime.sendMessage({
      action: "cancel_offscreen_hls_download",
      tabId: message.tabId
    }).catch(() => {});
    delete activeDownloads[message.tabId];
    closeOffscreenDocument();
    notifyOverlay(message.tabId, { action: "overlay_download_error", error: "Download cancelled." });
    sendResponse({ success: true });
  } else if (message.action === "download_progress_update") {
    // Save progress updates in background state
    if (activeDownloads[message.tabId]) {
      activeDownloads[message.tabId].progress = message.progress;
      activeDownloads[message.tabId].updatedAt = Date.now();
      persistDownloads();
    } else if (message.tabId != null && !(message.progress && message.progress.status === "completed")) {
      activeDownloads[message.tabId] = { ...(lastDownloadMeta[message.tabId] || {}), progress: message.progress };
    }
    notifyOverlay(message.tabId, { action: "overlay_download_progress", progress: message.progress });
  } else if (message.action === "offscreen_download_complete") {
    // Download successfully triggered in offscreen context, perform cleanup
    delete activeDownloads[message.tabId];
    closeOffscreenDocument();
    notifyOverlay(message.tabId, { action: "overlay_download_complete" });
  } else if (message.action === "download_error") {
    // Download errored, clean up
    delete activeDownloads[message.tabId];
    closeOffscreenDocument();
    notifyOverlay(message.tabId, { action: "overlay_download_error", error: message.error });
  } else if (message.action === "prepare_preview_dnr") {
    const targetTabId = message.tabId || tabId;
    if (!targetTabId || !message.url) {
      sendResponse({ success: false });
      return false;
    }
    chrome.tabs.get(targetTabId, async (tab) => {
      try {
        const frameUrl = getFrameUrlForVideo(targetTabId, message.url) || (tab && tab.url) || message.url;
        await registerDnrRulesForDownload(targetTabId, frameUrl, message.url);
        sendResponse({ success: true });
      } catch (err) {
        sendResponse({ success: false, error: err.message });
      }
    });
    return true;
  } else if (message.action === "unregister_dnr_rules") {
    unregisterDnrRulesForDownload(message.tabId).then(() => {
      sendResponse({ success: true });
    });
    return true;
  } else if (message.action === "register_dnr_rules_for_tab") {
    const pageUrl = dnrUrlRegistry[message.tabId];
    if (pageUrl) {
      registerDnrRulesForDownload(message.tabId, pageUrl).then(() => {
        sendResponse({ success: true });
      });
    } else {
      sendResponse({ success: false, error: "No pageUrl registered for tab" });
    }
    return true;
  }
  return true;
});

// Cleans up memory when tabs are closed
chrome.tabs.onRemoved.addListener((tabId) => {
  tabVideoRegistry.delete(tabId);
  lastTabUrls.delete(tabId);
  dnrUrlRegistry.delete(tabId);
  delete tabYoutubeMediaState[tabId];
  delete tabRecentAudios[tabId];
  
  // Clean up activity tracking timers/sets to prevent memory leaks
  recentlyActiveTabIds.delete(tabId);
  if (activeTabTimeouts.has(tabId)) {
    clearTimeout(activeTabTimeouts.get(tabId));
    activeTabTimeouts.delete(tabId);
  }

  unregisterDnrRulesForDownload(tabId);
  persistDebounced();
  if (activeDownloads[tabId]) {
    chrome.runtime.sendMessage({
      action: "cancel_offscreen_hls_download",
      tabId: tabId
    }).catch(() => {});
    delete activeDownloads[tabId];
    closeOffscreenDocument();
  }
});

// Clear tab registry when navigating to a new URL
chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  if (changeInfo.url) {
    let oldUrl = lastTabUrls.get(tabId);
    const newUrl = changeInfo.url;
    lastTabUrls.set(tabId, newUrl);
    
    if (!oldUrl && tabVideoRegistry.has(tabId) && tabVideoRegistry.get(tabId).length > 0) {
      const first = tabVideoRegistry.get(tabId)[0];
      oldUrl = first.pageUrl || first.frameUrl || null; // never a CDN address
    }

    if (oldUrl) {
      try {
        const oldObj = new URL(oldUrl);
        const newObj = new URL(newUrl);
        
        // Same site: keep the list.  Single-page apps (Instagram reels, X,
        // Facebook...) change the path on every scroll without leaving the page;
        // a real reload/navigation starts a new document, whose content script
        // clears the list itself.
        if (oldObj.origin === newObj.origin) {
          console.log(`[Detector] Tab ${tabId} same-site URL update (${newUrl}). Keeping registry.`);
          persistDebounced();
          return;
        }
      } catch (e) {}
    } else {
      // Previous address unknown: keep the list (a real navigation still clears
      // it from the new page's content script).
      persistDebounced();
      return;
    }

    // Otherwise the tab moved to another site: clear registry
    console.log(`[Detector] Tab ${tabId} navigated to new path: ${newUrl}. Clearing registry.`);
    tabVideoRegistry.set(tabId, []);
    delete tabYoutubeMediaState[tabId];
    delete tabRecentAudios[tabId];
    unregisterDnrRulesForDownload(tabId);
    chrome.action.setBadgeText({ tabId, text: "" });
    persistDebounced();
    chrome.runtime.sendMessage({ action: "video_registry_cleared", tabId: tabId }).catch(() => {});
  }

  // Check support on page load complete
  if (changeInfo.status === "complete" && tab.url && !tab.url.startsWith("chrome://") && !tab.url.startsWith("about:") && !tab.url.startsWith("chrome-extension://")) {
    checkYtdlpSupportInBackground(tabId, tab.url, tab.title);
  }
});

async function checkYtdlpSupportInBackground(tabId, url, title) {
  const isSpotify = url.includes("spotify.com");
  const isYoutube = url.includes("youtube.com") || url.includes("youtu.be");
  
  if (isSpotify || isYoutube) {
    return;
  }
  
  try {
    const checkUrl = `${getBackendBaseUrl()}/api/youtube-formats?url=${encodeURIComponent(url)}`;
    const res = await fetch(checkUrl);
    if (!res.ok) return;
    const data = await res.json();
    
    if (data && data.qualities && data.qualities.length > 0) {
      if (!tabVideoRegistry.has(tabId)) {
        tabVideoRegistry.set(tabId, []);
      }
      
      if (!tabVideoRegistry.get(tabId).some(v => v.type === "ytdlp")) {
        let siteName = "Media Page";
        try {
          const match = url.match(/https?:\/\/(?:www\.)?([^/]+)/i);
          if (match && match[1]) {
            siteName = match[1].charAt(0).toUpperCase() + match[1].slice(1);
          }
        } catch(e) {}
        
        const ytdlpCard = {
          url: url,
          type: "ytdlp",
          quality: "yt-dlp",
          resolution: "Multi Quality",
          title: title || "Web Video",
          pageTitle: title || "Web Video",
          siteName: siteName,
          qualities: data.qualities
        };
        
        tabVideoRegistry.get(tabId).push(ytdlpCard);
        updateBadgeCount(tabId);
        persistDebounced();
        chrome.runtime.sendMessage({ action: "video_registry_updated", tabId: tabId }).catch(() => {});
        console.log(`[Background Check] Registered supported URL with ${data.qualities.length} pre-fetched qualities: ${url}`);
      }
    }
  } catch (err) {
    console.warn(`[Background Check] Failed to check support and fetch qualities for ${url}:`, err);
  }
}

let offscreenIdleTimer = null;

// Sets up and creates the offscreen document if it doesn't already exist
async function setupOffscreenDocument(path) {
  if (offscreenIdleTimer) {
    clearTimeout(offscreenIdleTimer);
    offscreenIdleTimer = null;
    console.log("[Detector] Cleared offscreen document idle timer.");
  }
  
  try {
    if (chrome.offscreen.hasDocument) {
      const existing = await chrome.offscreen.hasDocument();
      if (existing) {
        console.log("[Detector] Offscreen document already exists.");
        return;
      }
    }
  } catch (e) {
    console.warn("[Detector] Failed to check for existing offscreen document:", e);
  }

  try {
    await chrome.offscreen.createDocument({
      url: path,
      reasons: ['BLOBS'],
      justification: 'For buffer operations and URL creation'
    });
    console.log("[Detector] Created offscreen document.");
  } catch (e) {
    if (!e.message.includes("Only one offscreen document")) {
      throw e;
    }
  }
}

// Closes the offscreen document if there are no active downloads, using an idle timeout
async function closeOffscreenDocument() {
  if (Object.keys(activeDownloads).length === 0) {
    if (offscreenIdleTimer) {
      clearTimeout(offscreenIdleTimer);
    }
    
    console.log("[Detector] Starting 30 seconds idle timeout for offscreen document.");
    offscreenIdleTimer = setTimeout(async () => {
      offscreenIdleTimer = null;
      if (Object.keys(activeDownloads).length === 0) {
        try {
          await chrome.offscreen.closeDocument();
          console.log("[Detector] Closed offscreen document after idle timeout.");
        } catch (e) {
          // Ignore if already closed
        }
      }
    }, 30000);
  }
}

// Delegates sequential segment fetching to the offscreen DOM context
function getFrameUrlForVideo(tabId, url) {
  const registry = tabVideoRegistry.get(tabId) || [];
  const getCleanUrl = (u) => u ? u.split('?')[0].split('#')[0] : '';
  const cleanUrl = getCleanUrl(url);
  const video = registry.find(v => {
    if (getCleanUrl(v.url) === cleanUrl) return true;
    if (v.qualities && v.qualities.some(q => getCleanUrl(q.url) === cleanUrl)) return true;
    return false;
  });
  return video?.frameUrl || null;
}

// Delegates sequential segment fetching to the offscreen DOM context
async function handleHlsDownload(tabId, m3u8Url, qualityTitle, frameId) {
  console.log(`[Downloader] Delegating HLS Download for tab ${tabId} to Offscreen Document.`);
  
  // Store initial download state
  activeDownloads[tabId] = { url: m3u8Url, qualityTitle, title: qualityTitle ? `HLS ${qualityTitle}` : "HLS stream", progress: 0 };
  
  try {
    await setupOffscreenDocument('offscreen.html');
    
    const tab = await chrome.tabs.get(tabId);
    const pageTitle = (tab && tab.title) ? tab.title : "hls_video";
    
    const frameUrl = getFrameUrlForVideo(tabId, m3u8Url) || tab?.url;
    if (frameUrl) {
      await registerDnrRulesForDownload(tabId, frameUrl, m3u8Url);
    }
    
    await chrome.runtime.sendMessage({
      action: "start_offscreen_hls_download",
      tabId: tabId,
      url: m3u8Url,
      qualityTitle: qualityTitle,
      pageTitle: pageTitle,
      frameId: frameId
    });

  } catch (error) {
    console.error(`[Downloader] Setup failed:`, error);
    chrome.runtime.sendMessage({
      action: "download_error",
      tabId: tabId,
      error: error.message
    }).catch(() => {});
    notifyOverlay(tabId, { action: "overlay_download_error", error: error.message });
    delete activeDownloads[tabId];
    closeOffscreenDocument();
  }
}

async function handleCombinedMediaDownload(tabId, videoUrl, audioUrl, pageTitle, frameId) {
  console.log(`[Downloader] Delegating Combined Download for tab ${tabId} to Offscreen Document.`);
  
  activeDownloads[tabId] = { url: videoUrl, videoUrl, audioUrl, title: pageTitle || "", progress: 0 };
  
  try {
    await setupOffscreenDocument('offscreen.html');
    
    const tab = await chrome.tabs.get(tabId);
    const title = pageTitle || ((tab && tab.title) ? tab.title : "combined_video");
    
    const frameUrl = getFrameUrlForVideo(tabId, videoUrl) || tab?.url;
    if (frameUrl) {
      await registerDnrRulesForDownload(tabId, frameUrl, videoUrl);
    }
    
    await chrome.runtime.sendMessage({
      action: "start_combined_media_download",
      tabId: tabId,
      videoUrl: videoUrl,
      audioUrl: audioUrl,
      pageTitle: title,
      frameId: frameId
    });

  } catch (error) {
    console.error(`[Downloader] Combined download setup failed:`, error);
    chrome.runtime.sendMessage({
      action: "download_error",
      tabId: tabId,
      error: error.message
    }).catch(() => {});
    notifyOverlay(tabId, { action: "overlay_download_error", error: error.message });
    delete activeDownloads[tabId];
    closeOffscreenDocument();
  }
}

async function handleDirectDownload(tabId, url, pageTitle, expectedSize, frameId) {
  console.log(`[Downloader] Delegating Direct Download for tab ${tabId} to Offscreen Document.`);
  
  activeDownloads[tabId] = { url: url, title: pageTitle || "", progress: 0 };
  
  try {
    await setupOffscreenDocument('offscreen.html');
    
    const tab = await chrome.tabs.get(tabId);
    const title = pageTitle || ((tab && tab.title) ? tab.title : "video");
    
    const frameUrl = getFrameUrlForVideo(tabId, url) || tab?.url;
    if (frameUrl) {
      await registerDnrRulesForDownload(tabId, frameUrl, url);
    }
    
    await chrome.runtime.sendMessage({
      action: "start_offscreen_direct_download",
      tabId: tabId,
      url: url,
      pageTitle: title,
      expectedSize: expectedSize,
      frameId: frameId
    });

  } catch (error) {
    console.error(`[Downloader] Direct download setup failed:`, error);
    chrome.runtime.sendMessage({
      action: "download_error",
      tabId: tabId,
      error: error.message
    }).catch(() => {});
    notifyOverlay(tabId, { action: "overlay_download_error", error: error.message });
    delete activeDownloads[tabId];
    closeOffscreenDocument();
  }
}

async function handleYoutubeDownload(tabId, videoUrl, audioUrl, pageTitle, resolution, frameId, youtubeUrl = null) {
  console.log(`[Downloader] Delegating YouTube Download for tab ${tabId} to Offscreen Document. Custom URL: ${youtubeUrl}`);
  
  activeDownloads[tabId] = { videoUrl, audioUrl, url: youtubeUrl || videoUrl, title: pageTitle || "", progress: 0 };
  
  try {
    await setupOffscreenDocument('offscreen.html');
    
    const tab = await chrome.tabs.get(tabId);
    const title = pageTitle || ((tab && tab.title) ? tab.title : "youtube_video");
    
    const targetUrl = youtubeUrl || getFrameUrlForVideo(tabId, videoUrl) || tab?.url || null;
    if (targetUrl) {
      await registerDnrRulesForDownload(tabId, targetUrl);
    }
    
    await chrome.runtime.sendMessage({
      action: "start_offscreen_youtube_download",
      tabId: tabId,
      videoUrl: videoUrl,
      audioUrl: audioUrl,
      youtubeUrl: targetUrl,
      pageTitle: title,
      resolution: resolution,
      frameId: frameId
    });

  } catch (error) {
    console.error(`[Downloader] YouTube download setup failed:`, error);
    chrome.runtime.sendMessage({
      action: "download_error",
      tabId: tabId,
      error: error.message
    }).catch(() => {});
    notifyOverlay(tabId, { action: "overlay_download_error", error: error.message });
    delete activeDownloads[tabId];
    closeOffscreenDocument();
  }
}

async function handleSpotifyDownload(tabId, spotifyUrl, pageTitle, quality) {
  console.log(`[Downloader] Delegating Spotify Download for tab ${tabId} to Offscreen Document. URL: ${spotifyUrl}`);
  
  activeDownloads[tabId] = { videoUrl: spotifyUrl, title: pageTitle || "", progress: 0 };
  
  try {
    await setupOffscreenDocument('offscreen.html');
    
    const tab = await chrome.tabs.get(tabId);
    const title = pageTitle || ((tab && tab.title) ? tab.title : "spotify_track");
    
    await registerDnrRulesForDownload(tabId, spotifyUrl);
    
    await chrome.runtime.sendMessage({
      action: "start_offscreen_spotify_download",
      tabId: tabId,
      spotifyUrl: spotifyUrl,
      pageTitle: title,
      quality: quality
    });

  } catch (error) {
    console.error(`[Downloader] Spotify download setup failed:`, error);
    chrome.runtime.sendMessage({
      action: "download_error",
      tabId: tabId,
      error: error.message
    }).catch(() => {});
    notifyOverlay(tabId, { action: "overlay_download_error", error: error.message });
    delete activeDownloads[tabId];
    closeOffscreenDocument();
  }
}

// ---------------------------------------------------------------------------
// On-video download button (overlay.js)
// ---------------------------------------------------------------------------
// overlay.js shows a small button on the video being watched.  When it is
// tapped we work out which detected streams belong to that video and offer
// them as a short list; picking one starts the same download paths the popup
// uses (merge with sound, HLS qualities, yt-dlp backend).

const overlayOptionStore = {};   // tabId -> Map(optionId -> download payload)
const overlayDownloadFrame = {}; // tabId -> frameId of the button that started the download

function notifyOverlay(tabId, payload) {
  if (typeof tabId !== "number") return;
  if (tabId in overlayDownloadFrame) {
    // Started from a button: only that frame's button owns it.
    chrome.tabs.sendMessage(tabId, payload, { frameId: overlayDownloadFrame[tabId] }).catch(() => {});
  } else {
    // Started from the popup: every frame's button checks whether it sits on
    // the video being downloaded and, if so, shows the progress.
    chrome.tabs.sendMessage(tabId, { ...payload, external: true, ...describeActiveDownload(tabId) }).catch(() => {});
  }
  if (payload.action === "overlay_download_complete" || payload.action === "overlay_download_error") {
    delete overlayDownloadFrame[tabId];
  }
}

function formatOverlaySize(bytes) {
  if (!bytes) return "";
  const mb = bytes / (1024 * 1024);
  return mb >= 1024 ? `${(mb / 1024).toFixed(1)} GB` : `${mb.toFixed(1)} MB`;
}

function overlayResolutionLabel(video) {
  const res = video.resolution;
  if (!res || res === "Direct" || res === "Auto" || res === "Detected") return "";
  const m = /^(\d+)x(\d+)$/.exec(res);
  return m ? `${Math.min(+m[1], +m[2])}p` : res;
}

// The on-video menu asks this on every open; cache the answer briefly so the
// menu is not held up by a localhost round-trip (or its timeout) each time.
let backendStatusCache = { up: false, at: 0 };
async function isBackendRunning({ fresh = false } = {}) {
  const age = Date.now() - backendStatusCache.at;
  if (!fresh && age < (backendStatusCache.up ? 15000 : 5000)) return backendStatusCache.up;
  let up = false;
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 700);
    const res = await fetch(`${getBackendBaseUrl()}/api/ping`, { signal: controller.signal });
    clearTimeout(timer);
    up = res.ok;
  } catch (e) {
    up = false;
  }
  backendStatusCache = { up, at: Date.now() };
  return up;
}

async function fetchBackendQualities(url) {
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 20000);
    const res = await fetch(`${getBackendBaseUrl()}/api/youtube-formats?url=${encodeURIComponent(url)}`, { signal: controller.signal });
    clearTimeout(timer);
    if (!res.ok) return null;
    const data = await res.json();
    return data && data.qualities && data.qualities.length ? data.qualities : null;
  } catch (e) {
    return null;
  }
}

// info (from overlay.js): { src, duration, pageUrl, title, pageVideos: { videos, playingIndex } }
// Each option: { id, group, audio: "sound" | "muted", title, badge, meta, size }
async function buildOverlayOptions(tabId, sender, info) {
  const registry = (tabVideoRegistry.get(tabId) || []).filter(isPlayableDetectedVideo);
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  const tabUrl = (tab && tab.url) || info.pageUrl || "";
  const tabTitle = (tab && tab.title) || info.title || "video";
  const frameId = sender.frameId || 0;

  const options = [];
  const store = new Map();
  // Ids are unique per request: the on-video menu caches answers for several
  // videos at once, so an id must never point at another video's stream.
  const reqId = (++overlayRequestSeq).toString(36);
  const add = (group, opt, payload) => {
    const id = `${reqId}-${options.length + 1}`;
    options.push({ id, group, audio: opt.audio || "sound", title: opt.title, badge: opt.badge || null, meta: opt.meta || "", size: opt.size || "" });
    store.set(id, payload);
  };
  const hdBadge = (label) => {
    const h = parseInt(label, 10);
    if (h >= 2160) return "4K";
    if (h >= 1440) return "2K";
    if (h >= 720) return "HD";
    return null;
  };

  const isYoutubePage = /youtube\.com\/(watch|shorts)|youtu\.be\//i.test(tabUrl);
  let backendRunning = null;
  const backendUp = async () => (backendRunning === null ? (backendRunning = await isBackendRunning()) : backendRunning);
  const addBackend = (group, qualities) => {
    qualities.forEach((q) => {
      const isBest = /best/i.test(q.resolution);
      add(group, {
        audio: "sound",
        title: isBest ? "Best quality" : q.resolution,
        badge: isBest ? null : hdBadge(q.resolution),
        meta: "MP4 · merged by yt-dlp"
      }, { kind: "backend", url: tabUrl, resolution: q.resolution, title: tabTitle });
    });
  };

  // 1. YouTube: the downloader goes through the local yt-dlp backend.
  if (isYoutubePage) {
    if (await backendUp()) {
      const card = registry.find((v) => v.type === "youtube");
      const qualities = (card && card.qualities && card.qualities.length && card.qualities[0].label)
        ? card.qualities
        : (await Promise.race([fetchBackendQualities(tabUrl), new Promise((r) => setTimeout(() => r(null), 2500))]))
          || ["Best", "1080p", "720p", "480p", "360p"].map((r) => ({ resolution: r }));
      addBackend("YouTube", qualities);
    }
    return finishOverlayOptions(tabId, options, store, { backendNeeded: !(await backendUp()), match: "exact" });
  }

  // 2. Direct streams that belong to this exact video element.
  //    a) the element plays a plain file URL, or
  //    b) mse-tap.js saw which files were appended to this element's MediaSource
  //       (Instagram/Facebook/Reddit style players with a blob: src).
  //    Only when neither is known do we fall back to matching by duration.
  const direct = registry.filter((v) => v.url && !["hls", "dash", "youtube", "ytdlp", "spotify", "vimeo"].includes(v.type));
  const norm = (u) => stripRangeParams(String(u || "")).split("#")[0];
  const streams = info.streams || null;
  const tracks = (streams && Array.isArray(streams.tracks)) ? streams.tracks : [];
  const trackKind = (t) => {
    const m = String(t.mime || "").toLowerCase();
    if (m.startsWith("audio/")) return "audio";
    if (/mp4a|opus|vorbis|ac-3|ec-3|flac/.test(m)) return "muxed";
    return "video";
  };
  // Instagram/Facebook (Meta CDN) files carry the post's asset id in "efg".
  const assetOf = (u) => { const h = u ? decodeEfgHints(u) : null; return h && h.assetId ? String(h.assetId) : null; };
  const pathOf = (u) => { try { return new URL(u).pathname; } catch (e) { return String(u || ""); } };
  // Segmented streams (HLS/DASH segments) append many distinct files.  Meta's
  // per-quality files are whole files, even when the player switches quality.
  const isSegmented = (t) => !assetOf(t.current) && (t.distinct > 3 || /\.(ts|m4s|aac)$/i.test(pathOf(t.current)));
  const videoTracks = tracks.filter((t) => trackKind(t) !== "audio");
  const audioTracks = tracks.filter((t) => trackKind(t) === "audio");
  const elementUrls = new Set();
  if (info.src && !info.src.startsWith("blob:")) elementUrls.add(norm(info.src));
  tracks.filter((t) => !isSegmented(t)).forEach((t) => (t.urls || []).forEach((u) => elementUrls.add(norm(u))));

  let matched = [];
  let match = "none";
  const exactAudio = audioTracks.find((t) => !isSegmented(t) && t.current);
  // Pair with the audio file this element is actually playing.
  const pairAudio = (list) => exactAudio
    ? list.map((v) => (v.audioUrl || v.hasAudio === false) ? { ...v, audioUrl: norm(exactAudio.current) } : v)
    : list;

  // a) the very file this element plays
  if (elementUrls.size) {
    matched = direct.filter((v) => elementUrls.has(norm(v.url)));
    if (!matched.length) matched = direct.filter((v) => v.audioUrl && elementUrls.has(norm(v.audioUrl)));
  }
  // b) the same post in another quality.  The extension keeps one entry per
  //    post (its best quality) while the player often streams a lower one.
  const elementAssets = new Set([...elementUrls, ...tracks.flatMap((t) => t.urls || [])].map(assetOf).filter(Boolean));
  if (!matched.length && elementAssets.size) {
    matched = direct.filter((v) => {
      const id = v.assetId ? String(v.assetId) : (assetOf(v.url) || assetOf(v.audioUrl));
      return id && elementAssets.has(id);
    });
  }
  if (matched.length) { matched = pairAudio(matched); match = "exact"; }

  // c) the element's files are known but not in the list yet (still being
  //    probed): build the option straight from what the element is playing.
  if (!matched.length && videoTracks.length && videoTracks.every((t) => !isSegmented(t) && t.current)) {
    const vt = videoTracks[0];
    const at = exactAudio;
    const probe = await Promise.race([getTrackInfo(vt.current), new Promise((r) => setTimeout(() => r(null), 600))]);
    const synth = {
      type: "mp4",
      url: norm(vt.current),
      audioUrl: at ? norm(at.current) : null,
      hasAudio: at ? true : trackKind(vt) === "muxed" ? true : (probe ? !!probe.hasAudio : null),
      sizeBytes: probe && probe.totalSize ? probe.totalSize : null,
      resolution: info.width && info.height ? `${info.width}x${info.height}` : "",
      pageTitle: tabTitle,
      frameId
    };
    if (synth.hasAudio !== false || synth.audioUrl) { matched = [synth]; match = "exact"; }
  }

  // d) fall back to the video's length (works for most reels/feeds).
  if (!matched.length && info.pageVideos && info.pageVideos.videos && info.pageVideos.videos.length) {
    const cards = direct.filter((v) => v.durationSec).map((v) => ({ key: v.url, durationSec: v.durationSec }));
    const matches = matchCardsToPageVideos(cards, info.pageVideos);
    matched = direct.filter((v) => (matches.get(v.url) || {}).state === "playing");
    if (matched.length) { matched = pairAudio(matched); match = "duration"; }
  }
  const pageTitleFor = (v) => (v.pageTitle && v.pageTitle !== "Video Stream" ? v.pageTitle : tabTitle);
  const addDirect = (v, group) => {
    if (v.hasAudio === false && !v.audioUrl) return;
    const res = overlayResolutionLabel(v);
    const size = formatOverlaySize(v.sizeBytes);
    const ext = String(v.type || "mp4").toUpperCase();
    const title = res ? `${pageTitleFor(v)}_${res}` : pageTitleFor(v);
    const name = res || "Original";
    if (v.audioUrl) {
      add(group, { audio: "sound", title: name, badge: hdBadge(res), meta: `${ext} · video + audio merged`, size },
        { kind: "combined", videoUrl: v.url, audioUrl: v.audioUrl, title, frameId: v.frameId || frameId });
    } else {
      add(group, {
        audio: "sound",
        title: name,
        badge: hdBadge(res),
        meta: `${ext} · single file`,
        size
      }, { kind: "direct", url: v.url, expectedSize: v.sizeBytes || null, title, frameId: v.frameId || frameId });
    }
  };
  const resRank = (v) => { const m = /^(\d+)x(\d+)$/.exec(v.resolution || ""); return m ? Math.min(+m[1], +m[2]) : 0; };
  [...matched].sort((a, b) => resRank(b) - resRank(a) || (b.sizeBytes || 0) - (a.sizeBytes || 0)).forEach((v) => addDirect(v, "This video"));

  // 3. HLS streams on the page (adaptive players such as Twitter/X, news sites).
  //    When the element's segments are known, keep only the playlists they come from.
  if (!matched.length) {
    let hlsList = registry.filter((v) => v.type === "hls");
    const segUrls = videoTracks.filter(isSegmented).flatMap((t) => t.urls || []);
    if (segUrls.length && hlsList.length > 1) {
      const dir = (u) => { try { const x = new URL(u); return x.origin + x.pathname.replace(/[^/]*$/, ""); } catch (e) { return ""; } };
      const segDirs = new Set(segUrls.map(dir));
      const segHosts = new Set(segUrls.map((u) => { try { return new URL(u).host; } catch (e) { return ""; } }));
      const own = hlsList.filter((v) => segDirs.has(dir(v.url)) || (v.qualities || []).some((q) => q.url && segDirs.has(dir(q.url))));
      const sameHost = hlsList.filter((v) => { try { return segHosts.has(new URL(v.url).host); } catch (e) { return false; } });
      if (own.length) { hlsList = own; match = "exact"; }
      else if (sameHost.length) hlsList = sameHost;
    }
    hlsList.forEach((v) => {
      const group = v.pageTitle && v.pageTitle !== "Video Stream" ? v.pageTitle.slice(0, 40) : "Stream";
      const qualities = [...(v.qualities || [])].sort((a, b) => (parseInt(b.resolution) || 0) - (parseInt(a.resolution) || 0));
      if (!qualities.length) {
        add(group, { audio: "sound", title: "Auto quality", meta: "HLS stream" },
          { kind: "hls", url: v.url, qualityTitle: "Auto", frameId: v.frameId || frameId });
      }
      qualities.forEach((q) => {
        const label = q.quality && q.quality !== "Unknown"
          ? q.quality
          : (q.resolution && /^\d+x\d+$/.test(q.resolution) ? `${Math.min(...q.resolution.split("x").map(Number))}p` : (q.resolution || "Auto"));
        const mbps = q.bandwidth ? `${(q.bandwidth / 1e6).toFixed(1)} Mbps` : "";
        const est = q.bandwidth && info.duration ? `~${formatOverlaySize((q.bandwidth / 8) * info.duration)}` : "";
        add(group, { audio: "sound", title: label, badge: hdBadge(label), meta: ["HLS", mbps].filter(Boolean).join(" · "), size: est },
          { kind: "hls", url: v.url, qualityTitle: q.quality, frameId: v.frameId || frameId });
      });
    });
  }

  // 4. Nothing could be tied to this element: still list what the page has
  //    (the menu marks these "Not sure which video" and keeps refining).
  if (!options.length) {
    [...direct].sort((a, b) => (b.sizeBytes || 0) - (a.sizeBytes || 0)).slice(0, 4).forEach((v) => addDirect(v, "Other videos on this page"));
  }

  // 5. yt-dlp backend for the page (works for many sites, merges sound itself).
  if (/^https?:/i.test(tabUrl) && await backendUp()) {
    const card = registry.find((v) => v.type === "ytdlp");
    const qualities = card && card.qualities && card.qualities.length ? card.qualities.slice(0, 5) : [{ resolution: "Best" }];
    addBackend("yt-dlp backend", qualities);
  }

  return finishOverlayOptions(tabId, options, store, { backendNeeded: false, match: options.length ? match : "none" });
}

let overlayRequestSeq = 0;
function finishOverlayOptions(tabId, options, store, extra) {
  // Keep recent answers' options valid (cached menus), dropping the oldest.
  const all = overlayOptionStore[tabId] instanceof Map ? overlayOptionStore[tabId] : new Map();
  for (const [id, payload] of store) all.set(id, payload);
  while (all.size > 240) all.delete(all.keys().next().value);
  overlayOptionStore[tabId] = all;
  return {
    options,
    busy: !!activeDownloads[tabId],
    progress: activeDownloads[tabId] ? activeDownloads[tabId].progress : null,
    ...extra
  };
}

async function startOverlayDownload(tabId, frameId, optionId) {
  const payload = overlayOptionStore[tabId] && overlayOptionStore[tabId].get(String(optionId));
  if (!payload) return { success: false, error: "This option has expired. Open the menu again." };
  if (activeDownloads[tabId]) return { success: false, error: "A download is already running in this tab." };

  if (payload.kind === "backend" && !(await isBackendRunning({ fresh: true }))) {
    return { success: false, error: "Start the backend first (extension popup → Start Backend)." };
  }

  overlayDownloadFrame[tabId] = frameId;
  try {
    switch (payload.kind) {
    case "combined":
      handleCombinedMediaDownload(tabId, payload.videoUrl, payload.audioUrl, payload.title, payload.frameId);
      break;
    case "direct":
      handleDirectDownload(tabId, payload.url, payload.title, payload.expectedSize, payload.frameId);
      break;
    case "hls":
      handleHlsDownload(tabId, payload.url, payload.qualityTitle, payload.frameId);
      break;
    case "backend":
      handleYoutubeDownload(tabId, null, null, `${payload.title}_${payload.resolution}`, payload.resolution, null, payload.url);
      break;
    default:
      delete overlayDownloadFrame[tabId];
      return { success: false, error: "Unknown option" };
    }
  } finally {
    if (activeDownloads[tabId]) {
      activeDownloads[tabId].source = "button";
      if (payload.title) activeDownloads[tabId].title = payload.title;
    }
  }
  return { success: true };
}
