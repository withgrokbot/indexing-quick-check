// Shared mock routes for tests.
// ---------- end-to-end with mocked fetch ----------
export function mockFetch(routes, log = []) {
  return async (url, init) => {
    log.push({ url, ua: init.headers["user-agent"], redirect: init.redirect });
    const r = routes[url];
    if (!r) return new Response("not found", { status: 404 });
    if (r.location) return new Response(null, { status: r.status || 301, headers: { location: r.location } });
    return new Response(r.body ?? "", { status: r.status ?? 200, headers: r.headers || { "content-type": "text/html" } });
  };
}

export const goodHtml = '<html><head><title>Good page title</title><meta name="description" content="A description"><link rel="canonical" href="https://good.example/"></head><body>hi</body></html>';

export const goodRoutes = {
  "https://good.example/robots.txt": { body: "User-agent: *\nAllow: /\nSitemap: https://good.example/sitemap.xml\n", headers: { "content-type": "text/plain" } },
  "https://good.example/?secret=abc": { body: goodHtml },
  "https://good.example/sitemap.xml": { body: "<urlset><url><loc>https://good.example/</loc></url><url><loc>https://good.example/a</loc></url></urlset>", headers: { "content-type": "application/xml" } },
  "https://good.example/a": { body: "a" },
  "https://good.example/": { body: goodHtml },
};

