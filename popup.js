// popup.js
import { parseM3U8 } from './hls-parser.js';
import { matchCardsToPageVideos, sortByPlayback } from './reel-matcher.js';
import { HlsDownloader } from './downloaders/hlsDownloader.js';

let activeTabId = null;
let activeTabUrl = "";
let currentVideos = [];
let activeTab = "sniff";
let isSearchingYtdlp = false;

const DEFAULT_SETTINGS = {
  overlayEnabled: true,
  overlayButtonSize: 34,
  overlayShowBg: true,
  overlayIconStyle: "tray",
  overlayIconColor: "auto",
  overlayOpacity: 100,
  overlayEdgeOffset: 12,
  overlayPosition: "top-right",
  overlayShowOnHover: false,
  overlayDisabledHosts: [],
  minMediaSizeBytes: 1048576,
  filterAdClips: true,
  showBadgeCount: true,
  downloadConcurrency: "auto",
  includeQualityInFilename: true,
  backendUrl: "http://localhost:3000",
  uiTheme: "system"
};

let currentSettings = { ...DEFAULT_SETTINGS };

function getBackendBaseUrl() {
  return (currentSettings.backendUrl || "http://localhost:3000").replace(/\/+$/, "");
}

// Which detected stream is the reel currently on screen (see reel-matcher.js)
let playbackMatches = new Map();
let playbackSignature = "";
const cardKey = (video) => video.url || `${video.type}:${video.title || video.pageTitle || 'video'}:${video.resolution || ''}`;

// DOM Elements
const stateWaiting = document.getElementById("state-waiting");
const stateDetected = document.getElementById("state-detected");
const stateSettings = document.getElementById("state-settings");
const videoList = document.getElementById("video-list");
const youtubeSection = document.getElementById("youtube-section");
const youtubeList = document.getElementById("youtube-list");
const genericSection = document.getElementById("generic-section");

// Inline Download Banner Elements
const downloadProgressBanner = document.getElementById("download-progress-banner");
const bannerPercentage = document.getElementById("banner-percentage");
const bannerBarFill = document.getElementById("banner-bar-fill");
const bannerDetail = document.getElementById("banner-detail");
const bannerCancelBtn = document.getElementById("banner-cancel-btn");

const qualityDialog = document.getElementById("quality-dialog");
const qualityOptions = document.getElementById("quality-options");
const closeDialogBtn = document.getElementById("close-dialog-btn");

// Backend Control Elements
const backendStatusDot = document.getElementById("backend-status-dot");
const toggleBackendBtn = document.getElementById("toggle-backend-btn");

// Custom Alert Dialog Elements
const alertDialog = document.getElementById("alert-dialog");
const alertMessage = document.getElementById("alert-message");
const alertOkBtn = document.getElementById("alert-ok-btn");

function showCustomAlert(message) {
  if (!alertDialog || !alertMessage || !alertOkBtn) {
    alert(message);
    return;
  }
  alertMessage.innerText = message;
  alertDialog.classList.remove("hidden");
  
  // Clone button to strip old listeners
  const newBtn = alertOkBtn.cloneNode(true);
  alertOkBtn.parentNode.replaceChild(newBtn, alertOkBtn);
  
  newBtn.addEventListener("click", () => {
    alertDialog.classList.add("hidden");
  });
}

// Initialize popup
async function init() {
  console.log("[Detector] Popup opened.");
  
  // Get current active tab
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab) return;
  activeTabId = tab.id;
  activeTabUrl = tab.url || "";

  // 1. Initialize settings and backend controls
  await initSettings();
  if (toggleBackendBtn) {
    toggleBackendBtn.addEventListener("click", handleToggleBackend);
    updateBackendStatusUI();
  }

  // 2. Fetch detected videos for the active tab (unconditional, so they stay visible)
  refreshVideoList();

  // 2. Check if there's an active download running for this tab to show inline progress
  fetchActiveDownload();

  // Setup static event listeners
  bannerCancelBtn.addEventListener("click", cancelDownload);
  closeDialogBtn.addEventListener("click", () => qualityDialog.classList.add("hidden"));
  qualityDialog.addEventListener("click", (e) => {
    if (e.target === qualityDialog) {
      qualityDialog.classList.add("hidden");
    }
  });
  initPreviewPlayer();

  const deepScanBtn = document.getElementById("deep-scan-btn");
  const waitingDeepScanBtn = document.getElementById("waiting-deep-scan-btn");
  if (deepScanBtn) deepScanBtn.addEventListener("click", triggerDeepScan);
  if (waitingDeepScanBtn) waitingDeepScanBtn.addEventListener("click", triggerDeepScan);

  setupTabs();

  // Reels feeds preload the next videos; keep checking which one is on screen.
  refreshPlayingState();
  setInterval(refreshPlayingState, 1500);
}

function refreshPlayingState() {
  if (!activeTabId) return;
  chrome.tabs.sendMessage(activeTabId, { action: "get_page_videos" }, { frameId: 0 }, (pageInfo) => {
    if (chrome.runtime.lastError || !pageInfo) return;
    const cards = currentVideos
      .filter((v) => v.durationSec)
      .map((v) => ({ key: cardKey(v), durationSec: v.durationSec }));
    const matches = matchCardsToPageVideos(cards, pageInfo);
    const signature = Array.from(matches.entries()).map(([k, m]) => `${k}=${m.state}`).sort().join("|");
    playbackMatches = matches;
    if (signature !== playbackSignature) {
      playbackSignature = signature;
      if (currentVideos.length > 0) {
        currentVideos = sortByPlayback(currentVideos, playbackMatches, cardKey);
        renderVideoCards(currentVideos);
        return;
      }
    }
    decoratePlaybackCards();
  });
}

const PLAYBACK_LABELS = {
  playing: { text: "▶ Now playing", color: "var(--primary-ink)" },
  next: { text: "Next reel (preloaded)", color: "var(--text-secondary)" },
  previous: { text: "Previous reel", color: "var(--text-secondary)" },
  other: { text: "On this page", color: "var(--text-secondary)" }
};

// Adds the "Now playing" / "Next reel" label and the real frame of that reel
// to each card that could be matched to a video on the page.
function decoratePlaybackCards() {
  document.querySelectorAll(".video-card").forEach((card) => {
    const video = card.videoData;
    const match = video ? playbackMatches.get(cardKey(video)) : null;
    let badge = card.querySelector(".playback-badge");

    card.classList.toggle("is-playing", !!(match && match.state === "playing"));
    card.style.opacity = match && match.state !== "playing" && playbackMatches.size > 1 && hasPlayingMatch() ? "0.75" : "";

    if (!match) {
      if (badge) badge.remove();
      return;
    }
    const label = PLAYBACK_LABELS[match.state];
    if (!badge) {
      badge = document.createElement("div");
      badge.className = "playback-badge";
            const meta = card.querySelector(".video-meta");
      if (meta) meta.prepend(badge);
    }
    badge.textContent = label.text;
    badge.style.color = label.color;

    if (match.thumbnail) {
      const preview = card.querySelector(".video-preview");
      if (preview) {
        let img = preview.querySelector(".video-preview-image");
        if (!img) {
          img = document.createElement("img");
          img.className = "video-preview-image";
          img.alt = "";
          preview.prepend(img);
        }
        if (img.src !== match.thumbnail) img.src = match.thumbnail;
        img.style.display = "";
      }
    }
  });
}

function hasPlayingMatch() {
  for (const m of playbackMatches.values()) if (m.state === "playing") return true;
  return false;
}

function setupTabs() {
  const tabSniff = document.getElementById("tab-sniff");
  const tabYtdlp = document.getElementById("tab-ytdlp");
  const tabSettings = document.getElementById("tab-settings");
  
  if (!tabSniff || !tabYtdlp) return;
  
  tabSniff.addEventListener("click", () => {
    switchTab("sniff");
  });
  
  tabYtdlp.addEventListener("click", () => {
    switchTab("ytdlp");
  });

  if (tabSettings) {
    tabSettings.addEventListener("click", () => {
      switchTab("settings");
    });
  }
  
  setTimeout(updateTabIndicator, 100);
  window.addEventListener("resize", updateTabIndicator);
}

function switchTab(tabName) {
  activeTab = tabName;
  
  const tabSniff = document.getElementById("tab-sniff");
  const tabYtdlp = document.getElementById("tab-ytdlp");
  const tabSettings = document.getElementById("tab-settings");
  
  if (tabSniff) tabSniff.classList.toggle("active", tabName === "sniff");
  if (tabYtdlp) tabYtdlp.classList.toggle("active", tabName === "ytdlp");
  if (tabSettings) tabSettings.classList.toggle("active", tabName === "settings");
  
  updateTabIndicator();
  if (tabName === "settings") {
    showState("settings");
    return;
  }
  updateViewSections();
  renderVideoCards(currentVideos);
}

function updateTabIndicator() {
  const indicator = document.querySelector('.tab-indicator-line');
  if (!indicator) return;
  
  const index = activeTab === "ytdlp" ? 1 : (activeTab === "settings" ? 2 : 0);
  indicator.style.transform = `translateX(${index * 100}%)`;
}

function updateViewSections() {
  const youtubeSection = document.getElementById("youtube-section");
  const genericSection = document.getElementById("generic-section");
  const detectedCountEl = document.getElementById("detected-count");
  
  const backendCount = currentVideos.filter(v => (v.hasAudio !== false || v.audioUrl) && (v.type === "youtube" || v.type === "spotify" || v.type === "ytdlp")).length;
  const genericCount = currentVideos.filter(v => (v.hasAudio !== false || v.audioUrl) && !(v.type === "youtube" || v.type === "spotify" || v.type === "ytdlp")).length;
  
  if (activeTab === "sniff") {
    if (youtubeSection) youtubeSection.style.display = "none";
    if (genericSection) genericSection.style.display = "block";
    if (detectedCountEl) detectedCountEl.innerText = genericCount;
  } else {
    if (youtubeSection) youtubeSection.style.display = "block";
    if (genericSection) genericSection.style.display = "none";
    if (detectedCountEl) detectedCountEl.innerText = backendCount;
  }
}

// ------------------------------------------------------------------ Deep Scan
// Goal: find what the automatic detector missed, then say plainly what changed.
// The page scan only *reports* candidates; the background then probes each one
// (size, tracks, sound), so we wait for the list to settle before judging.
let deepScanRunning = false;
let scanResultTimer = null;
const deepScanKey = (v) => `${v.type || ""}|${v.url || ""}|${v.audioUrl || ""}`;

function getListedVideos() {
  return new Promise((resolve) => {
    chrome.runtime.sendMessage({ action: "get_detected_videos", tabId: activeTabId }, (res) => {
      void chrome.runtime.lastError;
      resolve(((res && res.videos) || []).filter((v) => v.hasAudio !== false || v.audioUrl));
    });
  });
}

function sendDeepScanToPage() {
  return new Promise((resolve) => {
    chrome.tabs.sendMessage(activeTabId, { action: "run_deep_scan" }, (res) => {
      if (!chrome.runtime.lastError) return resolve(res || {});
      // The page was open before the extension (re)loaded: inject and retry once.
      chrome.scripting.executeScript({ target: { tabId: activeTabId }, files: ["content.js"] }, () => {
        if (chrome.runtime.lastError) {
          return resolve({ error: "This page can't be scanned (browser and store pages are off limits)." });
        }
        chrome.tabs.sendMessage(activeTabId, { action: "run_deep_scan" }, (retry) => {
          if (chrome.runtime.lastError) return resolve({ error: "Couldn't reach the page. Refresh it and scan again." });
          resolve(retry || {});
        });
      });
    });
  });
}

function setDeepScanState(label) {
  document.querySelectorAll(".deep-scan-btn").forEach((btn) => {
    btn.disabled = !!label;
    btn.classList.toggle("is-scanning", !!label);
    btn.setAttribute("aria-busy", label ? "true" : "false");
    const text = btn.querySelector(".deep-scan-label");
    if (text) text.textContent = label || "Deep Scan";
  });
}

function showScanResult(text, kind = "neutral") {
  clearTimeout(scanResultTimer);
  document.querySelectorAll(".scan-result").forEach((el) => {
    el.textContent = text;
    el.className = `scan-result is-${kind}`;
    void el.offsetWidth;
    el.classList.add("show");
  });
  scanResultTimer = setTimeout(() => {
    document.querySelectorAll(".scan-result").forEach((el) => el.classList.remove("show"));
  }, 6500);
}

function highlightNewCards(keys, tries = 0) {
  const cards = [...document.querySelectorAll(".video-card")].filter((c) => c.videoData && keys.has(deepScanKey(c.videoData)));
  if (!cards.length && tries < 8) return setTimeout(() => highlightNewCards(keys, tries + 1), 150);
  cards.forEach((card, i) => {
    card.classList.remove("is-new");
    void card.offsetWidth;
    card.style.setProperty("--new-delay", `${i * 70}ms`);
    card.classList.add("is-new");
    setTimeout(() => card.classList.remove("is-new"), 2600 + i * 70);
  });
  if (cards[0]) cards[0].scrollIntoView({ block: "nearest", behavior: "smooth" });
}

async function triggerDeepScan() {
  if (deepScanRunning || !activeTabId) return;
  deepScanRunning = true;
  setDeepScanState("Scanning page…");
  try {
    const before = await getListedVideos();
    const beforeKeys = new Set(before.map(deepScanKey));
    const started = Date.now();

    const res = await sendDeepScanToPage();
    if (res.error) {
      showScanResult(res.error, "error");
      return;
    }

    // Let the background finish probing what the page reported: stop once the
    // list has stayed the same for a moment (or after 6 s at most).
    setDeepScanState("Checking streams…");
    let list = before;
    let lastSig = before.map(deepScanKey).join("\n");
    let stableSince = Date.now();
    while (Date.now() - started < 6000) {
      await new Promise((r) => setTimeout(r, 450));
      list = await getListedVideos();
      const sig = list.map(deepScanKey).join("\n");
      if (sig !== lastSig) { lastSig = sig; stableSince = Date.now(); }
      else if (Date.now() - stableSince >= 1200 && Date.now() - started >= 1500) break;
    }

    const fresh = list.filter((v) => !beforeKeys.has(deepScanKey(v)));
    const added = Math.max(0, list.length - before.length);
    refreshVideoList();

    if (added > 0) {
      showScanResult(`Found ${added} new ${added === 1 ? "video" : "videos"}`, "ok");
    } else if (fresh.length) {
      showScanResult(`Updated ${fresh.length} ${fresh.length === 1 ? "video" : "videos"} with a better version`, "ok");
    } else if (list.length) {
      showScanResult("Nothing new. Everything on this page is already listed.", "neutral");
    } else if (res.elements) {
      showScanResult("A player is on the page but hasn't loaded its video yet. Play it for a moment, then scan again.", "neutral");
    } else {
      showScanResult("No video found on this page. Start playing it, then scan again.", "neutral");
    }
    if (fresh.length) highlightNewCards(new Set(fresh.map(deepScanKey)));
  } finally {
    deepScanRunning = false;
    setDeepScanState(null);
  }
}

function refreshVideoList() {
  chrome.tabs.query({ active: true, currentWindow: true }, ([tab]) => {
    if (tab) {
      activeTabUrl = tab.url || "";
    }
    chrome.runtime.sendMessage({ action: "get_detected_videos", tabId: activeTabId }, async (response) => {
      let videos = (response?.videos || []).filter(v => v.hasAudio !== false || v.audioUrl);
      
      const isSpotify = activeTabUrl && activeTabUrl.includes("spotify.com");
      const isYoutube = activeTabUrl && (activeTabUrl.includes("youtube.com") || activeTabUrl.includes("youtu.be"));
      
      if (isSpotify && !videos.some(v => v.type === "spotify")) {
        const isTrack = activeTabUrl.includes("/track/");
        const isPlaylist = activeTabUrl.includes("/playlist/");
        const isAlbum = activeTabUrl.includes("/album/");
        const isArtist = activeTabUrl.includes("/artist/");
        
        let spotifyType = "Track";
        if (isPlaylist) spotifyType = "Playlist";
        else if (isAlbum) spotifyType = "Album";
        else if (isArtist) spotifyType = "Artist";
        
        const spotifyCard = {
          url: activeTabUrl,
          type: "spotify",
          quality: "Spotify",
          resolution: spotifyType,
          title: tab?.title || "Spotify Music",
          pageTitle: tab?.title || "Spotify Music"
        };
        videos = [spotifyCard, ...videos];
        chrome.runtime.sendMessage({ action: "register_ytdlp_card", tabId: activeTabId, card: spotifyCard });
      } else if (isYoutube && !videos.some(v => v.type === "youtube")) {
        const youtubeCard = {
          url: activeTabUrl,
          type: "youtube",
          quality: "YouTube",
          resolution: "Multi Quality",
          title: tab?.title || "YouTube Video",
          pageTitle: tab?.title || "YouTube Video"
        };
        videos = [youtubeCard, ...videos];
        chrome.runtime.sendMessage({ action: "register_ytdlp_card", tabId: activeTabId, card: youtubeCard });
      } else if (activeTabUrl && !isSpotify && !isYoutube && !videos.some(v => v.type === "ytdlp")) {
        isSearchingYtdlp = true;
        renderVideoCards(currentVideos);
        fetch(`${getBackendBaseUrl()}/api/check-support?url=${encodeURIComponent(activeTabUrl)}`)
          .then(res => res.json())
          .then(data => {
            isSearchingYtdlp = false;
            if (data && data.supported) {
              let siteName = "Media Page";
              try {
                const match = activeTabUrl.match(/https?:\/\/(?:www\.)?([^/]+)/i);
                if (match && match[1]) {
                  siteName = match[1].charAt(0).toUpperCase() + match[1].slice(1);
                }
              } catch(e) {}
              
              const ytdlpCard = {
                url: activeTabUrl,
                type: "ytdlp",
                quality: "yt-dlp",
                resolution: "Multi Quality",
                title: tab?.title || "Web Video",
                pageTitle: tab?.title || "Web Video",
                siteName: siteName
              };
              
              chrome.runtime.sendMessage({ action: "register_ytdlp_card", tabId: activeTabId, card: ytdlpCard });
              
              if (!currentVideos.some(v => v.type === "ytdlp")) {
                currentVideos = [ytdlpCard, ...currentVideos];
                renderVideoCards(currentVideos);
              }
            } else {
              renderVideoCards(currentVideos);
            }
          })
          .catch(err => {
            isSearchingYtdlp = false;
            console.warn("[Popup] Failed to check yt-dlp support from backend:", err);
            renderVideoCards(currentVideos);
          });
      }

      if (videos.length > 0) {
        const sortedVideos = sortByPlayback(sortVideosBySize(videos), playbackMatches, cardKey);
        currentVideos = sortedVideos;
        renderVideoCards(sortedVideos);
      } else {
        if (isSearchingYtdlp && activeTab === "ytdlp") {
          currentVideos = [];
          renderVideoCards([]);
        } else {
          showState("waiting");
        }
      }
    });
  });
}

function showState(state) {
  stateWaiting.classList.add("hidden");
  stateDetected.classList.add("hidden");
  if (stateSettings) stateSettings.classList.add("hidden");

  const appMain = document.querySelector(".app-main");

  if (activeTab === "settings" || state === "settings") {
    if (stateSettings) stateSettings.classList.remove("hidden");
    if (appMain) appMain.style.overflowY = "auto";
    return;
  }

  if (state === "waiting") {
    if (isSearchingYtdlp && activeTab === "ytdlp") {
      stateDetected.classList.remove("hidden");
      if (appMain) appMain.style.overflowY = "auto";
    } else {
      stateWaiting.classList.remove("hidden");
      if (appMain) appMain.style.overflowY = "hidden";
    }
  } else if (state === "detected") {
    stateDetected.classList.remove("hidden");
    if (appMain) appMain.style.overflowY = "auto";
  }
}

function isSelectQualityCard(video) {
  return video.type === "hls" || video.type === "youtube" || video.type === "spotify" || video.type === "ytdlp";
}



function sortVideosBySize(videos) {
  return [...videos].sort((a, b) => {
    const isQualA = isSelectQualityCard(a);
    const isQualB = isSelectQualityCard(b);

    if (isQualA && !isQualB) return -1;
    if (!isQualA && isQualB) return 1;

    const sizeA = getSortableSizeBytes(a);
    const sizeB = getSortableSizeBytes(b);

    if (sizeA !== sizeB) return sizeB - sizeA;
    return 0;
  });
}

function getSortableSizeBytes(video) {
  if (video.sizeBytes) return Number(video.sizeBytes) || 0;

  if (video.type === "hls") {
    const bandwidth = getBestHlsBandwidth(video);
    if (bandwidth) {
      return (bandwidth / 8) * 3600;
    }
  }

  return 0;
}

// Renders HLS streams at the top and direct media links below
const expandedLists = {}; // list id -> whether its "Show all" is open

function renderVideoCards(videos) {
  console.log("[Popup] renderVideoCards called. Videos:", videos);
  videos = (videos || []).filter(v => v.hasAudio !== false || v.audioUrl);
  
  if (!videos || videos.length === 0) {
    videoList.innerHTML = "";
    youtubeList.innerHTML = "";
    if (isSearchingYtdlp && activeTab === "ytdlp") {
      showState("detected");
      youtubeList.innerHTML = `
        <div class="state-desc" style="padding: 24px 0; text-align: center; font-size: 12px; color: var(--accent-secondary); display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 12px; max-width: 100%;">
          <svg class="spinning-icon" viewBox="0 0 24 24" width="24" height="24" fill="none" stroke="currentColor" stroke-width="2.5" style="animation: rotate 1.5s linear infinite; color: var(--accent-secondary);">
            <circle cx="12" cy="12" r="10" stroke="rgba(255,255,255,0.15)"></circle>
            <path d="M12 2a10 10 0 0 1 10 10" stroke="currentColor"></path>
          </svg>
          <div style="font-weight: 500; letter-spacing: 0.2px;">searching...</div>
        </div>`;
    } else {
      showState("waiting");
    }
    return;
  }

  showState("detected");

  const detectedCountEl = document.getElementById("detected-count");
  if (detectedCountEl) {
    detectedCountEl.innerText = videos.length;
  }

  const getVideoKey = (video) => {
    return video.url || `${video.type}:${video.title || video.pageTitle || 'video'}:${video.resolution || ''}`;
  };

  const updateCardMeta = (card, video) => {
    const sizeHighlight = card.querySelector(".size-highlight");
    if (sizeHighlight) {
      sizeHighlight.textContent = getCardSizeText(video);
    }
  };

  const createCard = (video) => {
    const card = document.createElement("div");
    card.className = "video-card";
    card.videoData = video;
    const previewMarkup = createPreviewMarkup(video);
    
    if (video.type === "hls" || video.type === "youtube" || video.type === "spotify" || video.type === "ytdlp") {
      let displayTitle = "";
      let badgeClass = "";
      let badgeText = "";
      if (video.type === "youtube") {
        displayTitle = video.pageTitle || video.title || "YouTube Video";
        badgeClass = "youtube";
        badgeText = "YouTube";
      } else if (video.type === "spotify") {
        displayTitle = video.pageTitle || video.title || "Spotify Music";
        badgeClass = "spotify";
        badgeText = "Spotify";
      } else if (video.type === "ytdlp") {
        displayTitle = video.pageTitle || video.title || "Web Video";
        badgeClass = "ytdlp";
        badgeText = video.siteName || "yt-dlp";
      } else {
        displayTitle = video.pageTitle || "HLS Video Stream";
        badgeClass = "hls";
        badgeText = "HLS";
      }
      const errorIndicator = video.parseError 
        ? `<div style="font-size: 10px; color: var(--danger-ink); margin-top: 2px; font-weight: 500;">⚠️ Parse failed: ${video.parseError}</div>`
        : "";
      
      let badgeHtml = '';
      if (video.type === "youtube" || video.type === "spotify" || video.type === "ytdlp") {
        badgeHtml = `<span class="video-type-badge ${badgeClass}">${badgeText}</span> <span class="video-type-badge ytdlp" style="margin-left: 4px;">yt-dlp</span>`;
      } else {
        badgeHtml = `<span class="video-type-badge sniff">Sniff</span> <span class="video-type-badge hls" style="margin-left: 4px;">HLS</span>`;
      }
      const previewBtnHtml = video.type !== "spotify"
        ? `<button type="button" class="btn btn-secondary preview-video-btn" title="Short preview">
            <svg viewBox="0 0 24 24" width="12" height="12" fill="currentColor" aria-hidden="true"><polygon points="6 4 20 12 6 20 6 4"></polygon></svg>
            <span>Preview</span>
          </button>`
        : "";

      card.innerHTML = `
        <div class="video-info">
          ${previewMarkup}
          <div class="video-meta">
            <div class="video-title" style="font-size: 14px; font-weight: 600; color: var(--accent-primary);">${displayTitle}</div>
            <div class="video-domain" style="font-size: 11px; color: var(--text-secondary); margin-top: 2px;">
              ${badgeHtml} <span style="vertical-align: middle; margin-left: 4px;">Multi-Quality Stream</span>
            </div>
            ${errorIndicator}
          </div>
        </div>
        <div class="card-actions" style="display: flex; gap: 8px; width: 100%;">
          <button class="btn btn-primary download-action-btn" style="flex: 1;">
            Select Quality
          </button>
          ${previewBtnHtml}
        </div>
      `;

      card.querySelector(".download-action-btn").addEventListener("click", (e) => {
        e.stopPropagation();
        handleMultiQualityCardClick(card.videoData);
      });
      const previewBtn = card.querySelector(".preview-video-btn");
      if (previewBtn) {
        previewBtn.addEventListener("click", (e) => {
          e.stopPropagation();
          openVideoPreview(card.videoData);
        });
      }
      const thumbEl = card.querySelector(".video-preview");
      if (thumbEl && video.type !== "spotify") {
        thumbEl.addEventListener("click", (e) => {
          e.stopPropagation();
          openVideoPreview(card.videoData);
        });
      }
      card.addEventListener("click", (e) => {
        if (!e.target.closest("button") && !e.target.closest(".video-preview")) {
          handleMultiQualityCardClick(card.videoData);
        }
      });
    } else {
      const sizeText = getCardSizeText(video);
      const ext = video.type.toLowerCase();
      const rawRes = video.resolution !== "Detected" ? video.resolution : "Direct";
      const res = getFormattedResolution(rawRes) || rawRes;
      
      let displayTitle = video.pageTitle || getFilenameFromUrl(video.url);
      if (displayTitle === "Video Stream" && video.url) {
        displayTitle = getFilenameFromUrl(video.url);
      }
      
      let isYoutube = video.url && (
        video.url.includes("googlevideo.com") || 
        video.url.includes("youtube.com") || 
        video.url.includes("youtu.be") || 
        video.url.includes("youtube-nocookie.com")
      );
      if (res && res !== "Direct" && res !== "Auto") {
        displayTitle = `${displayTitle} (${res})`;
      }
      
      const downloadText = isYoutube ? `Download (${ext.toUpperCase()})` : `Download ${ext.toUpperCase()}`;
      const qualityLabel = (res && res !== "Direct" && res !== "Auto") ? ` &middot; ${res}` : "";
      
      const isSizeKnown = !sizeText.includes("Unknown");
      const sizeMarkup = isSizeKnown
        ? `<span class="size-highlight" style="color: var(--accent-secondary); font-weight: 600;">${sizeText}</span>`
        : `<span>${sizeText}</span>`;

      if (video.audioUrl) {
        card.innerHTML = `
          <div class="video-info">
            ${previewMarkup}
            <div class="video-meta">
              <div class="video-title" style="font-size: 14px; font-weight: 600; color: var(--text-primary);">${displayTitle}</div>
              <div class="video-domain" style="font-size: 11px; color: var(--text-secondary); margin-top: 2px;">
                <span class="video-type-badge sniff">Sniff</span>
                <span class="video-type-badge ${ext}" style="margin-left: 4px;">${ext.toUpperCase()}</span>
                <span style="vertical-align: middle; margin-left: 4px;">${isYoutube ? "YouTube Stream | " : ""}${sizeMarkup}${qualityLabel}</span>
              </div>
            </div>
          </div>
          <div class="card-actions" style="display: flex; gap: 8px; width: 100%;">
            <button class="btn btn-primary download-combined-btn" style="flex: 1; font-size: 11px; padding: 6px 12px; border-radius: 6px; font-weight: 600;">
              ${downloadText}
            </button>
            <button type="button" class="btn btn-secondary preview-video-btn" title="Short preview">
              <svg viewBox="0 0 24 24" width="12" height="12" fill="currentColor" aria-hidden="true"><polygon points="6 4 20 12 6 20 6 4"></polygon></svg>
              <span>Preview</span>
            </button>
            <button class="btn btn-secondary download-ytdlp-btn" style="width: 32px; height: 28px; display: flex; align-items: center; justify-content: center; padding: 0; border-radius: 6px; border: 1px solid rgba(255, 255, 255, 0.15); background: rgba(255, 255, 255, 0.05); color: var(--text-secondary); cursor: pointer;" title="Download with yt-dlp (Backend)">
              <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"></path>
                <polyline points="7 10 12 15 17 10"></polyline>
                <line x1="12" y1="15" x2="12" y2="3"></line>
              </svg>
            </button>
          </div>
        `;

        card.querySelector(".download-combined-btn").addEventListener("click", (e) => {
          e.stopPropagation();
          startCombinedMediaDownload(card.videoData);
        });
        card.querySelector(".preview-video-btn").addEventListener("click", (e) => {
          e.stopPropagation();
          openVideoPreview(card.videoData);
        });
        const thumbCombined = card.querySelector(".video-preview");
        if (thumbCombined) {
          thumbCombined.addEventListener("click", (e) => {
            e.stopPropagation();
            openVideoPreview(card.videoData);
          });
        }
        card.querySelector(".download-ytdlp-btn").addEventListener("click", (e) => {
          e.stopPropagation();
          startYoutubeDownload(null, null, card.videoData.pageTitle || card.videoData.title || "video", "Best", card.videoData.frameId || null, card.videoData.url);
        });
      } else {
        card.innerHTML = `
          <div class="video-info">
            ${previewMarkup}
            <div class="video-meta">
              <div class="video-title" style="font-size: 14px; font-weight: 600; color: var(--text-primary);">${displayTitle}</div>
              <div class="video-domain" style="font-size: 11px; color: var(--text-secondary); margin-top: 2px;">
                <span class="video-type-badge sniff">Sniff</span>
                <span class="video-type-badge ${ext}" style="margin-left: 4px;">${ext.toUpperCase()}</span>
                <span style="vertical-align: middle; margin-left: 4px;">${isYoutube ? "YouTube Stream | " : ""}${sizeMarkup}${qualityLabel}</span>
              </div>
            </div>
          </div>
          <div class="card-actions" style="display: flex; gap: 8px; width: 100%;">
            <button class="btn btn-primary download-action-btn" style="flex: 1; font-size: 11px; padding: 6px 12px; border-radius: 6px; font-weight: 600;">
              ${downloadText}
            </button>
            <button type="button" class="btn btn-secondary preview-video-btn" title="Short preview">
              <svg viewBox="0 0 24 24" width="12" height="12" fill="currentColor" aria-hidden="true"><polygon points="6 4 20 12 6 20 6 4"></polygon></svg>
              <span>Preview</span>
            </button>
            <button class="btn btn-secondary download-ytdlp-btn" style="width: 32px; height: 28px; display: flex; align-items: center; justify-content: center; padding: 0; border-radius: 6px; border: 1px solid rgba(255, 255, 255, 0.15); background: rgba(255, 255, 255, 0.05); color: var(--text-secondary); cursor: pointer;" title="Download with yt-dlp (Backend)">
              <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"></path>
                <polyline points="7 10 12 15 17 10"></polyline>
                <line x1="12" y1="15" x2="12" y2="3"></line>
              </svg>
            </button>
          </div>
        `;

        card.querySelector(".download-action-btn").addEventListener("click", (e) => {
          e.stopPropagation();
          startDirectDownload(card.videoData);
        });
        card.querySelector(".preview-video-btn").addEventListener("click", (e) => {
          e.stopPropagation();
          openVideoPreview(card.videoData);
        });
        const thumbDirect = card.querySelector(".video-preview");
        if (thumbDirect) {
          thumbDirect.addEventListener("click", (e) => {
            e.stopPropagation();
            openVideoPreview(card.videoData);
          });
        }
        card.querySelector(".download-ytdlp-btn").addEventListener("click", (e) => {
          e.stopPropagation();
          startYoutubeDownload(null, null, card.videoData.pageTitle || card.videoData.title || "video", "Best", card.videoData.frameId || null, card.videoData.url);
        });
      }
    }

    requestVideoPreview(card, video);
    return card;
  };

  const populateList = (container, videosList) => {
    // Cards are kept between refreshes (keyed by address) and only moved, so
    // previews don't restart and an opened "Show all" stays open while the page
    // keeps finding videos.
    const PRIMARY = 3;
    const known = new Map();
    container.querySelectorAll(".video-card[data-key]").forEach((c) => known.set(c.dataset.key, c));
    const wanted = new Set(videosList.map(getVideoKey));
    known.forEach((c, k) => { if (!wanted.has(k)) { c.remove(); known.delete(k); } });
    Array.from(container.children).forEach((child) => {
      if (!child.classList.contains("video-card") && !child.classList.contains("collapsed-videos-container")) child.remove();
    });

    const cardFor = (video) => {
      const key = getVideoKey(video);
      let card = known.get(key);
      if (!card) {
        card = createCard(video);
        card.dataset.key = key;
        known.set(key, card);
      } else {
        card.videoData = video;
        updateCardMeta(card, video);
      }
      return card;
    };
    const placeAll = (parent, cards, before) => {
      cards.forEach((card, i) => {
        const at = parent.children[i] || before || null;
        if (at !== card) parent.insertBefore(card, at && at.parentNode === parent ? at : null);
      });
    };

    const primaryVideos = videosList.slice(0, PRIMARY);
    const secondaryVideos = videosList.slice(PRIMARY);
    let toggleContainer = container.querySelector(":scope > .collapsed-videos-container");
    placeAll(container, primaryVideos.map(cardFor), toggleContainer);

    if (!secondaryVideos.length) {
      if (toggleContainer) toggleContainer.remove();
      return;
    }

    const expandedKey = container.id || "list";
    const isOpen = () => !!expandedLists[expandedKey];
    if (!toggleContainer) {
      toggleContainer = document.createElement("div");
      toggleContainer.className = "collapsed-videos-container";
      toggleContainer.style.marginTop = "12px";
      toggleContainer.style.marginBottom = "8px";
      const toggleButton = document.createElement("button");
      toggleButton.className = "btn btn-secondary";
      toggleButton.style.cssText = "display:flex;justify-content:center;align-items:center;gap:6px";
      toggleButton.innerHTML = `
          <span></span>
          <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" style="transition: transform 0.2s;">
            <polyline points="6 9 12 15 18 9"></polyline>
          </svg>`;
      const content = document.createElement("div");
      content.className = "collapsed-content";
      content.style.cssText = "margin-top:10px;flex-direction:column;gap:10px";
      toggleButton.addEventListener("click", () => {
        expandedLists[expandedKey] = !isOpen();
        applyToggle();
      });
      toggleContainer.append(toggleButton, content);
    }
    const collapsedContent = toggleContainer.querySelector(".collapsed-content");
    const applyToggle = () => {
      const open = isOpen();
      const btn = toggleContainer.querySelector("button");
      const count = collapsedContent.querySelectorAll(":scope > .video-card").length;
      btn.querySelector("span").textContent = open ? "Hide extra videos" : `Show all (${count} more)`;
      const svg = btn.querySelector("svg");
      if (svg) svg.style.transform = open ? "rotate(180deg)" : "rotate(0deg)";
      collapsedContent.classList.toggle("hidden", !open);
      collapsedContent.style.display = open ? "flex" : "none";
    };
    placeAll(collapsedContent, secondaryVideos.map(cardFor), null);
    if (toggleContainer.parentNode !== container || toggleContainer !== container.lastElementChild) container.appendChild(toggleContainer);
    applyToggle();
  };

  const isBackendVideo = (v) => {
    return v.type === "youtube" || v.type === "spotify" || v.type === "ytdlp";
  };

  const backendVideos = videos.filter(isBackendVideo);
  const genericVideos = videos.filter(v => !isBackendVideo(v));

  if (backendVideos.length > 0) {
    if (youtubeList.querySelector(".state-desc")) {
      youtubeList.innerHTML = "";
    }
    populateList(youtubeList, backendVideos);
  } else {
    if (isSearchingYtdlp) {
      youtubeList.innerHTML = `
        <div class="state-desc" style="padding: 24px 0; text-align: center; font-size: 12px; color: var(--accent-secondary); display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 12px; max-width: 100%;">
          <svg class="spinning-icon" viewBox="0 0 24 24" width="24" height="24" fill="none" stroke="currentColor" stroke-width="2.5" style="animation: rotate 1.5s linear infinite; color: var(--accent-secondary);">
            <circle cx="12" cy="12" r="10" stroke="rgba(255,255,255,0.15)"></circle>
            <path d="M12 2a10 10 0 0 1 10 10" stroke="currentColor"></path>
          </svg>
          <div style="font-weight: 500; letter-spacing: 0.2px;">searching...</div>
        </div>`;
    } else {
      youtubeList.innerHTML = `<div class="state-desc" style="padding: 10px 0; text-align: left; font-size: 11px; color: var(--text-tertiary);">No backend downloads detected on this page.</div>`;
    }
  }

  if (genericVideos.length > 0) {
    if (videoList.querySelector(".state-desc")) {
      videoList.innerHTML = "";
    }
    populateList(videoList, genericVideos);
  } else {
    videoList.innerHTML = `<div class="state-desc" style="padding: 10px 0; text-align: left; font-size: 11px; color: var(--text-tertiary);">No browser detections on this page.</div>`;
  }

  updateViewSections();
  decoratePlaybackCards();
}

function createPreviewMarkup(video) {
  const thumbnail = getVideoThumbnail(video);
  const imageMarkup = thumbnail
    ? `<img class="video-preview-image" src="${escapeAttribute(thumbnail)}" onerror="this.style.display='none'; this.onerror=null;" alt="">`
    : "";

  let fallbackIcon = `
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
      <polygon points="23 7 16 12 23 17 23 7"></polygon>
      <rect x="1" y="5" width="15" height="14" rx="2" ry="2"></rect>
    </svg>
  `;
  if (video.type === "spotify") {
    fallbackIcon = `
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
        <path d="M9 18V5l12-2v13"></path>
        <circle cx="6" cy="18" r="3"></circle>
        <circle cx="18" cy="16" r="3"></circle>
      </svg>
    `;
  }

  return `
    <div class="video-preview" title="${video.type !== "spotify" ? "Click for short preview" : ""}">
      ${imageMarkup}
      <div class="video-preview-fallback">
        ${fallbackIcon}
      </div>
    </div>
  `;
}

function getVideoThumbnail(video) {
  if (video.thumbnail) return video.thumbnail;

  try {
    const url = new URL(video.url);
    const youtubeId = getYoutubeId(url);
    if (youtubeId) {
      return `https://img.youtube.com/vi/${youtubeId}/mqdefault.jpg`;
    }
  } catch (e) {}

  return null;
}

function getYoutubeId(url) {
  if (url.hostname.includes("youtube.com")) {
    if (url.pathname.startsWith("/embed/")) {
      return url.pathname.split("/embed/")[1].split("/")[0];
    }
    return url.searchParams.get("v");
  }
  if (url.hostname.includes("youtu.be")) {
    return url.pathname.slice(1).split("/")[0];
  }
  return null;
}

let cardIntersectionObserver = null;

function getCardIntersectionObserver() {
  if (!cardIntersectionObserver) {
    cardIntersectionObserver = new IntersectionObserver((entries) => {
      entries.forEach((entry) => {
        if (entry.isIntersecting) {
          const card = entry.target;
          cardIntersectionObserver.unobserve(card);
          if (card.videoData) {
            requestVideoPreviewActual(card, card.videoData);
          }
        }
      });
    }, {
      root: null,
      rootMargin: "0px 0px 50px 0px",
      threshold: 0.1
    });
  }
  return cardIntersectionObserver;
}

function requestVideoPreview(card, video) {
  if (!activeTabId || getVideoThumbnail(video)) return;
  card.videoData = video;
  getCardIntersectionObserver().observe(card);
}

function requestVideoPreviewActual(card, video) {
  if (!activeTabId || getVideoThumbnail(video)) return;

  chrome.tabs.sendMessage(activeTabId, { action: "get_video_preview", url: video.url }, (response) => {
    if (chrome.runtime.lastError || !response || !response.preview) return;

    const preview = card.querySelector(".video-preview");
    if (!preview || preview.querySelector(".video-preview-image")) return;

    const img = document.createElement("img");
    img.className = "video-preview-image";
    img.alt = "";
    img.onerror = () => {
      img.style.display = "none";
      img.onerror = null;
    };
    img.src = response.preview;
    preview.prepend(img);
  });
}

function escapeAttribute(value) {
  return String(value).replace(/[&<>"']/g, (char) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;"
  }[char]));
}

function getCardSizeText(video, duration = 0) {
  if (video.sizeBytes) {
    return `Size: ${formatMegabytes(video.sizeBytes)}`;
  }

  if (video.type === "hls") {
    const bandwidth = getBestHlsBandwidth(video);
    if (bandwidth) {
      return `Size: ${estimateSizeText(bandwidth, duration)}`;
    }
  }

  return "Size: unknown";
}

function getBestHlsBandwidth(video) {
  if (!video.qualities || video.qualities.length === 0) return 0;

  return video.qualities.reduce((best, quality) => {
    return Math.max(best, Number(quality.bandwidth) || 0);
  }, 0);
}

function formatMegabytes(bytes) {
  const mb = bytes / (1024 * 1024);
  return `${mb.toFixed(mb >= 100 ? 0 : 1)} MB`;
}

function estimateSizeText(bandwidth, duration) {
  if (!bandwidth) return "";
  
  const secs = (duration && duration > 0) ? duration : 3600;
  const isEstimatePerHour = !duration || duration === 0;

  const bytes = (bandwidth / 8) * secs;
  const mb = bytes / (1024 * 1024);
  
  const formatted = `${Math.round(mb)} MB`;
  
  return isEstimatePerHour ? `~${formatted}/hr` : `~${formatted}`;
}

function getFilenameFromUrl(url) {
  try {
    const pathname = new URL(url).pathname;
    const filename = pathname.substring(pathname.lastIndexOf('/') + 1);
    return filename ? decodeURIComponent(filename) : "video.mp4";
  } catch (e) {
    return "video.mp4";
  }
}

// Opens the quality picker modal, queries video duration from content script, and lists HLS or YouTube qualities
async function handleMultiQualityCardClick(video) {
  try {
    qualityDialog.classList.remove("hidden");
    qualityOptions.innerHTML = "<div class='state-desc' style='padding: 20px 0; text-align: center;'>Parsing qualities...</div>";

    if (video.type === "spotify") {
      qualityOptions.innerHTML = "";
      const spotifyQualities = [
        { label: "Best Quality (Auto)", res: "best" },
        { label: "320kbps MP3 (Highest)", res: "320k" },
        { label: "256kbps M4A (High)", res: "256k" },
        { label: "192kbps MP3 (Standard)", res: "192k" },
        { label: "128kbps MP3 (Medium)", res: "128k" },
        { label: "96kbps MP3 (Low)", res: "96k" }
      ];

      spotifyQualities.forEach((q) => {
        createModalOptionButton(
          q.label, 
          q.res, 
          "", 
          () => {
            qualityDialog.classList.add("hidden");
            startSpotifyDownload(video.pageTitle || video.title || "Spotify Track", q.res, activeTabUrl || video.url);
          }
        );
      });
      return;
    }

    if (video.type === "youtube" || video.type === "ytdlp") {
      const defaultName = video.type === "youtube" ? "YouTube Video" : (video.siteName || "Web Video");

      const renderFallback = () => {
        qualityOptions.innerHTML = "";
        const stdQualities = [
          { label: "Best Quality (Default)", res: "Best" },
          { label: "1080p (Full HD)", res: "1080p" },
          { label: "720p (HD)", res: "720p" },
          { label: "480p (Standard)", res: "480p" },
          { label: "360p (Low)", res: "360p" }
        ];

        stdQualities.forEach((q) => {
          createModalOptionButton(
            q.label, 
            q.res, 
            "", 
            () => {
              qualityDialog.classList.add("hidden");
              startYoutubeDownload(null, null, video.pageTitle || video.title || defaultName, q.res, video.frameId || null, activeTabUrl || video.url);
            }
          );
        });
      };

      // If qualities are already pre-fetched and stored on the card, render them instantly!
      if (video.qualities && video.qualities.length > 0) {
        console.log("[Popup] Using pre-fetched qualities from background:", video.qualities);
        qualityOptions.innerHTML = "";
        video.qualities.forEach((q) => {
          createModalOptionButton(
            q.label, 
            q.resolution, 
            "", 
            () => {
              qualityDialog.classList.add("hidden");
              startYoutubeDownload(null, null, video.pageTitle || video.title || defaultName, q.resolution, video.frameId || null, activeTabUrl || video.url);
            }
          );
        });
        return;
      }

      qualityOptions.innerHTML = "<div class='state-desc' style='padding: 20px 0; text-align: center; font-size: 12px; color: var(--text-secondary);'>Analyzing available qualities...</div>";
      const targetUrl = video.url || activeTabUrl;
      fetch(`${getBackendBaseUrl()}/api/youtube-formats?url=${encodeURIComponent(targetUrl)}`)
        .then(res => {
          if (!res.ok) throw new Error("HTTP error " + res.status);
          return res.json();
        })
        .then(data => {
          if (data && data.qualities && data.qualities.length > 0) {
            qualityOptions.innerHTML = "";
            data.qualities.forEach((q) => {
              createModalOptionButton(
                q.label, 
                q.resolution, 
                "", 
                () => {
                  qualityDialog.classList.add("hidden");
                  startYoutubeDownload(null, null, video.pageTitle || video.title || defaultName, q.resolution, video.frameId || null, activeTabUrl || video.url);
                }
              );
            });
            // Enrich registry and save
            video.qualities = data.qualities;
            chrome.runtime.sendMessage({ action: "register_ytdlp_card", tabId: activeTabId, card: video });
          } else {
            renderFallback();
          }
        })
        .catch(err => {
          console.warn("[Popup] Failed to fetch real formats, falling back:", err);
          renderFallback();
        });
      return;
    }

    console.log("[Popup] Querying active video duration for size estimation...");
    chrome.tabs.sendMessage(activeTabId, { action: "get_video_duration" }, async (response) => {
      const duration = (response && response.duration) ? response.duration : 0;
      
      try {
        const qualities = (video.qualities && video.qualities.length > 0)
          ? video.qualities
          : await parseM3U8(video.url, activeTabId, video.frameId);
        
        if (qualities.length === 0) {
          qualityOptions.innerHTML = "";
          createModalOptionButton("Auto Quality", "Auto", "", () => {
            qualityDialog.classList.add("hidden");
            startHlsDownload(video.url, "Auto", video.frameId || null);
          });
        } else {
          const sortedQualities = [...qualities].sort((q1, q2) => {
            const r1 = parseInt(q1.resolution) || 0;
            const r2 = parseInt(q2.resolution) || 0;
            return r2 - r1;
          });

          qualityOptions.innerHTML = "";
          sortedQualities.forEach((q) => {
            const sizeText = estimateSizeText(q.bandwidth, duration);
            createModalOptionButton(q.quality, q.resolution, sizeText, () => {
              qualityDialog.classList.add("hidden");
              startHlsDownload(video.url, q.quality, video.frameId || null);
            });
          });
        }

        const divider = document.createElement("div");
        divider.style.margin = "10px 0";
        divider.style.borderTop = "1px solid var(--divider)";
        qualityOptions.appendChild(divider);

        createModalOptionButton("Download via yt-dlp", "Backend", "Fast & Muxed", () => {
          qualityDialog.classList.add("hidden");
          startYoutubeDownload(null, null, video.pageTitle || video.title || "HLS Stream", "Best", video.frameId || null, video.url);
        });
      } catch (err) {
        console.error("[Popup] HLS manifest parse failed inside content callback:", err);
        fallbackHlsDownload(video);
      }
    });
  } catch (e) {
    console.error("[Popup] Multi quality card click failed:", e);
    fallbackHlsDownload(video);
  }
}

function fallbackHlsDownload(video) {
  qualityOptions.innerHTML = "";
  createModalOptionButton("Auto Quality", "Auto", "", () => {
    qualityDialog.classList.add("hidden");
    startHlsDownload(video.url, "Auto", video.frameId || null);
  });
  
  const divider = document.createElement("div");
  divider.style.margin = "10px 0";
  divider.style.borderTop = "1px solid var(--divider)";
  qualityOptions.appendChild(divider);

  createModalOptionButton("Download via yt-dlp", "Backend", "Fast & Muxed", () => {
    qualityDialog.classList.add("hidden");
    startYoutubeDownload(null, null, video.pageTitle || video.title || "HLS Stream", "Best", video.frameId || null, video.url);
  });
}

function createModalOptionButton(qualityTitle, resolution, estimatedSize, onClick) {
  const btn = document.createElement("button");
  btn.className = "quality-option-btn";
  
  const sizeDisplay = estimatedSize 
    ? `<span style="font-size: 11px; color: var(--text-secondary); font-weight: normal; margin-left: 8px;">(${estimatedSize})</span>` 
    : "";

  btn.innerHTML = `
    <span style="font-weight: 600; color: var(--text-primary);">${qualityTitle}${sizeDisplay}</span>
    <span class="quality-res" style="font-size: 11px; color: var(--accent-primary);">${resolution}</span>
  `;
  btn.addEventListener("click", onClick);
  qualityOptions.appendChild(btn);
}

function startHlsDownload(m3u8Url, qualityTitle, frameId) {
  chrome.runtime.sendMessage({
    action: "start_hls_download",
    tabId: activeTabId,
    url: m3u8Url,
    qualityTitle: qualityTitle,
    frameId: frameId
  });
  showDownloadProgress(0);
}

function startYoutubeDownload(videoUrl, audioUrl, pageTitle, resolution, frameId, youtubeUrl = null) {
  chrome.runtime.sendMessage({ action: "get_backend_status" }, (response) => {
    const running = response && response.running;
    if (!running) {
      showCustomAlert("Please start the backend server first by clicking the 'Start Backend' button in the top-right corner.");
      return;
    }
    
    let title = pageTitle || "youtube_video";
    if (resolution) {
      title = `${title}_${resolution}`;
    }
    chrome.runtime.sendMessage({
      action: "start_youtube_download",
      tabId: activeTabId,
      videoUrl: videoUrl,
      audioUrl: audioUrl,
      pageTitle: title,
      resolution: resolution,
      frameId: frameId,
      youtubeUrl: youtubeUrl
    });
    showDownloadProgress(0);
  });
}

function startSpotifyDownload(pageTitle, quality, spotifyUrl) {
  chrome.runtime.sendMessage({ action: "get_backend_status" }, (response) => {
    const running = response && response.running;
    if (!running) {
      showCustomAlert("Please start the backend server first by clicking the 'Start Backend' button in the top-right corner.");
      return;
    }
    
    let title = pageTitle || "spotify_track";
    chrome.runtime.sendMessage({
      action: "start_spotify_download",
      tabId: activeTabId,
      spotifyUrl: spotifyUrl,
      pageTitle: title,
      quality: quality
    });
    showDownloadProgress(0);
  });
}

function startCombinedMediaDownload(video) {
  const rawRes = video.resolution !== "Detected" ? video.resolution : "Direct";
  const res = getFormattedResolution(rawRes) || rawRes;
  let title = video.pageTitle || getFilenameFromUrl(video.url);
  if (res && res !== "Direct" && res !== "Auto") {
    title = `${title}_${res}`;
  }
  chrome.runtime.sendMessage({
    action: "start_combined_media_download",
    tabId: activeTabId,
    videoUrl: video.url,
    audioUrl: video.audioUrl,
    pageTitle: title,
    frameId: video.frameId || null
  });
  showDownloadProgress(0);
}

// In popup.js, getFormattedResolution resolves actual dimensions into standard labels
function getFormattedResolution(res) {
  if (!res || res === "Detected" || res === "Direct" || res === "Auto") return "";
  if (res.includes("x")) {
    const parts = res.split("x");
    const width = parseInt(parts[0], 10);
    const height = parseInt(parts[1], 10);
    if (!isNaN(width) && !isNaN(height)) {
      return `${Math.min(width, height)}p`;
    }
  }
  return res;
}

function startDirectDownload(video) {
  const rawRes = video.resolution !== "Detected" ? video.resolution : "Direct";
  const res = getFormattedResolution(rawRes) || rawRes;
  let title = video.pageTitle || getFilenameFromUrl(video.url);
  if (res && res !== "Direct" && res !== "Auto") {
    title = `${title}_${res}`;
  }
  chrome.runtime.sendMessage({
    action: "start_direct_download",
    tabId: activeTabId,
    url: video.url,
    pageTitle: title,
    expectedSize: video.sizeBytes || null,
    frameId: video.frameId || null
  });
  showDownloadProgress(0);
}

function cancelDownload() {
  chrome.runtime.sendMessage({ action: "cancel_hls_download", tabId: activeTabId }, () => {
    hideDownloadProgress();
    refreshVideoList();
  });
}

function formatBytes(bytes) {
  if (!bytes) return "0.0 MB";
  const mb = bytes / (1024 * 1024);
  if (mb >= 1024) {
    return `${(mb / 1024).toFixed(1)} GB`;
  }
  return `${mb.toFixed(1)} MB`;
}

let lastProgressState = null;
let progressRafPending = false;

function showDownloadProgress(progress) {
  lastProgressState = progress;
  if (!progressRafPending) {
    progressRafPending = true;
    requestAnimationFrame(() => {
      updateDownloadProgressUI();
      progressRafPending = false;
    });
  }
}

function updateDownloadProgressUI() {
  const progress = lastProgressState;
  if (progress === null) return;

  downloadProgressBanner.classList.remove("hidden");
  
  let percentage = 0;
  let bytes = 0;
  let totalBytes = null;
  let status = null;
  let statusText = null;
  let segmentIndex = undefined;
  let totalSegments = undefined;
  
  if (typeof progress === "object" && progress !== null) {
    percentage = progress.percentage || 0;
    bytes = progress.downloadedBytes || 0;
    totalBytes = progress.totalBytes;
    status = progress.status;
    statusText = progress.statusText;
    segmentIndex = progress.segmentIndex;
    totalSegments = progress.totalSegments;
  } else {
    percentage = progress || 0;
  }
  
  const downloadedText = formatBytes(bytes);
  const totalText = totalBytes ? formatBytes(totalBytes) : "?";
  bannerPercentage.innerText = `${downloadedText} / ${totalText}`;
  
  const pctString = `${percentage}%`;
  bannerBarFill.style.width = pctString;
  if (!activeDownloadInfo) fetchActiveDownload(); // started elsewhere (e.g. the on-video button)
  markDownloadingCard(percentage);
  
  // Drive scrubber tooltip via custom properties and data attributes
  const trackEl = downloadProgressBanner.querySelector(".banner-bar-bg");
  if (trackEl) {
    trackEl.style.setProperty("--progress-pct", pctString);
    trackEl.setAttribute("data-percentage", pctString);
  }
  
  if (typeof progress === "object" && progress !== null) {
    if (status === "muxing") {
      bannerDetail.innerText = "Muxing audio and video... (please wait)";
    } else if (status === "completed") {
      bannerDetail.innerHTML = `Assembly complete! Save prompted...`;
      setTimeout(hideDownloadProgress, 4000); // Auto-hide after 4 seconds
    } else if (statusText) {
      bannerDetail.innerText = statusText;
    } else if (segmentIndex !== undefined) {
      bannerDetail.innerText = `Downloading segment ${segmentIndex + 1} of ${totalSegments}`;
    } else {
      bannerDetail.innerText = "Downloading media streams...";
    }
  }
}

function hideDownloadProgress() {
  downloadProgressBanner.classList.add("hidden");
  activeDownloadInfo = null;
  document.querySelectorAll(".video-card.is-downloading").forEach((c) => {
    c.classList.remove("is-downloading");
    c.style.removeProperty("--dl-pct");
  });
}

// ------------------------------------------------ one download, shown everywhere
// Whether it was started here or from the button on the video, the popup shows
// what is downloading (banner title) and marks the matching card.
let activeDownloadInfo = null;
let activeDownloadFetch = null;

function fetchActiveDownload() {
  if (!activeTabId || activeDownloadFetch) return;
  activeDownloadFetch = true;
  chrome.runtime.sendMessage({ action: "get_download_progress", tabId: activeTabId }, (response) => {
    activeDownloadFetch = null;
    void chrome.runtime.lastError;
    if (response && response.downloading) {
      applyActiveDownloadInfo(response);
      showDownloadProgress(response.progress || 0);
    } else if (!lastProgressState) {
      hideDownloadProgress();
    }
  });
}

function applyActiveDownloadInfo(info) {
  activeDownloadInfo = info || null;
  const titleEl = downloadProgressBanner.querySelector(".banner-title");
  if (titleEl) {
    const name = info && info.title ? info.title : "";
    titleEl.textContent = name ? `Downloading ${name}` : "Downloading…";
    titleEl.title = name;
  }
  markDownloadingCard();
}

function markDownloadingCard(pct) {
  const media = activeDownloadInfo && activeDownloadInfo.media;
  if (!media) return;
  const strip = (u) => String(u || "").split("#")[0].replace(/([?&])(bytestart|byteend|range)=[^&]*/g, "$1").replace(/[?&]+$/, "");
  const want = new Set([media.url, media.videoUrl, media.audioUrl].filter(Boolean).map(strip));
  document.querySelectorAll(".video-card").forEach((card) => {
    const v = card.videoData;
    const hit = !!v && ([v.url, v.audioUrl].some((u) => u && want.has(strip(u))) ||
      (Array.isArray(v.qualities) && v.qualities.some((q) => [q.url, q.videoUrl].some((u) => u && want.has(strip(u))))));
    card.classList.toggle("is-downloading", hit);
    if (hit && typeof pct === "number") card.style.setProperty("--dl-pct", `${pct}%`);
  });
}

// Listen to download progress and state reset notifications from background script
chrome.runtime.onMessage.addListener((message) => {
  if (message.action === "backend_status_changed") {
    updateBackendStatusUI();
    return;
  }

  if (message.tabId !== activeTabId) return;

  if (message.action === "video_registry_cleared" || message.action === "video_registry_updated") {
    refreshVideoList();
  } else if (message.action === "download_progress_update") {
    showDownloadProgress(message.progress);
  } else if (message.action === "offscreen_download_complete") {
    lastProgressState = null;
    hideDownloadProgress();
    refreshVideoList();
  } else if (message.action === "download_error") {
    showCustomAlert(`Download error occurred: ${message.error}`);
    hideDownloadProgress();
    refreshVideoList();
  }
});

function setBackendLabel(text) {
  const label = toggleBackendBtn && toggleBackendBtn.querySelector(".backend-label");
  if (label) label.textContent = text;
  else if (toggleBackendBtn) toggleBackendBtn.textContent = text;
}

function updateBackendStatusUI() {
  if (!backendStatusDot || !toggleBackendBtn) return;
  chrome.runtime.sendMessage({ action: "get_backend_status" }, (response) => {
    const running = response && response.running;
    if (running) {
      backendStatusDot.classList.add("on");
      setBackendLabel("Stop Backend");
      toggleBackendBtn.title = "Local backend running on port 3000";
      toggleBackendBtn.classList.add("on");
    } else {
      backendStatusDot.classList.remove("on");
      setBackendLabel("Start Backend");
      toggleBackendBtn.title = "Start the local yt-dlp backend";
      toggleBackendBtn.classList.remove("on");
    }
    toggleBackendBtn.disabled = false;
  });
}

function handleToggleBackend() {
  if (!toggleBackendBtn) return;
  toggleBackendBtn.disabled = true;
  
  chrome.runtime.sendMessage({ action: "get_backend_status" }, (response) => {
    const running = response && response.running;
    const action = running ? "stop_backend" : "start_backend";
    
    setBackendLabel(running ? "Stopping..." : "Starting...");
    
    chrome.runtime.sendMessage({ action }, (res) => {
      if (res && !res.success && res.error) {
        showCustomAlert(`Failed to configure backend: ${res.error}\n\nPlease double-click "install-host.bat" inside the "backend" folder, enter your current extension ID from chrome://extensions, then reload the extension.`);
      }
      setTimeout(updateBackendStatusUI, 500);
    });
  });
}

// ------------------------------------------------------------- Settings
let savedPillTimer = null;
function showSavedIndicator(label = "Saved") {
  const pill = document.getElementById("settings-saved-pill");
  if (!pill) return;
  pill.textContent = label;
  pill.classList.remove("hidden");
  clearTimeout(savedPillTimer);
  savedPillTimer = setTimeout(() => pill.classList.add("hidden"), 1400);
}

function saveSettingsPatch(patch, feedbackLabel = "Saved") {
  Object.assign(currentSettings, patch);
  chrome.storage.local.set(patch, () => {
    showSavedIndicator(feedbackLabel);
  });
}

function getCurrentTabHostname() {
  try {
    const u = new URL(activeTabUrl);
    if (u.protocol === "http:" || u.protocol === "https:") return u.hostname;
  } catch (e) {}
  return null;
}

const PREVIEW_ICON_PATHS = {
  tray: `<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"></path><polyline points="7 10 12 15 17 10"></polyline><line x1="12" y1="15" x2="12" y2="3"></line>`,
  arrow: `<line x1="12" y1="4" x2="12" y2="19"></line><polyline points="6 13 12 19 18 13"></polyline>`,
  circle: `<circle cx="12" cy="12" r="9.5"></circle><polyline points="8.5 12 12 15.5 15.5 12"></polyline><line x1="12" y1="8.5" x2="12" y2="15.5"></line>`
};

function updateButtonPreview(settings = currentSettings) {
  const px = Math.max(24, Math.min(56, Number(settings.overlayButtonSize) || 34));
  const showBg = settings.overlayShowBg !== false;
  const iconStyle = PREVIEW_ICON_PATHS[settings.overlayIconStyle] ? settings.overlayIconStyle : "tray";
  const iconColor = settings.overlayIconColor || "auto";
  const opacityPct = Math.max(30, Math.min(100, Number(settings.overlayOpacity) || 100));
  const edgeOffset = Math.max(4, Math.min(32, Number(settings.overlayEdgeOffset) || 12));

  const valueEl = document.getElementById("setting-button-size-value");
  const opacityValEl = document.getElementById("setting-opacity-value");
  const edgeValEl = document.getElementById("setting-edge-offset-value");
  const previewEl = document.getElementById("setting-button-size-preview");
  const sliderEl = document.getElementById("setting-overlay-size");
  const opacitySliderEl = document.getElementById("setting-overlay-opacity");
  const edgeSliderEl = document.getElementById("setting-overlay-edge-offset");

  if (valueEl) valueEl.textContent = `${px}px`;
  if (opacityValEl) opacityValEl.textContent = `${opacityPct}%`;
  if (edgeValEl) edgeValEl.textContent = `${edgeOffset}px`;
  if (sliderEl && Number(sliderEl.value) !== px) sliderEl.value = String(px);
  if (opacitySliderEl && Number(opacitySliderEl.value) !== opacityPct) opacitySliderEl.value = String(opacityPct);
  if (edgeSliderEl && Number(edgeSliderEl.value) !== edgeOffset) edgeSliderEl.value = String(edgeOffset);

  if (previewEl) {
    previewEl.style.width = `${px}px`;
    previewEl.style.height = `${px}px`;
    previewEl.style.opacity = String(opacityPct / 100);
    previewEl.classList.toggle("no-bg", !showBg);
    previewEl.classList.toggle("ink-dark", iconColor === "dark");
    const iconSvg = previewEl.querySelector("svg");
    if (iconSvg) {
      const iconPx = Math.max(10, Math.round(px * 0.44));
      iconSvg.style.width = `${iconPx}px`;
      iconSvg.style.height = `${iconPx}px`;
      iconSvg.innerHTML = PREVIEW_ICON_PATHS[iconStyle];
    }
  }

  document.querySelectorAll("[data-size-preset]").forEach((btn) => {
    btn.classList.toggle("on", Number(btn.dataset.sizePreset) === px);
  });
}

function setSegValue(containerId, value) {
  const container = document.getElementById(containerId);
  if (!container) return;
  const targetVal = String(value);
  container.querySelectorAll(".choice-btn").forEach((btn) => {
    const active = btn.dataset.value === targetVal;
    btn.classList.toggle("on", active);
    btn.setAttribute("aria-checked", String(active));
  });
}

function renderHiddenHosts(hosts) {
  const listEl = document.getElementById("setting-hidden-hosts-list");
  const toggleBtn = document.getElementById("setting-toggle-current-site-btn");
  const descEl = document.getElementById("setting-current-site-desc");
  const cleanHosts = Array.isArray(hosts) ? hosts : [];

  const currentHost = getCurrentTabHostname();
  if (toggleBtn && descEl) {
    if (currentHost) {
      const isHidden = cleanHosts.includes(currentHost);
      toggleBtn.classList.remove("hidden");
      toggleBtn.textContent = isHidden ? `Restore ${currentHost.replace(/^www\./, "")}` : `Hide on ${currentHost.replace(/^www\./, "")}`;
      descEl.textContent = isHidden ? `Button is hidden on ${currentHost}` : "Manage sites where the button is hidden";
    } else {
      toggleBtn.classList.add("hidden");
      descEl.textContent = "Manage sites where the button is hidden";
    }
  }

  if (!listEl) return;
  listEl.innerHTML = "";
  if (cleanHosts.length === 0) {
    const empty = document.createElement("span");
    empty.className = "hidden-hosts-empty";
    empty.textContent = "No hidden sites";
    listEl.appendChild(empty);
    return;
  }

  cleanHosts.forEach((host) => {
    const chip = document.createElement("span");
    chip.className = "host-chip";
    const label = document.createElement("span");
    label.textContent = host.replace(/^www\./, "");
    const removeBtn = document.createElement("button");
    removeBtn.type = "button";
    removeBtn.className = "host-chip-remove";
    removeBtn.title = `Restore button on ${host}`;
    removeBtn.setAttribute("aria-label", `Restore button on ${host}`);
    removeBtn.textContent = "×";
    removeBtn.addEventListener("click", () => {
      const next = (currentSettings.overlayDisabledHosts || []).filter((h) => h !== host);
      saveSettingsPatch({ overlayDisabledHosts: next });
      renderHiddenHosts(next);
    });
    chip.appendChild(label);
    chip.appendChild(removeBtn);
    listEl.appendChild(chip);
  });
}

function syncSettingsUI(settings) {
  const overlayEnabledEl = document.getElementById("setting-overlay-enabled");
  const overlayShowBgEl = document.getElementById("setting-overlay-show-bg");
  const overlayHoverEl = document.getElementById("setting-overlay-hover");
  const filterAdsEl = document.getElementById("setting-filter-ads");
  const showBadgeEl = document.getElementById("setting-show-badge");
  const qualityFilenameEl = document.getElementById("setting-quality-filename");
  const backendUrlEl = document.getElementById("setting-backend-url");

  if (overlayEnabledEl) overlayEnabledEl.checked = settings.overlayEnabled !== false;
  if (overlayShowBgEl) overlayShowBgEl.checked = settings.overlayShowBg !== false;
  if (overlayHoverEl) overlayHoverEl.checked = !!settings.overlayShowOnHover;
  if (filterAdsEl) filterAdsEl.checked = settings.filterAdClips !== false;
  if (showBadgeEl) showBadgeEl.checked = settings.showBadgeCount !== false;
  if (qualityFilenameEl) qualityFilenameEl.checked = settings.includeQualityInFilename !== false;
  if (backendUrlEl && document.activeElement !== backendUrlEl) {
    backendUrlEl.value = settings.backendUrl || DEFAULT_SETTINGS.backendUrl;
  }

  updateButtonPreview(settings);
  setSegValue("setting-icon-style", settings.overlayIconStyle || "tray");
  setSegValue("setting-icon-color", settings.overlayIconColor || "auto");
  setSegValue("setting-overlay-position", settings.overlayPosition || "top-right");
  setSegValue("setting-min-size", settings.minMediaSizeBytes ?? 1048576);
  setSegValue("setting-concurrency", settings.downloadConcurrency ?? "auto");
  setSegValue("setting-theme", settings.uiTheme || "system");
  renderHiddenHosts(settings.overlayDisabledHosts);
}

function bindChoiceSeg(containerId, onSelect) {
  const container = document.getElementById(containerId);
  if (!container) return;
  container.addEventListener("click", (e) => {
    const btn = e.target.closest(".choice-btn");
    if (!btn) return;
    onSelect(btn.dataset.value);
  });
}

async function initSettings() {
  const loaded = await chrome.storage.local.get(DEFAULT_SETTINGS);
  currentSettings = { ...DEFAULT_SETTINGS, ...loaded };
  syncSettingsUI(currentSettings);

  const overlayEnabledEl = document.getElementById("setting-overlay-enabled");
  const overlayShowBgEl = document.getElementById("setting-overlay-show-bg");
  const overlayHoverEl = document.getElementById("setting-overlay-hover");
  const sliderEl = document.getElementById("setting-overlay-size");
  const opacitySliderEl = document.getElementById("setting-overlay-opacity");
  const edgeSliderEl = document.getElementById("setting-overlay-edge-offset");
  const filterAdsEl = document.getElementById("setting-filter-ads");
  const showBadgeEl = document.getElementById("setting-show-badge");
  const qualityFilenameEl = document.getElementById("setting-quality-filename");
  const toggleSiteBtn = document.getElementById("setting-toggle-current-site-btn");
  const backendUrlInput = document.getElementById("setting-backend-url");
  const backendUrlSaveBtn = document.getElementById("setting-backend-url-save");
  const clearTabBtn = document.getElementById("setting-clear-tab-btn");
  const resetBtn = document.getElementById("setting-reset-btn");

  if (overlayEnabledEl) {
    overlayEnabledEl.addEventListener("change", () => {
      saveSettingsPatch({ overlayEnabled: overlayEnabledEl.checked });
    });
  }

  if (overlayShowBgEl) {
    overlayShowBgEl.addEventListener("change", () => {
      currentSettings.overlayShowBg = overlayShowBgEl.checked;
      updateButtonPreview(currentSettings);
      saveSettingsPatch({ overlayShowBg: overlayShowBgEl.checked });
    });
  }

  const bindRangeSetting = (inputEl, key) => {
    if (!inputEl) return;
    let timer = null;
    inputEl.addEventListener("input", () => {
      const val = Number(inputEl.value);
      currentSettings[key] = val;
      updateButtonPreview(currentSettings);
      clearTimeout(timer);
      timer = setTimeout(() => saveSettingsPatch({ [key]: val }), 50);
    });
    inputEl.addEventListener("change", () => {
      clearTimeout(timer);
      const val = Number(inputEl.value);
      currentSettings[key] = val;
      updateButtonPreview(currentSettings);
      saveSettingsPatch({ [key]: val });
    });
  };

  bindRangeSetting(sliderEl, "overlayButtonSize");
  bindRangeSetting(opacitySliderEl, "overlayOpacity");
  bindRangeSetting(edgeSliderEl, "overlayEdgeOffset");

  document.querySelectorAll("[data-size-preset]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const size = Number(btn.dataset.sizePreset);
      currentSettings.overlayButtonSize = size;
      updateButtonPreview(currentSettings);
      saveSettingsPatch({ overlayButtonSize: size });
    });
  });

  bindChoiceSeg("setting-icon-style", (val) => {
    currentSettings.overlayIconStyle = val;
    setSegValue("setting-icon-style", val);
    updateButtonPreview(currentSettings);
    saveSettingsPatch({ overlayIconStyle: val });
  });

  bindChoiceSeg("setting-icon-color", (val) => {
    currentSettings.overlayIconColor = val;
    setSegValue("setting-icon-color", val);
    updateButtonPreview(currentSettings);
    saveSettingsPatch({ overlayIconColor: val });
  });

  bindChoiceSeg("setting-overlay-position", (val) => {
    setSegValue("setting-overlay-position", val);
    saveSettingsPatch({ overlayPosition: val });
  });

  if (overlayHoverEl) {
    overlayHoverEl.addEventListener("change", () => {
      saveSettingsPatch({ overlayShowOnHover: overlayHoverEl.checked });
    });
  }

  if (toggleSiteBtn) {
    toggleSiteBtn.addEventListener("click", () => {
      const host = getCurrentTabHostname();
      if (!host) return;
      const set = new Set(currentSettings.overlayDisabledHosts || []);
      if (set.has(host)) set.delete(host);
      else set.add(host);
      const next = Array.from(set);
      saveSettingsPatch({ overlayDisabledHosts: next });
      renderHiddenHosts(next);
    });
  }

  bindChoiceSeg("setting-min-size", (val) => {
    const bytes = Number(val);
    setSegValue("setting-min-size", bytes);
    saveSettingsPatch({ minMediaSizeBytes: bytes });
  });

  if (filterAdsEl) {
    filterAdsEl.addEventListener("change", () => {
      saveSettingsPatch({ filterAdClips: filterAdsEl.checked });
    });
  }

  if (showBadgeEl) {
    showBadgeEl.addEventListener("change", () => {
      saveSettingsPatch({ showBadgeCount: showBadgeEl.checked });
    });
  }

  bindChoiceSeg("setting-concurrency", (val) => {
    const parsed = val === "auto" ? "auto" : Number(val);
    setSegValue("setting-concurrency", parsed);
    saveSettingsPatch({ downloadConcurrency: parsed });
  });

  if (qualityFilenameEl) {
    qualityFilenameEl.addEventListener("change", () => {
      saveSettingsPatch({ includeQualityInFilename: qualityFilenameEl.checked });
    });
  }

  const saveBackendUrl = () => {
    if (!backendUrlInput) return;
    const raw = backendUrlInput.value.trim().replace(/\/+$/, "");
    try {
      const parsed = new URL(raw || DEFAULT_SETTINGS.backendUrl);
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
        throw new Error("URL must use http:// or https://");
      }
      const clean = parsed.origin;
      backendUrlInput.value = clean;
      saveSettingsPatch({ backendUrl: clean });
      updateBackendStatusUI();
    } catch (e) {
      showCustomAlert("Please enter a valid http:// or https:// backend URL (for example, http://localhost:3000).");
    }
  };

  if (backendUrlSaveBtn) backendUrlSaveBtn.addEventListener("click", saveBackendUrl);
  if (backendUrlInput) {
    backendUrlInput.addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        saveBackendUrl();
      }
    });
  }

  bindChoiceSeg("setting-theme", (val) => {
    setSegValue("setting-theme", val);
    localStorage.setItem("uiTheme", val);
    saveSettingsPatch({ uiTheme: val });
  });

  if (clearTabBtn) {
    clearTabBtn.addEventListener("click", () => {
      if (!activeTabId) return;
      chrome.runtime.sendMessage({ action: "clear_video_registry", tabId: activeTabId }, () => {
        currentVideos = [];
        showSavedIndicator("Cleared");
      });
    });
  }

  if (resetBtn) {
    resetBtn.addEventListener("click", () => {
      localStorage.setItem("uiTheme", DEFAULT_SETTINGS.uiTheme);
      currentSettings = { ...DEFAULT_SETTINGS };
      chrome.storage.local.set(DEFAULT_SETTINGS, () => {
        syncSettingsUI(currentSettings);
        updateBackendStatusUI();
        showSavedIndicator("Reset");
      });
    });
  }

  if (chrome.storage.onChanged) {
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area !== "local") return;
      let changed = false;
      for (const key of Object.keys(DEFAULT_SETTINGS)) {
        if (changes[key]) {
          currentSettings[key] = changes[key].newValue;
          changed = true;
        }
      }
      if (changed) syncSettingsUI(currentSettings);
    });
  }
}

// ------------------------------------------------------------- Short Video Preview
const PREVIEW_MAX_SECONDS = 8;
let previewState = {
  token: 0,
  videoData: null,
  hlsDownloader: null,
  objectUrls: [],
  storyboardTimer: null,
  hasAudioTrack: false,
  isPlaying: false
};

const PLAY_SVG = `<polygon points="6 4 20 12 6 20 6 4"></polygon>`;
const PAUSE_SVG = `<rect x="6" y="4" width="4" height="16" rx="1"></rect><rect x="14" y="4" width="4" height="16" rx="1"></rect>`;
const MUTED_SVG = `<polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"></polygon><line x1="23" y1="9" x2="17" y2="15"></line><line x1="17" y1="9" x2="23" y2="15"></line>`;
const SOUND_SVG = `<polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"></polygon><path d="M15.54 8.46a5 5 0 0 1 0 7.07"></path>`;

function formatPreviewSeconds(sec) {
  const s = Math.max(0, Math.floor(sec || 0));
  const m = Math.floor(s / 60);
  const r = s % 60;
  return `${m}:${String(r).padStart(2, "0")}`;
}

function registerPreviewObjectUrl(url) {
  if (url) previewState.objectUrls.push(url);
  return url;
}

function cleanupPreviewResources() {
  previewState.token++;
  if (previewState.hlsDownloader) {
    try { previewState.hlsDownloader.cancel(); } catch (e) {}
    previewState.hlsDownloader = null;
  }
  clearInterval(previewState.storyboardTimer);
  previewState.storyboardTimer = null;

  const vidEl = document.getElementById("preview-video");
  const audEl = document.getElementById("preview-audio");
  const imgEl = document.getElementById("preview-storyboard-img");

  if (vidEl) {
    vidEl.pause();
    vidEl.removeAttribute("src");
    vidEl.load();
    vidEl.classList.add("hidden");
  }
  if (audEl) {
    audEl.pause();
    audEl.removeAttribute("src");
    audEl.load();
  }
  if (imgEl) {
    imgEl.removeAttribute("src");
    imgEl.classList.add("hidden");
  }

  while (previewState.objectUrls.length) {
    const u = previewState.objectUrls.pop();
    try { URL.revokeObjectURL(u); } catch (e) {}
  }
}

function closeVideoPreview() {
  cleanupPreviewResources();
  const dialog = document.getElementById("preview-dialog");
  if (dialog) dialog.classList.add("hidden");
}

function updatePreviewPlaybackUI() {
  const vidEl = document.getElementById("preview-video");
  const playIcon = document.getElementById("preview-play-icon");
  const muteBtn = document.getElementById("preview-mute-btn");
  const muteIcon = document.getElementById("preview-mute-icon");
  const timeEl = document.getElementById("preview-time");
  const fillEl = document.getElementById("preview-bar-fill");
  if (!vidEl) return;

  const isPaused = vidEl.paused;
  if (playIcon) playIcon.innerHTML = isPaused ? PLAY_SVG : PAUSE_SVG;

  const cap = (isFinite(vidEl.duration) && vidEl.duration > 0)
    ? Math.min(PREVIEW_MAX_SECONDS, vidEl.duration)
    : PREVIEW_MAX_SECONDS;
  const cur = Math.min(cap, vidEl.currentTime || 0);
  if (timeEl) timeEl.textContent = `${formatPreviewSeconds(cur)} / ${formatPreviewSeconds(cap)}`;
  if (fillEl) fillEl.style.width = `${cap > 0 ? Math.min(100, (cur / cap) * 100) : 0}%`;

  if (muteBtn && muteIcon) {
    const muted = vidEl.muted && (!previewState.hasAudioTrack || !document.getElementById("preview-audio")?.src || document.getElementById("preview-audio").muted);
    muteIcon.innerHTML = muted ? MUTED_SVG : SOUND_SVG;
  }
}

function initPreviewPlayer() {
  const dialog = document.getElementById("preview-dialog");
  const closeBtn = document.getElementById("close-preview-btn");
  const vidEl = document.getElementById("preview-video");
  const audEl = document.getElementById("preview-audio");
  const playBtn = document.getElementById("preview-play-btn");
  const muteBtn = document.getElementById("preview-mute-btn");
  const scrubber = document.getElementById("preview-scrubber-track");
  const downloadBtn = document.getElementById("preview-download-btn");

  if (!dialog) return;

  if (closeBtn) closeBtn.addEventListener("click", closeVideoPreview);
  dialog.addEventListener("click", (e) => {
    if (e.target === dialog) closeVideoPreview();
  });
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && !dialog.classList.contains("hidden")) {
      closeVideoPreview();
    }
  });

  if (playBtn && vidEl) {
    playBtn.addEventListener("click", () => {
      if (vidEl.paused) {
        vidEl.play().catch(() => {});
        if (audEl && audEl.src) {
          audEl.currentTime = vidEl.currentTime;
          audEl.play().catch(() => {});
        }
      } else {
        vidEl.pause();
        if (audEl && audEl.src) audEl.pause();
      }
      updatePreviewPlaybackUI();
    });
  }

  if (muteBtn && vidEl) {
    muteBtn.addEventListener("click", () => {
      if (audEl && audEl.src) {
        audEl.muted = !audEl.muted;
        vidEl.muted = true; // video track has no/duplicate audio when separate audio track exists
      } else {
        vidEl.muted = !vidEl.muted;
      }
      updatePreviewPlaybackUI();
    });
  }

  if (scrubber && vidEl) {
    scrubber.addEventListener("click", (e) => {
      const rect = scrubber.getBoundingClientRect();
      const ratio = Math.max(0, Math.min(1, (e.clientX - rect.left) / (rect.width || 1)));
      const cap = (isFinite(vidEl.duration) && vidEl.duration > 0)
        ? Math.min(PREVIEW_MAX_SECONDS, vidEl.duration)
        : PREVIEW_MAX_SECONDS;
      const targetTime = ratio * cap;
      vidEl.currentTime = targetTime;
      if (audEl && audEl.src) audEl.currentTime = targetTime;
      updatePreviewPlaybackUI();
    });
  }

  if (vidEl) {
    vidEl.addEventListener("timeupdate", () => {
      const cap = (isFinite(vidEl.duration) && vidEl.duration > 0)
        ? Math.min(PREVIEW_MAX_SECONDS, vidEl.duration)
        : PREVIEW_MAX_SECONDS;
      if (vidEl.currentTime >= cap) {
        vidEl.currentTime = 0;
        if (audEl && audEl.src) audEl.currentTime = 0;
      } else if (audEl && audEl.src && !audEl.paused && Math.abs(audEl.currentTime - vidEl.currentTime) > 0.35) {
        audEl.currentTime = vidEl.currentTime;
      }
      updatePreviewPlaybackUI();
    });
    vidEl.addEventListener("play", updatePreviewPlaybackUI);
    vidEl.addEventListener("pause", updatePreviewPlaybackUI);
    vidEl.addEventListener("loadedmetadata", updatePreviewPlaybackUI);
  }

  if (downloadBtn) {
    downloadBtn.addEventListener("click", () => {
      const v = previewState.videoData;
      closeVideoPreview();
      if (!v) return;
      if (isSelectQualityCard(v)) {
        handleMultiQualityCardClick(v);
      } else if (v.audioUrl) {
        startCombinedMediaDownload(v);
      } else {
        startDirectDownload(v);
      }
    });
  }
}

async function preparePreviewDnr(url) {
  if (!activeTabId || !url || !url.startsWith("http")) return;
  await new Promise((resolve) => {
    chrome.runtime.sendMessage({ action: "prepare_preview_dnr", tabId: activeTabId, url }, () => {
      void chrome.runtime.lastError;
      resolve();
    });
  });
}

async function fetchProxyRangeBlob(url, frameId = null, maxBytes = 2621440) {
  if (!activeTabId) throw new Error("No active tab");
  return await new Promise((resolve, reject) => {
    const requestId = Math.random().toString(36).substring(2, 14);
    const timer = setTimeout(() => {
      chrome.runtime.onMessage.removeListener(onResp);
      reject(new Error("Preview fetch timed out"));
    }, 8000);

    const onResp = async (msg) => {
      if (msg.action === "proxy_fetch_response" && msg.requestId === requestId) {
        clearTimeout(timer);
        chrome.runtime.onMessage.removeListener(onResp);
        if (!msg.success) {
          reject(new Error(msg.error || "Proxy fetch failed"));
          return;
        }
        try {
          let bytes;
          if (msg.responseType === "arraybuffer" && msg.data) {
            bytes = new Uint8Array(msg.data);
          } else {
            const res = await fetch(`data:application/octet-stream;base64,${msg.data}`);
            bytes = new Uint8Array(await res.arrayBuffer());
          }
          resolve(new Blob([bytes], { type: "video/mp4" }));
        } catch (err) {
          reject(err);
        }
      }
    };
    chrome.runtime.onMessage.addListener(onResp);
    chrome.runtime.sendMessage({
      action: "background_proxy_fetch",
      tabId: activeTabId,
      frameId,
      url,
      responseType: "arraybuffer",
      requestId,
      options: { headers: { Range: `bytes=0-${maxBytes - 1}` } }
    }, (ack) => {
      if (chrome.runtime.lastError || (ack && !ack.success)) {
        clearTimeout(timer);
        chrome.runtime.onMessage.removeListener(onResp);
        reject(new Error(chrome.runtime.lastError?.message || ack?.error || "Proxy init failed"));
      }
    });
  });
}

async function fetchStoryboardFrames(url) {
  if (!activeTabId) return [];
  return await new Promise((resolve) => {
    chrome.tabs.sendMessage(activeTabId, { action: "get_video_storyboard", url }, (res) => {
      if (chrome.runtime.lastError || !res || !Array.isArray(res.frames)) {
        resolve([]);
      } else {
        resolve(res.frames);
      }
    });
  });
}

function showPreviewStoryboard(frames, token, metaText) {
  if (token !== previewState.token) return false;
  const loadingEl = document.getElementById("preview-loading");
  const errorEl = document.getElementById("preview-error");
  const imgEl = document.getElementById("preview-storyboard-img");
  const controlsEl = document.getElementById("preview-controls");
  const metaEl = document.getElementById("preview-meta");
  if (!frames || frames.length === 0 || !imgEl) return false;

  loadingEl.classList.add("hidden");
  errorEl.classList.add("hidden");
  controlsEl.classList.add("hidden");
  imgEl.src = frames[0];
  imgEl.classList.remove("hidden");
  if (metaEl) metaEl.textContent = metaText || (frames.length > 1 ? `Frame preview (${frames.length} frames)` : "Frame preview");

  if (frames.length > 1) {
    let idx = 0;
    previewState.storyboardTimer = setInterval(() => {
      if (token !== previewState.token) return;
      idx = (idx + 1) % frames.length;
      imgEl.src = frames[idx];
    }, 1100);
  }
  return true;
}

function attachPlayableMedia(videoSrc, audioSrc, token, metaText) {
  return new Promise((resolve, reject) => {
    if (token !== previewState.token) return reject(new Error("Cancelled"));
    const vidEl = document.getElementById("preview-video");
    const audEl = document.getElementById("preview-audio");
    const loadingEl = document.getElementById("preview-loading");
    const errorEl = document.getElementById("preview-error");
    const controlsEl = document.getElementById("preview-controls");
    const metaEl = document.getElementById("preview-meta");

    let settled = false;
    const timeout = setTimeout(() => {
      if (settled) return;
      settled = true;
      reject(new Error("Preview stream timed out"));
    }, 7000);

    const onReady = () => {
      if (settled || token !== previewState.token) return;
      settled = true;
      clearTimeout(timeout);
      vidEl.removeEventListener("loadeddata", onReady);
      vidEl.removeEventListener("error", onFail);
      loadingEl.classList.add("hidden");
      errorEl.classList.add("hidden");
      vidEl.classList.remove("hidden");
      controlsEl.classList.remove("hidden");
      if (metaEl) metaEl.textContent = metaText;
      vidEl.currentTime = 0;
      vidEl.muted = true;
      if (audioSrc && audEl) {
        audEl.src = audioSrc;
        audEl.muted = true;
        audEl.currentTime = 0;
        audEl.play().catch(() => {});
      }
      vidEl.play().catch(() => {});
      updatePreviewPlaybackUI();
      resolve();
    };

    const onFail = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      vidEl.removeEventListener("loadeddata", onReady);
      vidEl.removeEventListener("error", onFail);
      reject(new Error("Video stream failed to decode"));
    };

    vidEl.addEventListener("loadeddata", onReady);
    vidEl.addEventListener("error", onFail);
    vidEl.src = videoSrc;
    vidEl.load();
  });
}

async function openVideoPreview(video) {
  if (!video) return;
  cleanupPreviewResources();
  const token = previewState.token;
  previewState.videoData = video;
  previewState.hasAudioTrack = !!(video.audioUrl || video.type === "hls" || video.hasAudio !== false);

  const dialog = document.getElementById("preview-dialog");
  const titleEl = document.getElementById("preview-title");
  const badgeEl = document.getElementById("preview-badge");
  const loadingEl = document.getElementById("preview-loading");
  const loadingTextEl = document.getElementById("preview-loading-text");
  const errorEl = document.getElementById("preview-error");
  const errorTextEl = document.getElementById("preview-error-text");
  const controlsEl = document.getElementById("preview-controls");
  const metaEl = document.getElementById("preview-meta");
  const downloadBtn = document.getElementById("preview-download-btn");

  const displayTitle = (video.pageTitle && video.pageTitle !== "Video Stream")
    ? video.pageTitle
    : (video.title || getFilenameFromUrl(video.url) || "Video Preview");

  if (titleEl) titleEl.textContent = displayTitle;
  if (badgeEl) badgeEl.textContent = String(video.type || "video").toUpperCase();
  if (metaEl) metaEl.textContent = "Preparing short preview (up to 8s)...";
  if (downloadBtn) downloadBtn.textContent = isSelectQualityCard(video) ? "Select Quality" : "Download";

  loadingEl.classList.remove("hidden");
  errorEl.classList.add("hidden");
  controlsEl.classList.add("hidden");
  if (loadingTextEl) loadingTextEl.textContent = "Loading short preview...";
  dialog.classList.remove("hidden");

  try {
    if (video.type === "hls") {
      if (loadingTextEl) loadingTextEl.textContent = "Fetching first HLS segments...";
      await preparePreviewDnr(video.url);
      const qualities = await parseM3U8(video.url, activeTabId, video.frameId);
      if (token !== previewState.token) return;
      const sorted = [...qualities].sort((a, b) => (parseInt(a.quality) || a.bandwidth || 0) - (parseInt(b.quality) || b.bandwidth || 0));
      const chosen = sorted.find((q) => (parseInt(q.quality) || 0) >= 360) || sorted[0];
      const streamUrl = chosen ? chosen.url : video.url;
      const audioUrl = chosen ? (chosen.audioUrl || null) : null;
      const label = chosen ? chosen.quality : "Auto";

      const loader = new HlsDownloader(streamUrl, null, audioUrl, activeTabId, video.frameId, 2);
      previewState.hlsDownloader = loader;
      const result = await loader.start();
      if (token !== previewState.token) return;
      previewState.hlsDownloader = null;

      const blobUrl = registerPreviewObjectUrl(URL.createObjectURL(result.blob));
      await attachPlayableMedia(blobUrl, null, token, `HLS ${label} · short clip preview`);
      return;
    }

    let directUrl = video.url;
    let audioUrl = video.audioUrl || null;

    if (video.type === "youtube" && Array.isArray(video.qualities)) {
      const prog = video.qualities.find((q) => q.isProgressive && q.videoUrl) || video.qualities.find((q) => q.videoUrl);
      if (prog) {
        directUrl = prog.videoUrl;
        audioUrl = prog.audioUrl || null;
      }
    }

    if (directUrl && directUrl.startsWith("http") && video.type !== "ytdlp") {
      await preparePreviewDnr(directUrl);
      if (audioUrl) await preparePreviewDnr(audioUrl);
      if (token !== previewState.token) return;

      try {
        await attachPlayableMedia(directUrl, audioUrl, token, "Short clip preview (up to 8s)");
        return;
      } catch (streamErr) {
        if (token !== previewState.token) return;
        console.warn("[Preview] Direct stream playback failed, trying proxy byte-range:", streamErr.message);
        if (loadingTextEl) loadingTextEl.textContent = "Buffering clip via tab session...";
        try {
          const videoBlob = await fetchProxyRangeBlob(directUrl, video.frameId);
          if (token !== previewState.token) return;
          const vUrl = registerPreviewObjectUrl(URL.createObjectURL(videoBlob));
          let aUrl = null;
          if (audioUrl) {
            try {
              const audioBlob = await fetchProxyRangeBlob(audioUrl, video.frameId, 524288);
              aUrl = registerPreviewObjectUrl(URL.createObjectURL(audioBlob));
            } catch (e) {}
          }
          await attachPlayableMedia(vUrl, aUrl, token, "Short clip preview (buffered)");
          return;
        } catch (proxyErr) {
          console.warn("[Preview] Proxy range playback failed, falling back to storyboard:", proxyErr.message);
        }
      }
    }

    if (loadingTextEl) loadingTextEl.textContent = "Capturing frame preview...";
    const frames = await fetchStoryboardFrames(directUrl || activeTabUrl);
    if (token !== previewState.token) return;

    if (frames.length === 0 && video.thumbnail) {
      frames.push(video.thumbnail);
    }

    if (showPreviewStoryboard(frames, token, frames.length > 1 ? `Storyboard preview (${frames.length} frames)` : "Snapshot from active tab")) {
      return;
    }

    throw new Error("Could not load a preview for this video.");
  } catch (err) {
    if (token !== previewState.token) return;
    loadingEl.classList.add("hidden");
    controlsEl.classList.add("hidden");
    errorEl.classList.remove("hidden");
    if (errorTextEl) errorTextEl.textContent = err.message || "Preview unavailable for this stream.";
    if (metaEl) metaEl.textContent = "Try downloading or playing on the page";
  }
}

// ------------------------------------------------------------- Hover Preview
// Hovering a card's thumbnail or title opens a floating preview that plays muted
// and loops the first few seconds, with a sound toggle.  Sources are resolved the
// same way as the click preview; resolved sources are cached per card so hovering
// the same card again starts instantly.
const HOVER_OPEN_DELAY_MS = 380;
const HOVER_CLOSE_GRACE_MS = 200;
const hoverPreview = {
  el: null, vid: null, aud: null, soundBtn: null, fill: null, loading: null, error: null,
  info: null, videoData: null, openTimer: null, closeTimer: null, token: 0, hasAudio: false
};
const hoverSourceCache = new WeakMap();

function hoverPreviewSupported(v) {
  return !!v && v.type !== "spotify" && v.type !== "ytdlp";
}

function ensureHoverPreviewEl() {
  if (hoverPreview.el) return hoverPreview.el;
  const el = document.createElement("div");
  el.className = "hover-preview hidden";
  el.innerHTML = `
    <video class="hover-preview-video" muted playsinline preload="auto"></video>
    <img class="hover-preview-still hidden" alt="" draggable="false">
    <audio class="hover-preview-audio" preload="auto"></audio>
    <div class="hover-preview-state hover-preview-loading"><div class="preview-spinner"></div></div>
    <div class="hover-preview-state hover-preview-error hidden">Preview unavailable</div>
    <button type="button" class="hover-preview-sound hidden" aria-label="Unmute preview" title="Unmute">
      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${MUTED_SVG}</svg>
    </button>
    <div class="hover-preview-bar"><div class="hover-preview-bar-fill"></div></div>
  `;
  document.body.appendChild(el);
  Object.assign(hoverPreview, {
    el,
    vid: el.querySelector(".hover-preview-video"),
    aud: el.querySelector(".hover-preview-audio"),
    soundBtn: el.querySelector(".hover-preview-sound"),
    fill: el.querySelector(".hover-preview-bar-fill"),
    loading: el.querySelector(".hover-preview-loading"),
    error: el.querySelector(".hover-preview-error"),
    still: el.querySelector(".hover-preview-still")
  });

  el.addEventListener("mouseenter", () => clearTimeout(hoverPreview.closeTimer));
  el.addEventListener("mouseleave", (e) => {
    if (hoverPreview.info && e.relatedTarget && hoverPreview.info.contains(e.relatedTarget)) return;
    scheduleHoverPreviewClose();
  });
  // Clicking the preview itself opens the full preview dialog.
  el.addEventListener("click", (e) => {
    if (e.target.closest(".hover-preview-sound")) return;
    const v = hoverPreview.videoData;
    closeHoverPreview();
    if (v) openVideoPreview(v);
  });
  hoverPreview.soundBtn.addEventListener("click", (e) => {
    e.stopPropagation();
    toggleHoverPreviewSound();
  });

  const { vid, aud } = hoverPreview;
  vid.addEventListener("timeupdate", () => {
    const cap = (isFinite(vid.duration) && vid.duration > 0) ? Math.min(PREVIEW_MAX_SECONDS, vid.duration) : PREVIEW_MAX_SECONDS;
    if (vid.currentTime >= cap - 0.05) {
      // Loop: hold the audio, rewind both, resume audio once its seek has landed.
      if (aud.src) aud.pause();
      vid.currentTime = 0;
    } else if (aud.src && !aud.paused && !aud.seeking) {
      // Keep the separate audio stream locked to the picture: re-align on a big
      // drift, otherwise nudge the playback rate so lip-sync converges smoothly.
      // The correction is applied to the picture (a brief, invisible speed change)
      // rather than the sound, which would audibly warp.
      const drift = aud.currentTime - vid.currentTime;
      const ad = Math.abs(drift);
      if (ad > 0.6) { vid.playbackRate = 1; resyncHoverAudio(); }
      else if (ad > 0.15) vid.playbackRate = drift > 0 ? 1.25 : 0.8;
      else if (ad > 0.03) vid.playbackRate = drift > 0 ? 1.08 : 0.92;
      else vid.playbackRate = 1;
    }
    hoverPreview.fill.style.width = `${Math.min(100, (vid.currentTime / cap) * 100)}%`;
    // A stream with no separate audio track and no decoded audio has nothing to unmute.
    if (!aud.src && vid.currentTime > 1 && vid.webkitAudioDecodedByteCount === 0 && hoverPreview.hasAudio) {
      hoverPreview.hasAudio = false;
      updateHoverSoundButton();
    }
  });
  vid.addEventListener("ended", () => { vid.currentTime = 0; vid.play().catch(() => {}); });
  vid.addEventListener("seeked", () => { if (aud.src && !hoverPreview.resyncing) resyncHoverAudio(); });
  vid.addEventListener("pause", () => { if (aud.src && !hoverPreview.resyncing) aud.pause(); });
  vid.addEventListener("play", () => {
    if (!aud.src || hoverPreview.resyncing) return;
    if (Math.abs(aud.currentTime - vid.currentTime) > 0.15) resyncHoverAudio();
    else aud.play().catch(() => {});
  });
  return el;
}

// Separate audio (Instagram/DASH) has to be started in step with the picture:
// hold both, seek the audio to the video's time, then start them together.
function resyncHoverAudio() {
  const { vid, aud } = hoverPreview;
  if (!aud.src || hoverPreview.resyncing) return;
  const token = hoverPreview.token;
  const resume = !vid.paused;
  hoverPreview.resyncing = true;
  vid.pause();
  aud.pause();
  vid.playbackRate = 1;
  let started = false;
  const go = async () => {
    if (started) return;
    started = true;
    clearTimeout(guard);
    aud.removeEventListener("seeked", go);
    if (token !== hoverPreview.token || !resume) { hoverPreview.resyncing = false; return; }
    // Audio output takes a moment to start; start the picture once it really has.
    await aud.play().catch(() => {});
    if (token !== hoverPreview.token) return;
    await vid.play().catch(() => {});
    hoverPreview.resyncing = false;
  };
  const guard = setTimeout(go, 1500);   // never leave the preview frozen
  aud.addEventListener("seeked", go);
  aud.currentTime = vid.currentTime;
}

function isHoverPreviewMuted() {
  const { vid, aud } = hoverPreview;
  return aud.src ? aud.muted : vid.muted;
}

function updateHoverSoundButton() {
  const btn = hoverPreview.soundBtn;
  if (!btn) return;
  if (!hoverPreview.hasAudio) {
    btn.disabled = true;
    btn.title = "This video has no sound";
    btn.setAttribute("aria-label", btn.title);
    btn.querySelector("svg").innerHTML = MUTED_SVG;
    return;
  }
  const muted = isHoverPreviewMuted();
  btn.disabled = false;
  btn.title = muted ? "Unmute" : "Mute";
  btn.setAttribute("aria-label", muted ? "Unmute preview" : "Mute preview");
  btn.classList.toggle("is-unmuted", !muted);
  btn.querySelector("svg").innerHTML = muted ? MUTED_SVG : SOUND_SVG;
}

function toggleHoverPreviewSound() {
  const { vid, aud } = hoverPreview;
  if (!hoverPreview.hasAudio) return;
  if (aud.src) {
    vid.muted = true;               // the separate audio stream carries the sound
    aud.muted = !aud.muted;
    if (!aud.muted) resyncHoverAudio();
  } else {
    vid.muted = !vid.muted;
  }
  updateHoverSoundButton();
}

function guessAspect(v, info) {
  const m = String(v.resolution || "").match(/(\d{3,4})\s*[x×]\s*(\d{3,4})/);
  if (m) return Number(m[1]) / Number(m[2]);
  const img = info && info.querySelector(".video-preview-image");
  if (img && img.naturalWidth && img.naturalHeight) return img.naturalWidth / img.naturalHeight;
  return 16 / 9;
}

function positionHoverPreview(aspect) {
  const { el, info } = hoverPreview;
  if (!el || !info) return;
  const ar = aspect > 0 ? aspect : 16 / 9;
  const margin = 8, gap = 6;
  const maxW = Math.min(300, window.innerWidth - margin * 2);
  const maxH = Math.min(280, window.innerHeight - margin * 2);
  let w = Math.min(maxW, maxH * ar);
  let h = w / ar;
  const r = info.getBoundingClientRect();
  let top = r.bottom + gap;
  if (top + h > window.innerHeight - margin) top = r.top - gap - h;
  if (top < margin) top = Math.max(margin, window.innerHeight - margin - h);
  const left = Math.min(Math.max(r.left, margin), window.innerWidth - margin - w);
  Object.assign(el.style, { width: `${Math.round(w)}px`, height: `${Math.round(h)}px`, top: `${Math.round(top)}px`, left: `${Math.round(left)}px` });
}

// When the clip itself can't be streamed, show frames captured from the page
// (or the thumbnail) instead of an error.
async function showHoverStill(v, token) {
  const { still, loading, error, soundBtn } = hoverPreview;
  if (!still) return false;
  let frames = [];
  try {
    frames = await Promise.race([
      fetchStoryboardFrames(v.url || activeTabUrl),
      new Promise((r) => setTimeout(() => r([]), 3000))
    ]);
  } catch (e) {}
  if (token !== hoverPreview.token) return true;
  frames = (frames || []).filter(Boolean);
  if (!frames.length && v.thumbnail) frames = [v.thumbnail];
  if (!frames.length) return false;
  let idx = 0;
  still.onload = () => {
    if (token === hoverPreview.token && still.naturalWidth && still.naturalHeight) {
      positionHoverPreview(still.naturalWidth / still.naturalHeight);
    }
  };
  still.src = frames[0];
  still.classList.remove("hidden");
  loading.classList.add("hidden");
  error.classList.add("hidden");
  soundBtn.classList.add("hidden");
  clearInterval(hoverPreview.stillTimer);
  if (frames.length > 1) {
    hoverPreview.stillTimer = setInterval(() => {
      if (token !== hoverPreview.token) return clearInterval(hoverPreview.stillTimer);
      idx = (idx + 1) % frames.length;
      still.src = frames[idx];
    }, 900);
  }
  return true;
}

function waitForMediaReady(el, src, timeoutMs = 6000) {
  return new Promise((resolve, reject) => {
    const done = (ok, err) => {
      clearTimeout(timer);
      el.removeEventListener("loadeddata", onOk);
      el.removeEventListener("error", onErr);
      ok ? resolve() : reject(err);
    };
    const onOk = () => done(true);
    const onErr = () => done(false, new Error("Media failed to load"));
    const timer = setTimeout(() => done(false, new Error("Media timed out")), timeoutMs);
    el.addEventListener("loadeddata", onOk);
    el.addEventListener("error", onErr);
    el.src = src;
    el.load();
  });
}

// Loads a playable source into the hover <video>/<audio>.  Returns true when playing.
async function loadHoverPreviewMedia(v, token) {
  const { vid, aud } = hoverPreview;
  const alive = () => token === hoverPreview.token;
  const cached = hoverSourceCache.get(v);
  if (cached) {
    await waitForMediaReady(vid, cached.videoSrc);
    if (cached.audioSrc) aud.src = cached.audioSrc;
    return true;
  }

  if (v.type === "hls") {
    await preparePreviewDnr(v.url);
    const qualities = await parseM3U8(v.url, activeTabId, v.frameId);
    if (!alive()) return false;
    const sorted = [...qualities].sort((a, b) => (parseInt(a.quality) || a.bandwidth || 0) - (parseInt(b.quality) || b.bandwidth || 0));
    const chosen = sorted.find((q) => (parseInt(q.quality) || 0) >= 360) || sorted[0];
    const loader = new HlsDownloader(chosen ? chosen.url : v.url, null, chosen ? (chosen.audioUrl || null) : null, activeTabId, v.frameId, 2);
    hoverPreview.loader = loader;
    const result = await loader.start();
    hoverPreview.loader = null;
    if (!alive()) return false;
    const src = URL.createObjectURL(result.blob);
    hoverSourceCache.set(v, { videoSrc: src, audioSrc: null });
    await waitForMediaReady(vid, src);
    return true;
  }

  let videoUrl = v.url;
  let audioUrl = v.audioUrl || null;
  if (v.type === "youtube" && Array.isArray(v.qualities)) {
    const prog = v.qualities.find((q) => q.isProgressive && q.videoUrl) || v.qualities.find((q) => q.videoUrl);
    if (prog) { videoUrl = prog.videoUrl; audioUrl = prog.audioUrl || null; }
  }
  if (!videoUrl) return false;
  if (videoUrl.startsWith("http")) {
    await preparePreviewDnr(videoUrl);
    if (audioUrl) await preparePreviewDnr(audioUrl);
  }
  if (!alive()) return false;
  try {
    // A CDN that is going to refuse usually does so at once; don't sit on a
    // stalled request before trying the page-session fallback.
    await waitForMediaReady(vid, videoUrl, videoUrl.startsWith("http") ? 3500 : 6000);
    hoverSourceCache.set(v, { videoSrc: videoUrl, audioSrc: audioUrl });
    if (audioUrl) aud.src = audioUrl;
    return true;
  } catch (err) {
    if (!alive() || !videoUrl.startsWith("http")) throw err;
    // Some CDNs only serve the file inside the page's session: fetch the first
    // few MB through the tab, like the click preview does.
    const vBlob = await fetchProxyRangeBlob(videoUrl, v.frameId);
    if (!alive()) return false;
    const vSrc = URL.createObjectURL(vBlob);
    let aSrc = null;
    if (audioUrl) {
      try { aSrc = URL.createObjectURL(await fetchProxyRangeBlob(audioUrl, v.frameId, 524288)); } catch (e) {}
    }
    hoverSourceCache.set(v, { videoSrc: vSrc, audioSrc: aSrc });
    await waitForMediaReady(vid, vSrc);
    if (aSrc) aud.src = aSrc;
    return true;
  }
}

async function openHoverPreview(info, v) {
  ensureHoverPreviewEl();
  resetHoverPreviewMedia();
  const token = ++hoverPreview.token;
  const { el, vid, aud, loading, error, soundBtn } = hoverPreview;
  hoverPreview.info = info;
  hoverPreview.videoData = v;
  hoverPreview.hasAudio = !!(v.audioUrl || v.type === "hls" || v.type === "youtube" || v.hasAudio !== false);
  vid.muted = true;
  aud.muted = true;
  loading.classList.remove("hidden");
  error.classList.add("hidden");
  soundBtn.classList.add("hidden");
  hoverPreview.fill.style.width = "0%";
  positionHoverPreview(guessAspect(v, info));
  el.classList.remove("hidden");
  requestAnimationFrame(() => el.classList.add("is-open"));

  try {
    const ok = await loadHoverPreviewMedia(v, token);
    if (!ok || token !== hoverPreview.token) return;
    if (vid.videoWidth && vid.videoHeight) positionHoverPreview(vid.videoWidth / vid.videoHeight);
    if (!aud.src && hoverPreview.hasAudio && v.audioUrl) hoverPreview.hasAudio = false;  // separate audio could not be loaded
    loading.classList.add("hidden");
    soundBtn.classList.remove("hidden");
    updateHoverSoundButton();
    vid.currentTime = 0;
    await vid.play().catch(() => {});
  } catch (err) {
    if (token !== hoverPreview.token) return;
    console.warn("[HoverPreview]", err && err.message);
    resetHoverPreviewMedia();
    if (await showHoverStill(v, token)) return;
    if (token !== hoverPreview.token) return;
    loading.classList.add("hidden");
    error.classList.remove("hidden");
  }
}

function resetHoverPreviewMedia() {
  const { vid, aud } = hoverPreview;
  hoverPreview.resyncing = false;
  clearInterval(hoverPreview.stillTimer);
  if (hoverPreview.still) {
    hoverPreview.still.onload = null;
    hoverPreview.still.classList.add("hidden");
    hoverPreview.still.removeAttribute("src");
  }
  if (vid) vid.playbackRate = 1;
  if (hoverPreview.loader) {
    try { hoverPreview.loader.cancel(); } catch (e) {}
    hoverPreview.loader = null;
  }
  for (const m of [vid, aud]) {
    if (!m) continue;
    m.pause();
    m.removeAttribute("src");
    m.load();
  }
}

function closeHoverPreview() {
  clearTimeout(hoverPreview.openTimer);
  clearTimeout(hoverPreview.closeTimer);
  hoverPreview.token++;
  if (!hoverPreview.el) return;
  resetHoverPreviewMedia();
  hoverPreview.el.classList.remove("is-open");
  hoverPreview.el.classList.add("hidden");
  hoverPreview.info = null;
  hoverPreview.videoData = null;
}

function scheduleHoverPreviewClose() {
  clearTimeout(hoverPreview.openTimer);
  clearTimeout(hoverPreview.closeTimer);
  hoverPreview.closeTimer = setTimeout(closeHoverPreview, HOVER_CLOSE_GRACE_MS);
}

function initHoverPreview() {
  document.addEventListener("mouseover", (e) => {
    const info = e.target.closest && e.target.closest(".video-card .video-info");
    if (!info) return;
    const card = info.closest(".video-card");
    const v = card && card.videoData;
    if (!hoverPreviewSupported(v)) return;
    clearTimeout(hoverPreview.closeTimer);
    if (hoverPreview.info === info) return;            // already open or opening for this card
    clearTimeout(hoverPreview.openTimer);
    if (hoverPreview.info) closeHoverPreview();
    hoverPreview.pendingInfo = info;
    hoverPreview.openTimer = setTimeout(() => {
      if (hoverPreview.pendingInfo === info && info.isConnected) openHoverPreview(info, v);
    }, HOVER_OPEN_DELAY_MS);
  });
  document.addEventListener("mouseout", (e) => {
    const info = e.target.closest && e.target.closest(".video-card .video-info");
    if (!info) return;
    const to = e.relatedTarget;
    if (to && (info.contains(to) || (hoverPreview.el && hoverPreview.el.contains(to)))) return;
    if (hoverPreview.pendingInfo === info) hoverPreview.pendingInfo = null;
    scheduleHoverPreviewClose();
  });
  // Clicking a card (or opening the full preview) and scrolling the list close it.
  document.addEventListener("mousedown", (e) => {
    if (hoverPreview.el && !hoverPreview.el.contains(e.target)) closeHoverPreview();
  }, true);
  document.addEventListener("scroll", () => { if (hoverPreview.info) closeHoverPreview(); }, true);
  window.addEventListener("blur", closeHoverPreview);
}

// Run
document.addEventListener("DOMContentLoaded", initHoverPreview);
document.addEventListener("DOMContentLoaded", init);
