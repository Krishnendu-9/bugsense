// Bounds how many new bugs the public SDK endpoint may create per UTC day.
// Repeats of a known crash only increment its counter and are never capped;
// what costs storage is a new row, and every distinct message makes one.
//
// Two limits, because `project` is whatever the sender writes: a per-project
// cap keeps one noisy app from crowding out the others, and the overall cap
// bounds the total, which a sender inventing project names would otherwise
// escape. Counters are in-process, like the AI budgets: each server instance
// gets the full allowance.

const PER_PROJECT_DEFAULT = 500;
const TOTAL_DEFAULT = 2000;

const configured = (envVar, fallback) => {
  const value = Number.parseInt(process.env[envVar], 10);
  return Number.isFinite(value) && value >= 0 ? value : fallback;
};

const utcDay = (now) => new Date(now).toISOString().slice(0, 10);

let day = utcDay(Date.now());
let total = 0;
let perProject = new Map();
let dropped = 0;

const rollOver = (now) => {
  const today = utcDay(now);
  if (today === day) return;
  day = today;
  total = 0;
  perProject = new Map();
  dropped = 0;
};

/**
 * Takes one new-bug slot for `project` today. Returns null when it was taken,
 * or which limit refused it ('project' or 'total'). The map only holds
 * projects that were given a slot, so it can never outgrow the overall cap.
 */
export const tryTakeNewBugSlot = (project, now = Date.now()) => {
  rollOver(now);
  const key = project || '';
  const used = perProject.get(key) || 0;

  let refusedBy = null;
  if (total >= configured('TELEMETRY_NEW_BUGS_DAILY', TOTAL_DEFAULT)) refusedBy = 'total';
  else if (used >= configured('TELEMETRY_NEW_BUGS_PER_PROJECT_DAILY', PER_PROJECT_DEFAULT)) refusedBy = 'project';

  if (refusedBy) {
    dropped += 1;
    // The first drop of the day and every hundredth after it, so a flood
    // shows in the logs without writing a line per report.
    if (dropped === 1 || dropped % 100 === 0) {
      console.warn(
        `Telemetry: new-bug cap reached (${refusedBy === 'total' ? 'all projects' : `project "${key.slice(0, 100)}"`}); ` +
          `${dropped} new report(s) dropped today (UTC). Repeats of known crashes are still counted.`
      );
    }
    return refusedBy;
  }

  perProject.set(key, used + 1);
  total += 1;
  return null;
};

// New reports refused today, for the metrics endpoint.
export const newBugsDroppedToday = (now = Date.now()) => {
  rollOver(now);
  return dropped;
};

// Tests start each case from an empty day.
export const resetNewBugCapForTests = () => {
  day = utcDay(Date.now());
  total = 0;
  perProject = new Map();
  dropped = 0;
};
