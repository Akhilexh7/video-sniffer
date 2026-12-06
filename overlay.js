// overlay.js
// An integrated download button stuck to every eligible video card on the page.
// Tapping a video's button opens a frosted-glass menu listing the original
// streams with audio detected for that video; picking one starts the download
// with the extension's own downloader.  Runs in every frame, so embedded players
// inside iframes get the button too.
(() => {
  if (window.__unvOverlayLoaded) return;
  window.__unvOverlayLoaded = true;

  const MIN_WIDTH = 160;
  const MIN_HEIGHT = 90;
  const DEFAULT_TRIGGER_SIZE = 34;
  const RING_R = 15.4;
  const RING_C = 2 * Math.PI * RING_R;

  const entries = new Map(); // video -> { video, rawParent, container, host, root, trigger, ringEl, ringCircle, hovered, hoverTimer, onEnter, onLeave, hoverTarget }
  let portalHost = null;
  let portalRoot = null;
  let popover = null;
  let toastEl = null;

  let activeEntry = null;       // video entry whose menu is open
  let downloadingEntry = null;  // video entry with an active download
  let menuOpen = false;
  let disabledHere = false;   // saved setting: button hidden on this site
  let overlayEnabled = true;  // saved setting: global overlay toggle
  let triggerSize = DEFAULT_TRIGGER_SIZE; // saved setting: button diameter in px (24..56)
  let showBgCircle = true;    // saved setting: show dark frosted circular background
  let iconStyle = "tray";     // saved setting: tray | arrow | circle
  let iconColor = "auto";     // saved setting: auto | white | dark
  let buttonOpacity = 100;    // saved setting: opacity percentage (30..100)
  let edgeOffset = 12;        // saved setting: corner margin in px (4..32)
  let overlayPosition = "top-right";      // saved setting: top-right | top-left | bottom-right | bottom-left
  let showOnHover = false;    // saved setting: reveal button only on hover
  let hiddenPending = false;  // user clicked "hide" in the open menu (Undo still possible)
  let theme = "system";

  // Menu state
  let options = [];
  let loading = false;
  let message = null;          // { text, error }
  let downloadingId = null;    // option id being downloaded
  let doneIds = new Set();
  let progress = null;
  let toastTimer = null;

  const siteKey = location.hostname.replace(/^www\./, "");

  // ---------------------------------------------------------------- settings
  const darkQuery = window.matchMedia ? window.matchMedia("(prefers-color-scheme: dark)") : null;
  if (darkQuery && darkQuery.addEventListener) darkQuery.addEventListener("change", () => applyTheme());

  function isDark() {
    if (theme === "dark") return true;
    if (theme === "light") return false;
    return darkQuery ? darkQuery.matches : true;
  }

  function applyTheme() {
    const dark = isDark();
    if (portalHost) portalHost.classList.toggle("dark", dark);
    for (const entry of entries.values()) {
      entry.host.classList.toggle("dark", dark);
    }
  }

  // ---------------------------------------------------------------- styles
  // Monochrome frosted glass, no gradients (matches the popup design).
  const TOKENS = `
    :host {
      all: initial;
      --glass-surface: rgba(255, 255, 255, 0.72);
      --glass-border: rgba(0, 0, 0, 0.09);
      --glass-specular: inset 0 1px 0 0 rgba(255, 255, 255, 0.85);
      --glass-shadow: 0 24px 48px -12px rgba(0, 0, 0, 0.14), 0 4px 12px -2px rgba(0, 0, 0, 0.05);
      --segment-track: rgba(0, 0, 0, 0.05);
      --segment-thumb: #ffffff;
      --segment-thumb-shadow: 0 1px 3px rgba(0, 0, 0, 0.1), 0 0 0 0.5px rgba(0, 0, 0, 0.05);
      --row-hover: rgba(0, 0, 0, 0.04);
      --row-active: rgba(0, 0, 0, 0.07);
      --row-fill: rgba(0, 0, 0, 0.075);
      --pill-bg: rgba(0, 0, 0, 0.05);
      --pill-ink: #52525b;
      --primary-ink: #111113;
      --secondary-ink: #6e6e73;
      --tertiary-ink: #8e8e93;
      --divider: rgba(0, 0, 0, 0.06);
      --icon-btn-bg: rgba(0, 0, 0, 0.05);
      --icon-btn-hover: rgba(0, 0, 0, 0.1);
      --danger-ink: #b42318;
    }
    :host(.dark) {
      --glass-surface: rgba(20, 20, 23, 0.72);
      --glass-border: rgba(255, 255, 255, 0.12);
      --glass-specular: inset 0 1px 0 0 rgba(255, 255, 255, 0.14);
      --glass-shadow: 0 28px 60px -12px rgba(0, 0, 0, 0.65), 0 4px 16px -2px rgba(0, 0, 0, 0.4);
      --segment-track: rgba(255, 255, 255, 0.06);
      --segment-thumb: rgba(255, 255, 255, 0.13);
      --segment-thumb-shadow: 0 1px 3px rgba(0, 0, 0, 0.35), inset 0 1px 0 0 rgba(255, 255, 255, 0.12);
      --row-hover: rgba(255, 255, 255, 0.055);
      --row-active: rgba(255, 255, 255, 0.09);
      --row-fill: rgba(255, 255, 255, 0.11);
      --pill-bg: rgba(255, 255, 255, 0.07);
      --pill-ink: #a1a1aa;
      --primary-ink: #f5f5f7;
      --secondary-ink: #8e8e93;
      --tertiary-ink: #636366;
      --divider: rgba(255, 255, 255, 0.07);
      --icon-btn-bg: rgba(255, 255, 255, 0.07);
      --icon-btn-hover: rgba(255, 255, 255, 0.14);
      --danger-ink: #ff9b8f;
    }
    * { box-sizing: border-box; -webkit-font-smoothing: antialiased; }
    button { font: inherit; color: inherit; }
  `;

  const TRIGGER_STYLE = `
    ${TOKENS}
    .trigger {
      position: relative; width: var(--trigger-size, ${DEFAULT_TRIGGER_SIZE}px); height: var(--trigger-size, ${DEFAULT_TRIGGER_SIZE}px); border-radius: 50%;
      display: flex; align-items: center; justify-content: center; padding: 0; cursor: pointer; overflow: hidden;
      background-color: rgba(15, 15, 18, 0.38);
      -webkit-backdrop-filter: blur(12px); backdrop-filter: blur(12px);
      border: 0;
      outline: none;
      box-shadow: none;
      color: rgba(255, 255, 255, 0.92); pointer-events: auto;
      opacity: 0; transform: scale(0.9); visibility: hidden;
      transition: transform 0.2s cubic-bezier(0.22, 1, 0.36, 1), opacity 0.18s ease, visibility 0s linear 0.18s, background-color 0.2s ease;
    }
    .trigger.visible { opacity: var(--trigger-opacity, 1); transform: scale(1); visibility: visible; transition: transform 0.2s cubic-bezier(0.22, 1, 0.36, 1), opacity 0.18s ease, background-color 0.2s ease; }
    .trigger.visible:hover { opacity: 1; background-color: rgba(15, 15, 18, 0.58); transform: scale(1.04); }
    .trigger.visible:active { transform: scale(0.96); }
    .trigger.no-bg { background-color: transparent; -webkit-backdrop-filter: none; backdrop-filter: none; }
    .trigger.no-bg:hover { background-color: transparent; transform: scale(1.1); }
    .trigger.ink-white { color: rgba(255, 255, 255, 0.98); }
    .trigger.ink-dark { color: rgba(17, 17, 19, 0.92); }
    .trigger.no-bg .icon { filter: drop-shadow(0 1px 3px rgba(0, 0, 0, 0.65)); }
    .trigger.no-bg.ink-dark .icon { filter: drop-shadow(0 1px 2px rgba(255, 255, 255, 0.65)); }
    .trigger .icon { position: relative; z-index: 2; width: var(--trigger-icon-size, 14px); height: var(--trigger-icon-size, 14px); }
    .ring { position: absolute; inset: 0; width: 100%; height: 100%; transform: rotate(-90deg); pointer-events: none; opacity: 0; transition: opacity 0.22s ease; z-index: 1; }
    .ring.active { opacity: 1; animation: blink 1.6s ease-in-out infinite; }
    .ring circle { transition: stroke-dashoffset 0.16s linear; }
    @keyframes blink { 0%, 100% { opacity: 1; } 50% { opacity: 0.65; } }
  `;

  const PORTAL_STYLE = `
    ${TOKENS}
    .ui { font: 400 12px/1.35 -apple-system, BlinkMacSystemFont, "SF Pro Text", Inter, "Segoe UI", system-ui, sans-serif; color: var(--primary-ink); }

    /* Popover */
    .popover {
      position: fixed; z-index: 2147483647; width: 320px; max-width: calc(100vw - 16px); max-height: calc(100vh - 16px);
      display: flex; flex-direction: column; border-radius: 16px; overflow: hidden;
      background-color: var(--glass-surface);
      -webkit-backdrop-filter: blur(28px) saturate(160%); backdrop-filter: blur(28px) saturate(160%);
      border: 1px solid var(--glass-border);
      box-shadow: var(--glass-shadow), var(--glass-specular);
      pointer-events: auto;
      opacity: 0; transform: translateY(-6px) scale(0.97); visibility: hidden;
      transition: opacity 0.22s cubic-bezier(0.22, 1, 0.36, 1), transform 0.24s cubic-bezier(0.22, 1, 0.36, 1), visibility 0s linear 0.24s;
    }
    .popover.open { opacity: 1; transform: none; visibility: visible; transition: opacity 0.22s cubic-bezier(0.22, 1, 0.36, 1), transform 0.24s cubic-bezier(0.22, 1, 0.36, 1); }
    .head, .label-row, .foot { flex-shrink: 0; }
    .head { padding: 14px 14px 10px; display: flex; align-items: center; justify-content: space-between; gap: 8px; }
    .head-left { display: flex; align-items: center; gap: 8px; min-width: 0; }
    .head h2 { margin: 0; font-size: 14px; font-weight: 600; letter-spacing: -0.01em; color: var(--primary-ink); }
    .pill { padding: 2px 8px; font-size: 11px; font-weight: 500; border-radius: 999px; background: var(--pill-bg); color: var(--pill-ink); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; max-width: 180px; }
    .icon-btn { width: 28px; height: 28px; border-radius: 50%; border: 0; display: flex; align-items: center; justify-content: center; cursor: pointer; background: var(--icon-btn-bg); color: var(--secondary-ink); transition: background-color 0.16s, color 0.16s; flex-shrink: 0; }
    .icon-btn:hover { background: var(--icon-btn-hover); color: var(--primary-ink); }

    .label-row { padding: 4px 14px 6px; display: flex; align-items: center; justify-content: space-between; gap: 8px; }
    .micro { font-size: 11px; font-weight: 500; text-transform: uppercase; letter-spacing: 0.06em; color: var(--tertiary-ink); }
    .micro-right { font-size: 11px; font-weight: 500; color: var(--tertiary-ink); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; max-width: 160px; }

    .list { flex: 1; min-height: 0; padding: 0 8px 8px; display: flex; flex-direction: column; gap: 2px; max-height: 300px; overflow-y: auto; scrollbar-width: thin; }
    .group { padding: 8px 8px 2px; font-size: 10.5px; font-weight: 500; text-transform: uppercase; letter-spacing: 0.06em; color: var(--tertiary-ink); text-align: center; }
    .row { position: relative; overflow: hidden; width: 100%; padding: 10px 12px; border: 0; border-radius: 12px; background: none; cursor: pointer; display: flex; align-items: center; justify-content: center; text-align: center; transition: background-color 0.16s ease, transform 0.12s ease, opacity 0.16s; }
    .row:hover { background: var(--row-hover); }
    .row:active { background: var(--row-active); transform: scale(0.992); }
    .row:disabled { cursor: default; }
    .row.dim { opacity: 0.45; }
    .row .fill { position: absolute; inset: 0; background: var(--row-fill); transform: scaleX(0); transform-origin: left center; transition: transform 0.16s linear; pointer-events: none; will-change: transform; }
    .row .body { position: relative; z-index: 1; display: flex; flex-direction: column; align-items: center; gap: 2px; }
    .row .line { display: flex; align-items: center; gap: 8px; }
    .row .title { font-size: 13px; font-weight: 500; color: var(--primary-ink); }
    .badge { padding: 1px 6px; font-size: 10px; font-weight: 600; letter-spacing: 0.02em; border-radius: 4px; background: var(--pill-bg); color: var(--pill-ink); }
    .row .sub { font-size: 11px; color: var(--secondary-ink); }
    .num { font-variant-numeric: tabular-nums; }
    .strong { color: var(--primary-ink); font-weight: 500; }

    .msg { padding: 14px 16px 16px; text-align: center; color: var(--secondary-ink); font-size: 12px; line-height: 1.45; }
    .msg.error { color: var(--danger-ink); }
    .spinner { width: 14px; height: 14px; margin: 0 auto 8px; border-radius: 50%; border: 1.75px solid var(--divider); border-top-color: var(--primary-ink); animation: spin 0.8s linear infinite; }
    @keyframes spin { to { transform: rotate(360deg); } }

    .foot { padding: 10px 14px; border-top: 1px solid var(--divider); display: flex; align-items: center; justify-content: space-between; gap: 8px; }
    .foot-btn { display: flex; align-items: center; gap: 8px; border: 0; background: none; cursor: pointer; font-size: 12px; color: var(--secondary-ink); opacity: 0.75; transition: opacity 0.16s; padding: 0; }
    .foot-btn:hover { opacity: 1; }
    .foot-btn:hover span { text-decoration: underline; text-underline-offset: 2px; }
    .foot-btn svg { width: 14px; height: 14px; flex-shrink: 0; }
    .undo { font-size: 11px; font-weight: 500; padding: 2px 8px; border-radius: 6px; border: 0; cursor: pointer; background: var(--pill-bg); color: var(--primary-ink); }

    /* Toast */
    .toast {
      position: fixed; z-index: 2147483647; padding: 8px 14px; border-radius: 12px; display: flex; align-items: center; gap: 8px;
      font-size: 12px; font-weight: 500; color: var(--primary-ink);
      background-color: var(--glass-surface);
      -webkit-backdrop-filter: blur(28px) saturate(160%); backdrop-filter: blur(28px) saturate(160%);
      border: 1px solid var(--glass-border); box-shadow: var(--glass-shadow), var(--glass-specular);
      opacity: 0; transform: translateY(8px); pointer-events: none; transition: opacity 0.22s ease, transform 0.24s cubic-bezier(0.22, 1, 0.36, 1);
      max-width: 300px;
    }
    .toast.show { opacity: 1; transform: none; }
    .toast svg { width: 14px; height: 14px; flex-shrink: 0; }
  `;

  const DOWNLOAD_ICON_PATHS = {
    tray: `<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/>`,
    arrow: `<line x1="12" y1="4" x2="12" y2="19"/><polyline points="6 13 12 19 18 13"/>`,
    circle: `<circle cx="12" cy="12" r="9.5"/><polyline points="8.5 12 12 15.5 15.5 12"/><line x1="12" y1="8.5" x2="12" y2="15.5"/>`
  };

  function getDownloadIconSvg() {
    const paths = DOWNLOAD_ICON_PATHS[iconStyle] || DOWNLOAD_ICON_PATHS.tray;
    return `<svg class="icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round">${paths}</svg>`;
  }

  const ICONS = {
    download: getDownloadIconSvg(),
    close: `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>`,
    eyeOff: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><path d="M9.88 9.88a3 3 0 1 0 4.24 4.24"/><path d="M10.73 5.08A10.43 10.43 0 0 1 12 5c7 0 10 7 10 7a13.16 13.16 0 0 1-1.67 2.68"/><path d="M6.61 6.61A13.526 13.526 0 0 0 2 12s3 7 10 7a9.74 9.74 0 0 0 5.39-1.61"/><line x1="2" y1="2" x2="22" y2="22"/></svg>`,
    stop: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><line x1="9" y1="9" x2="15" y2="15"/><line x1="15" y1="9" x2="9" y2="15"/></svg>`,
    check: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"/></svg>`,
    alert: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><line x1="12" y1="8" x2="12" y2="12.5"/><line x1="12" y1="16" x2="12.01" y2="16"/></svg>`
  };

  // ---------------------------------------------------------------- portal (popover + toast)
  function ensurePortal() {
    if (portalHost && portalHost.isConnected) return;
    portalHost = document.createElement("unv-dl-portal");
    portalHost.style.cssText = "all: initial; position: fixed; top: 0; left: 0; width: 0; height: 0; z-index: 2147483647;";
    portalRoot = portalHost.attachShadow({ mode: "closed" });
    portalRoot.innerHTML = `<style>${PORTAL_STYLE}</style>
      <div class="ui">
        <section class="popover" role="dialog" aria-label="Download video options"></section>
        <div class="toast" role="status" aria-live="polite"></div>
      </div>`;
    popover = portalRoot.querySelector(".popover");
    toastEl = portalRoot.querySelector(".toast");

    // Keep clicks inside the popover from reaching the site's player.
    ["pointerdown", "mousedown", "mouseup", "click", "dblclick", "touchstart", "keydown"].forEach((type) => {
      portalHost.addEventListener(type, (e) => e.stopPropagation());
    });
    popover.addEventListener("click", onPopoverClick);
    applyTheme();
    attachPortal();
  }

  // In fullscreen only the fullscreen element is painted, so the portal must live inside it.
  function attachPortal() {
    if (!portalHost) return;
    const fs = document.fullscreenElement || document.webkitFullscreenElement;
    const parent = fs && fs.tagName !== "VIDEO" ? fs : document.documentElement;
    if (portalHost.parentNode !== parent) parent.appendChild(portalHost);
  }
  document.addEventListener("fullscreenchange", () => { attachPortal(); positionPortal(); });
  document.addEventListener("webkitfullscreenchange", () => { attachPortal(); positionPortal(); });

  // ---------------------------------------------------------------- per-video triggers
  function isEligible(video) {
    if (!video || !video.isConnected) return false;
    const r = video.getBoundingClientRect();
    if (r.width < MIN_WIDTH || r.height < MIN_HEIGHT) return false;
    const style = getComputedStyle(video);
    return style.visibility !== "hidden" && style.display !== "none" && parseFloat(style.opacity || "1") > 0.05;
  }

  function countEligibleVideos(el) {
    let count = 0;
    const list = el.querySelectorAll("video");
    for (let i = 0; i < list.length; i++) {
      if (isEligible(list[i])) {
        count++;
        if (count > 1) return count;
      }
    }
    return count;
  }

  function findContainer(video) {
    let el = video.parentElement;
    while (el && el !== document.documentElement && getComputedStyle(el).display === "inline") {
      el = el.parentElement;
    }
    if (!el || el === document.documentElement || el === document.body) {
      return document.body || document.documentElement;
    }

    const vb = video.getBoundingClientRect();
    let best = el;
    let cur = el.parentElement;
    // Climb to the single-video card/player root so the trigger sits above
    // internal video wrappers and sibling tap-shields / control overlays.
    while (cur && cur !== document.body && cur !== document.documentElement) {
      if (countEligibleVideos(cur) > 1) break;
      const cr = cur.getBoundingClientRect();
      const fitsCard =
        cr.width >= vb.width - 4 &&
        cr.height >= vb.height - 4 &&
        cr.width <= vb.width * 1.45 + 60 &&
        cr.height <= vb.height * 1.6 + 160;
      if (!fitsCard) break;
      if (getComputedStyle(cur).display !== "inline") best = cur;
      cur = cur.parentElement;
    }
    return best;
  }

  function prepareContainer(container) {
    if (container !== document.documentElement && container !== document.body && getComputedStyle(container).position === "static") {
      container.style.position = "relative";
    }
  }

  function lowestCommonAncestor(a, b) {
    const seen = new Set();
    let cur = a;
    while (cur) {
      seen.add(cur);
      cur = cur.parentElement;
    }
    cur = b;
    while (cur) {
      if (seen.has(cur)) return cur;
      cur = cur.parentElement;
    }
    return null;
  }

  function clampTriggerSize(val) {
    const num = Number(val);
    if (!isFinite(num) || num <= 0) return DEFAULT_TRIGGER_SIZE;
    return Math.max(24, Math.min(56, Math.round(num)));
  }

  function applyEntryAppearance(entry) {
    const iconSize = Math.max(10, Math.round(triggerSize * 0.44));
    entry.host.style.width = `${triggerSize}px`;
    entry.host.style.height = `${triggerSize}px`;
    entry.host.style.setProperty("--trigger-size", `${triggerSize}px`);
    entry.host.style.setProperty("--trigger-icon-size", `${iconSize}px`);
    entry.host.style.setProperty("--trigger-opacity", String(Math.max(0.3, Math.min(1, buttonOpacity / 100))));
    entry.trigger.classList.toggle("no-bg", !showBgCircle);
    entry.trigger.classList.toggle("ink-white", iconColor === "white");
    entry.trigger.classList.toggle("ink-dark", iconColor === "dark");
    const iconEl = entry.trigger.querySelector(".icon");
    if (iconEl) {
      iconEl.innerHTML = DOWNLOAD_ICON_PATHS[iconStyle] || DOWNLOAD_ICON_PATHS.tray;
    }
  }

  function applyAllSizes() {
    for (const entry of entries.values()) {
      applyEntryAppearance(entry);
      positionEntry(entry);
    }
    if (menuOpen && activeEntry) positionPortal();
  }

  function detachHoverListeners(entry) {
    if (!entry.hoverTarget) return;
    entry.hoverTarget.removeEventListener("pointerenter", entry.onEnter);
    entry.hoverTarget.removeEventListener("pointerleave", entry.onLeave);
    entry.host.removeEventListener("pointerenter", entry.onEnter);
    entry.host.removeEventListener("pointerleave", entry.onLeave);
    entry.hoverTarget = null;
  }

  function attachHoverListeners(entry) {
    detachHoverListeners(entry);
    const target = (entry.container === document.documentElement || entry.container === document.body)
      ? entry.video
      : entry.container;
    entry.hoverTarget = target;
    target.addEventListener("pointerenter", entry.onEnter, { passive: true });
    target.addEventListener("pointerleave", entry.onLeave, { passive: true });
    entry.host.addEventListener("pointerenter", entry.onEnter, { passive: true });
    entry.host.addEventListener("pointerleave", entry.onLeave, { passive: true });
  }

  function remountContainer(entry, nextContainer) {
    if (!nextContainer || nextContainer === entry.container) return;
    if (resizeObserver) resizeObserver.unobserve(entry.container);
    prepareContainer(nextContainer);
    entry.container = nextContainer;
    nextContainer.appendChild(entry.host);
    attachHoverListeners(entry);
    if (resizeObserver) resizeObserver.observe(nextContainer);
    positionEntry(entry);
  }

  // If a sibling tap-shield / overlay inside the card covers the button,
  // promote the host to the shared single-video ancestor so clicks reach it.
  function ensureClickable(entry) {
    if (!entry.host.isConnected || entry.host.style.display === "none") return;
    const hr = entry.host.getBoundingClientRect();
    if (hr.width <= 0 || hr.height <= 0) return;
    const cx = hr.left + hr.width / 2;
    const cy = hr.top + hr.height / 2;
    if (cx < 0 || cy < 0 || cx > innerWidth || cy > innerHeight) return;

    const topEl = document.elementFromPoint(cx, cy);
    if (!topEl || topEl === entry.host || entry.host.contains(topEl)) return;
    if (portalHost && (topEl === portalHost || portalHost.contains(topEl))) return;

    // If a site control overlay was appended inside the same container after us, move to end.
    if (entry.container.contains(topEl) && entry.container.lastElementChild !== entry.host) {
      entry.container.appendChild(entry.host);
      if (document.elementFromPoint(cx, cy) === entry.host) return;
    }

    const lca = lowestCommonAncestor(entry.container, topEl);
    if (lca && lca !== document.documentElement && lca !== document.body && countEligibleVideos(lca) <= 1) {
      if (getComputedStyle(lca).display !== "inline") {
        remountContainer(entry, lca);
      }
    }
  }

  function positionEntry(entry) {
    const { video, container, host } = entry;
    if (!video.isConnected || !container.isConnected) return;
    const vb = video.getBoundingClientRect();
    const margin = Math.max(4, Math.min(32, Number(edgeOffset) || 12));
    const isBottom = overlayPosition.startsWith("bottom-");
    const isLeft = overlayPosition.endsWith("-left");
    const isDocStatic =
      container === document.documentElement ||
      (container === document.body && getComputedStyle(document.body).position === "static");

    let top;
    let left;
    if (isDocStatic) {
      top = isBottom ? (vb.bottom + scrollY - triggerSize - margin) : (vb.top + scrollY + margin);
      left = isLeft ? (vb.left + scrollX + margin) : (vb.right + scrollX - triggerSize - margin);
    } else {
      const cb = container.getBoundingClientRect();
      const cs = getComputedStyle(container);
      const bt = parseFloat(cs.borderTopWidth) || 0;
      const bl = parseFloat(cs.borderLeftWidth) || 0;
      const baseTop = (vb.top - cb.top - bt) + (container.scrollTop || 0);
      const baseBottom = (vb.bottom - cb.top - bt) + (container.scrollTop || 0);
      const baseLeft = (vb.left - cb.left - bl) + (container.scrollLeft || 0);
      const baseRight = (vb.right - cb.left - bl) + (container.scrollLeft || 0);
      top = isBottom ? (baseBottom - triggerSize - margin) : (baseTop + margin);
      left = isLeft ? (baseLeft + margin) : (baseRight - triggerSize - margin);
    }
    host.style.top = `${Math.round(top)}px`;
    host.style.left = `${Math.round(left)}px`;
  }

  const resizeObserver = typeof ResizeObserver === "function"
    ? new ResizeObserver((items) => {
        for (const item of items) {
          for (const entry of entries.values()) {
            if (entry.video === item.target || entry.container === item.target) {
              positionEntry(entry);
              if (entry === activeEntry) positionPortal();
            }
          }
        }
      })
    : null;

  function createEntry(video) {
    const container = findContainer(video);
    prepareContainer(container);

    const host = document.createElement("unv-dl-trigger");
    host.style.cssText = `all: initial; position: absolute; top: 0; left: 0; width: ${triggerSize}px; height: ${triggerSize}px; margin: 0; padding: 0; border: 0; z-index: 2147483647; pointer-events: auto;`;

    const root = host.attachShadow({ mode: "closed" });
    root.innerHTML = `<style>${TRIGGER_STYLE}</style>
      <button class="trigger" type="button" title="Download this video" aria-label="Download this video" aria-expanded="false">
        <svg class="ring" viewBox="0 0 36 36" aria-hidden="true">
          <circle cx="18" cy="18" r="${RING_R}" fill="none" stroke="currentColor" stroke-width="3.2" stroke-dasharray="${RING_C.toFixed(3)}" stroke-dashoffset="${RING_C.toFixed(3)}"/>
        </svg>
        ${getDownloadIconSvg()}
      </button>`;

    const trigger = root.querySelector(".trigger");
    const ringEl = root.querySelector(".ring");
    const ringCircle = ringEl.querySelector("circle");

    const entry = {
      video,
      rawParent: video.parentElement,
      container,
      host,
      root,
      trigger,
      ringEl,
      ringCircle,
      hovered: false,
      hoverTimer: null,
      hoverTarget: null,
      onEnter: null,
      onLeave: null
    };

    entry.onEnter = () => {
      clearTimeout(entry.hoverTimer);
      if (!entry.hovered) {
        entry.hovered = true;
        if (showOnHover && overlayEnabled && !disabledHere) {
          setEntryVisible(entry, true);
        }
      }
    };
    entry.onLeave = () => {
      clearTimeout(entry.hoverTimer);
      entry.hoverTimer = setTimeout(() => {
        entry.hovered = false;
        const keepVisible = (menuOpen && activeEntry === entry) || (downloadingId && downloadingEntry === entry);
        if (showOnHover && !keepVisible) {
          setEntryVisible(entry, false);
        }
      }, 180);
    };

    applyEntryAppearance(entry);
    attachHoverListeners(entry);

    // Keep clicks/taps on the card icon from toggling playback or following a card link.
    ["pointerdown", "mousedown", "mouseup", "click", "dblclick", "touchstart", "auxclick", "keydown"].forEach((type) => {
      host.addEventListener(type, (e) => {
        e.stopPropagation();
        if (type === "click") e.preventDefault();
      });
    });
    trigger.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      if (menuOpen && activeEntry === entry) closeMenu();
      else openMenuFor(entry);
    });

    host.classList.toggle("dark", isDark());
    container.appendChild(host);
    if (resizeObserver) {
      resizeObserver.observe(video);
      resizeObserver.observe(container);
    }
    entries.set(video, entry);
    positionEntry(entry);
    return entry;
  }

  function removeEntry(video) {
    const entry = entries.get(video);
    if (!entry) return;
    clearTimeout(entry.hoverTimer);
    detachHoverListeners(entry);
    if (resizeObserver) {
      resizeObserver.unobserve(entry.video);
      resizeObserver.unobserve(entry.container);
    }
    entry.host.remove();
    entries.delete(video);
    if (activeEntry === entry && menuOpen) closeMenu();
    if (activeEntry === entry) activeEntry = null;
    if (downloadingEntry === entry) downloadingEntry = null;
  }

  function setEntryVisible(entry, visible) {
    entry.host.style.display = visible ? "" : "none";
    entry.trigger.classList.toggle("visible", visible);
    if (!visible) entry.trigger.setAttribute("aria-expanded", "false");
  }

  function syncVideos() {
    const videos = Array.from(document.querySelectorAll("video"));
    const videoSet = new Set(videos);

    // Clean up removed or newly ineligible videos (unless actively open/downloading).
    for (const [video, entry] of entries) {
      const keep = (menuOpen && activeEntry === entry) || (downloadingId && downloadingEntry === entry);
      if (!videoSet.has(video) || !video.isConnected) {
        removeEntry(video);
        continue;
      }
      if (!keep && !isEligible(video)) {
        removeEntry(video);
        continue;
      }
      // If the site reparented the <video> or detached our host, remount cleanly.
      if (video.parentElement !== entry.rawParent || !entry.host.isConnected || entry.host.parentNode !== entry.container) {
        const wasDownloading = downloadingEntry === entry;
        const wasActive = activeEntry === entry;
        removeEntry(video);
        if (isEligible(video)) {
          const next = createEntry(video);
          if (wasDownloading) downloadingEntry = next;
          if (wasActive) activeEntry = next;
        }
      }
    }

    // Mount buttons on all eligible videos.
    for (const video of videos) {
      if (!isEligible(video)) continue;
      const entry = entries.get(video) || createEntry(video);
      positionEntry(entry);
      const keepVisible = (menuOpen && activeEntry === entry) || (downloadingId && downloadingEntry === entry);
      const allowed = overlayEnabled && !disabledHere && (!showOnHover || entry.hovered);
      const visible = allowed || keepVisible;
      setEntryVisible(entry, visible);
      if (visible) ensureClickable(entry);
    }

    if (menuOpen && activeEntry) positionPortal();
  }

  let syncQueued = false;
  function scheduleSync() {
    if (syncQueued) return;
    syncQueued = true;
    requestAnimationFrame(() => {
      syncQueued = false;
      syncVideos();
    });
  }

  if (typeof MutationObserver === "function") {
    const mo = new MutationObserver((mutations) => {
      const hasExternal = mutations.some((m) =>
        Array.from(m.addedNodes).some((n) => !(n.nodeType === 1 && n.tagName && n.tagName.startsWith("UNV-DL-"))) ||
        Array.from(m.removedNodes).some((n) => !(n.nodeType === 1 && n.tagName && n.tagName.startsWith("UNV-DL-")))
      );
      if (hasExternal) scheduleSync();
    });
    const observeRoot = () => {
      if (document.documentElement) mo.observe(document.documentElement, { childList: true, subtree: true });
    };
    if (document.documentElement) observeRoot();
    else document.addEventListener("DOMContentLoaded", observeRoot, { once: true });
  }

  window.addEventListener("scroll", () => {
    if (menuOpen || (toastEl && toastEl.classList.contains("show"))) positionPortal();
  }, { passive: true, capture: true });
  window.addEventListener("resize", () => {
    for (const entry of entries.values()) positionEntry(entry);
    positionPortal();
  }, { passive: true });
  setInterval(syncVideos, 600);

  // ---------------------------------------------------------------- popover & toast positioning
  function videoRect() {
    const v = activeEntry && activeEntry.video;
    if (!v || !v.isConnected) return null;
    const r = v.getBoundingClientRect();
    return {
      top: Math.max(r.top, 0),
      left: Math.max(r.left, 0),
      right: Math.min(r.right, innerWidth),
      bottom: Math.min(r.bottom, innerHeight)
    };
  }

  function positionPortal() {
    if (menuOpen) positionPopover();
    positionToast();
  }

  function positionPopover() {
    if (!popover || !activeEntry || !activeEntry.trigger) return;
    const b = activeEntry.trigger.getBoundingClientRect();
    const width = Math.min(320, innerWidth - 16);
    const alignLeft = overlayPosition.endsWith("-left") || (b.left + b.width / 2 < innerWidth / 2);
    const desiredLeft = alignLeft ? b.left : (b.right - width);
    const left = Math.min(Math.max(8, desiredLeft), innerWidth - width - 8);
    const spaceBelow = Math.max(0, innerHeight - 8 - (b.bottom + 8));
    const spaceAbove = Math.max(0, b.top - 8 - 8);
    popover.style.maxHeight = "";
    const naturalHeight = popover.scrollHeight || popover.offsetHeight || 320;
    let top;
    if (naturalHeight <= spaceBelow || spaceBelow >= spaceAbove) {
      if (spaceBelow >= 140) popover.style.maxHeight = `${Math.floor(spaceBelow)}px`;
      top = b.bottom + 8;
      const rendered = popover.offsetHeight || Math.min(naturalHeight, spaceBelow);
      if (top + rendered > innerHeight - 8) top = Math.max(8, innerHeight - rendered - 8);
    } else {
      if (spaceAbove >= 140) popover.style.maxHeight = `${Math.floor(spaceAbove)}px`;
      const rendered = popover.offsetHeight || Math.min(naturalHeight, spaceAbove);
      top = Math.max(8, b.top - rendered - 8);
    }
    popover.style.left = `${Math.round(left)}px`;
    popover.style.top = `${Math.round(top)}px`;
  }

  function positionToast() {
    if (!toastEl) return;
    const r = videoRect() || { right: innerWidth, bottom: innerHeight };
    toastEl.style.right = `${Math.round(Math.max(8, innerWidth - r.right + 12))}px`;
    toastEl.style.bottom = `${Math.round(Math.max(8, innerHeight - r.bottom + 12))}px`;
  }

  // ---------------------------------------------------------------- menu
  function escapeHtml(text) {
    return String(text == null ? "" : text).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  }

  function contextLabel() {
    const path = location.pathname;
    let kind = "Video";
    if (/\/reels?\//.test(path) || /\/shorts\//.test(path)) kind = path.includes("/shorts/") ? "Short" : "Reel";
    return `${siteKey} · ${kind}`;
  }

  function describeVideosInFrame(selected) {
    const list = [];
    let selectedIndex = -1;
    document.querySelectorAll("video").forEach((v) => {
      if (!isFinite(v.duration) || v.duration <= 0) return;
      const r = v.getBoundingClientRect();
      if (v === selected) selectedIndex = list.length;
      list.push({ duration: v.duration, top: r.top + scrollY, left: r.left + scrollX });
    });
    return { videos: list, playingIndex: selectedIndex };
  }

  function openMenuFor(entry) {
    if (!entry || !entry.video || !entry.video.isConnected) return;
    if (activeEntry && activeEntry !== entry) {
      activeEntry.trigger.setAttribute("aria-expanded", "false");
    }
    ensurePortal();
    attachPortal();
    activeEntry = entry;
    menuOpen = true;
    entry.trigger.setAttribute("aria-expanded", "true");

    if (downloadingId && downloadingEntry === entry) {
      render();
      popover.classList.add("open");
      positionPopover();
      return;
    }

    loading = true;
    message = null;
    options = [];
    render();
    popover.classList.add("open");
    positionPopover();

    const target = entry.video;
    const info = {
      src: target.currentSrc || target.src || "",
      duration: isFinite(target.duration) ? target.duration : 0,
      pageUrl: location.href,
      title: document.title,
      pageVideos: describeVideosInFrame(target)
    };
    chrome.runtime.sendMessage({ action: "overlay_get_options", info }, (res) => {
      if (!menuOpen || activeEntry !== entry) return;
      loading = false;
      if (chrome.runtime.lastError || !res) {
        message = { text: "The extension was updated or reloaded. Refresh this page and try again.", error: true };
      } else {
        options = (res.options || []).filter((o) => o.audio !== "muted");
        if (res.busy) {
          message = { text: "Another download is running in this tab. Its progress is shown on the button." };
        } else if (!options.length) {
          message = {
            text: res.backendNeeded
              ? "YouTube downloads use the local backend. Open the extension popup and click Start Backend."
              : "No downloadable stream with audio found for this video yet. Let it play for a few seconds, then try again."
          };
        }
      }
      render();
      positionPopover();
    });
  }

  function closeMenu() {
    menuOpen = false;
    if (popover) popover.classList.remove("open");
    if (activeEntry && activeEntry.trigger) {
      activeEntry.trigger.setAttribute("aria-expanded", "false");
    }
    if (hiddenPending) {
      hiddenPending = false;
      disabledHere = true;
      syncVideos();
    }
  }

  function rowSub(opt) {
    if (opt.id === downloadingId && activeEntry === downloadingEntry) {
      const pct = Math.round((progress && progress.percentage) || 0);
      const status = progress && progress.status === "muxing" ? "Merging audio" : "Downloading";
      return `${status} · <span class="num strong">${pct}%</span>`;
    }
    if (doneIds.has(opt.id)) return `Downloaded${opt.size ? ` · <span class="num">${escapeHtml(opt.size)}</span>` : ""}`;
    const parts = [escapeHtml(opt.meta)];
    if (opt.size) parts.push(`<span class="num">${escapeHtml(opt.size)}</span>`);
    return parts.filter(Boolean).join(" · ");
  }

  function rowFill(opt) {
    if (opt.id === downloadingId && activeEntry === downloadingEntry) {
      return Math.min(1, Math.max(0, ((progress && progress.percentage) || 0) / 100));
    }
    if (doneIds.has(opt.id)) return 1;
    return 0;
  }

  function render() {
    if (!popover) return;
    const visible = options.filter((o) => o.audio !== "muted");
    const groups = [...new Set(visible.map((o) => o.group))];
    const showActiveDownload = downloadingId && activeEntry === downloadingEntry;

    let body = "";
    if (loading) {
      body = `<div class="msg"><div class="spinner"></div>Finding streams for this video…</div>`;
    } else if (message && !visible.length) {
      body = `<div class="msg${message.error ? " error" : ""}">${escapeHtml(message.text)}</div>`;
    } else {
      if (message) body += `<div class="msg${message.error ? " error" : ""}" style="padding-bottom:6px">${escapeHtml(message.text)}</div>`;
      const showGroupHeads = groups.length > 1;
      body += `<div class="label-row"><span class="micro">Available streams</span><span class="micro-right">${escapeHtml(groups.length === 1 ? groups[0] : "With audio")}</span></div>`;
      body += `<div class="list">`;
      for (const group of groups) {
        if (showGroupHeads) body += `<div class="group">${escapeHtml(group)}</div>`;
        for (const opt of visible.filter((o) => o.group === group)) {
          const busyOther = showActiveDownload && opt.id !== downloadingId;
          body += `<button type="button" class="row${busyOther ? " dim" : ""}" data-id="${escapeHtml(opt.id)}"${downloadingId ? " disabled" : ""}>
            <div class="fill" style="transform: scaleX(${rowFill(opt)})"></div>
            <div class="body">
              <div class="line"><span class="title">${escapeHtml(opt.title)}</span>${opt.badge ? `<span class="badge">${escapeHtml(opt.badge)}</span>` : ""}</div>
              <span class="sub">${rowSub(opt)}</span>
            </div>
          </button>`;
        }
      }
      if (!visible.length) {
        body += `<div class="msg">No downloadable stream with audio was found yet. Let the video play longer.</div>`;
      }
      body += `</div>`;
    }

    const footLeft = showActiveDownload
      ? `<button type="button" class="foot-btn" data-act="cancel">${ICONS.stop}<span>Cancel download</span></button>`
      : `<button type="button" class="foot-btn" data-act="hide">${ICONS.eyeOff}<span>${hiddenPending ? `Hidden on ${escapeHtml(siteKey)}` : `Hide button on ${escapeHtml(siteKey)}`}</span></button>`;

    popover.innerHTML = `
      <div class="head">
        <div class="head-left"><h2>Download</h2><span class="pill">${escapeHtml(contextLabel())}</span></div>
        <button type="button" class="icon-btn" data-act="close" aria-label="Close download menu">${ICONS.close}</button>
      </div>
      ${body}
      <div class="foot">${footLeft}${hiddenPending && !showActiveDownload ? `<button type="button" class="undo" data-act="undo">Undo</button>` : ""}</div>`;
  }

  // Updates just the downloading row and the ring (no full re-render, keeps transitions smooth).
  function updateProgressUi() {
    const pct = Math.max(0, Math.min(100, (progress && progress.percentage) || 0));
    if (downloadingEntry) {
      downloadingEntry.ringEl.classList.toggle("active", !!downloadingId);
      downloadingEntry.ringCircle.setAttribute("stroke-dashoffset", (RING_C - (pct / 100) * RING_C).toFixed(3));
    }
    if (!menuOpen || !downloadingId || activeEntry !== downloadingEntry || !popover) return;
    const row = popover.querySelector(`.row[data-id="${CSS.escape(downloadingId)}"]`);
    if (!row) return;
    const opt = options.find((o) => o.id === downloadingId);
    row.querySelector(".fill").style.transform = `scaleX(${pct / 100})`;
    if (opt) row.querySelector(".sub").innerHTML = rowSub(opt);
  }

  function onPopoverClick(e) {
    const el = e.target.closest("[data-act], .row[data-id]");
    if (!el) return;
    if (el.dataset.act === "close") return closeMenu();
    if (el.dataset.act === "hide") return hideOnSite();
    if (el.dataset.act === "undo") return undoHide();
    if (el.dataset.act === "cancel") return cancelDownload();
    if (el.classList.contains("row") && !downloadingId) startDownload(el.dataset.id);
  }

  function saveHiddenHosts(update) {
    chrome.storage.local.get({ overlayDisabledHosts: [] }, (data) => {
      const hosts = new Set(data.overlayDisabledHosts || []);
      update(hosts);
      chrome.storage.local.set({ overlayDisabledHosts: Array.from(hosts) });
    });
  }

  function hideOnSite() {
    if (hiddenPending) return;
    hiddenPending = true;
    saveHiddenHosts((hosts) => hosts.add(location.hostname));
    render();
    showToast(`Button hidden on ${siteKey}`);
  }

  function undoHide() {
    hiddenPending = false;
    disabledHere = false;
    saveHiddenHosts((hosts) => hosts.delete(location.hostname));
    syncVideos();
    render();
    showToast("Button visibility restored");
  }

  function startDownload(optionId) {
    const opt = options.find((o) => o.id === optionId);
    if (!opt) return;
    if (doneIds.has(optionId)) {
      showToast(`Already downloaded · ${opt.title}`);
      return;
    }
    downloadingEntry = activeEntry;
    downloadingId = optionId;
    progress = { percentage: 0 };
    message = null;
    render();
    updateProgressUi();
    chrome.runtime.sendMessage({ action: "overlay_start_download", optionId }, (res) => {
      if (chrome.runtime.lastError || !res || !res.success) {
        const err = (res && res.error) || (chrome.runtime.lastError && chrome.runtime.lastError.message) || "Could not start the download.";
        downloadingId = null;
        progress = null;
        message = { text: err, error: true };
        updateProgressUi();
        downloadingEntry = null;
        render();
      }
    });
  }

  function cancelDownload() {
    chrome.runtime.sendMessage({ action: "overlay_cancel_download" }, () => void chrome.runtime.lastError);
    downloadingId = null;
    progress = null;
    updateProgressUi();
    downloadingEntry = null;
    render();
    showToast("Download cancelled");
  }

  function showToast(text, kind = "ok") {
    ensurePortal();
    attachPortal();
    toastEl.innerHTML = `${kind === "error" ? ICONS.alert : ICONS.check}<span>${escapeHtml(text)}</span>`;
    positionToast();
    toastEl.classList.add("show");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => toastEl.classList.remove("show"), 2600);
  }

  chrome.runtime.onMessage.addListener((msg) => {
    if (msg.action === "overlay_download_progress") {
      if (!downloadingId) return;
      progress = msg.progress || progress;
      updateProgressUi();
    } else if (msg.action === "overlay_download_complete") {
      if (downloadingId) doneIds.add(downloadingId);
      const opt = options.find((o) => o.id === downloadingId);
      downloadingId = null;
      progress = null;
      updateProgressUi();
      downloadingEntry = null;
      if (menuOpen) render();
      showToast(opt ? `Saved ${opt.title}${opt.size ? ` (${opt.size})` : ""}` : "Saved to Downloads");
    } else if (msg.action === "overlay_download_error") {
      if (!downloadingId) return;
      downloadingId = null;
      progress = null;
      updateProgressUi();
      downloadingEntry = null;
      if (menuOpen) {
        message = { text: msg.error || "Download failed.", error: true };
        render();
      }
      showToast(msg.error || "Download failed", "error");
    }
  });

  // Close on Escape or a click elsewhere on the page.
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && menuOpen) closeMenu();
  }, true);
  document.addEventListener("pointerdown", (e) => {
    if (!menuOpen) return;
    const path = e.composedPath();
    if (portalHost && path.includes(portalHost)) return;
    if (activeEntry && activeEntry.host && path.includes(activeEntry.host)) return;
    closeMenu();
  }, true);

  chrome.storage.local.get({
    overlayDisabledHosts: [],
    uiTheme: "system",
    overlayEnabled: true,
    overlayButtonSize: DEFAULT_TRIGGER_SIZE,
    overlayShowBg: true,
    overlayIconStyle: "tray",
    overlayIconColor: "auto",
    overlayOpacity: 100,
    overlayEdgeOffset: 12,
    overlayPosition: "top-right",
    overlayShowOnHover: false
  }, (data) => {
    disabledHere = (data.overlayDisabledHosts || []).includes(location.hostname);
    theme = data.uiTheme || "system";
    overlayEnabled = data.overlayEnabled !== false;
    triggerSize = clampTriggerSize(data.overlayButtonSize);
    showBgCircle = data.overlayShowBg !== false;
    iconStyle = data.overlayIconStyle || "tray";
    iconColor = data.overlayIconColor || "auto";
    buttonOpacity = Math.max(30, Math.min(100, Number(data.overlayOpacity) || 100));
    edgeOffset = Math.max(4, Math.min(32, Number(data.overlayEdgeOffset) || 12));
    overlayPosition = data.overlayPosition || "top-right";
    showOnHover = !!data.overlayShowOnHover;
    applyTheme();
    applyAllSizes();
    syncVideos();
  });
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== "local") return;
    if (changes.overlayDisabledHosts) {
      disabledHere = (changes.overlayDisabledHosts.newValue || []).includes(location.hostname);
      syncVideos();
    }
    if (changes.uiTheme) {
      theme = changes.uiTheme.newValue || "system";
      applyTheme();
    }
    if (changes.overlayEnabled) {
      overlayEnabled = changes.overlayEnabled.newValue !== false;
      syncVideos();
    }
    if (changes.overlayButtonSize) {
      triggerSize = clampTriggerSize(changes.overlayButtonSize.newValue);
      applyAllSizes();
    }
    if (changes.overlayShowBg) {
      showBgCircle = changes.overlayShowBg.newValue !== false;
      applyAllSizes();
    }
    if (changes.overlayIconStyle) {
      iconStyle = changes.overlayIconStyle.newValue || "tray";
      applyAllSizes();
    }
    if (changes.overlayIconColor) {
      iconColor = changes.overlayIconColor.newValue || "auto";
      applyAllSizes();
    }
    if (changes.overlayOpacity) {
      buttonOpacity = Math.max(30, Math.min(100, Number(changes.overlayOpacity.newValue) || 100));
      applyAllSizes();
    }
    if (changes.overlayEdgeOffset) {
      edgeOffset = Math.max(4, Math.min(32, Number(changes.overlayEdgeOffset.newValue) || 12));
      applyAllSizes();
    }
    if (changes.overlayPosition) {
      overlayPosition = changes.overlayPosition.newValue || "top-right";
      applyAllSizes();
    }
    if (changes.overlayShowOnHover) {
      showOnHover = !!changes.overlayShowOnHover.newValue;
      syncVideos();
    }
  });
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", syncVideos, { once: true });
  }
})();
