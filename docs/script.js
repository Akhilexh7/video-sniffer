(() => {
  // Theme switcher synced with localStorage
  const root = document.documentElement;
  const buttons = document.querySelectorAll("[data-theme-choice]");

  function applyTheme(mode) {
    const dark = mode === "dark";
    root.classList.toggle("dark", dark);
    root.dataset.theme = mode;
    buttons.forEach((btn) => {
      const active = btn.dataset.themeChoice === mode;
      btn.classList.toggle("on", active);
      btn.setAttribute("aria-checked", String(active));
    });
  }

  const initialMode = root.classList.contains("dark") ? "dark" : "light";
  applyTheme(initialMode);

  buttons.forEach((btn) => {
    btn.addEventListener("click", () => {
      const choice = btn.dataset.themeChoice;
      localStorage.setItem("unv-site-theme", choice);
      applyTheme(choice);
    });
  });

  // Interactive preview of the on-video download button & quality menu
  const stage = document.getElementById("demo-stage");
  const playBtn = document.getElementById("demo-play-btn");
  const timeCurrentEl = document.getElementById("demo-time-current");
  const timelineFillEl = document.getElementById("demo-timeline-fill");
  const trigger = document.getElementById("demo-trigger");
  const popover = document.getElementById("demo-popover");
  const closeBtn = document.getElementById("demo-close");
  const ring = document.querySelector(".demo-ring");
  const ringCircle = document.getElementById("demo-ring-circle");
  const rows = document.querySelectorAll("[data-demo-row]");
  const RING_C = 2 * Math.PI * 15.4;

  const TOTAL_SECONDS = 222; // 03:42
  let currentSeconds = 74;   // 01:14
  let isPlaying = true;
  let demoBusy = false;

  function formatTime(sec) {
    const m = Math.floor(sec / 60);
    const s = sec % 60;
    return `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
  }

  function renderPlayback() {
    if (timeCurrentEl) timeCurrentEl.textContent = formatTime(currentSeconds);
    if (timelineFillEl) timelineFillEl.style.width = `${((currentSeconds / TOTAL_SECONDS) * 100).toFixed(1)}%`;
  }

  setInterval(() => {
    if (!isPlaying) return;
    currentSeconds = currentSeconds >= TOTAL_SECONDS ? 0 : currentSeconds + 1;
    renderPlayback();
  }, 1000);

  if (playBtn && stage) {
    playBtn.addEventListener("click", () => {
      isPlaying = !isPlaying;
      stage.classList.toggle("playing", isPlaying);
      playBtn.setAttribute("aria-label", isPlaying ? "Pause preview video" : "Play preview video");
    });
  }

  function setMenuOpen(open) {
    if (!popover || !trigger) return;
    popover.classList.toggle("open", open);
    trigger.setAttribute("aria-expanded", String(open));
  }

  if (trigger && popover) {
    trigger.addEventListener("click", () => {
      setMenuOpen(!popover.classList.contains("open"));
    });
  }
  if (closeBtn) {
    closeBtn.addEventListener("click", () => setMenuOpen(false));
  }

  rows.forEach((row) => {
    row.addEventListener("click", () => {
      if (demoBusy) return;
      demoBusy = true;
      const fill = row.querySelector(".pop-fill");
      const sub = row.querySelector(".pop-row-sub");
      const originalText = sub.innerHTML;
      let pct = 0;

      if (ring) ring.classList.add("active");

      const timer = setInterval(() => {
        pct = Math.min(100, pct + 10);
        if (fill) fill.style.transform = `scaleX(${pct / 100})`;
        if (ringCircle) {
          ringCircle.setAttribute("stroke-dashoffset", (RING_C - (pct / 100) * RING_C).toFixed(3));
        }
        if (sub) {
          sub.innerHTML = pct < 100
            ? `Merging audio &middot; <span class="num">${pct}%</span>`
            : `Saved ${row.dataset.demoRow} preview`;
        }
        if (pct >= 100) {
          clearInterval(timer);
          setTimeout(() => {
            if (ring) ring.classList.remove("active");
            if (ringCircle) ringCircle.setAttribute("stroke-dashoffset", RING_C.toFixed(3));
            if (fill) fill.style.transform = "scaleX(0)";
            if (sub) sub.innerHTML = originalText;
            demoBusy = false;
          }, 1400);
        }
      }, 95);
    });
  });

  // Copy-to-clipboard pills & terminal commands
  document.querySelectorAll("[data-copy]").forEach((el) => {
    el.addEventListener("click", async () => {
      const text = el.getAttribute("data-copy");
      if (!text) return;
      const prev = el.textContent;
      try {
        await navigator.clipboard.writeText(text);
        el.textContent = "Copied";
        setTimeout(() => { el.textContent = prev; }, 1400);
      } catch (e) {}
    });
  });

  // Scroll reveal via IntersectionObserver
  const reveals = document.querySelectorAll(".reveal");
  if ("IntersectionObserver" in window) {
    const observer = new IntersectionObserver((entries) => {
      entries.forEach((entry) => {
        if (entry.isIntersecting) {
          entry.target.classList.add("in");
          observer.unobserve(entry.target);
        }
      });
    }, { threshold: 0.12 });
    reveals.forEach((el) => observer.observe(el));
  } else {
    reveals.forEach((el) => el.classList.add("in"));
  }
})();
