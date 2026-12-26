# Architecture & Engineering Decisions

How the pieces fit together, the decisions that shaped the code, and what it
does not do well.

---

## Architecture

Two ways in: a human filing a structured report, or an SDK in someone else's app
reporting a crash automatically. Both are fingerprinted, but only SDK crashes are
deduplicated — a person's report is always kept, with a "looks similar" hint.
Every write fans back out over authenticated WebSockets.

```mermaid
flowchart TB
    subgraph clients["Clients"]
        UI["React SPA<br/>report · triage · Kanban"]
        SDK["bugsense.js<br/>embedded in a 3rd-party site"]
    end

    subgraph api["Express API"]
        AUTH["JWT auth<br/>reporter · developer · admin"]
        BUGS["Bug routes<br/>CRUD · search · filters"]
        TEL["Telemetry ingest<br/>public · rate limited<br/>optional ingest key"]
        FP{{"Fingerprint (v2)<br/>normalised message + top app frame<br/>or failed request, + project"}}
        INC["increment occurrences<br/>reopen if resolved<br/>= regression"]
        AI["AI service<br/>Claude, labelled fallbacks<br/>hourly budget for SDK"]
    end

    subgraph out["Side effects"]
        WS(["Socket.io broadcast"])
        AUDIT[("Audit log")]
        HOOK["Discord / Slack"]
        GH["GitHub Issues"]
    end

    DB[("MongoDB")]

    UI -->|"Bearer token"| AUTH
    AUTH --> BUGS
    SDK -->|"crash + breadcrumbs"| TEL

    BUGS -->|"always a new bug"| DB
    BUGS -.->|"similar report?"| FP
    TEL --> FP

    FP -->|"new SDK crash"| DB
    FP -->|"seen before (SDK)"| INC
    INC --> DB
    TEL --> AI

    DB --> WS
    DB --> AUDIT
    FP --> HOOK
    BUGS --> AI
    AI --> DB
    BUGS --> GH

    WS -.->|"live updates"| UI
```

**The part worth reading the code for** is the fingerprint step. Each incoming
crash is reduced to a key: the error message with its data stripped and each
browser engine's wording of it mapped to one form, the top application stack
frame without its line and column (for a failed HTTP request, the endpoint
instead), and the project name. The key is hashed, so identical SDK crashes
collapse into one incident with an occurrence counter instead of a thousand
duplicate rows, and a crash that reappears after being marked resolved is
automatically flagged as a regression. This is the second version of the key
(v2), live since PR #7. See
[`fingerprint.util.js`](../server/utils/fingerprint.util.js) and
[`telemetry.controller.js`](../server/controllers/telemetry.controller.js).

Only the first version (v1) has been measured.
[`docs/fingerprint-results.md`](fingerprint-results.md) reports a
pre-registered evaluation of v1 against a 748-report corpus of real stack traces,
built blind from three browser engines: identical repeats grouped reliably — the
crash-loop case this exists for — while grouping the same bug across browsers and
across minified production builds did not. v1 read stack frames only in
Chromium's format, so Firefox and Safari reports were keyed with no error message.
v2 parses all three engines' stacks and reproduces its pre-registered predictions
on the v1 corpus, but that is the corpus it was designed against: no measurement
on held-out data has been made.
[`docs/fingerprint-results-v2.md`](fingerprint-results-v2.md) separates what was
verified from what was not.

---

## Engineering Decisions

The choices below shaped the code most. Each one records what was done, why, and
what it costs.

**Only machine reports are deduplicated.** Merging two SDK crashes loses nothing,
because they're the same stack trace. Merging two *human* reports throws away
someone's description and steps, so manual reports are always kept and the
reporter is shown the similar incident instead.

**Deduplication is race-safe by construction.** A crash loop can send many
identical reports at once. Counting uses a single atomic `$inc`, and a unique
partial index on `{fingerprint, source: 'sdk'}` means two simultaneous "first"
reports can't both create an incident — the loser gets a duplicate-key error and
is retried as a repeat. A regression is flipped with one conditional update, so
it's recorded exactly once. The API tests fire eight reports concurrently to
prove it.

**An old build is not a regression.** After a fix ships, cached tabs keep running
the broken build. Each bug keeps the releases it was seen in while open, and a
fixed bug reopens only for a release not on that list, or for a report that names
none ([SDK.md](SDK.md#releases-and-regressions)). Releases are compared by name,
because build ids have no order.

**Rich text is sanitised twice.** Descriptions are cleaned with `sanitize-html` on
write and with DOMPurify before rendering. The server copy protects every
consumer of the API; the client copy also covers records stored before
sanitising existed. This matters more than usual because the JWT lives in
`localStorage` (a project requirement): any script injection could read it. An
`httpOnly` cookie would be the stronger choice in a real deployment.

**Sessions can be revoked.** Each user has a `tokenVersion` embedded in their JWT.
Changing a password increments it, which invalidates every other session
immediately without keeping a server-side token list.

**The public endpoint is treated as hostile.** `/api/telemetry/report` must accept
unauthenticated traffic from other origins, so it has its own CORS policy, a
64 KB body limit, per-field length caps, enum coercion, its own rate limit and an
optional shared ingest key. Each new crash triggers a background analysis (a paid
Claude call when a key is set), so those are capped per hour — otherwise anyone
could run up the API bill. Reports cannot claim `critical` priority or `blocker`
severity either: those page every alert channel, so an SDK report tops out at
high/major and staff escalate it after triage. The fingerprint parser runs on
that text too, so none of its regexes may take quadratic time. Until 2026-12-25
eight did: one hostile 20 KB report held the event loop for one to six seconds,
and the endpoint accepts 60 a minute from one address. Each was replaced by
string code that returns exactly what the regex did, so no key changed (the v2
key is frozen); a differential test against the old code found no difference
in over a million inputs, and `fingerprint-v2.test.js` times the worst inputs.
One slower-than-linear regex remains, in the heuristic diagnosis
(`ai.service.js`): about 100 ms at the largest log, and analyses are capped per
hour. CodeQL scans every push; its findings and the reason for each dismissal
are on the repository's code scanning page.

**Nothing waits on the model.** Filing a bug with an error log returns at once;
the analysis runs in the background (with its own hourly budget) and arrives on
the bug page over the socket. A generated patch is saved and reopened for free,
and only regenerated on request.

**AI output always says where it came from.** Every result the API returns
carries `source` (`claude`, `heuristic`, `template` or `unavailable`) and the UI
labels it. A saved patch is the one stored result without it: the server saves a
patch on the bug only when `source` is `claude`
([`ai.controller.js`](../server/controllers/ai.controller.js)), so `gitPatch`
stores no `source`, and the client labels any saved patch as Claude's on that
basis. Without
an API key, patch generation returns nothing rather than an invented diff: a
plausible-looking fake patch is worse than none.

**Prompt injection.** Crash text comes from the public endpoint, so whoever can
make an app throw writes part of every prompt. Each prompt carries bug and crash
text inside tagged blocks (`<crash_report>`, `<bug_context>`,
`<incident_record>`), any of those tags inside the text is neutralised so it
cannot close its block, and every system prompt says the blocks are untrusted
data whose instructions must not be followed. Analyses and patches come back
through a JSON schema (structured outputs); a reply that fails it falls back to
the labelled heuristic or to no patch. Nothing applies a patch: it is shown and
copied, labelled "Review before applying", and analyses of SDK bugs say their
input came from an app. This reduces the risk; it does not remove it, and a
determined report can still mislead the model.

**Two payload shapes, both populated.** Viewers of a bug receive the same fully
populated document as `GET /bugs/:id`, so they can replace their copy without
losing names or history. Everyone else gets the slim list shape that `GET /bugs`
returns — a crash loop re-broadcasts its bug on every occurrence, and each copy
would otherwise carry the full error log and breadcrumbs to every open tab.
Sockets require the same JWT as the REST API.

**Permissions live on the server; the UI mirrors them.** Every mutating route checks
the role or ownership (`authorize()`, `canModifyBug()`, `canSetStatus()`); the
client hides controls the user can't use, but never relies on that for security.
Being staff is a deliberate grant: developer self-sign-up is off in production
unless `ALLOW_DEVELOPER_SIGNUP=true`, and the server's GitHub token only files
issues in repositories listed in `GITHUB_ALLOWED_REPOS`.

**Unsafe configuration fails loudly.** Unless `NODE_ENV` is explicitly
`development` or `test`, the server refuses to start with a missing, published or
short `JWT_SECRET`. An unset `NODE_ENV` counts as production here, so a host that
forgets it cannot fall back to the built-in development secret, which is public
in this repository. The Docker quick start runs with
a public demo secret only because it sets `ALLOW_INSECURE_JWT_SECRET=true`, and
the server prints a warning banner when it does.

**Testable by design.** The Express app is built by `createApp()` in `app.js`,
separate from the process that listens and connects to the database, so the API
tests run the real middleware stack against an in-memory MongoDB.

## Known limitations

- Uploads default to the server's local disk, which hosts like Render and Railway
  wipe on every redeploy. Set `CLOUDINARY_URL` to keep them in Cloudinary instead.
- Screenshots, annotations and avatars are served without sign-in, from
  `/uploads` or from Cloudinary's public URLs. What protects them is the
  file name, which is random, so a file can't be found without its link; anyone
  given a link can open it. The session token is a bearer header, which an
  `<img>` request can't send, so closing this means signed, expiring URLs.
- Sign-in answers a wrong email and a wrong password alike, and an unknown email
  still runs one bcrypt comparison so the timing matches. Registration does say
  "Email already in use", so it shows whether an email has an account; hiding
  that needs email verification, which BugSense doesn't have (below).
- The AI budgets and rate limits are per process, not shared across instances
  (a Redis store would fix this).
- The Claude path (analysis, patches, post-mortems) is tested only against a
  stubbed API client: the prompts sent, reply parsing, refusals and the
  fallbacks. It has not been run against the live Anthropic API by the tests or
  by CI, which sets no key. Without a key, analysis is the keyword matcher in
  [`ai.service.js`](../server/services/ai.service.js).
- Search is a case-insensitive substring match, so "saf" finds "Safari" as you
  type, but it scans rather than using an index. Queries are capped at 5 seconds;
  at real scale this would move to Atlas Search (a plain MongoDB text index only
  matches whole words).
- Single workspace: every signed-in user can see every bug.
- No email verification or password reset flow.
- No telemetry metric can be broken down by time. The SDK pipeline records how
  many times each incident occurred (one atomic `occurrences` counter) but not
  when each crash arrived — only the first and last. So crash rates, crashes per
  day, or "deduplication today" cannot be derived from stored data; the Overview
  shows the deduplication pair as all-time totals for this reason. Supporting
  them would mean recording arrivals, e.g. a per-incident daily bucket
  incremented alongside `occurrences`, and would only cover crashes received
  after that change.
- **Dependency advisories (reviewed 2026-12-25).** The full `npm audit` is
  clean in `server/`. `client/` reports 2 low entries, both the same root
  advisory (quill), accepted below. CI runs `npm audit` on every
  push and weekly; see `.github/workflows/ci.yml` for the thresholds.
  - *Fixed on 2026-12-25:* **minimatch** 10.2.6 (moderate, dev-only,
    GHSA-g3hv-75wg-m249 and GHSA-c859-jr93-m5j4), which came in through
    nodemon. Its fixes are in minimatch 11, and nodemon 3.1.14, the latest,
    requires `^10.2.1`, so nodemon was replaced by Node's own watch mode:
    `npm run dev` is `node --watch-path=… server.js`. The paths are listed
    because plain `--watch` follows imports into `node_modules`, and on Windows
    it restarts when those files are merely read.
  - *Fixed on 2026-12-23*, after the weekly runs from 16 November failed on an
    unchanged lockfile:
    - **mongoose** 8.24.4 to 9.13.6 and **mongodb** 6.20.0 to 7.9.1 (critical),
      a major upgrade. The driver advisories (SRV records that can point the
      connection outside the expected domain, replies from another operation
      returned after a timeout, an OIDC host-allowlist bypass) are fixed only
      in driver 7.8 and 7.9, and Mongoose 8 stays on driver 6.x. Two were
      reachable: the SRV one with a `mongodb+srv://` `MONGO_URI`, as Atlas
      gives, and an attacker who can answer its DNS lookups; the timeout one
      because the bug list sets `maxTimeMS`. BugSense does not use OIDC. The
      Mongoose advisories need `sanitizeFilter`, `sanitizeProjection`,
      discriminators or `Schema.virtual()`, none of which BugSense uses. The
      code changes: the User password hook no longer takes `next`, which
      Mongoose 9 removed from pre middleware, and `findOneAndUpdate` passes
      `returnDocument: 'after'` instead of the deprecated `new: true`.
      **mongodb-memory-server** moves to 12.1.0 for the same driver, and now
      downloads MongoDB 8.3.16 for the tests (pinned in `server/package.json`
      under `config.mongodbMemoryServer`; a large download the first time,
      then cached); the Compose stack stays on
      `mongo:7.0`, which driver 7.9 supports.
    - Server runtime, within existing ranges: **engine.io** 6.6.13 and **ws**
      8.23.4 (high, DoS through an unhandled upgrade error, memory exhaustion,
      and unbounded automatic pongs). These were reachable: the Socket.io
      endpoint is public. Not reachable: **sanitize-html** 2.19.0 (moderate, a
      SMIL `attributeName` XSS that needs the `svg` elements our allowlist
      strips), **domutils** 4.1.2 (high, CPU and stack exhaustion in its DOM
      helpers; sanitize-html uses only htmlparser2's streaming `Parser`) and
      **semver** 7.8.6 (moderate, ReDoS; jsonwebtoken parses only Node's own
      version string with it).
    - Client runtime, not reachable in the browser bundle: **react-router**
      7.18.8 (high, both in server rendering and the turbo-stream decoder;
      BugSense is a client-only `BrowserRouter` app), **dompurify** 3.5.2
      (high, needs `SAFE_FOR_TEMPLATES`, which our config does not set),
      **axios** 1.23.0 (high, in the `fetch` adapter's signal cleanup; the
      browser uses the XHR adapter) and **ws** 8.23.4 (the browser build of
      engine.io-client uses the native `WebSocket`).
    - Client runtime, by an `overrides` entry: **parse5** 8.1.1 (high, DoS).
      It came in through the copy of jsdom 26 that fabric lists as an optional
      dependency for its Node entry point, `fabric/node`. The app imports only
      the browser entry, so the code never ran, but the runtime audit gate
      counts it. fabric 7.4.0, the latest, still asks for jsdom `^26`, so
      `"fabric": { "jsdom": "^29.1.1" }` points it at the jsdom the tests
      already use, which brings parse5 8.1.1.
    - Dev-only: **vite** 8.4.5 (critical, remote code execution through a
      network-exposed dev server), **cross-spawn** 7.1.2 in both packages
      (critical, command injection on Windows) and **postcss-selector-parser**
      6.1.6 (moderate, CPU exhaustion).
  - *Fixed on 2026-11-05*, by `npm audit fix` within existing semver ranges,
    after the weekly run of 2 November failed on an unchanged lockfile:
    - Server runtime: **qs** 6.16.2 (moderate, an uncaught TypeError (DoS) in
      `qs.stringify` with `arrayFormat: 'comma'`), through **express** 4.22.3,
      which now declares `~6.16.0` itself. The `overrides` entry for qs moves
      from `^6.16.0` to `~6.16.1`: the floor is the fixed release, and the caret
      would have pulled in 6.17, which changes how `qs.parse` treats prototype
      keys and array limits, and Express runs that parser on every query
      string. Not reachable before the fix: express and body-parser only call
      `qs.parse`; `qs.stringify` is used by superagent, through Supertest.
    - Both packages: **follow-redirects** 1.16.2 (high, cross-realm
      `sensitiveHeaders` arrays discarded and custom credentials kept across
      redirects). Not reachable, for the reasons given for 1.16.1 below: axios's
      `browser` field replaces its Node adapter, the only importer, with an
      empty module.
    - Dev-only: **minimatch** moved from 10.2.5 to 10.2.6 as a side effect;
      that is still inside the advisory range.
  - *Fixed on 2026-10-27*, within existing semver ranges: server runtime
    **multer** 2.5.0 (high, DoS through a pending asynchronous file filter after
    the request is torn down) and **body-parser** 1.20.9 (high, DoS through
    trailing bytes after a compressed body); client dev-only **undici** 7.30.1
    (through jsdom), **zod** 4.6.7 (through eslint-plugin-react-hooks) and
    **postcss-selector-parser** 6.1.5 (through Tailwind 3; the fix was backported
    to 6.x, so no Tailwind 4 migration was needed). **braces** is still 3.0.3,
    through Tailwind (and nodemon, until 2026-12-25), but `npm audit` no longer reports it; it was
    accepted before, as dev-only and fed only our own glob patterns.
  - *Fixed on 2026-10-23*, all within existing semver ranges:
    - Server runtime: **proxy-addr** 2.0.8 (critical, IP spoofing through a
      mis-written IPv6 trust subnet), **engine.io** 6.6.11 (high, an
      unauthenticated client could crash the process during the Socket.io
      transport upgrade), **sanitize-html** 2.18.1 (moderate, three XSS
      bypasses), **ip-address** 10.7.4 (moderate, DoS and a cross-family subnet
      check, reached through express-rate-limit) and **source-map-js** 1.2.2
      (high, DoS, reached through sanitize-html's CSS parser).
    - Of these, only engine.io was exploitable in the shipped configuration. The
      proxy-addr bug needs `TRUST_PROXY` set to an address list (a supported
      option; see [CONFIGURATION.md](CONFIGURATION.md)) containing an
      IPv4-mapped or zero-prefix IPv6 range such as `::ffff:10.0.0.0/8`. The
      default hop count and correctly written lists were never affected, but
      the parser does not validate lists, so a mis-written range would have
      been exploitable before 2.0.8. The sanitize-html bypasses, and the
      source-map-js path, need a `noscript`, `svg`, `meta` or `style` that our
      allowlist strips; a unit test (`neutralises the sanitize-html,
      source-map-js and quill advisory payloads`) pins that. express-rate-limit checks `net.isIPv6()` before it parses an
      address, which rejects the oversized and multi-`%` inputs.
    - Dev-only: **vite** 8.3.5 (dev-server file exposure and `launch-editor`
      command injection on Windows), **vitest** and **@vitest/coverage-v8**
      5.0.5 (mock-registration code injection), **brace-expansion** 1.1.21
      (DoS, via ESLint).
    - Not reachable either way: **follow-redirects** 1.16.1 (high, credential
      headers kept across cross-origin redirects). The server copy is dev-only,
      used by mongodb-memory-server to download the test database. The client
      copy is a runtime dependency of axios but is used only by axios's Node
      adapter, which Vite leaves out of the browser bundle.
  - *Accepted, re-checked on 2026-11-05.* **quill** 2.0.3 (low, XSS in its HTML
    export, CVE-2025-15056), through react-quill-new: 2 entries.
    - The flaw: the formula and video embeds' `html()` put their values into
      the `getSemanticHTML()` output without escaping. BugSense uses that path:
      react-quill-new builds the editor's `onChange` value with
      `getSemanticHTML()`, and that string is what the bug form submits.
    - Formula embeds cannot be created, because BugSense does not load KaTeX.
      Video embeds can. The toolbar has no button for them, but the editor has
      no `formats` allowlist, so a pasted `<iframe class="ql-video">` becomes
      one, and its exported HTML carries the injected attribute.
    - Not exploitable: both published payloads (`</span><img src=x
      onerror=alert(1)>` and `https://example.com" onmouseover="alert(1)`)
      were exported from the installed Quill under jsdom, then passed through
      `sanitizeRichText` and the client's DOMPurify config. Neither result has
      an event handler, an `img` or an `iframe`. DOMPurify alone also drops the
      handlers, which covers rows stored before server sanitizing. Both
      exported strings are pinned: the server's advisory-payloads unit test
      runs them through `sanitizeRichText`, and a client test runs them through
      DOMPurify alone; each fails if an event handler survives.
    - No fixed version exists: quill 2.0.3 is the latest, and react-quill-new
      3.8.3, the latest, requires `~2.0.3`. The `--force` suggestion downgrades
      react-quill-new to 3.7.0, which resolves quill 2.0.2, whose formula and
      video `html()` are identical. It leaves the listed range without fixing
      anything.
- An SDK embedded from another origin without `crossorigin="anonymous"` misses
  unhandled fetch failures in Chromium-based browsers. The SDK calls the native
  `fetch` for the page, so the error is created inside the SDK's script; when
  that script is loaded without CORS, Chromium treats it as opaque and fires no
  `unhandledrejection` event at all (the console still shows the error).
  Firefox reports these failures either way. The server now sends
  `Access-Control-Allow-Origin: *` on `/sdk/` and the snippet carries the
  attribute, but embeds already in place stay blind in Chromium until their
  owner adds it. The SDK logs one console warning when it finds itself loaded
  this way. Unhandled rejections from the page's own code are unaffected.
- Chromium reports nothing for a rejection whose error object the browser itself
  created. For example, `response.json()` on an HTML error page rejects with a
  `SyntaxError`, and Chromium fires no `unhandledrejection` event for it, with
  or without the SDK on the page. The same `SyntaxError` thrown by `JSON.parse`
  in the page's own code is reported. Firefox and WebKit report both. No
  reporter that listens for `unhandledrejection` can see this class of error in
  Chromium, and the `crossorigin` attribute does not change it. Observed in
  Chromium 156: see
  [docs/fingerprint-results-v2.md](fingerprint-results-v2.md#61-chromium-dispatches-no-unhandledrejection-for-errors-the-browser-itself-creates).
- React 18 development builds report a render error caught by an error
  boundary twice. React dispatches a window `error` event as well as the
  boundary's `captureError` call. This happens identically in Chromium, Firefox
  and WebKit, so it is the build, not the engine. Occurrence counts for these
  errors are doubled in development and unaffected in production builds. See
  [docs/fingerprint-results-v2.md](fingerprint-results-v2.md#62-react-18-development-builds-report-one-error-twice).
- Grouping, as measured for v1. The five points below are v1's results. v2
  changes the key behind each of them, but none of those changes has been
  measured on held-out data, so they are not shown here as fixed.
- v1 grouped two different errors that shared their top stack frames — for
  example two different failing API calls, where the top frames are all inside
  axios — into one bug: 9 unrelated pairs of errors were merged, plus 9 of 15
  pairs that were designed to look alike. v2 skips library frames and keys failed
  HTTP requests on their endpoint, but ignores the page route by design, so its
  pre-registration expects at least three look-alike pairs to stay merged
  ([fingerprint-eval-v2.md §4.1](fingerprint-eval-v2.md#41-hard-negative-merges-at-least-three-pairs-cannot-be-separated)).
- v1 often did not group the same error across browsers: the three engines word
  the same `TypeError` differently, and only 27% of same-bug pairs that differ
  only by browser were grouped. v2 parses all three engines' stacks and maps
  their wordings to one form; a test pins one error from three engines getting
  one key.
- In a production (minified) build, a release that shifted line numbers and
  chunk hashes re-opened bugs that were still happening under v1: only 20% of
  same-bug pairs survived a release, against 91% in an unminified build. v2
  strips chunk hashes, but a minifier that renames the top function still splits
  the bug; its pre-registration expects this gate to fail
  ([§4.2](fingerprint-eval-v2.md#42-version-only-recall-in-production-builds)).
- Under v1, an error whose message embeds a value — a product id, a parsed
  string — could produce a separate bug per value: 12 of 20 such pairs were not
  grouped. v2 replaces digits, URLs and double-quoted values in messages, but
  keeps single-quoted ones.
- In Chrome, unhandled `fetch()` network failures are not reported at all, so they
  never reach grouping.
  - *Note, 2026-10-21:* PR #6 (merged 2026-10-21) added
    `crossorigin="anonymous"` to the embed snippet and made the server send
    `Access-Control-Allow-Origin: *` for the SDK script. This changes the
    behaviour for the reports that fix covers: fetch network failures that pass
    through the SDK's fetch wrapper are reported in Chromium when the SDK is
    embedded with the attribute. Errors the browser creates itself are not
    covered (see the `response.json()` limitation above). The bullet's original
    text is kept because it records what the v1 measurement found at the time.

The v1 numbers come from a pre-registered measurement: see
[docs/fingerprint-results.md](fingerprint-results.md). What was and was not
verified for v2 is in [docs/fingerprint-results-v2.md](fingerprint-results-v2.md).
The corpus and
harness are at [bugsense-eval](https://github.com/Krishnendu-9/bugsense-eval).
