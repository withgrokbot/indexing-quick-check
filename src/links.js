const QUICK_CHECK = "https://patchcrawl.withgrokbot.workers.dev/quick-check";
const SOURCES = new Set(["readme", "cli", "action", "embed"]);

export function trackedQuickCheckLink(url, src) {
  if (!SOURCES.has(src)) throw new Error("Unknown link source.");
  return QUICK_CHECK + "?url=" + encodeURIComponent(url) + "&src=" + encodeURIComponent(src);
}

// Build from the displayed label so query strings stay out of CLI and Action output.
export function checkedPageLink(result, src) {
  let label = String(result.checked || "");
  if (label.endsWith("?…")) label = label.slice(0, -2);
  try {
    const u = new URL(label);
    u.username = "";
    u.password = "";
    u.search = "";
    u.hash = "";
    if (u.href.length <= 2000) return trackedQuickCheckLink(u.href, src);
  } catch {}
  return QUICK_CHECK + "?src=" + encodeURIComponent(src);
}
