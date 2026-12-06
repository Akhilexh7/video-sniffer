// offscreen.js
import { parseM3U8 } from './hls-parser.js';
import { HlsDownloader, DirectMediaMerger, DirectMediaDownloader, YoutubeDownloader, SpotifyDownloader } from './downloader.js';

const activeDownloads = {};
let includeQualityInFilename = true;

if (typeof chrome !== "undefined" && chrome.storage && chrome.storage.local) {
  chrome.storage.local.get({ includeQualityInFilename: true }, (data) => {
    includeQualityInFilename = data.includeQualityInFilename !== false;
  });
  if (chrome.storage.onChanged) {
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area === "local" && changes.includeQualityInFilename) {
        includeQualityInFilename = changes.includeQualityInFilename.newValue !== false;
      }
    });
  }
}

// Progress reporting shared by every download type.  Downloads with several
// parts (video + audio, many segments, a backend job) report numbers that can
// briefly go backwards; the bar must only ever move forward.
function createProgressReporter(tabId) {
  let lastPct = 0;
  let lastBytes = 0;
  let lastTotal = null;
  const reporter = (progress) => {
    // Ignore late updates from a download that was cancelled or replaced.
    if (reporter.stopped) return;
    const p = (typeof progress === "object" && progress !== null) ? { ...progress } : { percentage: Number(progress) || 0 };
    let pct = Math.max(0, Math.min(100, Number(p.percentage) || 0));
    // Hold at 99% until the file is actually finished and handed to Chrome.
    if (p.status !== "completed" && pct >= 100) pct = 99;
    lastPct = Math.max(lastPct, Math.round(pct));
    lastBytes = Math.max(lastBytes, Number(p.downloadedBytes) || 0);
    if (p.totalBytes && (!lastTotal || p.totalBytes > lastTotal)) lastTotal = p.totalBytes;
    if (lastTotal && lastBytes > lastTotal) lastTotal = lastBytes;
    p.percentage = lastPct;
    p.downloadedBytes = lastBytes;
    p.totalBytes = lastTotal;
    chrome.runtime.sendMessage({ action: "download_progress_update", tabId, progress: p }).catch(() => {});
  };
  reporter.stopped = false;
  return reporter;
}

console.log("[Offscreen] Offscreen script initialized.");

async function validateDownload(blob, expectedSize) {
  if (blob.size === 0) {
    console.warn(`[Downloader] Downloaded file is empty (0 bytes).`);
  }
  if (expectedSize && Math.abs(blob.size - expectedSize) > expectedSize * 0.05) {
    console.warn(`[Downloader] Size mismatch: expected ~${expectedSize} bytes, got ${blob.size}. Proceeding anyway.`);
  }
  try {
    const head = new Uint8Array(await blob.slice(0, 12).arrayBuffer());
    const isMp4 = String.fromCharCode(...head.slice(4, 8)) === "ftyp";
    const isWebm = head[0] === 0x1A && head[1] === 0x45 && head[2] === 0xDF && head[3] === 0xA3;
    const isTs = head[0] === 0x47;
    if (!isMp4 && !isWebm && !isTs) {
      console.warn("[Downloader] Blob doesn't look like a valid media container — may be an error response.");
    }
  } catch (e) {
    console.warn("[Downloader] Failed to sniff first bytes of blob:", e);
  }
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message.action === "start_offscreen_hls_download") {
    handleHlsDownload(message.tabId, message.url, message.qualityTitle, message.pageTitle, message.frameId);
    sendResponse({ success: true });
  } else if (message.action === "start_combined_media_download") {
    handleCombinedMediaDownload(message.tabId, message.videoUrl, message.audioUrl, message.pageTitle, message.frameId);
    sendResponse({ success: true });
  } else if (message.action === "start_offscreen_direct_download") {
    handleDirectDownload(message.tabId, message.url, message.pageTitle, message.expectedSize, message.frameId);
    sendResponse({ success: true });
  } else if (message.action === "start_offscreen_youtube_download") {
    handleYoutubeDownload(message.tabId, message.videoUrl, message.audioUrl, message.pageTitle, message.resolution, message.frameId, message.youtubeUrl);
    sendResponse({ success: true });
  } else if (message.action === "start_offscreen_spotify_download") {
    handleSpotifyDownload(message.tabId, message.spotifyUrl, message.pageTitle, message.quality);
    sendResponse({ success: true });
  } else if (message.action === "cancel_offscreen_hls_download") {
    const downloader = activeDownloads[message.tabId];
    if (downloader) {
      if (downloader.__reporter) downloader.__reporter.stopped = true;
      downloader.cancel();
      delete activeDownloads[message.tabId];
    }
    sendResponse({ success: true });
  }
  return true;
});

async function handleCombinedMediaDownload(tabId, videoUrl, audioUrl, pageTitle, frameId) {
  console.log(`[Offscreen] Initiating combined media download for tab ${tabId}`);
  const reporter = createProgressReporter(tabId);
  try {
    const merger = new DirectMediaMerger(videoUrl, audioUrl, reporter, tabId, frameId);
    activeDownloads[tabId] = merger;
    merger.__reporter = reporter;
    const result = await merger.start();
    reporter.stopped = true;
    const blob = result.blob || result;
    const extension = result.extension || "mp4";

    await validateDownload(blob);

    const objectUrl = URL.createObjectURL(blob);
    const safeTitle = (pageTitle || "instagram_video")
      .replace(/[^a-z0-9]/gi, '_')
      .toLowerCase()
      .substring(0, 30);

    const a = document.createElement("a");
    a.href = objectUrl;
    a.download = `${safeTitle}.${extension}`;
    document.body.appendChild(a);
    a.click();

    setTimeout(() => {
      document.body.removeChild(a);
      URL.revokeObjectURL(objectUrl);
      delete activeDownloads[tabId];
      chrome.runtime.sendMessage({ action: "offscreen_download_complete", tabId }).catch(() => {});
    }, 1000);
  } catch (error) {
    reporter.stopped = true;
    console.error(`[Offscreen] Combined media download failed:`, error);
    chrome.runtime.sendMessage({
      action: "download_error",
      tabId: tabId,
      error: error.message
    }).catch(() => {});
    delete activeDownloads[tabId];
  }
}

async function handleHlsDownload(tabId, m3u8Url, qualityTitle, pageTitle, frameId) {
  console.log(`[Offscreen] Initiating download for tab ${tabId}: ${m3u8Url}`);
  const reporter = createProgressReporter(tabId);
  try {
    // 1. Fetch and parse manifest
    const qualities = await parseM3U8(m3u8Url, tabId, frameId);
    let downloadUrl = m3u8Url;
    let audioUrl = null;
    
    if (qualities.length > 0) {
      const selected = qualities.find(q => q.quality === qualityTitle) || qualities[0];
      downloadUrl = selected.url;
      audioUrl = selected.audioUrl || null;
      console.log(audioUrl
        ? `[Offscreen] Selected HLS quality includes separate audio playlist: ${audioUrl}`
        : "[Offscreen] Selected HLS quality has no separate audio playlist; assuming audio is muxed in the video playlist.");
    }

    // 2. Start segment downloader
    const downloader = new HlsDownloader(downloadUrl, reporter, audioUrl, tabId, frameId);

    activeDownloads[tabId] = downloader;
    downloader.__reporter = reporter;
    const result = await downloader.start();
    reporter.stopped = true;
    const blob = result.blob || result;
    const extension = result.extension || "mp4";
    
    await validateDownload(blob);

    // 3. Create Object URL (Supported here!)
    const objectUrl = URL.createObjectURL(blob);
    
    const qualitySuffix = (includeQualityInFilename && qualityTitle && qualityTitle !== "Auto") ? `_${qualityTitle}` : "";
    const safeTitle = sanitizeFilename(`${pageTitle}${qualitySuffix}`, "hls_video");

    console.log(`[Offscreen] Merging complete. Triggering native anchor download for: ${safeTitle}.${extension}`);
    
    const a = document.createElement("a");
    a.href = objectUrl;
    a.download = `${safeTitle}.${extension}`;
    document.body.appendChild(a);
    a.click();

    setTimeout(() => {
      document.body.removeChild(a);
      URL.revokeObjectURL(objectUrl);
      
      delete activeDownloads[tabId];
      chrome.runtime.sendMessage({
        action: "offscreen_download_complete",
        tabId: tabId
      }).catch(() => {});
    }, 1000);

  } catch (error) {
    reporter.stopped = true;
    console.error(`[Offscreen] Download failed:`, error);
    chrome.runtime.sendMessage({
      action: "download_error",
      tabId: tabId,
      error: error.message
    }).catch(() => {});
    delete activeDownloads[tabId];
  }
}

async function handleDirectDownload(tabId, url, pageTitle, expectedSize, frameId) {
  console.log(`[Offscreen] Initiating direct download for tab ${tabId}: ${url}, expectedSize: ${expectedSize}`);
  const reporter = createProgressReporter(tabId);
  try {
    const downloader = new DirectMediaDownloader(url, reporter, tabId, frameId, expectedSize);

    activeDownloads[tabId] = downloader;
    downloader.__reporter = reporter;
    const result = await downloader.start();
    reporter.stopped = true;
    const blob = result.blob;
    const extension = result.extension;

    await validateDownload(blob, expectedSize);

    const objectUrl = URL.createObjectURL(blob);
    const safeTitle = sanitizeFilename(pageTitle, "video");

    console.log(`[Offscreen] Download complete. Triggering native anchor download for: ${safeTitle}.${extension}`);
    
    const a = document.createElement("a");
    a.href = objectUrl;
    a.download = `${safeTitle}.${extension}`;
    document.body.appendChild(a);
    a.click();

    setTimeout(() => {
      document.body.removeChild(a);
      URL.revokeObjectURL(objectUrl);
      
      delete activeDownloads[tabId];
      chrome.runtime.sendMessage({
        action: "offscreen_download_complete",
        tabId: tabId
      }).catch(() => {});
    }, 1000);

  } catch (error) {
    reporter.stopped = true;
    console.error(`[Offscreen] Direct media download failed:`, error);
    chrome.runtime.sendMessage({
      action: "download_error",
      tabId: tabId,
      error: error.message
    }).catch(() => {});
    delete activeDownloads[tabId];
  }
}

async function handleYoutubeDownload(tabId, videoUrl, audioUrl, pageTitle, resolution, frameId, youtubeUrl) {
  console.log(`[Offscreen] Initiating YouTube download for tab ${tabId}. Video: ${videoUrl}, Audio: ${audioUrl}, YoutubeUrl: ${youtubeUrl}`);
  const reporter = createProgressReporter(tabId);
  try {
    const downloader = new YoutubeDownloader(videoUrl, audioUrl, reporter, tabId, frameId, youtubeUrl, resolution);

    activeDownloads[tabId] = downloader;
    downloader.__reporter = reporter;
    const result = await downloader.start();
    reporter.stopped = true;
    const blob = result.blob;
    const extension = result.extension;

    await validateDownload(blob);

    const objectUrl = URL.createObjectURL(blob);
    const safeTitle = sanitizeFilename(pageTitle, "youtube_video");

    console.log(`[Offscreen] YouTube download and mux complete. Triggering download for: ${safeTitle}.${extension}`);
    
    const a = document.createElement("a");
    a.href = objectUrl;
    const ytSuffix = includeQualityInFilename ? `_${resolution || "1080p"}` : "";
    a.download = `${safeTitle}${ytSuffix}.${extension}`;
    document.body.appendChild(a);
    a.click();

    setTimeout(() => {
      document.body.removeChild(a);
      URL.revokeObjectURL(objectUrl);
      
      delete activeDownloads[tabId];
      chrome.runtime.sendMessage({
        action: "offscreen_download_complete",
        tabId: tabId
      }).catch(() => {});
    }, 1000);

  } catch (error) {
    reporter.stopped = true;
    console.error(`[Offscreen] YouTube download failed:`, error);
    chrome.runtime.sendMessage({
      action: "download_error",
      tabId: tabId,
      error: error.message
    }).catch(() => {});
    delete activeDownloads[tabId];
  }
}

async function handleSpotifyDownload(tabId, spotifyUrl, pageTitle, quality) {
  console.log(`[Offscreen] Initiating Spotify download for tab ${tabId}. Url: ${spotifyUrl}, Quality: ${quality}`);
  const reporter = createProgressReporter(tabId);
  try {
    const downloader = new SpotifyDownloader(spotifyUrl, reporter, pageTitle, quality);

    activeDownloads[tabId] = downloader;
    downloader.__reporter = reporter;
    const result = await downloader.start();
    reporter.stopped = true;
    const blob = result.blob;
    const extension = result.extension;

    await validateDownload(blob);

    const objectUrl = URL.createObjectURL(blob);
    const safeTitle = sanitizeFilename(pageTitle, "spotify_track");

    console.log(`[Offscreen] Spotify download complete. Triggering download for: ${safeTitle}.${extension}`);
    
    const a = document.createElement("a");
    a.href = objectUrl;
    const spotifySuffix = includeQualityInFilename ? `_${quality}` : "";
    a.download = `${safeTitle}${spotifySuffix}.${extension}`;
    document.body.appendChild(a);
    a.click();

    setTimeout(() => {
      document.body.removeChild(a);
      URL.revokeObjectURL(objectUrl);
      
      delete activeDownloads[tabId];
      chrome.runtime.sendMessage({
        action: "offscreen_download_complete",
        tabId: tabId
      }).catch(() => {});
    }, 1000);

  } catch (error) {
    reporter.stopped = true;
    console.error(`[Offscreen] Spotify download failed:`, error);
    chrome.runtime.sendMessage({
      action: "download_error",
      tabId: tabId,
      error: error.message
    }).catch(() => {});
    delete activeDownloads[tabId];
  }
}

function sanitizeFilename(title, defaultName) {
  if (!title) return defaultName;
  let safe = title.replace(/[\\/*?:"<>|]/g, "").trim();
  if (safe.length > 96) {
    safe = safe.substring(0, 96).trim();
  }
  return safe || defaultName;
}
