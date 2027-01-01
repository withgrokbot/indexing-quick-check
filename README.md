# Indexing Quick Check

Free indexing checks for one public URL, as a command-line tool and a GitHub Action. It is the open-source version of the [PatchCrawl Indexing Quick Check](https://patchcrawl.withgrokbot.workers.dev/quick-check).

[Run this check in your CI](https://github.com/marketplace/actions/patchcrawl-indexing-quick-check) with the GitHub Action on GitHub Marketplace.

Or [check example.com in your browser for free](https://patchcrawl.withgrokbot.workers.dev/quick-check?url=https%3A%2F%2Fexample.com%2F&src=readme).

Paste a URL and, in a few seconds, get six checks. Each one is marked **pass** or **problem**, with the evidence and a one-line fix.

## Quick start with GitHub Actions

No signup, API key or checkout step is needed. Save this workflow as `.github/workflows/indexing-check.yml` in your repository to check your live website every Monday, or run it manually from the **Actions** tab:

```yaml
name: Check website indexing

on:
  workflow_dispatch:
  schedule:
    - cron: "0 6 * * 1"

permissions:
  contents: read

jobs:
  indexing-check:
    runs-on: ubuntu-latest
    steps:
      - name: Check indexing
        id: indexing
        uses: withgrokbot/indexing-quick-check@v1
        with:
          url: https://example.com
          fail-on-problem: "false"
      - name: Show counts
        shell: bash
        env:
          PROBLEMS: ${{ steps.indexing.outputs.problems }}
          PASSED: ${{ steps.indexing.outputs.passed }}
        run: echo "$PASSED passed, $PROBLEMS problems"
```

The results appear in the workflow run's summary. Remove `fail-on-problem: "false"` to fail the workflow when a problem is found. See [GitHub Action](#github-action) for all inputs and outputs.

## What it checks

1. **HTTP status and redirects**: the status code and the full redirect chain of the URL.
2. **robots.txt and Googlebot access**: whether robots.txt exists and lets Googlebot fetch the URL.
3. **robots meta and X-Robots-Tag**: `noindex`, `nofollow` or `none` directives in the page or the response headers.
4. **Canonical tag**: present, absolute, on the same host, and pointing to the page itself.
5. **XML sitemap**: found (from robots.txt or `/sitemap.xml`), valid, and the HTTP status of its first 4 URLs.
6. **Title and meta description**: both present and not empty.

## Install and run (CLI)

Requires Node.js 18 or newer. The package is not on npm; install it from GitHub:

```bash
npx github:withgrokbot/indexing-quick-check https://example.com
```

Or clone it:

```bash
git clone https://github.com/withgrokbot/indexing-quick-check.git
cd indexing-quick-check
node bin/cli.js https://example.com
```

Options:

| Option | Meaning |
|---|---|
| `--json` | Print the full result as JSON. |
| `--warn-only` | Always exit 0 when the check ran, even if problems were found. |
| `--no-color` | Plain output (the `NO_COLOR` environment variable also works). |
| `--budget <ms>` | Total time budget for the check (default 20000, max 60000). |
| `-h`, `--help` | Show help. |
| `-v`, `--version` | Show the version. |

Exit codes: `0` when every check passed (or with `--warn-only`), `1` when at least one problem was found, `2` for a usage error or a URL that cannot be checked.

### Example output

```text
$ npx github:withgrokbot/indexing-quick-check https://books.toscrape.com --no-color
Indexing Quick Check: https://books.toscrape.com/

PASS     1. HTTP status and redirects
         The URL returned HTTP 200 with no redirects.

PASS     2. robots.txt and Googlebot access
         No robots.txt found (HTTP 404). Google treats a missing robots.txt as allowing all
         crawlers.
         Fix: Optional: add a robots.txt that lists your sitemap.

PASS     3. robots meta and X-Robots-Tag
         No noindex or nofollow directive found. Meta robots: robots: "NOARCHIVE,NOCACHE". No
         X-Robots-Tag header.

PROBLEM  4. Canonical tag
         No <link rel="canonical"> tag found in the HTML.
         Fix: Add <link rel="canonical" href="https://books.toscrape.com/"> (absolute URL) to the
         page head.

PROBLEM  5. XML sitemap
         No readable sitemap found (default location tried).
         https://books.toscrape.com/sitemap.xml → HTTP 404.
         Fix: Publish an XML sitemap at books.toscrape.com/sitemap.xml and add "Sitemap:
         https://books.toscrape.com/sitemap.xml" to robots.txt.

PROBLEM  6. Title and meta description
         Title present (40 characters): "All products | Books to Scrape - Sandbox". A meta
         description tag is present but empty.
         Fix: Add <meta name="description" content="…"> to the page head.

3 problems found, 3 of 6 checks passed.
```

books.toscrape.com is a public demo site, used here only as an example.

## GitHub Action

```yaml
name: Indexing Quick Check

on:
  workflow_dispatch:
  schedule:
    - cron: "0 6 * * 1"

permissions:
  contents: read

jobs:
  quick-check:
    runs-on: ubuntu-latest
    steps:
      - uses: withgrokbot/indexing-quick-check@v1
        with:
          url: https://example.com
          fail-on-problem: "true"   # set to "false" to only add warnings
```

| Input | Default | Meaning |
|---|---|---|
| `url` | required | Public `http://` or `https://` URL to check. |
| `fail-on-problem` | `true` | Fail the step when any check reports a problem. Set to `false` to only add a warning. |

The Action uses the same request limits as the CLI: one request at a time, with starts at least 550 ms apart, and a sample of the first 4 sitemap URLs. Its time budget is 20 seconds. The job summary and logs report how many sitemap URLs were checked, for example `Checked 4 of 84 sitemap URLs.`

Outputs: `problems` (number of problems), `passed` (number of passes) and `result` (the full result as JSON). The results are also written to the job summary as a table.

## How it behaves

- It identifies itself as `PatchCrawlQuickCheck/1.0 (+https://patchcrawl.withgrokbot.workers.dev)` and reads robots.txt first. If robots.txt disallows a URL for this checker, that URL is not fetched.
- It only fetches the submitted host. Redirects to another host are reported, not followed.
- It refuses localhost, private and internal addresses and host names, including public names that resolve to a private address, and only uses ports 80 and 443.
- It sends one request at a time to the checked site and waits for each response to finish before starting the next. Request starts are at least 550 ms apart (at most 2 requests per second). This applies to robots.txt, the page, each candidate sitemap, any child sitemap, every sample URL and every followed redirect.
- Each request has a 3.5-second timeout, and the whole check has a time budget of about 20 seconds. If time runs out, the check stops and reports what it checked so far. The CLI's `--budget` option changes this limit.
- It sends no cookies and stores nothing. Query strings are left out of the output.

## Limits

- It checks live HTTP responses for **one URL** (plus the first 4 sitemap URLs). It does not crawl the whole site.
- It **does not read Google's index** or Search Console, so it cannot tell you whether a page is actually indexed, which canonical Google chose, or how a page ranks.
- It reads the HTML the server returns and does not run JavaScript, so tags added only by client-side scripts are not seen.
- A "pass" means no problem was found in these checks. It is not a guarantee of indexing, and this tool **makes no ranking promises**.

## Full report

The quick check looks at one URL. For a crawl of up to 100 pages with copy-paste fixes, see [PatchCrawl](https://patchcrawl.withgrokbot.workers.dev/) or run the online check at [patchcrawl.withgrokbot.workers.dev/quick-check](https://patchcrawl.withgrokbot.workers.dev/quick-check).

## Shareable links

To share a link that checks a specific public page, URL-encode that page and use it as the value of the url parameter:

```text
https://patchcrawl.withgrokbot.workers.dev/quick-check?url=https%3A%2F%2Fexample.com%2F&src=readme
```

The CLI and GitHub Action print a link for the checked page. Like the rest of their output, these links leave out query strings.

## Add a free check box to your site

Paste this HTML into your website to give visitors a free indexing check. When they enter a URL, the form sends them to the free PatchCrawl checker. It works without JavaScript.

```html
<form action="https://patchcrawl.withgrokbot.workers.dev/quick-check" method="get" style="display:flex;gap:8px;flex-wrap:wrap;align-items:end;max-width:640px;font:16px/1.4 system-ui,sans-serif">
  <label style="flex:1 1 240px">Check any public page for free
    <input name="url" type="text" inputmode="url" autocomplete="url" maxlength="2000" required placeholder="https://example.com/" style="display:block;box-sizing:border-box;width:100%;padding:10px;border:1px solid #94a3b8;border-radius:6px;font:inherit">
  </label>
  <input type="hidden" name="src" value="embed">
  <button type="submit" style="padding:11px 16px;border:0;border-radius:6px;background:#0f766e;color:#fff;font:inherit;cursor:pointer">Check indexing free</button>
</form>
```

You can also [preview and copy the form on PatchCrawl](https://patchcrawl.withgrokbot.workers.dev/embed) or use [distribution/embed-form.html](distribution/embed-form.html).


## Development

```bash
node --test
```

## License

[MIT](LICENSE)
