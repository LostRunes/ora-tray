// Colour themes (Settings > Appearance). "system" = the default light/dark that follows the OS.
// The choice is kept in localStorage, which all three windows share, and a `storage` event
// re-applies it in the other windows, so the tray panel and capture box change with the main window.

export const THEMES: { id: string; name: string; colors: string[] }[] = [
  { id: "system", name: "System", colors: ["#f6f5fb", "#7c5cff", "#ff8a65", "#121119"] },
  { id: "glow", name: "Glow", colors: ["#B8D8E6", "#CBB7E6", "#F4A7C4", "#FCD7A1", "#F6F2E8"] },
  { id: "starlight", name: "Starlight", colors: ["#6C4AB6", "#E98BCB", "#171B4A", "#F7F4FF", "#C9C6D9"] },
  { id: "celestial", name: "Celestial Night", colors: ["#0A1026", "#142B52", "#254A7A", "#D4B06A", "#F8F6EE"] },
  { id: "lotus", name: "Lotus Pond", colors: ["#0A3323", "#839958", "#F7F4D5", "#D3968C", "#105666"] },
  { id: "lotus-reverse", name: "Reverse Lotus", colors: ["#F7F4D5", "#839958", "#0A3323", "#D3968C", "#105666"] },
];

const KEY = "ora-theme";

export function currentTheme(): string {
  try {
    return localStorage.getItem(KEY) || "system";
  } catch {
    return "system";
  }
}

function paint(id: string) {
  if (id === "system" || !THEMES.some((t) => t.id === id)) delete document.documentElement.dataset.theme;
  else document.documentElement.dataset.theme = id;
}

export function applyTheme(id: string) {
  paint(id);
  try {
    localStorage.setItem(KEY, id);
  } catch {
    /* storage unavailable: the theme still applies to this window */
  }
}

// Development only: "?theme=lotus" previews a theme without saving it (used for screenshots).
const preview = import.meta.env.DEV ? new URLSearchParams(location.search).get("theme") : null;
paint(preview ?? currentTheme());
window.addEventListener("storage", (e) => {
  if (e.key === KEY) paint(e.newValue || "system");
});
