// Caps how many paid AI calls may start per window. Background analyses (a new
// SDK crash, a new manual report) start without the caller asking for them,
// and interactive calls (analyse, patch, post-mortem) can be repeated by any
// staff account, so without a ceiling either could run up the API bill.
//
// Counters are in-process: with several server instances each gets its own
// budget, which is still a hard ceiling rather than an unbounded one.
const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

const createBudget = (envVar, fallback, windowMs) => {
  let windowStart = Date.now();
  let used = 0;

  const limit = () => {
    const configured = Number.parseInt(process.env[envVar], 10);
    return Number.isFinite(configured) && configured >= 0 ? configured : fallback;
  };

  return () => {
    const now = Date.now();
    if (now - windowStart >= windowMs) {
      windowStart = now;
      used = 0;
    }
    if (used >= limit()) return false;
    used += 1;
    return true;
  };
};

// Public SDK endpoint: unauthenticated, so the tighter budget.
export const tryConsumeTelemetryAIBudget = createBudget('TELEMETRY_AI_HOURLY_BUDGET', 20, HOUR_MS);

// Signed-in users filing bugs with an error log.
export const tryConsumeReportAIBudget = createBudget('REPORT_AI_HOURLY_BUDGET', 100, HOUR_MS);

// Calls a person asks for on the /api/ai routes, across all accounts, so that
// a farm of accounts cannot multiply the spend past this.
export const tryConsumeInteractiveAIBudget = createBudget('INTERACTIVE_AI_DAILY_BUDGET', 200, DAY_MS);
