# BugSense — Smart Bug Reporting & AI Debug Assistant

[![CI Build](https://github.com/krishnendu-9/bugsense/actions/workflows/ci.yml/badge.svg)](https://github.com/krishnendu-9/bugsense/actions)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

> A bug tracker with an embeddable crash-reporting SDK — so it also catches the
> bugs nobody gets round to reporting.

Most bug trackers wait for a person to file a report. BugSense does that too —
rich text, numbered reproduction steps, auto-captured browser and OS details,
drag-and-drop screenshots you can mark up — but it also ships `bugsense.js`, a
zero-dependency script you drop into any web app. It captures crashes as they
happen, records the last fifteen things the user did before each one, and
collapses identical stack traces into a single incident with an occurrence
counter.

**Grouping is measured, not claimed.** A blind, pre-registered evaluation on 748
captured crash reports found that v1 kept identical repeats together (10 of 10)
but grouped only 29% of same-bug pairs across builds and browsers, which is why
the key was redesigned ([results](docs/fingerprint-results.md),
[corpus and harness](https://github.com/Krishnendu-9/bugsense-eval)).

Reports from people and reports from machines land in the same triage flow: the
same statuses and assignees, the same real-time Kanban board, the same audit
trail, the same Discord and Slack alerts. Claude suggests a likely cause and fix
where a key is configured, and says so plainly when one is not.

React 18 and Vite on the front, Express and MongoDB behind it, Socket.io for
live updates, JWT auth with role-based permissions, and Docker Compose with
nginx to run the lot. Tests are `node:test` with Supertest on the server and
Vitest with React Testing Library on the client, both run by CI.

---

## Run it in two commands

No API keys and no config. The full stack — MongoDB, the Express API and the
React client behind nginx — comes up with two commands. The first run pulls the
MongoDB image (about 300 MB) and builds the app, which takes a few minutes: two
in our tests on a fast connection with Docker already running, longer on a slow
one. After that, `docker compose up` is ready in about 20 seconds.

```bash
git clone https://github.com/krishnendu-9/bugsense.git
cd bugsense
docker compose up --build

# in a second terminal, load 3 demo users, 7 sample bugs (3 from the SDK) and a comment
docker compose exec server npm run seed
```

The server log opens with a `WARNING` that `JWT_SECRET` is a published example
value. That is expected for this local demo; set a real secret before exposing
the stack anywhere ([details](docs/CONFIGURATION.md#docker-the-details)).
Before a real deployment, also verify `TRUST_PROXY` against what sits in front of
the API. A wrong value lets clients bypass every per-IP rate limit
([pre-deploy check](docs/CONFIGURATION.md#before-the-first-deploy-verify-trust_proxy)).

The MongoDB container prints its own startup log too, including warnings that
access control is not enabled and hints about XFS and memory tuning; these are
expected for a local demo with no auth on the database.

Then open **http://localhost:8080** and sign in with:

| Role | Email | Password |
|---|---|---|
| Admin | `admin@bugsense.dev` | `password123` |
| Developer | `dev@bugsense.dev` | `password123` |
| Reporter | `reporter@bugsense.dev` | `password123` |

These accounts are for the local demo only. Compose turns on demo mode
(`ALLOW_DEMO_SEED`, `DEMO_MODE` in [`.env.example`](.env.example)); anywhere
else with `NODE_ENV=production` the seed refuses to create them, and the
sign-in page does not list them.

The whole application is explorable with zero configuration, but without
`ANTHROPIC_API_KEY` no AI is involved. Root-cause analysis then comes from a
keyword matcher: six regular-expression rules for common error shapes (JSON
parse failures, JWT/401, null property reads, "is not a function", database
connections, failed fetches) and a generic answer for anything else, labelled
"Heuristic Analysis" in the UI. Post-mortems fall back to a template filled from
the bug's data, and patch generation reports that it is unavailable rather than
inventing code. To use Claude for all three, set `ANTHROPIC_API_KEY` in a root
`.env` (copy [`.env.example`](.env.example)) and run `docker compose up` again.
The Claude path is covered only by tests against a stubbed API client; it has
not been verified against the live API.

Prerequisites for running it without Docker: Node.js 22.13+ (22 or 24 LTS) and a
MongoDB, local or Atlas. See
[docs/CONFIGURATION.md](docs/CONFIGURATION.md) for that path.

---

## Screenshots

![A crash triggered on the SDK sandbox arrives in the live feed and as a new bug at the top of the Bugs list; its page then scrolls to the flight recorder breadcrumbs that end in the crash](docs/images/demo.gif)

| Overview | Bug Detail |
|---|---|
| ![Overview with bug and project counts, charts and a table of recent bugs](docs/screenshots/dashboard.png) | ![A recurring SDK crash: occurrence count, error log, an analysis labelled Heuristic and the flight recorder timeline](docs/screenshots/bug-detail.png) |

| Kanban Board | SDK Sandbox |
|---|---|
| ![Kanban board with four status columns](docs/screenshots/kanban.png) | ![SDK sandbox with fault-injection buttons and a live ingestion feed](docs/screenshots/sdk-sandbox.png) |

*Screenshots use the seeded demo data plus simulated SDK traffic, with no AI key configured — which is why analyses are labelled "Heuristic".*

---

## Worth reading the code for

**Deduplication.** Each incoming crash is reduced to a key: the error message
with its data stripped (the digits in ids and numbers, URLs and double-quoted
values; single-quoted values are kept), the top application stack
frame without its line and column, and the project name. The key is hashed, so a
crash loop becomes one incident with a counter rather than a thousand rows.
Counting uses a single atomic `$inc` behind a unique partial index on
`{fingerprint, source: 'sdk'}`, so simultaneous first reports cannot both create
an incident; the API tests fire eight at once to prove it. How well the first
version of the key did this is measured in
[docs/fingerprint-results.md](docs/fingerprint-results.md): identical repeats
grouped reliably, grouping across minified production builds did not. See
[`fingerprint.util.js`](server/utils/fingerprint.util.js).

**The grouping fix (v2), not yet measured.** The v1 key read stack frames only
in Chromium's format. Firefox and Safari reports were keyed on their top frame
with no error message, so a Chromium report with a stack could never group with
them. v2 parses all three engines' stacks and reduces each engine's wording of
the same error to one form. Failed HTTP requests are keyed on the endpoint.

The design, thresholds and predictions were committed before the code. v2
reproduces its predictions on the v1 corpus, but that is the corpus it was
designed against. No measurement on held-out data has been made.
[docs/fingerprint-results-v2.md](docs/fingerprint-results-v2.md) separates what
was verified from what was not.

**The public telemetry endpoint is treated as hostile.**
`/api/telemetry/report` has to accept unauthenticated traffic from other
origins, so it gets its own CORS policy, a 64 KB body limit, per-field length
caps, enum coercion, its own rate limit and an optional shared ingest key.
Because each new crash triggers a background analysis (a paid Claude call when a
key is set), those are capped per hour — or anyone could run up the API bill —
and a report cannot claim `critical` priority or `blocker` severity, since those
page every alert channel. See
[`telemetry.controller.js`](server/controllers/telemetry.controller.js).

**AI output always declares its source.** Every result carries a `source` of
`claude`, `heuristic`, `template` or `unavailable`, and the UI labels it, so a
keyword-matched guess is never presented as a model's answer. Without an API key
patch generation returns nothing at all rather than an invented diff: a
plausible-looking fake patch is worse than none. See
[`ai.service.js`](server/services/ai.service.js).

**Prompt injection is reduced, not solved.** Anyone who can make an app throw
writes the crash text Claude reads. Prompts carry that text in delimited blocks
marked as untrusted data, replies must pass a JSON schema, and patches are never
applied automatically, but a crafted report can still mislead the model
([details](docs/ARCHITECTURE.md#engineering-decisions)).

The rest of the decisions, the architecture diagram and the known limitations
are in [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

---

## Embedding the SDK

```html
<script
  src="https://your-bugsense-host/sdk/bugsense.js"
  crossorigin="anonymous"
  data-api-url="https://your-bugsense-host"
  data-project="My Client App"
  data-key="your-ingest-key"
  data-widget="true"
></script>
```

Keep `crossorigin="anonymous"`: without it, Chromium reports nothing for
unhandled fetch rejections.

That one tag auto-reports uncaught errors and unhandled rejections, records the
last fifteen user actions before each crash, and, with `data-widget="true"`, adds a
floating "Report Bug" widget whose reports are filed one by one, never merged.
It never captures typed input and strips query strings from every URL it
reports, including those inside stack traces. It caps itself at 20 reports per
page session and suppresses repeats of the same error within 10 seconds, so a
crash loop in the host page cannot flood the endpoint.

Attributes, manual capture, privacy details and limits: [docs/SDK.md](docs/SDK.md).

---

## Tests

```bash
cd server && npm run lint && npm test      # npm run test:coverage for a report
cd client && npm run lint && npm test      # npm run test:coverage for a report
```

The server suite runs the real middleware stack against an in-memory MongoDB,
covering auth and roles, permissions and triage rules, XSS sanitization, SSRF
protection, telemetry deduplication and escalation limits, alert routing, upload
storage, audit events and socket authentication. The client suite covers
role-gated navigation, forms, dialogs, real-time updates on the bug page, crash
self-reporting and honest AI labelling, plus jsdom tests for the SDK itself. CI
runs all of it, with coverage, on every push. Set `MONGO_URI_TEST` to run the
server tests against an existing MongoDB instead — use a dedicated database, as
the suite drops it.

`e2e/` holds four Playwright smoke tests that CI runs against the real
`docker compose` stack after seeding it: sign-in, the overview and bug list in a
browser; a wrong password turned away; a crash thrown on another origin, posted
by the real SDK through nginx and found in the Bugs list; and the dashboard's
Content Security Policy.

`npm audit` finds nothing in either package's runtime dependencies beyond one
low advisory in `client/` with no upstream fix; it and a dev-only `server/`
advisory are explained in [known limitations](docs/ARCHITECTURE.md#known-limitations).

---

## Documentation

| Document | What is in it |
|---|---|
| [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) | How the pieces fit together, the engineering decisions behind them, and known limitations |
| [docs/API.md](docs/API.md) | Every REST endpoint, with auth and roles |
| [docs/CONFIGURATION.md](docs/CONFIGURATION.md) | Every environment variable, Docker details, running locally with Node, and deploying |
| [docs/SDK.md](docs/SDK.md) | Embedding `bugsense.js` in another app: attributes, manual capture, privacy and limits |

---

## License

[MIT](LICENSE) © 2026 Krishnendu Ghosh
