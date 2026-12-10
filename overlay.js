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

  // Motion language: springy scale for things that appear, a soft ease-out for
  // things that grow, and nothing that moves without a reason.  All of it is
  // switched off under prefers-reduced-motion.
  const EASE_SPRING = "cubic-bezier(0.34, 1.56, 0.64, 1)";
  const EASE_OUT = "cubic-bezier(0.2, 0.9, 0.25, 1)";

  const TRIGGER_STYLE = `
    ${TOKENS}
    .trigger {
      position: absolute; top: 0; right: 0;
      height: var(--trigger-size, ${DEFAULT_TRIGGER_SIZE}px);
      min-width: var(--trigger-size, ${DEFAULT_TRIGGER_SIZE}px);
      max-width: var(--trigger-size, ${DEFAULT_TRIGGER_SIZE}px);
      display: flex; flex-direction: row-reverse; align-items: center;
      padding: 0; margin: 0; border: 0; outline: none; cursor: pointer; overflow: hidden;
      border-radius: 999px;
      font: 600 12.5px/1 -apple-system, BlinkMacSystemFont, "SF Pro Text", Inter, "Segoe UI", system-ui, sans-serif;
      letter-spacing: -0.01em;
      color: rgba(255, 255, 255, 0.97);
      background-color: rgba(16, 16, 20, 0.42);
      -webkit-backdrop-filter: blur(16px) saturate(180%); backdrop-filter: blur(16px) saturate(180%);
      box-shadow: inset 0 0 0 1px rgba(255, 255, 255, 0.16), inset 0 1px 0 rgba(255, 255, 255, 0.22),
                  0 10px 26px -10px rgba(0, 0, 0, 0.55), 0 2px 6px -2px rgba(0, 0, 0, 0.3);
      pointer-events: auto;
      opacity: 0; visibility: hidden; transform: scale(0.55);
      transition: max-width 0.38s ${EASE_OUT}, background-color 0.2s ease, color 0.2s ease, box-shadow 0.2s ease,
                  transform 0.3s ${EASE_OUT}, opacity 0.18s ease, visibility 0s linear 0.3s;
    }
    :host(.anchor-left) .trigger { right: auto; left: 0; flex-direction: row; }
    .trigger.visible {
      opacity: var(--trigger-opacity, 1); visibility: visible; transform: none;
      transition: max-width 0.38s ${EASE_OUT}, background-color 0.2s ease, color 0.2s ease, box-shadow 0.2s ease,
                  transform 0.5s ${EASE_SPRING}, opacity 0.2s ease, visibility 0s;
    }
    .trigger.visible:hover, .trigger.visible.expanded {
      opacity: 1; max-width: calc(var(--trigger-size, ${DEFAULT_TRIGGER_SIZE}px) + var(--label-w, 84px));
      background-color: rgba(16, 16, 20, 0.68);
    }
    .trigger.visible:focus-visible { box-shadow: 0 0 0 2px rgba(255, 255, 255, 0.95), 0 0 0 4px rgba(0, 0, 0, 0.35); }
    .trigger.open { background-color: rgba(250, 250, 252, 0.96) !important; color: #111113 !important;
      box-shadow: 0 0 0 1px rgba(0, 0, 0, 0.06), 0 12px 30px -10px rgba(0, 0, 0, 0.55); }

    .face {
      position: relative; flex: 0 0 var(--trigger-size, ${DEFAULT_TRIGGER_SIZE}px);
      width: var(--trigger-size, ${DEFAULT_TRIGGER_SIZE}px); height: var(--trigger-size, ${DEFAULT_TRIGGER_SIZE}px);
      display: flex; align-items: center; justify-content: center;
      transition: transform 0.32s ${EASE_SPRING};
    }
    .trigger:active .face { transform: scale(0.84); transition-duration: 0.1s; }
    .icon, .ok { position: absolute; width: var(--trigger-icon-size, 14px); height: var(--trigger-icon-size, 14px); z-index: 2;
      transition: transform 0.36s ${EASE_SPRING}, opacity 0.2s ease; }
    .trigger.visible:hover .icon { animation: nudge 0.7s ${EASE_SPRING}; }
    @keyframes nudge { 0% { transform: translateY(0); } 35% { transform: translateY(2.5px); } 100% { transform: translateY(0); } }
    .ok { opacity: 0; transform: scale(0.6); stroke-dasharray: 26; stroke-dashoffset: 26; }
    .trigger.done .icon { opacity: 0; transform: scale(0.5); }
    .trigger.done .ok { opacity: 1; transform: none; animation: draw 0.5s ${EASE_OUT} 0.08s forwards; }
    @keyframes draw { to { stroke-dashoffset: 0; } }
    .trigger.done { animation: pulse 0.9s ease-out; }
    @keyframes pulse { from { box-shadow: 0 0 0 0 rgba(255, 255, 255, 0.6); } to { box-shadow: 0 0 0 14px rgba(255, 255, 255, 0); } }

    .ring { position: absolute; inset: 0; width: 100%; height: 100%; transform: rotate(-90deg); pointer-events: none;
      opacity: 0; transition: opacity 0.25s ease; z-index: 1; }
    .ring .track { stroke: currentColor; opacity: 0.22; }
    .ring .bar { stroke: currentColor; stroke-linecap: round; transition: stroke-dashoffset 0.4s ${EASE_OUT}; }
    .trigger.busy .ring { opacity: 1; }
    .trigger.busy.indeterminate .ring { animation: spin 0.9s linear infinite; }
    @keyframes spin { from { transform: rotate(-90deg); } to { transform: rotate(270deg); } }
    .trigger.busy .icon { transform: scale(0.72); }

    .label { flex: 0 0 auto; padding: 0 2px 0 14px; white-space: nowrap; opacity: 0; transform: translateX(8px);
      font-variant-numeric: tabular-nums; transition: opacity 0.16s ease, transform 0.38s ${EASE_OUT}; }
    :host(.anchor-left) .label { padding: 0 14px 0 2px; transform: translateX(-8px); }
    .trigger.visible:hover .label, .trigger.visible.expanded .label { opacity: 1; transform: none; transition-delay: 0.06s; }

    .trigger.no-bg { background-color: transparent !important; -webkit-backdrop-filter: none; backdrop-filter: none; box-shadow: none;
      max-width: var(--trigger-size, ${DEFAULT_TRIGGER_SIZE}px) !important; }
    .trigger.no-bg .label { display: none; }
    .trigger.no-bg.visible:hover .face { transform: scale(1.12); }
    .trigger.no-bg .icon, .trigger.no-bg .ok { filter: drop-shadow(0 1px 3px rgba(0, 0, 0, 0.65)); }
    .trigger.ink-white { color: rgba(255, 255, 255, 0.98); }
    .trigger.ink-dark { color: rgba(17, 17, 19, 0.92); background-color: rgba(255, 255, 255, 0.55); }
    .trigger.ink-dark.visible:hover, .trigger.ink-dark.visible.expanded { background-color: rgba(255, 255, 255, 0.8); }
    .trigger.no-bg.ink-dark .icon { filter: drop-shadow(0 1px 2px rgba(255, 255, 255, 0.65)); }

    @media (prefers-reduced-motion: reduce) {
      .trigger, .face, .icon, .ok, .label, .ring, .ring .bar { transition-duration: 0.01ms !important; animation: none !important; }
      .trigger.done .ok { stroke-dashoffset: 0; }
    }
  `;

  const PORTAL_STYLE = `
    ${TOKENS}
    .ui { font: 400 12px/1.35 -apple-system, BlinkMacSystemFont, "SF Pro Text", Inter, "Segoe UI", system-ui, sans-serif; color: var(--primary-ink); }

    /* Popover: grows out of the button that opened it */
    .popover {
      position: fixed; z-index: 2147483647; width: 320px; max-width: calc(100vw - 16px); max-height: calc(100vh - 16px);
      display: flex; flex-direction: column; border-radius: 18px; overflow: hidden;
      background-color: var(--glass-surface);
      -webkit-backdrop-filter: blur(30px) saturate(180%); backdrop-filter: blur(30px) saturate(180%);
      border: 1px solid var(--glass-border);
      box-shadow: var(--glass-shadow), var(--glass-specular);
      pointer-events: auto;
      transform-origin: var(--origin, 100% 0);
      opacity: 0; transform: scale(0.86); visibility: hidden;
      transition: opacity 0.14s ease, transform 0.22s ${EASE_OUT}, visibility 0s linear 0.22s;
    }
    .popover.open { opacity: 1; transform: none; visibility: visible;
      transition: opacity 0.16s ease, transform 0.46s ${EASE_SPRING}; }
    .head, .label-row, .foot { flex-shrink: 0; }

    .head { padding: 12px 12px 10px; display: flex; align-items: center; gap: 11px; }
    .thumb { position: relative; width: 44px; height: 44px; flex-shrink: 0; border-radius: 11px; overflow: hidden;
      background: var(--pill-bg); box-shadow: inset 0 0 0 1px var(--divider); }
    .thumb canvas { width: 100%; height: 100%; display: block; opacity: 0; transform: scale(1.08); transition: opacity 0.3s ease, transform 0.5s ${EASE_OUT}; }
    .thumb canvas.ready { opacity: 1; transform: none; }
    .thumb .dur { position: absolute; right: 3px; bottom: 3px; padding: 1px 4px; border-radius: 5px; font-size: 9.5px; font-weight: 600;
      color: #fff; background: rgba(0, 0, 0, 0.62); }
    .head-text { flex: 1; min-width: 0; }
    .h-title { font-size: 13px; font-weight: 600; letter-spacing: -0.01em; color: var(--primary-ink); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .h-sub { margin-top: 2px; font-size: 11px; color: var(--secondary-ink); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .icon-btn { width: 28px; height: 28px; border-radius: 50%; border: 0; display: flex; align-items: center; justify-content: center; cursor: pointer;
      background: var(--icon-btn-bg); color: var(--secondary-ink); transition: background-color 0.16s, color 0.16s, transform 0.3s ${EASE_SPRING}; flex-shrink: 0; }
    .icon-btn:hover { background: var(--icon-btn-hover); color: var(--primary-ink); }
    .icon-btn:active { transform: scale(0.88); }

    .label-row { padding: 2px 16px 6px; display: flex; align-items: center; justify-content: space-between; gap: 8px; }
    .micro { font-size: 10.5px; font-weight: 600; text-transform: uppercase; letter-spacing: 0.07em; color: var(--tertiary-ink); }
    .match { display: inline-flex; align-items: center; gap: 4px; font-size: 11px; font-weight: 500; color: var(--secondary-ink); white-space: nowrap; }
    .match svg { width: 12px; height: 12px; }
    .match.ok { color: var(--primary-ink); }
    .match.warn { color: var(--danger-ink); }

    .list { flex: 1; min-height: 0; padding: 0 8px 8px; display: flex; flex-direction: column; gap: 2px; max-height: 300px; overflow-y: auto; scrollbar-width: thin; }
    .list.animate .row { animation: rowIn 0.46s ${EASE_OUT} backwards; animation-delay: calc(var(--i, 0) * 40ms + 70ms); }
    @keyframes rowIn { from { opacity: 0; transform: translateY(10px) scale(0.98); } to { opacity: 1; transform: none; } }
    .group { padding: 8px 8px 3px; font-size: 10.5px; font-weight: 600; text-transform: uppercase; letter-spacing: 0.07em; color: var(--tertiary-ink); }
    .row { position: relative; overflow: hidden; width: 100%; padding: 9px 10px 9px 12px; border: 0; border-radius: 12px; background: none; cursor: pointer;
      display: flex; align-items: center; gap: 10px; text-align: left;
      transition: background-color 0.16s ease, transform 0.3s ${EASE_SPRING}, opacity 0.2s; }
    .row:hover { background: var(--row-hover); }
    .row:active { background: var(--row-active); transform: scale(0.98); transition-duration: 0.1s; }
    .row:disabled { cursor: default; }
    .row.dim { opacity: 0.4; }
    .row .fill { position: absolute; inset: 0; background: var(--row-fill); transform: scaleX(0); transform-origin: left center;
      transition: transform 0.35s ${EASE_OUT}; pointer-events: none; will-change: transform; }
    .r-main { position: relative; z-index: 1; flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 3px; }
    .row .line { display: flex; align-items: center; gap: 6px; }
    .row .title { font-size: 13.5px; font-weight: 600; letter-spacing: -0.01em; color: var(--primary-ink); }
    .badge { padding: 1px 6px; font-size: 9.5px; font-weight: 700; letter-spacing: 0.04em; border-radius: 5px; background: var(--pill-bg); color: var(--pill-ink); }
    .badge.best { background: var(--primary-ink); color: #ffffff; }
    :host(.dark) .badge.best { color: #111113; }
    .row .sub { font-size: 11px; color: var(--secondary-ink); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .act { position: relative; z-index: 1; width: 30px; height: 30px; flex-shrink: 0; border-radius: 50%; display: flex; align-items: center; justify-content: center;
      background: var(--icon-btn-bg); color: var(--primary-ink); transition: background-color 0.16s ease, color 0.16s ease, transform 0.34s ${EASE_SPRING}; }
    .act svg { width: 14px; height: 14px; }
    .row:not(:disabled):hover .act { background: var(--primary-ink); color: #ffffff; transform: scale(1.08); }
    :host(.dark) .row:not(:disabled):hover .act { color: #111113; }
    .row.active .act, .row.done .act { background: none; transform: none; color: var(--primary-ink); }
    .act .pring { width: 26px; height: 26px; transform: rotate(-90deg); }
    .act .pring .t { stroke: currentColor; opacity: 0.18; }
    .act .pring .b { stroke: currentColor; stroke-linecap: round; transition: stroke-dashoffset 0.35s ${EASE_OUT}; }
    .row.done .act svg { stroke-dasharray: 26; stroke-dashoffset: 0; animation: draw 0.45s ${EASE_OUT}; }
    @keyframes draw { from { stroke-dashoffset: 26; } to { stroke-dashoffset: 0; } }
    .num { font-variant-numeric: tabular-nums; }
    .strong { color: var(--primary-ink); font-weight: 600; }

    .skeleton { padding: 2px 8px 2px; display: flex; flex-direction: column; gap: 2px; }
    .sk-row { display: flex; align-items: center; gap: 10px; padding: 11px 10px 11px 12px; border-radius: 12px;
      animation: breathe 1.4s ease-in-out infinite; animation-delay: calc(var(--i, 0) * 180ms); }
    .sk-lines { flex: 1; display: flex; flex-direction: column; gap: 7px; }
    .sk-a { height: 11px; width: 38%; border-radius: 6px; background: var(--row-fill); }
    .sk-b { height: 9px; width: 64%; border-radius: 6px; background: var(--row-hover); }
    .sk-c { width: 30px; height: 30px; border-radius: 50%; background: var(--row-hover); }
    @keyframes breathe { 0%, 100% { opacity: 1; } 50% { opacity: 0.4; } }
    .msg { padding: 10px 18px 16px; text-align: center; color: var(--secondary-ink); font-size: 12px; line-height: 1.45; display: flex; flex-direction: column; align-items: center; gap: 8px; }
    .msg svg { width: 18px; height: 18px; }
    .msg.soft { padding-top: 2px; font-size: 11.5px; }
    .msg.inline { padding: 0 16px 8px; }
    .msg.error { color: var(--danger-ink); }
    .dots::after { content: ""; display: inline-block; width: 1.2em; text-align: left; animation: dots 1.2s steps(4, end) infinite; }
    @keyframes dots { 0% { content: ""; } 25% { content: "."; } 50% { content: ".."; } 75% { content: "..."; } }

    .foot { padding: 9px 14px; border-top: 1px solid var(--divider); display: flex; align-items: center; justify-content: space-between; gap: 8px; }
    .foot-btn { display: flex; align-items: center; gap: 7px; border: 0; background: none; cursor: pointer; font-size: 11.5px; color: var(--secondary-ink); opacity: 0.8; transition: opacity 0.16s; padding: 0; }
    .foot-btn:hover { opacity: 1; }
    .foot-btn:hover span { text-decoration: underline; text-underline-offset: 2px; }
    .foot-btn svg { width: 14px; height: 14px; flex-shrink: 0; }
    .undo { font-size: 11px; font-weight: 600; padding: 3px 9px; border-radius: 7px; border: 0; cursor: pointer; background: var(--pill-bg); color: var(--primary-ink); }

    /* Toast */
    .toast {
      position: fixed; z-index: 2147483647; padding: 9px 14px 9px 11px; border-radius: 14px; display: flex; align-items: center; gap: 8px;
      font-size: 12px; font-weight: 600; color: var(--primary-ink);
      background-color: var(--glass-surface);
      -webkit-backdrop-filter: blur(28px) saturate(180%); backdrop-filter: blur(28px) saturate(180%);
      border: 1px solid var(--glass-border); box-shadow: var(--glass-shadow), var(--glass-specular);
      opacity: 0; transform: translateY(12px) scale(0.95); pointer-events: none;
      transition: opacity 0.2s ease, transform 0.5s ${EASE_SPRING};
      max-width: 300px;
    }
    .toast.show { opacity: 1; transform: none; }
    .toast svg { width: 15px; height: 15px; flex-shrink: 0; }
    .toast.show svg.check { stroke-dasharray: 26; animation: draw 0.45s ${EASE_OUT} 0.12s backwards; }

    @media (prefers-reduced-motion: reduce) {
      .popover, .row, .act, .toast, .sk-row, .list.animate .row, .row .fill, .thumb canvas, .dots::after { transition-duration: 0.01ms !important; animation: none !important; }
    }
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
    alert: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><line x1="12" y1="8" x2="12" y2="12.5"/><line x1="12" y1="16" x2="12.01" y2="16"/></svg>`,
    rowDown: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"><line x1="12" y1="5" x2="12" y2="18"/><polyline points="6.5 12.5 12 18 17.5 12.5"/></svg>`,
    rowCheck: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"/></svg>`,
    toastCheck: `<svg class="check" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"/></svg>`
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

  function setTriggerLabel(entry, text) {
    if (!entry || !entry.labelEl) return;
    if (entry.labelEl.textContent !== text) entry.labelEl.textContent = text;
    // The pill grows by exactly the label's width (estimated while hidden).
    const measured = entry.labelEl.scrollWidth;
    const w = measured > 0 ? measured : Math.ceil(String(text).length * 7.4) + 16;
    entry.host.style.setProperty("--label-w", `${Math.ceil(w) + 2}px`);
  }

  function applyEntryAppearance(entry) {
    entry.host.classList.toggle("anchor-left", overlayPosition.endsWith("-left"));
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
      <button class="trigger" type="button" title="Download this video" aria-label="Download this video" aria-haspopup="dialog" aria-expanded="false">
        <span class="face">
          <svg class="ring" viewBox="0 0 36 36" aria-hidden="true">
            <circle class="track" cx="18" cy="18" r="${RING_R}" fill="none" stroke-width="2.6"/>
            <circle class="bar" cx="18" cy="18" r="${RING_R}" fill="none" stroke-width="2.6" stroke-dasharray="${RING_C.toFixed(3)}" stroke-dashoffset="${RING_C.toFixed(3)}"/>
          </svg>
          ${getDownloadIconSvg()}
          <svg class="ok" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="20 6 9 17 4 12"/></svg>
        </span>
        <span class="label">Download</span>
      </button>`;

    const trigger = root.querySelector(".trigger");
    const ringEl = root.querySelector(".ring");
    const ringCircle = ringEl.querySelector(".bar");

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
          positionEntry(entry);
          setEntryVisible(entry, true);
        }
        clearTimeout(entry.warmTimer);
        entry.warmTimer = setTimeout(() => { if (entry.hovered) prefetchOptions(entry); }, 450);
      }
    };
    entry.onLeave = () => {
      clearTimeout(entry.hoverTimer);
      clearTimeout(entry.warmTimer);
      entry.hoverTimer = setTimeout(() => {
        entry.hovered = false;
        const keepVisible = (menuOpen && activeEntry === entry) || (downloadingId && downloadingEntry === entry);
        if (showOnHover && !keepVisible) {
          setEntryVisible(entry, false);
        }
      }, 180);
    };

    entry.labelEl = root.querySelector(".label");
    applyEntryAppearance(entry);
    attachHoverListeners(entry);
    setTriggerLabel(entry, "Download");
    // Ask for this video's options as soon as the pointer reaches the button,
    // so the menu is ready by the time it is clicked.
    host.addEventListener("pointerenter", () => {
      setTriggerLabel(entry, entry.labelEl.textContent);
      prefetchOptions(entry);
    }, { passive: true });
    trigger.addEventListener("focus", () => prefetchOptions(entry));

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
    clearTimeout(entry.warmTimer);
    clearTimeout(entry.hideTimer);
    clearTimeout(entry.doneTimer);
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
    const shown = entry.trigger.classList.contains("visible");
    if (visible) {
      clearTimeout(entry.hideTimer);
      entry.hideTimer = null;
      if (entry.host.style.display === "none") {
        entry.host.style.display = "";
        void entry.trigger.offsetWidth; // start the entrance from the hidden state
      }
      if (!shown) entry.trigger.classList.add("visible");
      return;
    }
    if (shown) {
      entry.trigger.classList.remove("visible", "open");
      entry.trigger.setAttribute("aria-expanded", "false");
    }
    if (entry.host.style.display !== "none" && !entry.hideTimer) {
      entry.hideTimer = setTimeout(() => {
        entry.hideTimer = null;
        if (!entry.trigger.classList.contains("visible")) entry.host.style.display = "none";
      }, 320);
    }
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
      const keepVisible = (menuOpen && activeEntry === entry) || (downloadingId && downloadingEntry === entry);
      const allowed = overlayEnabled && !disabledHere && (!showOnHover || entry.hovered);
      const visible = allowed || keepVisible;
      const wasShown = entry.trigger.classList.contains("visible");
      if (visible) positionEntry(entry);
      setEntryVisible(entry, visible);
      entry.tick = (entry.tick || 0) + 1;
      if (visible && (!wasShown || entry.tick % 4 === 0)) ensureClickable(entry);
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
    // Grow out of the button that opened it.
    popover.style.setProperty("--origin", `${Math.round(b.left + b.width / 2 - left)}px ${Math.round(b.top + b.height / 2 - top)}px`);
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

  // Asks the page-world recorder (mse-tap.js) which network files this exact
  // <video> is playing.  Synchronous; returns null where it is not available.
  function queryElementStreams(video) {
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

  function buildInfo(entry) {
    const target = entry.video;
    return {
      src: target.currentSrc || target.src || "",
      duration: isFinite(target.duration) ? target.duration : 0,
      width: target.videoWidth || 0,
      height: target.videoHeight || 0,
      pageUrl: location.href,
      title: document.title,
      pageVideos: describeVideosInFrame(target),
      streams: queryElementStreams(target)
    };
  }

  const OPTION_CACHE_MS = 6000;
  let menuToken = 0;
  let matchInfo = "none";   // exact | duration | none
  let searching = false;    // still waiting for this video's stream to be detected
  let lastListSig = "";

  function requestOptions(entry) {
    return new Promise((resolve) => {
      let info;
      try { info = buildInfo(entry); } catch (e) { info = { pageUrl: location.href, title: document.title }; }
      try {
        chrome.runtime.sendMessage({ action: "overlay_get_options", info }, (res) => {
          if (chrome.runtime.lastError || !res) return resolve({ failed: true });
          entry.optCache = { res, at: Date.now() };
          resolve(res);
        });
      } catch (e) {
        resolve({ failed: true }); // extension reloaded: this page's script is orphaned
      }
    });
  }

  function prefetchOptions(entry) {
    if (!entry || entry.prefetching || (downloadingId && downloadingEntry === entry)) return;
    if (entry.optCache && Date.now() - entry.optCache.at < OPTION_CACHE_MS) return;
    entry.prefetching = requestOptions(entry).finally(() => { entry.prefetching = null; });
  }

  function applyResult(res) {
    options = (res.options || []).filter((o) => o.audio !== "muted");
    matchInfo = res.match || "none";
    message = res.busy && (!downloadingId || downloadingId === EXTERNAL_ID)
      ? { text: "A download from the extension popup is running in this tab. Its progress is shown in the popup and on the video's button." }
      : null;
  }

  async function openMenuFor(entry) {
    if (!entry || !entry.video || !entry.video.isConnected) return;
    if (activeEntry && activeEntry !== entry) {
      activeEntry.trigger.setAttribute("aria-expanded", "false");
      activeEntry.trigger.classList.remove("open");
    }
    ensurePortal();
    attachPortal();
    activeEntry = entry;
    menuOpen = true;
    entry.trigger.setAttribute("aria-expanded", "true");
    entry.trigger.classList.add("open");
    lastListSig = "";

    if (downloadingId && downloadingEntry === entry && downloadingId !== EXTERNAL_ID) {
      render();
      popover.classList.add("open");
      positionPopover();
      return;
    }

    const token = ++menuToken;
    message = null;
    searching = false;
    const cached = entry.optCache && Date.now() - entry.optCache.at < OPTION_CACHE_MS ? entry.optCache.res : null;
    if (cached && (cached.options || []).length) {
      loading = false;
      applyResult(cached);
    } else {
      loading = true;
      options = [];
    }
    render();
    popover.classList.add("open");
    positionPopover();

    // Always confirm with a fresh answer (reusing a prefetch already in flight).
    // Show whatever is found straight away; while it isn't tied to this exact
    // video yet, keep refining for a few seconds instead of giving up.
    let res = null;
    let shownKey = "";
    const stale = () => !menuOpen || activeEntry !== entry || token !== menuToken || !!downloadingId;
    for (let attempt = 0; attempt < 9; attempt++) {
      res = attempt === 0 && entry.prefetching ? await entry.prefetching : await requestOptions(entry);
      if (stale()) return;
      loading = false;
      if (res.failed) {
        searching = false;
        options = [];
        message = { text: "The extension was updated or reloaded. Refresh this page and try again.", error: true };
        break;
      }
      applyResult(res);
      if (res.busy || res.backendNeeded || (options.length && (res.match === "exact" || attempt >= 5))) { searching = false; break; }
      searching = !options.length;
      const key = JSON.stringify([options.map((o) => [o.group, o.title, o.meta, o.size]), matchInfo, searching]);
      if (key !== shownKey) {
        shownKey = key;
        render();
        positionPopover();
      }
      await new Promise((r) => setTimeout(r, attempt < 3 ? 600 : 1000));
      if (stale()) return;
    }
    if (!options.length && !message) {
      searching = false;
      message = {
        text: res && res.backendNeeded
          ? "YouTube downloads use the local backend. Open the extension popup and click Start Backend."
          : "This video's stream hasn't loaded yet. Play it for a moment, then open this menu again."
      };
    }
    searching = false;
    render();
    positionPopover();
  }

  function closeMenu() {
    menuOpen = false;
    menuToken++;
    searching = false;
    if (popover) popover.classList.remove("open");
    if (activeEntry && activeEntry.trigger) {
      activeEntry.trigger.setAttribute("aria-expanded", "false");
      activeEntry.trigger.classList.remove("open");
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

  function fmtDuration(sec) {
    if (!isFinite(sec) || sec <= 0) return "";
    const t = Math.round(sec);
    const h = Math.floor(t / 3600), m = Math.floor((t % 3600) / 60), r = t % 60;
    return h ? `${h}:${String(m).padStart(2, "0")}:${String(r).padStart(2, "0")}` : `${m}:${String(r).padStart(2, "0")}`;
  }

  function headerHtml() {
    const v = activeEntry && activeEntry.video;
    const w = v ? v.videoWidth : 0;
    const h = v ? v.videoHeight : 0;
    const dur = v ? fmtDuration(v.duration) : "";
    const title = (document.title || siteKey).replace(/\s+/g, " ").trim() || siteKey;
    const dims = w && h ? ` · <span class="num">${w}×${h}</span>` : "";
    return `<div class="head">
        <div class="thumb"><canvas width="88" height="88"></canvas>${dur ? `<span class="dur num">${dur}</span>` : ""}</div>
        <div class="head-text">
          <div class="h-title" title="${escapeHtml(title)}">${escapeHtml(title)}</div>
          <div class="h-sub">${escapeHtml(contextLabel())}${dims}</div>
        </div>
        <button type="button" class="icon-btn" data-act="close" aria-label="Close download menu">${ICONS.close}</button>
      </div>`;
  }

  // A still of the exact video the menu belongs to.  Drawing a cross-origin
  // video into a canvas is allowed (only reading pixels back is not).
  function drawThumb() {
    const v = activeEntry && activeEntry.video;
    const c = popover && popover.querySelector(".thumb canvas");
    if (!v || !c || !v.videoWidth || !v.videoHeight) return;
    try {
      const ctx = c.getContext("2d");
      const k = Math.max(c.width / v.videoWidth, c.height / v.videoHeight);
      const sw = c.width / k, sh = c.height / k;
      ctx.drawImage(v, (v.videoWidth - sw) / 2, (v.videoHeight - sh) / 2, sw, sh, 0, 0, c.width, c.height);
      requestAnimationFrame(() => c.classList.add("ready"));
    } catch (e) {}
  }

  function matchBadge(count) {
    if (!count) return "";
    if (matchInfo === "exact") return `<span class="match ok" title="These are the files this video is playing">${ICONS.check}This video</span>`;
    if (matchInfo === "duration") return `<span class="match" title="Matched by the video's length">Matched by length</span>`;
    return `<span class="match warn" title="Could not tell which video these belong to">Not sure which video</span>`;
  }

  function actHtml(isDl, done) {
    if (isDl) {
      const pct = Math.max(0, Math.min(100, (progress && progress.percentage) || 0));
      const C = 56.549;
      return `<svg class="pring" viewBox="0 0 24 24" aria-hidden="true"><circle class="t" cx="12" cy="12" r="9" fill="none" stroke-width="2.4"/><circle class="b" cx="12" cy="12" r="9" fill="none" stroke-width="2.4" stroke-dasharray="${C}" stroke-dashoffset="${(C - (pct / 100) * C).toFixed(2)}"/></svg>`;
    }
    return done ? ICONS.rowCheck : ICONS.rowDown;
  }

  function render() {
    if (!popover) return;
    const visible = options.filter((o) => o.audio !== "muted");
    const groups = [...new Set(visible.map((o) => o.group))];
    const showActiveDownload = downloadingId && activeEntry === downloadingEntry;
    const sig = visible.map((o) => `${o.group}|${o.title}|${o.meta}`).join("~");
    const animateRows = sig !== lastListSig;
    lastListSig = sig;

    let body = "";
    if (loading || (searching && !visible.length)) {
      body = `<div class="skeleton" aria-hidden="true">${[0, 1].map((i) => `<div class="sk-row" style="--i:${i}"><div class="sk-lines"><div class="sk-a"></div><div class="sk-b"></div></div><div class="sk-c"></div></div>`).join("")}</div>
        <div class="msg soft" role="status"><span class="dots">${searching ? "Finding this video's stream" : "Reading this video"}</span></div>`;
    } else if (message && !visible.length) {
      body = `<div class="msg${message.error ? " error" : ""}" role="status">${message.error ? ICONS.alert : ""}<span>${escapeHtml(message.text)}</span></div>`;
    } else {
      if (message) body += `<div class="msg inline${message.error ? " error" : ""}">${escapeHtml(message.text)}</div>`;
      body += `<div class="label-row"><span class="micro">${visible.length === 1 ? "Ready to save" : `${visible.length} options`}</span>${matchBadge(visible.length)}</div>`;
      body += `<div class="list${animateRows ? " animate" : ""}">`;
      let i = 0;
      for (const group of groups) {
        if (groups.length > 1) body += `<div class="group">${escapeHtml(group)}</div>`;
        for (const opt of visible.filter((o) => o.group === group)) {
          const isDl = showActiveDownload && opt.id === downloadingId;
          const done = doneIds.has(opt.id);
          const best = i === 0 && visible.length > 1 && !isDl && !done;
          body += `<button type="button" class="row${showActiveDownload && !isDl ? " dim" : ""}${isDl ? " active" : ""}${done ? " done" : ""}" data-id="${escapeHtml(opt.id)}" style="--i:${i}"${downloadingId ? " disabled" : ""}>
            <div class="fill" style="transform: scaleX(${rowFill(opt)})"></div>
            <div class="r-main">
              <div class="line"><span class="title">${escapeHtml(opt.title)}</span>${opt.badge ? `<span class="badge">${escapeHtml(opt.badge)}</span>` : ""}${best ? `<span class="badge best">BEST</span>` : ""}</div>
              <span class="sub">${rowSub(opt)}</span>
            </div>
            <span class="act" aria-hidden="true">${actHtml(isDl, done)}</span>
          </button>`;
          i++;
        }
      }
      body += `</div>`;
    }

    const footLeft = showActiveDownload
      ? `<button type="button" class="foot-btn" data-act="cancel">${ICONS.stop}<span>Cancel download</span></button>`
      : `<button type="button" class="foot-btn" data-act="hide">${ICONS.eyeOff}<span>${hiddenPending ? `Hidden on ${escapeHtml(siteKey)}` : `Hide button on ${escapeHtml(siteKey)}`}</span></button>`;

    popover.innerHTML = `${headerHtml()}${body}
      <div class="foot">${footLeft}${hiddenPending && !showActiveDownload ? `<button type="button" class="undo" data-act="undo">Undo</button>` : ""}</div>`;
    drawThumb();
  }

  // Updates the downloading row and the button in place (no re-render), so the
  // progress animates smoothly.
  function updateProgressUi() {
    const pct = Math.max(0, Math.min(100, (progress && progress.percentage) || 0));
    const e = downloadingEntry;
    if (e && downloadingId) {
      e.trigger.classList.remove("done");
      e.trigger.classList.add("busy", "expanded");
      e.trigger.classList.toggle("indeterminate", pct <= 0);
      const shown = pct <= 0 ? 22 : pct;
      e.ringCircle.setAttribute("stroke-dashoffset", (RING_C - (shown / 100) * RING_C).toFixed(3));
      setTriggerLabel(e, progress && progress.status === "muxing" ? "Merging" : `${Math.round(pct)}%`);
    }
    if (!menuOpen || !downloadingId || activeEntry !== downloadingEntry || !popover) return;
    const row = popover.querySelector(`.row[data-id="${CSS.escape(downloadingId)}"]`);
    if (!row) return;
    const opt = options.find((o) => o.id === downloadingId);
    row.querySelector(".fill").style.transform = `scaleX(${pct / 100})`;
    const bar = row.querySelector(".pring .b");
    if (bar) bar.setAttribute("stroke-dashoffset", (56.549 - (pct / 100) * 56.549).toFixed(2));
    if (opt) row.querySelector(".sub").innerHTML = rowSub(opt);
  }

  // Returns the button to rest; on success it briefly shows a drawn check.
  function finishTrigger(entry, ok) {
    if (!entry) return;
    entry.trigger.classList.remove("busy", "indeterminate");
    entry.ringCircle.setAttribute("stroke-dashoffset", RING_C.toFixed(3));
    clearTimeout(entry.doneTimer);
    if (ok) {
      entry.trigger.classList.add("done", "expanded");
      setTriggerLabel(entry, "Saved");
      entry.doneTimer = setTimeout(() => {
        entry.trigger.classList.remove("done", "expanded");
        setTriggerLabel(entry, "Download");
      }, 2600);
    } else {
      entry.trigger.classList.remove("expanded", "done");
      setTriggerLabel(entry, "Download");
    }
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
        finishTrigger(downloadingEntry, false);
        downloadingEntry = null;
        render();
      }
    });
  }

  function cancelDownload() {
    chrome.runtime.sendMessage({ action: "overlay_cancel_download" }, () => void chrome.runtime.lastError);
    downloadingId = null;
    progress = null;
    finishTrigger(downloadingEntry, false);
    downloadingEntry = null;
    render();
    showToast("Download cancelled");
  }

  function showToast(text, kind = "ok") {
    ensurePortal();
    attachPortal();
    toastEl.classList.remove("show");
    toastEl.innerHTML = `${kind === "error" ? ICONS.alert : ICONS.toastCheck}<span>${escapeHtml(text)}</span>`;
    positionToast();
    void toastEl.offsetWidth; // restart the entrance animation
    toastEl.classList.add("show");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => toastEl.classList.remove("show"), 2600);
  }

  // ------------------------------------------------ downloads started elsewhere
  // A download started from the extension popup is announced to every frame
  // with the addresses being saved; the button sitting on that video shows it.
  const EXTERNAL_ID = "__popup_download__";
  const RANGE_PARAMS = ["bytestart", "byteend", "range", "rn", "obufp", "index", "sq"];
  const normUrl = (u) => {
    try { const x = new URL(u, location.href); RANGE_PARAMS.forEach((k) => x.searchParams.delete(k)); x.hash = ""; return x.href; }
    catch (e) { return String(u || ""); }
  };
  const assetOf = (u) => {
    try {
      const efg = new URL(u).searchParams.get("efg");
      if (!efg) return null;
      let b = efg.replace(/-/g, "+").replace(/_/g, "/");
      while (b.length % 4) b += "=";
      const d = JSON.parse(atob(b));
      return d.xpv_asset_id != null ? String(d.xpv_asset_id) : (d.video_id != null ? String(d.video_id) : null);
    } catch (e) { return null; }
  };
  const dirOf = (u) => { try { const x = new URL(u); return x.origin + x.pathname.replace(/[^/]*$/, ""); } catch (e) { return ""; } };

  function entryForMedia(media) {
    if (!media) return null;
    const want = [media.url, media.videoUrl, media.audioUrl].filter(Boolean);
    if (!want.length) return null;
    const wantUrls = new Set(want.map(normUrl));
    const wantAssets = new Set(want.map(assetOf).filter(Boolean));
    const wantDirs = new Set(want.filter((u) => /\.m3u8(\?|$)/i.test(u)).map(dirOf));
    const live = [...entries.values()].filter((e) => e.video && e.video.isConnected);
    let byAsset = null, byDir = null;
    for (const e of live) {
      const s = queryElementStreams(e.video);
      const urls = [e.video.currentSrc || e.video.src || "", ...((s && s.tracks) || []).flatMap((t) => t.urls || [])].filter((u) => /^https?:/i.test(u));
      if (urls.some((u) => wantUrls.has(normUrl(u)))) return e;
      if (!byAsset && wantAssets.size && urls.some((u) => wantAssets.has(assetOf(u)))) byAsset = e;
      if (!byDir && wantDirs.size && urls.some((u) => [...wantDirs].some((d) => d && u.startsWith(d.replace(/[^/]*\/$/, ""))))) byDir = e;
    }
    if (byAsset || byDir) return byAsset || byDir;
    // A page with a single video (top frame only): that's the one.
    return window === window.top && live.length === 1 ? live[0] : null;
  }

  function attachExternalDownload(msg) {
    if (downloadingId) return downloadingId === EXTERNAL_ID;
    const entry = entryForMedia(msg.media);
    if (!entry) return false;
    downloadingId = EXTERNAL_ID;
    downloadingEntry = entry;
    externalTitle = msg.title || "";
    positionEntry(entry);
    setEntryVisible(entry, true);
    return true;
  }
  let externalTitle = "";

  chrome.runtime.onMessage.addListener((msg) => {
    if (msg.action === "overlay_download_progress") {
      if (msg.external && !attachExternalDownload(msg)) return;
      if (!downloadingId) return;
      progress = msg.progress || progress;
      updateProgressUi();
    } else if (msg.action === "overlay_download_complete") {
      if (msg.external && downloadingId !== EXTERNAL_ID) return; // not this frame's video
      if (!downloadingId) return;
      const external = downloadingId === EXTERNAL_ID;
      if (!external) doneIds.add(downloadingId);
      const opt = options.find((o) => o.id === downloadingId);
      downloadingId = null;
      progress = null;
      finishTrigger(downloadingEntry, true);
      downloadingEntry = null;
      if (menuOpen) render();
      const name = opt ? `${opt.title}${opt.size ? ` · ${opt.size}` : ""}` : (external && externalTitle ? externalTitle : "");
      showToast(name ? `Saved ${name}` : "Saved to Downloads");
      externalTitle = "";
    } else if (msg.action === "overlay_download_error") {
      if (msg.external && downloadingId !== EXTERNAL_ID) return;
      if (!downloadingId) return;
      downloadingId = null;
      progress = null;
      finishTrigger(downloadingEntry, false);
      downloadingEntry = null;
      externalTitle = "";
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
