// theme.js
// Light / Dark theme for the popup. The choice is saved in chrome.storage.local
// ("uiTheme") so the on-video download button uses the same theme. A copy is
// kept in localStorage so the popup paints in the right theme without a flash.
(() => {
  const root = document.documentElement;
  const media = window.matchMedia("(prefers-color-scheme: dark)");

  function resolve(pref) {
    if (pref === "dark" || pref === "light") return pref;
    return media.matches ? "dark" : "light";
  }

  function apply(pref) {
    const mode = resolve(pref);
    root.classList.toggle("dark", mode === "dark");
    root.dataset.theme = mode;
    document.querySelectorAll("[data-theme-choice]").forEach((btn) => {
      const on = btn.dataset.themeChoice === mode;
      btn.classList.toggle("on", on);
      btn.setAttribute("aria-checked", String(on));
    });
    const thumb = document.querySelector(".theme-switch .seg-thumb");
    if (thumb) thumb.style.transform = mode === "dark" ? "translateX(0%)" : "translateX(100%)";
  }

  let current = localStorage.getItem("uiTheme") || "system";
  apply(current);

  if (window.chrome && chrome.storage && chrome.storage.local) {
    chrome.storage.local.get({ uiTheme: current }, (data) => {
      current = data.uiTheme || "system";
      localStorage.setItem("uiTheme", current);
      apply(current);
    });
    if (chrome.storage.onChanged) {
      chrome.storage.onChanged.addListener((changes, area) => {
        if (area === "local" && changes.uiTheme) {
          current = changes.uiTheme.newValue || "system";
          localStorage.setItem("uiTheme", current);
          apply(current);
        }
      });
    }
  }
  media.addEventListener("change", () => apply(current));

  document.addEventListener("DOMContentLoaded", () => {
    apply(current);
    document.querySelectorAll("[data-theme-choice]").forEach((btn) => {
      btn.addEventListener("click", () => {
        current = btn.dataset.themeChoice;
        localStorage.setItem("uiTheme", current);
        if (window.chrome && chrome.storage && chrome.storage.local) chrome.storage.local.set({ uiTheme: current });
        apply(current);
      });
    });
  });
})();
