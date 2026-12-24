// Storage for the workbench: projects, the items inside them, and the threaded
// conversation on each item.
//
// bun:sqlite rather than a JSON file, and rather than a dependency. Two reasons
// that matter in practice: an item's thread is appended to constantly from two
// sides — an agent writing an update while the human is typing a reply — and a
// read-modify-write of one big JSON blob loses one of them every time. And a
// single file with real transactions is the whole install: `bun run start` and
// it exists, nothing to provision and nothing to keep running between sessions.
import { Database } from 'bun:sqlite';
import { randomUUID } from 'crypto';
import { mkdirSync } from 'fs';
import { dirname } from 'path';

// The states an item can be in, and the vocabulary the whole tool speaks. They
// are chosen so that no two of them overlap, which has taken two corrections.
//
// The first: an earlier set had `needs-you` and `needs-more` side by side and
// both meant "the human owes something". The only difference was whether it was
// the first ask or a follow-up — provenance, which the thread already shows.
//
// The second: `needs-you` then covered two genuinely different asks. "Choose
// between these options so I can proceed" and "I have finished the work, check
// it" are not the same request, do not take the same amount of the human's
// attention, and cannot be triaged together. A board where a five-second yes/no
// sits in the same bucket as a forty-one step walkthrough teaches people to scan
// past both.
//
// The third correction: a specification, a review or a history is not a task at
// all. It is never "waiting on" anybody and it is never "done" — it is either
// the current reference or it has been superseded. Forced through a task
// vocabulary, every document on the board had to be filed as `complete`, which
// hid it behind the completed filter on the day it was written and made the
// board's most-read material its least visible.
//
// What they now answer is "whose move is it, and what KIND of thing is it":
//   needs-decision  the human's, and it is a decision — nothing is built yet
//   needs-qa        the human's, and the work is done — it needs checking
//   in-qa           whoever is running the steps — a QA round is under way now
//   received        the agent's — the answer has landed, nobody has started
//   in-progress     the agent's — somebody has CLAIMED it and is working now
//   awaiting-test        nobody's — QA accepted, waiting to be promoted to test
//   awaiting-production  nobody's — QA accepted, waiting to be promoted to production
//   planned         nobody's yet — agreed future work, not being done now
//   deferred        nobody's, on purpose; revisit when something changes
//   active          not a task: a document that is current and still referenced
//   archived        not a task: a document superseded, kept for the record
//   complete        done
//
// `received` exists because a flat open/closed cannot express the thing that
// actually goes wrong: the human answers and cannot tell whether the answer was
// read. It is the agent's acknowledgement to give, never the human's.
//
// `in-progress` exists because of the failure after that one. `received` was
// carrying two meanings — "the answer arrived" and "somebody is working on it" —
// and the only thing that ever started the work was a human reply arriving in a
// live session. Lose the session to an outage, a crash or a context reset and
// that trigger is gone with it: the item still says `received`, nobody is on it,
// and nothing on the board says so. Splitting the two makes an abandoned claim
// visible, because an item sitting at `in-progress` with an `updatedAt` older
// than your session began is a claim whose owner is gone.
//
// `cancelled` (added in contract v4) is the honest end for an issue that will
// not be done. Before it, such an issue had three wrong homes: `complete`
// claims the work landed, `deferred` claims it comes back, `archived` belongs to
// documents. It sits with the finished work in the Archived group — kept, not
// current — and the thread carries the reason.
// `blocked` (contract v8) is committed work waiting on something that is not a
// decision: a deploy, another item, a merge. It sits apart from `deferred`,
// which is nobody's on purpose and may never come back — `blocked` WILL be
// done, the only question is when the thing it is waiting on clears. Before it
// existed, blocked work went to `deferred` for lack of anywhere better, and
// read exactly like abandoned work, because `deferred` says "parked", not
// "waiting". See `blockedBy` on Item for what it is waiting on.
// `in-qa` (contract v29) is the claim on a QA round, as `in-progress` is the
// claim on building. Before it, a round being worked right now and one nobody
// had opened both read `needs-qa`, and the person watching the board could not
// tell which. Recording a step enters it (see setCheck), so it does not depend
// on the runner remembering.
// `awaiting-test` and `awaiting-production` (contract v29) are finished,
// accepted work that has not reached that environment yet. It used to be filed
// as `blocked`, which reads as stuck, or as `complete`, which claims it landed.
// Two statuses, not one, because "which environment is this in" is the question
// somebody planning a release asks.
// `planned` (contract v29) is agreed work whose turn has not come. `blocked`
// had been holding it: two thirds of one real board read as stuck when it was
// a roadmap, and the few items that really were stuck could not be found in it.
// So `blocked` is now only for work somebody is on, or is trying to get to now,
// with something outside it in the way. On `planned`, `blockedBy` names what it
// comes after.
// `todo` (contract v18) exists only on a to-do — an item in a project that
// opted in with `mode: "todo"`. It is not one more point on the whose-move
// scale and never means "waiting on the human": a to-do is the person's own
// task, kept beside their decisions, and nobody else is asked to act on it.
export const STATUSES = ['needs-decision', 'needs-qa', 'in-qa', 'received', 'in-progress', 'blocked', 'awaiting-test', 'awaiting-production', 'planned', 'todo', 'deferred', 'active', 'archived', 'complete', 'cancelled'] as const;
export type Status = (typeof STATUSES)[number];

// Display labels. Short on purpose: these sit in a chip, a filter button and a
// dropdown at once, and "Needs decision" wrapped to two lines in the chip. The
// word "Needs" carried nothing the group heading and the colour did not already
// say. The IDs keep the longer name — they are the agent contract.
export const STATUS_LABELS: Record<Status, string> = {
  'needs-decision': 'Decision',
  'needs-qa': 'QA',
  'in-qa': 'QA running',
  received: 'Received',
  'in-progress': 'Working',
  'blocked': 'Blocked',
  'awaiting-test': 'Awaiting test',
  'awaiting-production': 'Awaiting promotion',
  planned: 'Planned',
  todo: 'To do',
  'deferred': 'Deferred',
  active: 'Active',
  archived: 'Archived',
  complete: 'Complete',
  cancelled: 'Cancelled',
};

/**
 * The statuses a document carries, as opposed to a task.
 *
 * Exported because the distinction matters to more than the grouping: an agent
 * deciding what to set, and a human reading why a thing is where it is, both
 * need to know these two are a pair and not two more points on the task scale.
 */
export const DOCUMENT_STATUSES: Status[] = ['active', 'archived'];

/**
 * The statuses a to-do carries. Shares parked and finished with an issue —
 * they mean the same thing on either — and has `todo` where an issue has the
 * whose-move states, because a to-do is nobody's move but its owner's.
 */
export const TODO_STATUSES: Status[] = ['todo', 'deferred', 'complete', 'cancelled'];

/** The two halves of QA: waiting for somebody to run it, and being run. */
export const QA_STATUSES: Status[] = ['needs-qa', 'in-qa'];

/** Accepted work that has not reached the named environment yet. */
export const PROMOTION_STATUSES: Status[] = ['awaiting-test', 'awaiting-production'];

/** What a task moves through: everything but the document pair and `todo`. */
export const ISSUE_STATUSES: Status[] = STATUSES.filter((s) => !DOCUMENT_STATUSES.includes(s) && s !== 'todo');

/**
 * What an item IS, which decides which statuses it may hold.
 *
 *   issue    — something to decide or do: the task states
 *   document — something to read or work through: active or archived
 *   todo     — the person's own task, on a project with `mode: "todo"` only:
 *              todo, deferred, complete or cancelled (contract v18)
 *   questions — a question set (contract v23): several questions answered in
 *              one place. Holds the issue statuses and is the person's move at
 *              needs-decision until every question has an answer
 *
 * Stored rather than inferred. It was briefly inferred from whether the item
 * carried a body, which is wrong in both directions: a decision can arrive with
 * a long explanation attached, and a document can be a stub that grows later.
 * Getting it wrong lets a specification be set to "Received", which is the
 * exact confusion the two status sets exist to prevent.
 */
export type Kind = 'issue' | 'document' | 'todo' | 'questions';
export const KINDS = ['issue', 'document', 'todo', 'questions'] as const;

/**
 * The kinds that are the agent-and-person handshake: something to decide or do,
 * held at a whose-move status. An issue and a question set behave the same in
 * every place the board asks "whose move is this" — a human reply moves it to
 * received, an agent reply on received claims it, it counts as waiting on the
 * person at needs-decision. One function, so the sites cannot drift apart.
 */
export function isWorkKind(kind: Kind): boolean {
  return kind === 'issue' || kind === 'questions';
}

/** The statuses this kind of item is allowed to hold. */
export function statusesFor(kind: Kind): Status[] {
  return kind === 'document' ? DOCUMENT_STATUSES : kind === 'todo' ? TODO_STATUSES : ISSUE_STATUSES;
}

export function isStatusAllowed(kind: Kind, status: Status): boolean {
  return statusesFor(kind).includes(status);
}

/** The status a kind falls back to when it has none, or an incompatible one. */
export function defaultStatusFor(kind: Kind): Status {
  return kind === 'document' ? 'active' : kind === 'todo' ? 'todo' : 'needs-decision';
}

/**
 * What a project holds, which decides the kinds its items may be.
 *
 *   board — the default and the whole contract: decisions, QA and work, by
 *           whose move it is, plus documents
 *   todo  — a to-do list: to-dos (with optional due date and priority) and
 *           documents. Opt-in, and an exception to "the board is not a task
 *           tracker", scoped to the projects that ask for it
 *
 * Named beside `sectionMode` because it is the same sort of thing: a
 * per-project switch for what the board enforces. `kind` was the other
 * candidate and is deliberately not used — it already means an item's kind.
 */
export type ProjectMode = 'board' | 'todo';
export const PROJECT_MODES = ['board', 'todo'] as const;

/** The kind an item lands as in a project of this mode, given what was asked for. */
export function kindFor(mode: ProjectMode, asked: unknown): Kind {
  if (asked === 'document') return 'document';
  if (mode === 'todo') return 'todo';
  return asked === 'questions' ? 'questions' : 'issue';
}

/**
 * Old status spellings, accepted on input and mapped forward.
 *
 * `needs-you` was the single "waiting on the human" state before it split. It is
 * written into agent instructions, earlier exports, and any session running from
 * a cached copy of the contract — so refusing it would break writers that are
 * not wrong, merely older. It maps to `needs-decision`, which is what it meant
 * in every case that predates the split.
 */
export const STATUS_ALIASES: Record<string, Status> = {
  'needs-you': 'needs-decision',
};

/** A status string from any writer, current spelling or old, or null. */
export function asStatusValue(value: unknown): Status | null {
  if (typeof value !== 'string') return null;
  if ((STATUSES as readonly string[]).includes(value)) return value as Status;
  return STATUS_ALIASES[value] ?? null;
}

export type SectionMode = 'adhoc' | 'declared';

export type GroupBy = 'section' | 'status' | 'move' | 'due' | 'priority';

/**
 * How rows are ordered inside whichever group they land in.
 *
 *   activity — newest activity first (the original behaviour)
 *   ref      — by reference number ascending: WB-DEMO-6, then 8, then 9
 *
 * `activity` stays the default. Recency is the right answer while a board is
 * being worked through, because the thing you just touched is the thing you
 * are still thinking about. `ref` is for reading a group as a list you work
 * top to bottom: the order never changes under you as you reply, which is what
 * you want when a group is a queue rather than a feed.
 *
 *   due      — earliest due date first; items with no due date last
 *   priority — p1, then p2, then p3, then none; ties broken by due date
 *
 * The last two exist for a board used as a to-do list, where "what is due
 * next" or "what matters most" is the order you work in. Ties inside either
 * fall back to activity, so two undated items still read newest first.
 */
export type SortBy = 'activity' | 'ref' | 'due' | 'priority';

/**
 * An item's priority: p1 is the most urgent. Three levels and "none" (null),
 * deliberately few — a scale with more steps than people can tell apart gets
 * every item filed in its middle.
 */
export const PRIORITIES = ['p1', 'p2', 'p3'] as const;
export type Priority = typeof PRIORITIES[number];

// A calendar date with no time and no zone: the day something is due, not an
// instant. A timestamp would make "due on the 31st" depend on whose clock read
// it, and a person setting a deadline means a day.
const DUE_DATE = /^(\d{4})-(\d{2})-(\d{2})$/;

/** True for a real calendar day written YYYY-MM-DD (2026-02-30 is not one). */
export function isDueDate(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const m = value.match(DUE_DATE);
  if (!m) return false;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const at = new Date(Date.UTC(y, mo - 1, d));
  return at.getUTCFullYear() === y && at.getUTCMonth() === mo - 1 && at.getUTCDate() === d;
}

/**
 * A stored or imported due date, or null. The API refuses a bad one with a 400
 * before it gets here; this is the store's own guard, for an import or a
 * hand-edited row, where a bad date is dropped rather than losing the item.
 */
export function normaliseDueAt(value: unknown): string | null {
  return isDueDate(value) ? value : null;
}

/**
 * The words a person says for each priority, and the page shows (v19). Stored
 * and returned as p1/p2/p3 either way; the words are accepted so a writer that
 * heard "make it high" does not have to translate.
 */
export const PRIORITY_WORDS: Record<string, Priority> = { high: 'p1', medium: 'p2', low: 'p3' };

/** A priority from any writer (case-insensitive; p1/p2/p3 or high/medium/low), or null. */
export function normalisePriority(value: unknown): Priority | null {
  if (typeof value !== 'string') return null;
  const v = value.trim().toLowerCase();
  if ((PRIORITIES as readonly string[]).includes(v)) return v as Priority;
  return PRIORITY_WORDS[v] ?? null;
}

/**
 * Twelve distinct hues a project's colour is drawn from — a fixed, closed
 * palette rather than a free-typed value, so "distinct" and "enough contrast
 * to read as a bar" stay true no matter who picks. Generated rather than
 * quoted from a named scheme: 12 hues spaced 30° apart in HSL at a fixed
 * saturation (68%), each tuned to its own lightness so its sRGB relative
 * luminance falls in the narrow band that gives >=3:1 WCAG contrast against
 * BOTH this app's light page background (`--ground` #f7f7f5) and its dark one
 * (`--ground` #17181a) — the one range of colours that reads as a bar on
 * either theme without a second, theme-specific palette. Verified by direct
 * contrast-ratio computation against both values, not eyeballed.
 */
// Ordered so each next project gets the hue farthest from those already
// taken (180° apart, then 90°, then 30° gaps): colours are assigned first-free
// in this order, and a hue-wheel order gave the first few projects
// neighbouring hues that were hard to tell apart.
export const PROJECT_COLORS = [
  '#d25228', // 15°  vermillion
  '#2085a7', // 195° sky
  '#388d1b', // 105° green
  '#b84bdd', // 285° violet
  '#96781d', // 45°  olive gold
  '#5476de', // 225° blue
  '#1b8d71', // 165° teal
  '#db4369', // 345° rose
  '#6a8519', // 75°  moss
  '#7654de', // 255° indigo
  '#1b8d38', // 135° emerald
  '#d936b0', // 315° magenta
] as const;

export type ProjectColor = typeof PROJECT_COLORS[number];

/**
 * The status groups, in board order, when a project groups by status.
 *
 * Open is deliberately every TASK status that is still live — the two waiting on
 * a person and the one waiting on an agent. Splitting them here would put the same
 * piece of work in a different group every time it changed hands, which is
 * exactly the churn the grouping is meant to absorb; the per-row status chip
 * still says which it is, in its own colour.
 */
export const STATUS_GROUPS: { id: string; label: string; statuses: Status[] }[] = [
  // Blocked is open work: it will be done, so it sits with the rest of Open and
  // its status chip and Blocked by line say what it waits on.
  // `todo` is open too; it only ever appears on a to-do project, where it is
  // the whole of Open.
  { id: 'open', label: 'Open', statuses: ['needs-decision', 'needs-qa', 'in-qa', 'received', 'in-progress', 'blocked', 'awaiting-test', 'awaiting-production', 'todo'] },
  // Agreed, but not now: under the work in hand and above what is parked, so
  // Open answers "what is moving" and a roadmap does not bury it.
  { id: 'planned', label: 'Planned', statuses: ['planned'] },
  { id: 'deferred', label: 'Deferred', statuses: ['deferred'] },
  // Documents sit above Archived and below the work, because a current
  // reference is something you reach for while working rather than something
  // waiting on you. An archived document joins finished work in the last group:
  // both are "kept, not current", and separating them would give the board two
  // graveyards.
  { id: 'documents', label: 'Documents', statuses: ['active'] },
  // Cancelled joins them: decided against is as finished as done, for the
  // purpose of what the board shows by default.
  { id: 'archived', label: 'Archived', statuses: ['archived', 'complete', 'cancelled'] },
];

/**
 * The same rows as {@link STATUS_GROUPS}, with Open split by whose move it is.
 *
 * The argument against splitting Open stands and is not contradicted here: a
 * piece of work does change group as it changes hands. That churn is the POINT
 * of this grouping rather than a cost of it, which is why it is opt-in and not
 * the default. A board left on `status` behaves exactly as before.
 *
 * The split follows the "Whose move" column of the contract's own status table,
 * so there is one place to change if that vocabulary moves. Everything below
 * Open is identical to STATUS_GROUPS, deliberately: only the live work has a
 * "whose move" to answer.
 *
 * One refinement lives with the rows rather than here, because it depends on
 * the steps and not the status: a needs-qa item whose open steps are all the
 * agent's (Item.qaWaitingOn === 'agent') is shown with the agent's work.
 */
export const MOVE_GROUPS: { id: string; label: string; statuses: Status[] }[] = [
  // A to-do is its owner's, so on a to-do project it reads as Your move.
  { id: 'yours', label: 'Your move', statuses: ['needs-decision', 'needs-qa', 'todo'] },
  { id: 'agent', label: 'With your agent', statuses: ['received', 'in-progress', 'in-qa'] },
  // Blocked is nobody's until the blocker clears, so it reads last of the live
  // groups rather than as something to act on. Accepted work waiting for its
  // promotion is nobody's in the same way.
  { id: 'waiting', label: 'Waiting on something', statuses: ['blocked', 'awaiting-test', 'awaiting-production'] },
  { id: 'planned', label: 'Planned', statuses: ['planned'] },
  { id: 'deferred', label: 'Deferred', statuses: ['deferred'] },
  { id: 'documents', label: 'Documents', statuses: ['active'] },
  { id: 'archived', label: 'Archived', statuses: ['archived', 'complete', 'cancelled'] },
];

export type Project = {
  id: string;
  slug: string;
  name: string;
  description: string;
  /** Human-readable project namespace. Null until somebody deliberately sets it. */
  key: string | null;
  /** Keys this project previously displayed, kept so quoted references continue working. */
  oldKeys: string[];
  /** The next per-project item sequence number reserved for creation. */
  nextSeq: number;
  sectionMode: SectionMode;
  /** board (the default) or todo. See ProjectMode. */
  mode: ProjectMode;
  /** Declared vocabulary. Advisory in adhoc mode, enforced in declared mode. */
  sections: string[];
  /**
   * What the board groups its rows by.
   *
   *   section — one group per area of work (the original behaviour)
   *   status  — Open, Deferred, Documents, Archived
   *   move    — Open split by whose move it is, then Deferred/Documents/Archived
   *   due     — to-do projects only: open to-dos split by due date (Overdue,
   *             within 3 / 7 / 30 days, Later, No due date); then
   *             Deferred/Documents/Archived
   *   priority — to-do projects only: P1, P2, P3, No priority; then the same tail
   *
   * `due` and `priority` divide only the open to-dos, like `move` divides Open:
   * a finished to-do that was due last week is not overdue, and filing it under
   * Overdue would make the board shout about work that is done. The bands are
   * relative to the viewer's today, so they are computed on the page
   * (public/app.js, WB.dueBand), never stored.
   *
   * `move` is `status` with its Open group divided the way the contract's own
   * status table already reads: the statuses that are theirs to answer, then
   * the ones the agent owns, then the ones waiting on something else. A board
   * whose Open group mixes all three answers "what is outstanding" but not
   * "what is outstanding FOR ME", which is the question someone opening the
   * board is usually asking.
   *
   * `status` is the default for a new project: it answers the question a board
   * exists for — what is waiting, what is parked, what is done — and leaves
   * `labels` to carry the relationships that sections used to. `section` remains
   * fully supported for anyone who wants the board grouped by area of work
   * instead, and any project created before this default keeps what it holds.
   */
  groupBy: GroupBy;
  /** How rows are ordered inside each group. See {@link SortBy}. */
  sortBy: SortBy;
  /**
   * The repositories this project is about, so a session can find its board
   * from where it is standing. Each entry is a remote (`owner/name`, or a full
   * git URL) or a directory path; a trailing `*` on a path matches every
   * worktree under that prefix. Without this, a session with two projects on
   * the board had no rule for which one was "mine" and read both, or guessed.
   */
  repos: string[];
  /**
   * One of {@link PROJECT_COLORS}, assigned on create so no two unarchived
   * projects share a hue (until there are more than twelve of them). Shown as
   * a bar on the home-page card and the project masthead — the visual cue a
   * name and a description alone do not give at a glance.
   */
  color: string;
  createdAt: string;
  archivedAt: string | null;
  /**
   * The latest moment anything happened here: the project's own creation, or
   * any item's `createdAt`/`updatedAt`, or any message's `createdAt` —
   * whichever is newest. Computed with the row, in one grouped query across
   * all three tables rather than one query per project, so listing every
   * project stays a single round trip.
   */
  lastActivityAt: string;
};

/**
 * One spelling for a repository reference, so `git@github.com:acme/site.git`,
 * `https://github.com/acme/site` and `acme/site` are the same project. Paths
 * keep their shape (lower-cased, `~` expanded, trailing slash dropped).
 */
export function normaliseRepoRef(value: string, home = ''): string {
  let ref = String(value).trim();
  if (!ref) return '';
  const m = ref.match(/^(?:git@[^:]+:|https?:\/\/[^/]+\/|ssh:\/\/[^/]+\/)(.+?)(?:\.git)?\/?$/i);
  if (m) return m[1].toLowerCase();
  if (home && ref.startsWith('~')) ref = home + ref.slice(1);
  return ref.replace(/\/+$/, '').toLowerCase();
}

/** Does `ref` (already normalised) match the project's `repos` entry? */
export function repoMatches(entry: string, ref: string, home = ''): boolean {
  const e = normaliseRepoRef(entry, home);
  if (!e || !ref) return false;
  if (e.endsWith('*')) return ref.startsWith(e.slice(0, -1));
  return e === ref;
}

// Near-duplicate detection. The way a section vocabulary actually rots is not
// somebody inventing a wild new name — it is "Deploys" appearing beside "Ship
// it", or "Design" becoming "design" and "Designs". Both lists then look
// complete and neither is.
//
// Deliberately crude and explainable: case, punctuation and a trailing plural
// are noise; everything else is a real difference. A warning, never a refusal,
// because the tool cannot know that "Deploy" and "Release" are the same area in
// this project and the human can.
export function normaliseSection(name: string): string {
  return String(name).toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim().replace(/s\b/g, '');
}

/**
 * Clean a label set: trimmed, de-duplicated case-insensitively, order kept.
 *
 * Deliberately permissive about WHAT a label says — unlike a section, which is
 * one axis with a governed vocabulary, labels are the free field and policing
 * them would defeat the point. What is not permissive is the SHAPE: a trailing
 * space or a stray capital produces two labels that look identical in the
 * filter list and match different items, which is the only way a free-text
 * field silently lies.
 *
 * First spelling wins on a case clash, so whoever used it first sets the
 * casing and later writers join that label rather than forking it.
 */
export function normaliseLabels(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of value) {
    if (typeof raw !== 'string') continue;
    const label = raw.trim().replace(/\s+/g, ' ');
    if (!label || label.length > 60) continue;
    const key = label.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(label);
  }
  return out;
}

/**
 * Long enough for a list of refs with a word on each. It was 200, and a release
 * waiting on eight items lost the end of its list without a word (see
 * blockedByCut in rules.ts, which says so now).
 */
export const BLOCKED_BY_LIMIT = 600;
export function normaliseBlockedBy(value: unknown): string {
  return typeof value === 'string' ? value.trim().slice(0, BLOCKED_BY_LIMIT) : '';
}

function parseLabels(raw: unknown): string[] {
  if (typeof raw !== 'string') return [];
  try {
    return normaliseLabels(JSON.parse(raw));
  } catch {
    // Same reasoning as options: a malformed blob on one item must not take the
    // list down with it. An item with no labels is still readable.
    return [];
  }
}

export function findSimilarSection(name: string, existing: string[]): string | null {
  const target = normaliseSection(name);
  if (!target) return null;
  for (const candidate of existing) {
    if (candidate === name) return null; // exact match is not a duplicate
    const other = normaliseSection(candidate);
    if (!other) continue;
    if (other === target) return candidate;
    // One wholly inside the other, at a length where that is meaningful.
    if (target.length > 3 && other.length > 3 && (other.includes(target) || target.includes(other))) return candidate;
  }
  return null;
}

export type Message = {
  id: string;
  itemId: string;
  who: 'you' | 'agent';
  author: string;
  /**
   * Which SESSION of that author wrote this. `author` is the name a person
   * recognises (spike, codex); two sessions of the same tool carry the same
   * name and are two workers. The session id is what tells them apart — and
   * what lets a session tell its own abandoned claim from a sibling's live one.
   * Generated once per session by the writer, '' when a writer sends none.
   */
  session: string;
  text: string;
  createdAt: string;
};

export type Check = {
  id: string;
  label: string;
  /** '' means not yet answered — distinct from a recorded failure. */
  result: '' | 'pass' | 'fail' | 'skip';
  note: string;
  by: string;
  at: string;
  /**
   * Who runs this step: the person, or an agent. '' when the writer did not
   * say, which reads as human — needs-qa has always meant "theirs", and a step
   * filed before owners existed keeps that meaning. See qaOf.
   */
  owner: CheckOwner;
};

export type CheckOwner = '' | 'human' | 'agent';
export const CHECK_OWNERS = ['human', 'agent'] as const;

/**
 * What kind of QA an item is, and whose steps are still open.
 *
 * `qa` is the make-up of the steps — all human, all agent, or both — and is
 * what the board's chip says. `qaWaitingOn` is who has an unanswered step: a
 * mixed item whose agent steps are done is waiting on the person, and one
 * whose human steps are done is waiting on the agent. Human first, because a
 * person with open steps is the thing a board is opened to find. One function
 * so the chip, the filter counts and the grouping cannot disagree.
 */
export type QaKind = '' | 'human' | 'agent' | 'mixed';
export function qaOf(checks: { owner?: string; result?: string }[]): { qa: QaKind; qaWaitingOn: '' | 'human' | 'agent' } {
  if (!checks.length) return { qa: '', qaWaitingOn: '' };
  const ownerOf = (c: { owner?: string }) => (c.owner === 'agent' ? 'agent' : 'human');
  const owners = new Set(checks.map(ownerOf));
  const qa: QaKind = owners.size > 1 ? 'mixed' : owners.has('agent') ? 'agent' : 'human';
  const open = new Set(checks.filter((c) => !c.result).map(ownerOf));
  const qaWaitingOn = open.has('human') ? 'human' : open.has('agent') ? 'agent' : '';
  return { qa, qaWaitingOn };
}

/**
 * One question of a question set (contract v23). Each carries its own options,
 * recommendation and answer slot, and is answered one at a time, so two people
 * (or a person and an agent relaying) never overwrite each other's answers.
 */
export type Question = {
  /** 'q1', 's7' … stable, unique within the item. */
  id: string;
  /** Short headline, e.g. "Packing location". */
  label: string;
  /** Markdown: the question itself, with its facts. */
  ask: string;
  /** May be empty: free text only. */
  options: string[];
  /** A subset of options, exact text. */
  recommended: string[];
  /** One of options, or ''. */
  choice: string;
  /** Free text, Markdown, or ''. */
  answer: string;
  /** Who recorded the answer; '' when unanswered. */
  by: string;
  /** ISO instant of the answer; '' when unanswered. */
  at: string;
  /** True when an agent recorded it on the person's behalf. */
  relayed: boolean;
};

/** What a writer may send for a question; everything but the ask is optional. */
export type QuestionInput = Partial<Question>;

/**
 * "Answered" is one definition, used by the store, the page, wb, the brief and
 * the audit: a choice, or a non-blank note. A single place so the progress bar
 * and the row chip can never disagree about whether a question is done.
 */
export function isAnswered(q: { choice: string; answer: string }): boolean {
  return q.choice !== '' || q.answer.trim() !== '';
}

const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x) => typeof x === 'string') : []);

/** Read a stored question list. Tolerant: a malformed blob is [] and never throws. */
function parseQuestions(raw: unknown): Question[] {
  let parsed: unknown;
  try { parsed = JSON.parse(typeof raw === 'string' ? raw : '[]'); } catch { return []; }
  if (!Array.isArray(parsed)) return [];
  const out: Question[] = [];
  parsed.forEach((q: any, n) => {
    if (!q || typeof q !== 'object') return;
    const options = strings(q.options);
    const answer = typeof q.answer === 'string' ? q.answer : '';
    const choice = typeof q.choice === 'string' ? q.choice : '';
    out.push({
      id: typeof q.id === 'string' && q.id ? q.id : `q${n + 1}`,
      label: typeof q.label === 'string' ? q.label : '',
      ask: typeof q.ask === 'string' ? q.ask : '',
      options,
      recommended: normaliseRecommended(strings(q.recommended), options),
      choice, answer,
      by: typeof q.by === 'string' ? q.by : '',
      at: typeof q.at === 'string' ? q.at : '',
      relayed: q.relayed === true,
    });
  });
  return out;
}

export const QUESTION_SET_OPTIONS_REFUSAL =
  'a question set carries its options on each question — send "questions":[{"options":[…],"recommended":[…]}]';

/**
 * The first line of an ask, cut to 60 characters: the label a question gets
 * when its writer sent none.
 */
function labelFromAsk(ask: string, id: string): string {
  const first = ask.split('\n').map((l) => l.trim()).find(Boolean) || '';
  const clean = first.replace(/^[#>*\-\s]+/, '');
  return (clean || id).slice(0, 60);
}

/**
 * Build the stored question list from what a writer sent, merging by id onto
 * what the item already holds. Pure, so the API can run it before any write and
 * the store can run it again inside the write.
 *
 * - A question without an id gets `q<n>` (its position, from 1).
 * - Duplicate ids refuse the whole write, naming the id.
 * - `recommended` keeps only exact option texts.
 * - A question that already exists keeps choice, answer, by, at and relayed —
 *   sent values for those are ignored; answers go through answerQuestion — unless its
 *   new options no longer offer the stored choice, which is then cleared and
 *   reported in `warnings`.
 * - `droppedAnswered` lists answered questions the new list leaves out; the
 *   caller decides whether that is allowed (see QuestionsLocked).
 */
export function buildQuestions(incoming: QuestionInput[], existing: Question[] = [], opts: { restoreAnswers?: boolean; keepUnnamed?: boolean } = {}): {
  questions: Question[]; warnings: string[]; droppedAnswered: string[];
} {
  const bad = (message: string) => Object.assign(new Error(message), { statusCode: 400 });
  const byId = new Map(existing.map((q) => [q.id, q]));
  const seen = new Set<string>();
  const warnings: string[] = [];
  const questions = incoming.map((raw, n) => {
    const id = typeof raw.id === 'string' && raw.id.trim() ? raw.id.trim() : `q${n + 1}`;
    if (seen.has(id)) throw bad(`duplicate question id "${id}" — every question in a set needs its own id`);
    seen.add(id);
    const ask = typeof raw.ask === 'string' ? raw.ask : '';
    const label = typeof raw.label === 'string' && raw.label.trim() ? raw.label.trim() : labelFromAsk(ask, id);
    const options = strings(raw.options);
    const recommended = normaliseRecommended(raw.recommended, options);
    const before = byId.get(id);
    // What an answer looks like is decided by the stored record when there is
    // one; a question new to the item may arrive with its answer already in
    // it, which is how an import restores a set.
    // Only a restore from an export may bring an answer in with the question;
    // a write through the API never records one (answers go through
    // answerQuestion, which knows who is speaking).
    const source: QuestionInput = before ?? (opts.restoreAnswers ? raw : {});
    let choice = typeof source.choice === 'string' ? source.choice : '';
    const answer = typeof source.answer === 'string' ? source.answer.trim() : '';
    if (choice && !options.includes(choice)) {
      if (before) warnings.push(`question ${id}: its options changed and no longer offer the recorded choice "${choice}", so the choice was cleared`);
      choice = '';
    }
    const answered = isAnswered({ choice, answer });
    return {
      id, label, ask, options, recommended, choice, answer,
      by: answered && typeof source.by === 'string' ? source.by : '',
      at: answered && typeof source.at === 'string' ? source.at : '',
      relayed: answered && source.relayed === true,
    } as Question;
  });
  // `keepUnnamed`: the list names what to add or change, and every existing
  // question it does not name stays where it was. A PATCH that carried one
  // new question once left a set with one question: the twelve unanswered
  // ones were gone, with no warning, because the list was read as the whole
  // list. Now the whole list is what `replaceQuestions: true` sends; without
  // it nothing is dropped, so there is nothing to refuse. Existing order is
  // kept, with each named question updated in place; new ones follow.
  if (opts.keepUnnamed) {
    const updated = new Map(questions.map((q) => [q.id, q]));
    const merged = existing.map((q) => updated.get(q.id) ?? q);
    for (const q of questions) if (!byId.has(q.id)) merged.push(q);
    return { questions: merged, warnings, droppedAnswered: [] };
  }
  const droppedAnswered = existing.filter((q) => isAnswered(q) && !seen.has(q.id)).map((q) => q.id);
  return { questions, warnings, droppedAnswered };
}

/**
 * The shape rules for a question set, judged against the item as it will be
 * after the write (not the fields that arrived against the item as it was), so
 * one write may turn an issue into a question set, clear its item-level
 * options and add the questions together.
 */
export function checkQuestionSet(
  kind: Kind,
  after: { options: string[]; recommended: string[]; choice: string; questions?: unknown[] }
): string | undefined {
  if (kind === 'questions') {
    if (after.options.length || after.recommended.length) return QUESTION_SET_OPTIONS_REFUSAL;
    if (after.choice) return 'a question set has no item-level choice — record answers one question at a time, PATCH /api/items/<id>/questions/<qid>';
    return undefined;
  }
  if (after.questions && after.questions.length) {
    return `"questions" belong to kind "questions"; this item is a ${kind === 'todo' ? 'to-do' : kind}`;
  }
  return undefined;
}

export type Item = {
  id: string;
  projectId: string;
  /** Per-project sequence, assigned once and never reused. */
  seq: number;
  /** Human-readable display reference, or null while the project has no key. */
  ref: string | null;
  title: string;
  context: string;
  options: string[];
  /**
   * The options the agent recommends, each one exactly an entry of `options`.
   *
   * A field rather than "(Recommended)" in the option text: text can't be
   * styled, shown by the CLI or checked by the server, and it ends up in
   * `choice` when the person clicks. The API requires at least one on a
   * decision that offers options; see decisionPolicy in app.ts.
   */
  recommended: string[];
  choice: string;
  status: Status;
  /** What this item is, which decides which statuses it may hold. */
  kind: Kind;
  section: string;
  /**
   * How this item relates to others, crosswise to everything else.
   *
   * A `section` answers "which area of work"; exactly one, chosen from a
   * vocabulary. Labels answer "what does this have in common with that", any
   * number of them, and an item can carry none. They are the field for the
   * relationships a single axis cannot express — the three items that are all
   * one release, the two that both wait on the same person.
   */
  labels: string[];
  /**
   * What a `blocked` item is waiting on: an item ref (`WB-DEMO-14`), a PR, or
   * free text like "deploy of X". Optional, capped at 200 characters.
   *
   * Kept as history rather than cleared when the status moves off `blocked` —
   * re-blocking the same item later, or somebody asking "what was this stuck
   * on", still has the answer. Only an explicit empty string clears it.
   */
  blockedBy: string;
  /**
   * The day this is due, YYYY-MM-DD, or null. A calendar date rather than an
   * instant (see isDueDate). Present on to-dos only (kind "todo"); absent on
   * every other item. Independent of status: a due date never moves an item,
   * it only orders and highlights it on the board.
   */
  dueAt?: string | null;
  /** p1 (most urgent), p2, p3, or null for none. Never moves an item either. To-dos only. */
  priority?: Priority | null;
  position: number;
  version: number;
  updatedBy: string;
  /** The session of `updatedBy` — the exact holder of a claim. '' when unknown. */
  updatedSession: string;
  body: string;
  bodyFormat: 'text' | 'markdown' | 'html';
  checks: Check[];
  /**
   * The questions of a question set (kind "questions"); [] on every other kind.
   * List rows leave the array out and carry only the two counts below.
   */
  questions: Question[];
  /** Derived from `questions` on every read. Never written. */
  questionCount: number;
  /** Derived: how many of them are answered, by isAnswered. Never written. */
  answered: number;
  /** Derived from `checks` on every read; see qaOf. Never written. */
  qa: QaKind;
  /** Derived: who has an unanswered step, '' when none. See qaOf. */
  qaWaitingOn: '' | 'human' | 'agent';
  /** Caller-chosen id for idempotent creates; '' when none was given. */
  clientId: string;
  createdAt: string;
  updatedAt: string;
  messages?: Message[];
  /** Set by list views: how many messages the thread holds, however many were sent. */
  messageCount?: number;
};

export type ItemInput = {
  title: string;
  context?: string;
  options?: string[];
  /** See Item.recommended. Entries not among the item's options are dropped on write. */
  recommended?: string[];
  choice?: string;
  status?: Status;
  kind?: Kind;
  section?: string;
  /** See Item.blockedBy. Trimmed and capped at BLOCKED_BY_LIMIT on write. */
  blockedBy?: string;
  /** See Item.dueAt. null clears it; anything that is not a real YYYY-MM-DD day is stored as null. */
  dueAt?: string | null;
  /** See Item.priority. null clears it; matched case-insensitively. */
  priority?: string | null;
  body?: string;
  bodyFormat?: 'text' | 'markdown' | 'html';
  checks?: Check[];
  /** Set by importAll alone: keep the answers carried inside `questions`. Never parsed from an API body. */
  restoreAnswers?: boolean;
  /** See Item.questions. Only a question set may carry any; merged by id on update. */
  questions?: QuestionInput[];
  labels?: string[];
  /**
   * Idempotency key, unique per project. A create that names a clientId already
   * present on the project returns the existing item rather than a second copy.
   * Exists for the retry after a timeout: the write may have landed and the
   * caller cannot know, and a batch of ten re-sent blindly is twenty items.
   */
  clientId?: string;
  /**
   * When this thing actually came into being, for an import carrying history.
   *
   * Only honoured on create, and only when it is a real past instant. Everything
   * created through the board leaves it out and gets the clock. It exists
   * because migrating a body of work stamps every item with the moment of the
   * import — so a board restored from an export, or brought over from somewhere
   * else, shows forty items that all appeared in the same second and no sense of
   * what came first.
   */
  createdAt?: string;
  /** An imported sequence is retained when unused in the destination project. */
  seq?: number;
};

export const REF_PREFIX = 'WB';

/** Format the stable display shape in one place so callers cannot drift. */
export function formatRef(key: string, seq: number): string {
  return `${REF_PREFIX}-${key}-${seq}`;
}

/** Parse only complete, positive references; malformed input is not a lookup. */
export function parseRef(text: string): { key: string; seq: number } | null {
  const match = String(text).trim().match(new RegExp(`^${REF_PREFIX}-([A-Z][A-Z0-9]{1,4})-([1-9][0-9]*)$`, 'i'));
  if (!match) return null;
  const seq = Number(match[2]);
  return Number.isSafeInteger(seq) ? { key: match[1].toUpperCase(), seq } : null;
}

/** A bad key is input validation, not a database constraint failure. */
export class InvalidProjectKey extends Error {
  readonly statusCode = 400;

  constructor(value: unknown) {
    super(`project key must be 2-5 characters matching ^[A-Z][A-Z0-9]{1,4}$; received ${JSON.stringify(value)}`);
    this.name = 'InvalidProjectKey';
  }
}

/** A current or former key belongs to exactly one project forever. */
export class ProjectKeyTaken extends Error {
  readonly statusCode = 409;

  constructor(public conflictingSlug: string, public key: string) {
    super(`project key ${key} is already reserved by project ${conflictingSlug}`);
    this.name = 'ProjectKeyTaken';
  }
}

/** Trim and uppercase at the boundary so stored keys have one canonical spelling. */
export function normaliseProjectKey(value: string): string {
  const key = String(value).trim().toUpperCase();
  if (!/^[A-Z][A-Z0-9]{1,4}$/.test(key)) throw new InvalidProjectKey(value);
  return key;
}

/**
 * An ISO instant that is safe to trust as a creation date, or null.
 *
 * Rejects anything unparseable, and anything in the future: a date later than
 * now is either a clock problem or a caller inventing history, and an item that
 * claims to have been created tomorrow sorts above everything real forever.
 * A date before the epoch is the same class of nonsense in the other direction.
 */
export function asHistoricInstant(value: unknown, nowMs = Date.now()): string | null {
  if (typeof value !== 'string' || !value.trim()) return null;
  const ms = Date.parse(value);
  if (!Number.isFinite(ms) || ms > nowMs || ms < 0) return null;
  return new Date(ms).toISOString();
}

function now(): string {
  return new Date().toISOString();
}

export function openDb(path: string): Database {
  mkdirSync(dirname(path), { recursive: true });
  const db = new Database(path, { create: true });
  // WAL so a reader (the browser polling) never blocks a writer (an agent
  // posting an update), which is the normal state of this tool.
  db.exec('PRAGMA journal_mode = WAL');
  db.exec('PRAGMA foreign_keys = ON');
  db.exec(`
    CREATE TABLE IF NOT EXISTS projects (
      id          TEXT PRIMARY KEY,
      slug        TEXT NOT NULL UNIQUE,
      name        TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      key         TEXT,
      -- Former keys are an item-owned, small history rather than a second table:
      -- they are only read while resolving one reference and must travel in export.
      old_keys    TEXT NOT NULL DEFAULT '[]',
      next_seq    INTEGER NOT NULL DEFAULT 1,
      created_at  TEXT NOT NULL,
      archived_at TEXT,
      -- How this project governs its section vocabulary.
      --   adhoc    — any section accepted; near-duplicates are reported back
      --   declared — only the listed sections accepted; anything else refused
      -- Default adhoc, because a project usually does not know its areas on day
      -- one and being forced to guess produces a worse taxonomy than letting one
      -- emerge and tidying it later.
      section_mode TEXT NOT NULL DEFAULT 'adhoc',
      -- board or todo: what this project holds (contract v18).
      mode         TEXT NOT NULL DEFAULT 'board',
      sections     TEXT NOT NULL DEFAULT '[]',
      -- What the board groups rows by: 'section' or 'status'. The COLUMN default
      -- is section, deliberately different from the default for a NEW project:
      -- this value is what an existing row gets when the column is added, and
      -- regrouping a board somebody already uses is a surprise, not a default.
      -- createProject sets 'status' for anything made from now on.
      group_by     TEXT NOT NULL DEFAULT 'section',
      -- Repositories this project is about (JSON array), so a session resolves
      -- its board from the directory or remote it is standing in.
      repos        TEXT NOT NULL DEFAULT '[]',
      -- One of PROJECT_COLORS, or NULL until assigned. No column default:
      -- every project gets one explicitly, at creation for a new row and by
      -- the migration below for an existing one — never a fallback value that
      -- would make two projects share a hue by coincidence rather than
      -- because the palette genuinely ran out.
      --
      -- Declared before sort_by rather than after it deliberately: SQLite's
      -- ALTER TABLE DROP COLUMN cannot correctly rewrite this schema's text
      -- when the LAST column's own comment contains a comma (verified with a
      -- minimal repro; a documented rewriter limitation, not a bug in this
      -- file) — and a comma is the one thing an English sentence about a
      -- fixed list of values cannot avoid. Keeping any column but the very
      -- last one free to carry an ordinary comment is the simpler fix.
      color        TEXT,
      -- Row order inside a group: 'activity' (newest first) or 'ref' (by
      -- reference number ascending). Activity is the default everywhere,
      -- including for new projects — a queue order is a deliberate choice.
      sort_by      TEXT NOT NULL DEFAULT 'activity'
    );
    CREATE TABLE IF NOT EXISTS items (
      id         TEXT PRIMARY KEY,
      project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      title      TEXT NOT NULL,
      context    TEXT NOT NULL DEFAULT '',
      options    TEXT NOT NULL DEFAULT '[]',
      recommended TEXT NOT NULL DEFAULT '[]',
      choice     TEXT NOT NULL DEFAULT '',
      status     TEXT NOT NULL DEFAULT 'needs-decision',
      section    TEXT NOT NULL DEFAULT '',
      position   INTEGER NOT NULL DEFAULT 0,
      -- Concurrency. Several sessions and several people may hold this item open
      -- at once, and "last write wins" silently discards somebody's decision.
      -- Every update bumps this; a writer that read version N may pass ifVersion
      -- N and be refused rather than overwrite a change it never saw.
      version    INTEGER NOT NULL DEFAULT 1,
      updated_by TEXT NOT NULL DEFAULT '',
      -- The session of updated_by: exact identity of whoever last moved the
      -- item, so a claim can be told apart from a sibling session's.
      updated_session TEXT NOT NULL DEFAULT '',
      -- Long-form content: a QA walkthrough, a design specification, anything
      -- that is a document rather than a question. Kept on the item rather than
      -- in a second table because it belongs to exactly one item and is read
      -- only when that item is opened. It is stripped from list responses so a
      -- 150KB specification never rides along in a payload somebody asked a
      -- summary from. (No backticks in this comment: the whole schema is a
      -- JavaScript template literal and one would end it.)
      body        TEXT NOT NULL DEFAULT '',
      body_format TEXT NOT NULL DEFAULT 'text',
      -- A checklist: steps that are each separately answerable, on ONE item.
      -- Forty-one steps as forty-one items would bury every other decision on
      -- the board, and they share one context and one sign-off. JSON because
      -- the shape is a list the item owns, never queried across items.
      checks      TEXT NOT NULL DEFAULT '[]',
      -- A question set's questions (kind questions): each with its own options,
      -- recommendation and answer slot. JSON for the same reason as checks.
      questions   TEXT NOT NULL DEFAULT '[]',
      -- Labels: any number per item, crosswise to section and status. JSON
      -- because the set is small, owned by the item, and only ever read with it.
      labels      TEXT NOT NULL DEFAULT '[]',
      -- issue or document. Decides which statuses this item may hold.
      kind        TEXT NOT NULL DEFAULT 'issue',
      -- A caller-chosen id, unique per project, so a batch that timed out after
      -- the write can be re-sent and find its items instead of duplicating
      -- them. Empty for everything created without one.
      client_id   TEXT NOT NULL DEFAULT '',
      -- What a blocked item is waiting on (contract v8). Free text, kept as
      -- history when the status moves off blocked rather than cleared, so
      -- re-blocking or asking "what was this stuck on" still has the answer.
      blocked_by  TEXT NOT NULL DEFAULT '',
      -- The day this is due, YYYY-MM-DD, and p1/p2/p3. Both optional (NULL is
      -- none) and neither touches status: they order and highlight, nothing more.
      due_at      TEXT,
      priority    TEXT,
      seq         INTEGER,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS messages (
      id         TEXT PRIMARY KEY,
      item_id    TEXT NOT NULL REFERENCES items(id) ON DELETE CASCADE,
      who        TEXT NOT NULL,
      author     TEXT NOT NULL DEFAULT '',
      -- Which session of the author wrote it; '' when the writer sent none.
      session    TEXT NOT NULL DEFAULT '',
      text       TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    -- Preferences the human sets once and every later session reads, so an
    -- agent never re-asks a question already answered. Key/value rather than
    -- columns: the set of things worth asking will change, and a schema
    -- migration per preference is a bad trade for a single-user tool.
    CREATE TABLE IF NOT EXISTS settings (
      key        TEXT PRIMARY KEY,
      value      TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_items_project ON items(project_id, position);
    CREATE INDEX IF NOT EXISTS idx_messages_item ON messages(item_id, created_at);
  `);
  // Additive migrations for databases created before a column existed. SQLite
  // has no ADD COLUMN IF NOT EXISTS, and a tool people install at different
  // times must open an old file rather than refuse it.
  const pcols = new Set<string>(db.query('PRAGMA table_info(projects)').all().map((r: any) => r.name));
  if (!pcols.has('section_mode')) db.exec("ALTER TABLE projects ADD COLUMN section_mode TEXT NOT NULL DEFAULT 'adhoc'");
  if (!pcols.has('mode')) db.exec("ALTER TABLE projects ADD COLUMN mode TEXT NOT NULL DEFAULT 'board'");
  if (!pcols.has('sections')) db.exec("ALTER TABLE projects ADD COLUMN sections TEXT NOT NULL DEFAULT '[]'");
  if (!pcols.has('group_by')) db.exec("ALTER TABLE projects ADD COLUMN group_by TEXT NOT NULL DEFAULT 'section'");
  if (!pcols.has('repos')) db.exec("ALTER TABLE projects ADD COLUMN repos TEXT NOT NULL DEFAULT '[]'");
  // Existing boards keep newest-activity ordering; `ref` is opt-in per project.
  if (!pcols.has('sort_by')) db.exec("ALTER TABLE projects ADD COLUMN sort_by TEXT NOT NULL DEFAULT 'activity'");
  if (!pcols.has('key')) db.exec('ALTER TABLE projects ADD COLUMN key TEXT');
  if (!pcols.has('old_keys')) db.exec("ALTER TABLE projects ADD COLUMN old_keys TEXT NOT NULL DEFAULT '[]'");
  if (!pcols.has('next_seq')) db.exec('ALTER TABLE projects ADD COLUMN next_seq INTEGER NOT NULL DEFAULT 1');
  if (!pcols.has('color')) db.exec('ALTER TABLE projects ADD COLUMN color TEXT');
  // Backfill: every project without a colour gets the first palette entry no
  // *other* project already assigned gets, oldest project first — the same
  // rule createProject uses for a brand new one, applied once in creation
  // order so a database that predates colours ends up looking exactly like
  // one that had been assigning them all along. Runs on every open (like the
  // kind/status backfill above): a colourless project — restored from an
  // export written before this column existed, say — is caught here too.
  {
    const used = new Set<string>(
      (db.query("SELECT color FROM projects WHERE color IS NOT NULL AND archived_at IS NULL").all() as any[])
        .map((r) => r.color)
    );
    // Unarchived projects first, and an archived row never reserves its colour:
    // only live projects need distinct hues, so eight retired projects must not
    // push eight live ones into sharing.
    const missing = db.query("SELECT id, archived_at FROM projects WHERE color IS NULL ORDER BY (archived_at IS NOT NULL) ASC, created_at ASC, id ASC").all() as any[];
    for (const row of missing) {
      let next = PROJECT_COLORS.find((c) => !used.has(c));
      if (!next) {
        // More projects than palette entries: reuse the least-used colour so
        // far in this pass rather than leaving any project uncoloured.
        const counts = new Map<string, number>(PROJECT_COLORS.map((c) => [c, 0]));
        for (const r2 of db.query('SELECT color FROM projects WHERE color IS NOT NULL').all() as any[]) {
          if (counts.has(r2.color)) counts.set(r2.color, (counts.get(r2.color) || 0) + 1);
        }
        next = [...PROJECT_COLORS].sort((a, b) => (counts.get(a) || 0) - (counts.get(b) || 0))[0];
      }
      db.query('UPDATE projects SET color = ? WHERE id = ?').run(next, row.id);
      if (!row.archived_at) used.add(next);
    }
  }
  const columns = new Set<string>(db.query('PRAGMA table_info(items)').all().map((r: any) => r.name));
  if (!columns.has('seq')) db.exec('ALTER TABLE items ADD COLUMN seq INTEGER');
  if (!columns.has('client_id')) db.exec("ALTER TABLE items ADD COLUMN client_id TEXT NOT NULL DEFAULT ''");
  if (!columns.has('updated_session')) db.exec("ALTER TABLE items ADD COLUMN updated_session TEXT NOT NULL DEFAULT ''");
  db.exec('CREATE INDEX IF NOT EXISTS idx_items_client ON items(project_id, client_id)');
  const mcols = new Set<string>(db.query('PRAGMA table_info(messages)').all().map((r: any) => r.name));
  if (!mcols.has('session')) db.exec("ALTER TABLE messages ADD COLUMN session TEXT NOT NULL DEFAULT ''");
  if (!columns.has('version')) db.exec('ALTER TABLE items ADD COLUMN version INTEGER NOT NULL DEFAULT 1');
  if (!columns.has('updated_by')) db.exec("ALTER TABLE items ADD COLUMN updated_by TEXT NOT NULL DEFAULT ''");
  if (!columns.has('body')) db.exec("ALTER TABLE items ADD COLUMN body TEXT NOT NULL DEFAULT ''");
  if (!columns.has('body_format')) db.exec("ALTER TABLE items ADD COLUMN body_format TEXT NOT NULL DEFAULT 'text'");
  if (!columns.has('checks')) db.exec("ALTER TABLE items ADD COLUMN checks TEXT NOT NULL DEFAULT '[]'");
  if (!columns.has('questions')) db.exec("ALTER TABLE items ADD COLUMN questions TEXT NOT NULL DEFAULT '[]'");
  if (!columns.has('labels')) db.exec("ALTER TABLE items ADD COLUMN labels TEXT NOT NULL DEFAULT '[]'");
  if (!columns.has('blocked_by')) db.exec("ALTER TABLE items ADD COLUMN blocked_by TEXT NOT NULL DEFAULT ''");
  if (!columns.has('recommended')) db.exec("ALTER TABLE items ADD COLUMN recommended TEXT NOT NULL DEFAULT '[]'");
  if (!columns.has('due_at')) db.exec('ALTER TABLE items ADD COLUMN due_at TEXT');
  if (!columns.has('priority')) db.exec('ALTER TABLE items ADD COLUMN priority TEXT');
  if (!columns.has('kind')) {
    db.exec("ALTER TABLE items ADD COLUMN kind TEXT NOT NULL DEFAULT 'issue'");
    // Backfill: anything carrying long-form content is a document. That is the
    // best signal available on an existing board and it is right far more often
    // than it is wrong; the ones it gets wrong are visible immediately, because
    // their status will not match their kind and the next line fixes that.
    db.exec("UPDATE items SET kind = 'document' WHERE length(body) > 0");
  }
  // Any item whose status does not belong to its kind is corrected to that
  // kind's default. This runs on every open, not only on the backfill: it is the
  // guard that stops a stored value the UI can no longer produce from sitting
  // there forever after a hand-edit or an older writer.
  db.exec("UPDATE items SET status = 'active' WHERE kind = 'document' AND status NOT IN ('active','archived')");
  db.exec("UPDATE items SET status = 'needs-decision' WHERE kind IN ('issue','questions') AND status IN ('active','archived','todo')");
  db.exec("UPDATE items SET status = 'todo' WHERE kind = 'todo' AND status NOT IN ('todo','deferred','complete','cancelled')");
  // `needs-you` split into `needs-decision` and `needs-qa`. Every existing row
  // predates the split and therefore predates the distinction, so it becomes
  // `needs-decision` — the meaning it actually had. Nothing is guessed as QA:
  // an item nobody has marked as finished work is not finished work.
  //
  // Rewritten in place rather than translated on read, so the stored value and
  // the vocabulary never disagree. A row already migrated matches nothing and
  // the statement is a no-op, which is what makes reopening an old file safe.
  db.exec("UPDATE items SET status = 'needs-decision' WHERE status = 'needs-you'");
  // Sequence backfill is transactional and ordered by the same two fields the
  // board uses for deterministic history. Reopening after it ran sees no NULL
  // sequences, so it changes neither existing numbers nor the counter.
  const backfillSequences = db.transaction(() => {
    const projects = db.query('SELECT id, next_seq FROM projects').all() as any[];
    for (const project of projects) {
      const maximum: any = db.query('SELECT MAX(seq) AS max_seq FROM items WHERE project_id = ?').get(project.id);
      let next = Math.max(1, Number.isSafeInteger(maximum?.max_seq) ? maximum.max_seq + 1 : 1);
      const missing = db.query('SELECT id FROM items WHERE project_id = ? AND seq IS NULL ORDER BY created_at ASC, id ASC').all(project.id) as any[];
      for (const item of missing) {
        db.query('UPDATE items SET seq = ? WHERE id = ?').run(next, item.id);
        next += 1;
      }
      const after: any = db.query('SELECT MAX(seq) AS max_seq FROM items WHERE project_id = ?').get(project.id);
      const maxSeq = Number.isSafeInteger(after?.max_seq) ? after.max_seq : 0;
      const storedNext = Number.isSafeInteger(project.next_seq) ? project.next_seq : 1;
      db.query('UPDATE projects SET next_seq = ? WHERE id = ?').run(Math.max(1, storedNext, maxSeq + 1), project.id);
    }
  });
  backfillSequences();
  db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_projects_key ON projects(key) WHERE key IS NOT NULL');
  db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_items_project_seq ON items(project_id, seq)');
  return db;
}

/**
 * Thrown when a writer sends a whole `checks` array onto an item whose steps
 * already carry results. The contract said "define steps only while no results
 * are recorded" and nothing enforced it: a requeue on the reference board
 * answered 200 and seven recorded results (5 pass, 1 fail, 1 skip) were gone
 * from the item and, seconds later, from the export. Replacing a QA record must
 * be an explicit act — `replaceChecks: true` — never a side effect of an edit.
 */
export class ChecksLocked extends Error {
  constructor(public current: Item, public stepsWithResults: string[]) {
    super(`item ${current.id} has recorded results on ${stepsWithResults.length} step(s): ${stepsWithResults.join(', ')}. ` +
      `Record results with PATCH /api/items/${current.id}/checks/<step>; to redefine the steps and discard those results send "replaceChecks": true.`);
    this.name = 'ChecksLocked';
  }
}

/**
 * Thrown when a write would drop a question that holds an answer. Same reasoning
 * as ChecksLocked: an answer is the person's record and must not vanish as a
 * side effect of an edit. `replaceQuestions: true` is the explicit act.
 */
export class QuestionsLocked extends Error {
  constructor(public current: Item, public answeredIds: string[]) {
    super(`item ${current.id} holds answers to ${answeredIds.length} question(s) this write would drop: ${answeredIds.join(', ')}. ` +
      `Keep them in "questions" (a question with the same id keeps its answer), or send "replaceQuestions": true to drop them.`);
    this.name = 'QuestionsLocked';
  }
}

// Thrown when a writer's `ifVersion` no longer matches. The current item is
// attached so the caller can merge rather than re-read and race again.
export class VersionConflict extends Error {
  constructor(public current: Item) {
    super(`item ${current.id} has moved on (current version ${current.version}); re-read and retry`);
    this.name = 'VersionConflict';
  }
}

function rowToProject(r: any): Project {
  const oldKeys = (() => {
    try {
      const parsed = JSON.parse(r.old_keys ?? '[]');
      return Array.isArray(parsed)
        ? [...new Set(parsed.filter((key) => typeof key === 'string' && /^[A-Z][A-Z0-9]{1,4}$/.test(key)))]
        : [];
    } catch { return []; }
  })();
  return {
    id: r.id,
    slug: r.slug,
    name: r.name,
    description: r.description,
    key: typeof r.key === 'string' && /^[A-Z][A-Z0-9]{1,4}$/.test(r.key) ? r.key : null,
    oldKeys,
    nextSeq: Number.isSafeInteger(r.next_seq) && r.next_seq > 0 ? r.next_seq : 1,
    sectionMode: (r.section_mode === 'declared' ? 'declared' : 'adhoc') as SectionMode,
    mode: (r.mode === 'todo' ? 'todo' : 'board') as ProjectMode,
    sections: (() => {
      try {
        const parsed = JSON.parse(r.sections ?? '[]');
        return Array.isArray(parsed) ? parsed.filter((x) => typeof x === 'string') : [];
      } catch { return []; }
    })(),
    groupBy: (['status', 'move', 'due', 'priority'].includes(r.group_by) ? r.group_by : 'section') as GroupBy,
    sortBy: (['ref', 'due', 'priority'].includes(r.sort_by) ? r.sort_by : 'activity') as SortBy,
    repos: (() => {
      try {
        const parsed = JSON.parse(r.repos ?? '[]');
        return Array.isArray(parsed) ? parsed.filter((x) => typeof x === 'string' && x.trim()) : [];
      } catch { return []; }
    })(),
    // Falls back to the first palette entry rather than an empty string: a row
    // read mid-migration (or via a raw query this function was never meant to
    // see) still gets something PROJECT_COLORS recognises rather than a blank
    // bar. The migration above is what actually guarantees every stored row
    // has one.
    color: (PROJECT_COLORS as readonly string[]).includes(r.color) ? r.color : PROJECT_COLORS[0],
    createdAt: r.created_at,
    archivedAt: r.archived_at,
    // Computed by the caller's query (listProjects and getProject both join
    // for it); falls back to the project's own createdAt when a query did
    // not, which is never wrong — a project with no activity yet is exactly
    // as fresh as its own creation.
    lastActivityAt: typeof r.last_activity_at === 'string' && r.last_activity_at ? r.last_activity_at : r.created_at,
  };
}

// Recommendations are option strings, so only ones the item actually offers
// survive; duplicates collapse. Shared by create and update so both agree.
export function normaliseRecommended(recommended: string[] | undefined, options: string[]): string[] {
  if (!Array.isArray(recommended)) return [];
  return [...new Set(recommended.filter((o) => typeof o === 'string' && o.trim() && options.includes(o)))];
}

function rowToItem(r: any): Item {
  let options: string[] = [];
  try {
    const parsed = JSON.parse(r.options);
    if (Array.isArray(parsed)) options = parsed.filter((o) => typeof o === 'string');
  } catch {
    // A malformed options blob must not take the whole list down with it. An
    // item with no buttons is still readable and still answerable in the thread.
    options = [];
  }
  let checks: Check[] = [];
  try {
    const parsed = JSON.parse(r.checks ?? '[]');
    // Older rows have no owner on their steps; read them as unset rather than
    // leaving the field missing, so every reader sees the same shape.
    if (Array.isArray(parsed)) checks = parsed.map((c: any) => ({ ...c, owner: c?.owner === 'human' || c?.owner === 'agent' ? c.owner : '' }));
  } catch { checks = []; }
  const questions = r.kind === 'questions' ? parseQuestions(r.questions) : [];
  let recommended: string[] = [];
  try {
    const parsed = JSON.parse(r.recommended ?? '[]');
    if (Array.isArray(parsed)) recommended = parsed.filter((o) => typeof o === 'string' && o.trim() && options.includes(o));
  } catch {
    recommended = [];
  }
  return {
    id: r.id,
    projectId: r.project_id,
    seq: Number.isSafeInteger(r.seq) ? r.seq : 0,
    ref: typeof r.project_key === 'string' && Number.isSafeInteger(r.seq) ? formatRef(r.project_key, r.seq) : null,
    title: r.title,
    context: r.context,
    options,
    recommended,
    choice: r.choice,
    status: r.status as Status,
    section: r.section,
    blockedBy: r.blocked_by ?? '',
    // Only a to-do carries these; every other item keeps the shape it had.
    ...(r.kind === 'todo' ? { dueAt: normaliseDueAt(r.due_at), priority: normalisePriority(r.priority) } : {}),
    position: r.position,
    version: r.version ?? 1,
    updatedBy: r.updated_by ?? '',
    updatedSession: r.updated_session ?? '',
    checks,
    ...qaOf(checks),
    questions,
    questionCount: questions.length,
    answered: questions.filter(isAnswered).length,
    labels: parseLabels(r.labels),
    kind: (r.kind === 'document' || r.kind === 'todo' || r.kind === 'questions' ? r.kind : 'issue') as Kind,
    clientId: r.client_id ?? '',
    body: r.body ?? '',
    bodyFormat: (r.body_format ?? 'text') as 'text' | 'markdown' | 'html',
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

function rowToMessage(r: any): Message {
  return {
    id: r.id,
    itemId: r.item_id,
    who: r.who === 'you' ? 'you' : 'agent',
    author: r.author,
    session: r.session ?? '',
    text: r.text,
    createdAt: r.created_at,
  };
}

export function slugify(input: string): string {
  const slug = input
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64);
  return slug || 'project';
}

// A document's format, when the writer did not say.
//
// An agent that PUTs a whole HTML page and says nothing gets `text`, and the
// board then renders its source as escaped plain text in a <pre> — a wireframe
// arrives as a wall of markup. That happened on 2026-09-21 and the writer had
// no way to tell from the response: the item was created, the body was stored
// whole, and only the rendered page showed it was wrong.
//
// So infer it. An explicit bodyFormat always wins; this only fills the silence.
// Deliberately narrow: a leading doctype or <html> is html, and a body that
// opens on a Markdown heading or list is markdown. Anything else stays text,
// because guessing wrongly is worse than the caller being explicit.
export function inferBodyFormat(body: string | undefined | null): 'text' | 'markdown' | 'html' {
  const head = String(body || '').trimStart().slice(0, 200).toLowerCase();
  if (!head) return 'text';
  if (head.startsWith('<!doctype html') || head.startsWith('<html')) return 'html';
  if (/^(#{1,6}\s|\s*[-*]\s|\d+\.\s|>\s)/.test(head)) return 'markdown';
  return 'text';
}

/** An item as a link to it needs it: what it is called and where it stands. */
export type LinkedItem = { ref: string | null; title: string; status: Status; named?: string };

// A ref inside a sentence, with the edges the pages use (REF in public/md.js):
// "WB-DEMO-6-backup" names nothing. resolveItem decides whether it is a real one.
const REF_IN_TEXT = /(?<![\w/-])WB-[A-Z][A-Z0-9]{1,4}-[1-9][0-9]*(?![\w-])/gi;

/**
 * Where an item stands after one step of an unfinished round was recorded.
 *
 * An agent recording a step IS the round running, so `needs-qa` becomes `in-qa`
 * without a second call to remember. The one exception is a mixed round: an
 * agent that ran only its own steps and left the person's has nothing left to
 * do, so the item goes back to waiting on the person. An agent that has itself
 * recorded one of the person's steps is running the whole round and keeps it.
 *
 * A person ticking steps on the page moves nothing: they can see their own
 * round, and a walkthrough left half done over lunch is still theirs to finish.
 */
export function qaStatusAfterStep(
  status: Status,
  checks: Check[],
  checkId: string,
  patch: { result?: Check['result']; by?: string }
): Status {
  if (!QA_STATUSES.includes(status) || !patch.result || !patch.by || patch.by === 'you') return status;
  const isPersons = (c: Check) => c.owner !== 'agent';
  const step = checks.find((c) => c.id === checkId)!;
  const agentRunsPersonsSteps = checks.some((c) => isPersons(c) && c.result && c.by === patch.by);
  const onlyPersonsLeft = checks.every((c) => c.result || isPersons(c));
  return !isPersons(step) && onlyPersonsLeft && !agentRunsPersonsSteps ? 'needs-qa' : 'in-qa';
}

export class Store {
  constructor(private db: Database) {}

  /** A former key is a reservation too, so lookup checks both project fields. */
  private keyOwner(key: string, exceptProjectId?: string): { slug: string; id: string } | null {
    for (const row of this.db.query('SELECT id, slug, key, old_keys FROM projects').all() as any[]) {
      if (row.id === exceptProjectId) continue;
      const oldKeys = (() => {
        try {
          const parsed = JSON.parse(row.old_keys ?? '[]');
          return Array.isArray(parsed) ? parsed : [];
        } catch { return []; }
      })();
      if (row.key === key || oldKeys.includes(key)) return { id: row.id, slug: row.slug };
    }
    return null;
  }

  private assertKeyAvailable(key: string, exceptProjectId?: string): void {
    const owner = this.keyOwner(key, exceptProjectId);
    if (owner) throw new ProjectKeyTaken(owner.slug, key);
  }

  /**
   * The `lastActivityAt` join, shared by `listProjects` and `getProject` so a
   * project read either way carries the same computed field. One grouped
   * query across all three tables that could hold the newest timestamp
   * (the project's own row, so a project with nothing on it yet still gets
   * its creation time rather than NULL; every item's `created_at` and
   * `updated_at`; every message's `created_at`, joined through its item) —
   * not one query per project, which is the N+1 the counts() comment
   * elsewhere in this file already warns against.
   */
  private static readonly ACTIVITY_JOIN = `
    LEFT JOIN (
      SELECT id AS project_id, created_at AS at FROM projects
      UNION ALL
      SELECT project_id, created_at AS at FROM items
      UNION ALL
      SELECT project_id, updated_at AS at FROM items
      UNION ALL
      SELECT items.project_id AS project_id, messages.created_at AS at
      FROM messages JOIN items ON items.id = messages.item_id
    ) act ON act.project_id = p.id
  `;

  listProjects(includeArchived = false): Project[] {
    const where = includeArchived ? '' : 'WHERE p.archived_at IS NULL';
    const sql = `
      SELECT p.*, MAX(act.at) AS last_activity_at FROM projects p
      ${Store.ACTIVITY_JOIN}
      ${where}
      GROUP BY p.id
      ORDER BY last_activity_at DESC, p.created_at DESC
    `;
    return this.db.query(sql).all().map(rowToProject);
  }

  getProject(slug: string): Project | null {
    const row = this.db.query(`
      SELECT p.*, MAX(act.at) AS last_activity_at FROM projects p
      ${Store.ACTIVITY_JOIN}
      WHERE p.slug = ?
      GROUP BY p.id
    `).get(slug);
    return row ? rowToProject(row) : null;
  }

  /**
   * The same shape as {@link getProject}, addressed by internal id. A route
   * that already has an item's `projectId` (an item's own PATCH, its messages,
   * its checks) uses this rather than scanning `listProjects` for it — the
   * project owning an item needed a direct lookup and got a full-table scan
   * borrowed from elsewhere instead, once. Also how a write route checks
   * whether the project it is writing into is archived.
   */
  getProjectById(id: string): Project | null {
    const row = this.db.query(`
      SELECT p.*, MAX(act.at) AS last_activity_at FROM projects p
      ${Store.ACTIVITY_JOIN}
      WHERE p.id = ?
      GROUP BY p.id
    `).get(id);
    return row ? rowToProject(row) : null;
  }

  /**
   * The project a repository reference belongs to, or null. `ref` is a remote
   * URL, `owner/name`, or a directory path; see normaliseRepoRef. First match
   * wins in the same order the gallery shows — most recently active first.
   */
  resolveProject(ref: string, home = ''): Project | null {
    const target = normaliseRepoRef(ref, home);
    if (!target) return null;
    for (const project of this.listProjects(false)) {
      if (project.repos.some((entry) => repoMatches(entry, target, home))) return project;
    }
    return null;
  }

  createProject(input: { name: string; slug?: string; description?: string; repos?: string[]; key?: string; mode?: ProjectMode }): Project {
    const slug = slugify(input.slug || input.name);
    const existing = this.getProject(slug);
    // Idempotent by slug. An agent that re-runs its own setup should find its
    // project, not collide with it or silently make a second one. A supplied
    // key is deliberately ignored here: idempotent setup must never rename an
    // established project's public references as a side effect.
    if (existing) return existing;
    const key = input.key === undefined ? null : normaliseProjectKey(input.key);
    if (key) this.assertKeyAvailable(key);
    const createdAt = now();
    const project: Project = {
      id: randomUUID(),
      slug,
      name: input.name,
      description: input.description || '',
      key,
      oldKeys: [],
      nextSeq: 1,
      sectionMode: 'adhoc',
      mode: input.mode === 'todo' ? 'todo' : 'board',
      sections: [],
      // The default for anything created from now on. A board exists to answer
      // "what is waiting on me", and status grouping answers it directly, where
      // sections answer "what area is this" — useful, but a second question.
      // Labels carry the relating that sections used to, without forcing one
      // axis on every item.
      //
      // Existing projects are untouched: they already hold a stored value, and
      // silently regrouping somebody's board under them is not a default, it is
      // a surprise.
      groupBy: 'status',
      // Newest-first everywhere until somebody asks otherwise: a new board is
      // read as a feed of what just happened before it is worked as a queue.
      sortBy: 'activity',
      repos: normaliseLabels(input.repos),
      color: this.nextAvailableColor(),
      createdAt,
      archivedAt: null,
      lastActivityAt: createdAt,
    };
    this.db
      .query('INSERT INTO projects (id, slug, name, description, key, old_keys, next_seq, section_mode, mode, sections, group_by, repos, sort_by, color, created_at, archived_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)')
      .run(project.id, project.slug, project.name, project.description, project.key, JSON.stringify(project.oldKeys), project.nextSeq, project.sectionMode, project.mode, JSON.stringify(project.sections), project.groupBy, JSON.stringify(project.repos), project.sortBy, project.color, project.createdAt);
    return project;
  }

  /**
   * The colour a new (or restored) project should get: the first palette
   * entry no *other* unarchived project is currently using. `exceptProjectId`
   * lets a restore check "free" without being blocked by its own stored
   * value. Once every entry is claimed by an unarchived project — more than
   * twelve of them at once — the least-used entry across every project
   * (archived included, so a colour several retired projects share is
   * preferred over one a single live project holds alone) is reused, ties
   * broken by palette order, so creation never fails for want of a free hue.
   */
  private nextAvailableColor(exceptProjectId?: string): string {
    const used = new Set(
      this.listProjects(false)
        .filter((p) => p.id !== exceptProjectId)
        .map((p) => p.color)
    );
    const free = PROJECT_COLORS.find((c) => !used.has(c));
    if (free) return free;
    const counts = new Map<string, number>(PROJECT_COLORS.map((c) => [c, 0]));
    for (const row of this.db.query('SELECT color FROM projects WHERE color IS NOT NULL').all() as any[]) {
      if (counts.has(row.color)) counts.set(row.color, (counts.get(row.color) || 0) + 1);
    }
    return [...PROJECT_COLORS].sort((a, b) => (counts.get(a) || 0) - (counts.get(b) || 0))[0];
  }

  /**
   * Change a project's display key without invalidating references already
   * quoted elsewhere. Null is intentionally not accepted: removal cannot make
   * an existing public identifier stop resolving.
   */
  setProjectKey(slug: string, key: string): { project: Project; changed: boolean; previousKey: string | null } | null {
    // Take the write lock before reading identity fields, avoiding lock upgrades between writers.
    const set = this.db.transaction(() => {
      const project = this.getProject(slug);
      if (!project) return null;
      const nextKey = normaliseProjectKey(key);
      if (project.key === nextKey) return { project, changed: false, previousKey: project.key };
      this.assertKeyAvailable(nextKey, project.id);
      const oldKeys = project.oldKeys.filter((oldKey) => oldKey !== nextKey);
      if (project.key && !oldKeys.includes(project.key)) oldKeys.push(project.key);
      this.db.query('UPDATE projects SET key = ?, old_keys = ? WHERE id = ?').run(nextKey, JSON.stringify(oldKeys), project.id);
      return { project: this.getProject(slug)!, changed: true, previousKey: project.key };
    });
    return set.immediate();
  }

  /**
   * Restore exported identity fields without allowing an import to roll the
   * sequence counter back below numbers this database already issued.
   */
  restoreProjectIdentity(slug: string, identity: { key: string | null; oldKeys: string[]; nextSeq: number }): Project | null {
    // Take the write lock before reading identity fields, avoiding lock upgrades between writers.
    const restore = this.db.transaction(() => {
      const project = this.getProject(slug);
      if (!project) return null;
      const key = identity.key === null ? null : normaliseProjectKey(identity.key);
      const oldKeys = [...new Set(identity.oldKeys.map((oldKey) => normaliseProjectKey(oldKey)))].filter((oldKey) => oldKey !== key);
      for (const reserved of [key, ...oldKeys]) if (reserved) this.assertKeyAvailable(reserved, project.id);
      const maxRow: any = this.db.query('SELECT MAX(seq) AS max_seq FROM items WHERE project_id = ?').get(project.id);
      const maxSeq = Number.isSafeInteger(maxRow?.max_seq) ? maxRow.max_seq : 0;
      const importedNext = Number.isSafeInteger(identity.nextSeq) && identity.nextSeq > 0 ? identity.nextSeq : 1;
      const nextSeq = Math.max(project.nextSeq, importedNext, maxSeq + 1, 1);
      this.db.query('UPDATE projects SET key = ?, old_keys = ?, next_seq = ? WHERE id = ?')
        .run(key, JSON.stringify(oldKeys), nextSeq, project.id);
      return this.getProject(slug);
    });
    return restore.immediate();
  }

  // `at` is for a restore: the date a project was retired is history, like an
  // item's createdAt, so an import passes the exported archivedAt through. It
  // gets the same check (a real instant, not in the future); anything else, or
  // no `at` at all, means now.
  archiveProject(slug: string, archived: boolean, at?: unknown): Project | null {
    const project = this.getProject(slug);
    if (!project) return null;
    const archivedAt = archived ? asHistoricInstant(at) || now() : null;
    this.db.query('UPDATE projects SET archived_at = ? WHERE id = ?').run(archivedAt, project.id);
    // Archiving releases this project's colour for a new project to claim;
    // restoring tries to reclaim the same one, but only if nothing else took
    // it in the meantime — otherwise it is treated like a brand new project
    // and given whatever is next free, rather than forcing a collision.
    if (!archived) {
      const stillFree = !this.listProjects(false).some((p) => p.id !== project.id && p.color === project.color);
      if (!stillFree) {
        this.db.query('UPDATE projects SET color = ? WHERE id = ?').run(this.nextAvailableColor(project.id), project.id);
      }
    }
    return this.getProject(slug);
  }

  /**
   * The items of a project, body stripped.
   *
   * `messages` decides how much of each thread rides along: `'all'` (the
   * browser's need — it renders the threads), `'last'` (an agent's check-in
   * need — who spoke last and what they said), or `'none'`. `messageCount` is
   * set in every mode so a caller that received one message, or none, still
   * knows how long the thread is. The reference board was 62 items and 153
   * messages, all of them shipped on every check-in that wanted three rows.
   */
  listItems(projectId: string, messages: boolean | 'all' | 'last' | 'none' = 'all'): Item[] {
    const mode = messages === true ? 'all' : messages === false ? 'none' : messages;
    const items = this.db
      .query('SELECT items.*, projects.key AS project_key FROM items JOIN projects ON projects.id = items.project_id WHERE items.project_id = ? ORDER BY items.position ASC, items.created_at ASC')
      .all(projectId)
      .map(rowToItem);
    // The list never carries body text. A project holding a 150KB specification
    // would otherwise put it in every response the board polls for, five seconds
    // apart. `bodyLength` is kept so a list view can still say a document is
    // there and offer a way in.
    for (const item of items) {
      (item as any).bodyLength = item.body.length;
      item.body = '';
      // checks stay: they are small, and a row shows "12 of 41" from them.
    }
    const counts = new Map<string, number>();
    for (const row of this.db
      .query('SELECT item_id, COUNT(*) AS n FROM messages WHERE item_id IN (SELECT id FROM items WHERE project_id = ?) GROUP BY item_id')
      .all(projectId) as any[]) counts.set(row.item_id, row.n);
    for (const item of items) {
      item.messageCount = counts.get(item.id) ?? 0;
      if (mode === 'all') item.messages = this.listMessages(item.id);
      else if (mode === 'last') {
        const last = this.db.query('SELECT * FROM messages WHERE item_id = ? ORDER BY created_at DESC LIMIT 1').get(item.id);
        item.messages = last ? [rowToMessage(last)] : [];
      }
    }
    return items;
  }

  getItem(id: string): Item | null {
    const row = this.db.query('SELECT items.*, projects.key AS project_key FROM items JOIN projects ON projects.id = items.project_id WHERE items.id = ?').get(id);
    if (!row) return null;
    const item = rowToItem(row);
    item.messages = this.listMessages(item.id);
    return item;
  }

  /** True when a create with this clientId would return an existing item (see createItem). */
  hasClientId(projectId: string, clientId: string | undefined): boolean {
    const key = typeof clientId === 'string' ? clientId.trim().slice(0, 120) : '';
    if (!key) return false;
    return Boolean(this.db.query('SELECT 1 FROM items WHERE project_id = ? AND client_id = ?').get(projectId, key));
  }

  /** Resolve UUIDs first, then current and former display references. */
  resolveItem(idOrRef: string): Item | null {
    const byId = this.getItem(idOrRef);
    if (byId) return byId;
    const parsed = parseRef(idOrRef);
    if (!parsed) return null;
    for (const project of this.listProjects(true)) {
      if (project.key !== parsed.key && !project.oldKeys.includes(parsed.key)) continue;
      const row = this.db.query('SELECT id FROM items WHERE project_id = ? AND seq = ?').get(project.id, parsed.seq) as any;
      if (row) return this.getItem(row.id);
    }
    return null;
  }

  /** The items a line of text names by ref, on any project, each once, in order. */
  linkedItems(text: string): LinkedItem[] {
    const out = new Map<string, LinkedItem>();
    for (const [token] of String(text || '').matchAll(REF_IN_TEXT)) {
      const hit = this.resolveItem(token);
      if (!hit) continue;
      // `named` only when the text uses a former key, so a page can match its own token.
      const named = token.toUpperCase();
      out.set(hit.id, { ref: hit.ref, title: hit.title, status: hit.status, ...(named === hit.ref ? {} : { named }) });
    }
    return [...out.values()];
  }

  /**
   * The other end of the same links: blocked, planned and accepted items whose
   * blockedBy names this one (an accepted item names the release that carries it). Derived on read, so the two ends cannot disagree. LIKE only
   * narrows the rows; the exact match is by resolved ref, because WB-DEMO-1 is
   * inside WB-DEMO-14 and a former key names the same item.
   */
  waitedOnBy(item: Item): LinkedItem[] {
    const parsed = item.ref ? parseRef(item.ref) : null;
    if (!parsed) return [];
    const rows: any[] = this.db
      .query("SELECT id, blocked_by FROM items WHERE status IN ('blocked', 'planned', 'awaiting-test', 'awaiting-production') AND id != ? AND blocked_by LIKE ? ORDER BY project_id != ?, project_id, seq")
      .all(item.id, `%-${parsed.seq}%`, item.projectId);
    return rows
      .filter((r) => this.linkedItems(r.blocked_by).some((l) => l.ref === item.ref))
      .map((r) => this.getItem(r.id)!)
      .map((i) => ({ ref: i.ref, title: i.title, status: i.status }));
  }

  createItem(projectId: string, input: ItemInput): Item {
    // Take the write lock before reading counters, avoiding lock upgrades between writers.
    const create = this.db.transaction(() => {
      const at = now();
      // `updatedAt` stays the clock even when a creation date is supplied: the row
      // WAS written now, and an import that backdated both would look like an item
      // nobody has touched in months the moment it arrived.
      const createdAt = asHistoricInstant(input.createdAt) || at;
      // The kind decides which statuses are legal, so it is resolved first and the
      // status is checked against it. A status that does not belong to the kind is
      // replaced rather than refused: the caller told us what the thing IS, which
      // is the more reliable half of the pair, and refusing the whole create over
      // a status an older writer could not have known about loses the item.
      // The project's mode decides what "an item" is here: a to-do on a
      // to-do project, an issue anywhere else; a document is a document on
      // either. The route refuses a kind that does not belong; this is the
      // store's own guard for an import or a direct caller.
      const modeRow: any = this.db.query('SELECT mode FROM projects WHERE id = ?').get(projectId);
      const kind: Kind = kindFor(modeRow?.mode === 'todo' ? 'todo' : 'board', input.kind);
      const status = input.status && isStatusAllowed(kind, input.status) ? input.status : defaultStatusFor(kind);
      // The shape of a question set is checked before anything is written, so a
      // refused create leaves no half-made item and no consumed sequence number.
      const refusal = checkQuestionSet(kind, {
        options: input.options || [], recommended: input.recommended || [], choice: input.choice || '', questions: input.questions,
      });
      if (refusal) throw Object.assign(new Error(refusal), { statusCode: 400 });
      const questions = kind === 'questions' ? buildQuestions(input.questions || [], [], { restoreAnswers: input.restoreAnswers === true }).questions : [];
      // A retry returns before reading or advancing next_seq. Keeping this in
      // the same transaction as the insert closes the only sequence race.
      const clientId = typeof input.clientId === 'string' ? input.clientId.trim().slice(0, 120) : '';
      if (clientId) {
        const existing: any = this.db.query('SELECT id FROM items WHERE project_id = ? AND client_id = ?').get(projectId, clientId);
        if (existing) return this.getItem(existing.id)!;
      }
      const project: any = this.db.query('SELECT next_seq FROM projects WHERE id = ?').get(projectId);
      if (!project) throw new Error(`cannot create item: project ${projectId} does not exist`);
      const maxRow: any = this.db.query('SELECT MAX(position) AS m, MAX(seq) AS max_seq FROM items WHERE project_id = ?').get(projectId);
      const position = (maxRow?.m ?? -1) + 1;
      const maxSeq = Number.isSafeInteger(maxRow?.max_seq) ? maxRow.max_seq : 0;
      const storedNext = Number.isSafeInteger(project.next_seq) && project.next_seq > 0 ? project.next_seq : 1;
      const freshSeq = Math.max(1, storedNext, maxSeq + 1);
      const requestedSeq = Number.isSafeInteger(input.seq) && input.seq! > 0 ? input.seq : null;
      const requestedInUse = requestedSeq === null ? true : Boolean(this.db.query('SELECT 1 FROM items WHERE project_id = ? AND seq = ?').get(projectId, requestedSeq));
      const seq = requestedSeq !== null && !requestedInUse ? requestedSeq : freshSeq;
      const id = randomUUID();
      this.db
        .query(
          `INSERT INTO items (id, project_id, title, context, options, recommended, choice, status, section, blocked_by, due_at, priority, position, body, body_format, checks, questions, labels, kind, client_id, seq, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          id,
          projectId,
          input.title,
          input.context || '',
          JSON.stringify(input.options || []),
          JSON.stringify(normaliseRecommended(input.recommended, input.options || [])),
          input.choice || '',
          status,
          input.section || '',
          normaliseBlockedBy(input.blockedBy),
          kind === 'todo' ? normaliseDueAt(input.dueAt) : null,
          kind === 'todo' ? normalisePriority(input.priority) : null,
          position,
          input.body || '',
          input.bodyFormat || inferBodyFormat(input.body),
          JSON.stringify(input.checks || []),
          JSON.stringify(questions),
          JSON.stringify(normaliseLabels(input.labels)),
          kind,
          clientId,
          seq,
          createdAt,
          at
        );
      this.db.query('UPDATE projects SET next_seq = ? WHERE id = ?').run(Math.max(storedNext, maxSeq + 1, seq + 1), projectId);
      return this.getItem(id)!;
    });
    return create.immediate();
  }

  // `ifVersion` is optional so a casual writer stays simple, and enforced when
  // given so a careful one cannot clobber. The UPDATE itself carries the version
  // in its WHERE clause, which is what makes the check atomic — testing the
  // version in JavaScript first would leave a window between the read and the
  // write exactly wide enough for the problem it is meant to prevent.
  updateItem(
    id: string,
    patch: Partial<ItemInput> & { position?: number },
    opts: { ifVersion?: number; actor?: string; session?: string; replaceChecks?: boolean; replaceQuestions?: boolean; warnings?: string[] } = {}
  ): Item | null {
    const current = this.getItem(id);
    if (!current) return null;
    if (patch.checks !== undefined && !opts.replaceChecks) {
      const recorded = current.checks.filter((c) => c.result).map((c) => c.id);
      if (recorded.length) throw new ChecksLocked(current, recorded);
    }
    // Kind and status move together. Changing the kind of an existing item is
    // legitimate — a decision that turns out to be a specification, or the other
    // way round — but it cannot leave the item holding a status its new kind
    // does not have, so the status follows unless the same patch sets a valid one.
    const modeRow: any = this.db.query('SELECT mode FROM projects WHERE id = ?').get(current.projectId);
    const kind: Kind = patch.kind === undefined ? current.kind : kindFor(modeRow?.mode === 'todo' ? 'todo' : 'board', patch.kind);
    const wanted = patch.status ?? current.status;
    const status = isStatusAllowed(kind, wanted) ? wanted : defaultStatusFor(kind);
    const options = patch.options ?? current.options;
    // Judged on the item as it will be, so one write can turn an issue into a
    // question set and clear its item-level fields in the same breath.
    const refusal = checkQuestionSet(kind, {
      options, recommended: patch.recommended ?? current.recommended, choice: patch.choice ?? current.choice, questions: patch.questions,
    });
    if (refusal) throw Object.assign(new Error(refusal), { statusCode: 400 });
    let questions = current.questions;
    if (kind === 'questions') {
      if (patch.questions !== undefined) {
        // Without `replaceQuestions`, the list adds and changes; it drops
        // nothing. With it, the list is the whole set, answered ones included:
        // the word is the consent (see QuestionsLocked).
        const built = buildQuestions(patch.questions, current.questions, { keepUnnamed: !opts.replaceQuestions });
        if (built.droppedAnswered.length && !opts.replaceQuestions) throw new QuestionsLocked(current, built.droppedAnswered);
        questions = built.questions;
        opts.warnings?.push(...built.warnings);
      }
    } else if (current.questions.length) {
      // Leaving the question-set kind drops its questions; answers among them
      // are the person's record, so that needs the same explicit word.
      const answeredIds = current.questions.filter(isAnswered).map((q) => q.id);
      if (answeredIds.length && !opts.replaceQuestions) throw new QuestionsLocked(current, answeredIds);
      questions = [];
    }
    const next = {
      title: patch.title ?? current.title,
      context: patch.context ?? current.context,
      options: JSON.stringify(options),
      // New options without a new recommendation keep whichever of the old
      // recommendations are still offered, and drop the rest.
      recommended: JSON.stringify(normaliseRecommended(patch.recommended ?? current.recommended, options)),
      choice: patch.choice ?? current.choice,
      status,
      kind,
      section: patch.section ?? current.section,
      blockedBy: patch.blockedBy === undefined ? current.blockedBy : normaliseBlockedBy(patch.blockedBy),
      // Left out keeps what is there; null (or anything the API let through as
      // "clear") removes it.
      // To-dos only: an item that is not (or stops being) a to-do holds none.
      dueAt: kind !== 'todo' ? null : patch.dueAt === undefined ? (current.dueAt ?? null) : normaliseDueAt(patch.dueAt),
      priority: kind !== 'todo' ? null : patch.priority === undefined ? (current.priority ?? null) : normalisePriority(patch.priority),
      position: patch.position ?? current.position,
      body: patch.body ?? current.body,
      // A new body with no format named, on an item still stored as plain text,
      // gets the same inference as a create: an edit that replaces a note with a
      // whole HTML page fails exactly the way a create did. An item already
      // marked markdown or html keeps it; the writer chose that once.
      bodyFormat: patch.bodyFormat
        ?? (patch.body !== undefined && current.bodyFormat === 'text' ? inferBodyFormat(patch.body) : current.bodyFormat),
      checks: JSON.stringify(patch.checks ?? current.checks),
      questions: JSON.stringify(questions),
      labels: JSON.stringify(patch.labels === undefined ? current.labels : normaliseLabels(patch.labels)),
    };
    const guard = typeof opts.ifVersion === 'number' ? ' AND version = ?' : '';
    const params: any[] = [
      next.title, next.context, next.options, next.recommended, next.choice, next.status, next.kind, next.section, next.blockedBy, next.dueAt, next.priority, next.position,
      next.body, next.bodyFormat, next.checks, next.questions, next.labels, now(), opts.actor || '', opts.session || '', id,
    ];
    if (guard) params.push(opts.ifVersion);
    const result = this.db
      .query(
        `UPDATE items SET title = ?, context = ?, options = ?, recommended = ?, choice = ?, status = ?, kind = ?, section = ?, blocked_by = ?, due_at = ?, priority = ?, position = ?,
           body = ?, body_format = ?, checks = ?, questions = ?, labels = ?, updated_at = ?, updated_by = ?, updated_session = ?, version = version + 1
         WHERE id = ?${guard}`
      )
      .run(...params);
    if (result.changes === 0 && guard) throw new VersionConflict(this.getItem(id)!);
    return this.getItem(id);
  }

  // One step at a time, read-modify-write inside the same transaction as the
  // version bump. Answering step 12 while another session answers step 13 must
  // not lose either, and sending the whole array back would do exactly that.
  setCheck(
    itemId: string,
    checkId: string,
    patch: { result?: Check['result']; note?: string; by?: string; session?: string; owner?: CheckOwner }
  ): Item | null {
    const current = this.getItem(itemId);
    if (!current) return null;
    const before = current.checks.find((c) => c.id === checkId);
    if (!before) return current;
    // Who runs a step can be settled until somebody has run it. After that the
    // owner is part of the record of who did the QA, like `by`.
    if (patch.owner !== undefined && patch.owner !== before.owner && before.result) {
      const error: any = new Error(`step "${before.label}" already has a result — its owner cannot change`);
      error.statusCode = 400;
      throw error;
    }
    // An owner change alone records nothing, so it leaves `by` and `at` alone
    // and cannot finish the round below.
    const recording = patch.result !== undefined || patch.note !== undefined;
    const checks = current.checks.map((c) =>
      c.id === checkId
        ? {
            ...c,
            result: patch.result ?? c.result,
            note: patch.note ?? c.note,
            by: recording ? (patch.by ?? c.by) : c.by,
            at: recording ? now() : c.at,
            owner: patch.owner ?? c.owner,
          }
        : c
    );
    // A pass needs no explanation; anything else does. "Failed" with no note is
    // the least useful record a checklist can produce — somebody reading the
    // sign-off later cannot tell what went wrong, and the person who knew has
    // moved on. Enforced here rather than only in the browser, because an agent
    // recording a result must meet the same bar as a person.
    const next = checks.find((c) => c.id === checkId)!;
    if (next.result && next.result !== 'pass' && !String(next.note || '').trim()) {
      const error: any = new Error(`step "${next.label}" was recorded as ${next.result}; a note is required for anything other than a pass`);
      error.statusCode = 400;
      throw error;
    }
    this.db
      .query('UPDATE items SET checks = ?, updated_at = ?, updated_by = ?, updated_session = ?, version = version + 1 WHERE id = ?')
      .run(
        JSON.stringify(checks), now(),
        // On a running round these two say who is running it. A person ticking or
        // annotating one step does not take the round over; the step keeps their name.
        ...(current.status === 'in-qa' && (!patch.by || patch.by === 'you') ? [current.updatedBy, current.updatedSession] : [patch.by || '', patch.session || '']),
        itemId
      );
    // The last pass signs the item off. QA used to end in a status nobody had
    // set: every step recorded pass and the item sat at `needs-qa`, reading as
    // waiting on the human, until somebody noticed and moved it by hand. Sign-off
    // is whoever recorded the last pass — a person or a model doing the QA — so
    // the board says so and hands the item back to the agent that built it, at
    // `received`, to land and close.
    //
    // A round that ends with a fail or a skip is finished too, and goes back the
    // same way. It used to stay at QA, which read as "nobody has checked this"
    // on an item whose round was done: a skip is how a worker records a step it
    // cannot run (a merge, browser UI it cannot see), so those items never came
    // back. The builder reviews the results at `received`; nothing is signed off
    // unless every step passed, and the notes stay on the steps.
    const finished = checks.length > 0 && checks.every((c) => c.result);
    if (recording && finished && isWorkKind(current.kind) && QA_STATUSES.includes(current.status)) {
      const by = patch.by || 'you';
      const count = (r: string) => checks.filter((c) => c.result === r).length;
      const allPass = count('pass') === checks.length;
      this.addMessage(itemId, {
        who: by === 'you' ? 'you' : 'agent',
        author: by,
        session: patch.session,
        status: 'received',
        text: allPass
          ? `All ${checks.length} steps passed — signed off by ${by}. Back to the builder to set where it stands: awaiting-test, awaiting-production or complete.`
          : `QA round finished by ${by}: ${count('pass')} pass, ${count('fail')} fail, ${count('skip')} skip. Not signed off. Back to the builder to review the results.`,
      });
    } else if (recording && before.result && !next.result && PROMOTION_STATUSES.includes(current.status)) {
      // A result taken back is a sign-off taken back: not accepted, so not waiting
      // for a promotion.
      this.db.query("UPDATE items SET status = 'needs-qa' WHERE id = ?").run(itemId);
    } else if (recording && isWorkKind(current.kind)) {
      const moved = qaStatusAfterStep(current.status, checks, checkId, patch);
      if (moved !== current.status) this.db.query('UPDATE items SET status = ? WHERE id = ?').run(moved, itemId);
    }
    return this.getItem(itemId);
  }

  /**
   * Record one answer of a question set. One question at a time, read-modify-write
   * inside one transaction, so two answers arriving together never lose each
   * other and the "last answer moves the item" check cannot run twice.
   *
   * An answer is the person's. An actor other than `you` is refused unless it
   * says `relay: true` — it is writing down what the person said, and the
   * record says so. Recording does not touch updatedBy/updatedSession: an
   * answer is not a claim on the item, the same reasoning that keeps a message
   * from rewriting them.
   */
  answerQuestion(
    itemId: string,
    qid: string,
    patch: { choice?: string; answer?: string; clear?: boolean; relay?: boolean; by?: string; session?: string }
  ): Item | null {
    const fail = (statusCode: number, message: string) => Object.assign(new Error(message), { statusCode });
    const run = this.db.transaction(() => {
      const current = this.getItem(itemId);
      if (!current) return null;
      if (current.kind !== 'questions') throw fail(400, `item ${current.id} is ${current.kind === 'todo' ? 'a to-do' : 'a ' + current.kind}, not a question set — questions are answered on kind "questions" items`);
      const before = current.questions.find((q) => q.id === qid);
      if (!before) throw fail(404, `no question "${qid}" on this item. Known: ${current.questions.map((q) => q.id).join(', ') || '(none)'}`);
      const by = (patch.by || '').trim() || 'you';
      if (by !== 'you' && patch.relay !== true) {
        throw fail(400, 'answers are the person\'s; an agent records one only as a relay, with relay:true');
      }
      let next: Question;
      if (patch.clear === true) {
        next = { ...before, choice: '', answer: '', by: '', at: '', relayed: false };
      } else {
        const choice = typeof patch.choice === 'string' ? patch.choice : undefined;
        const answer = typeof patch.answer === 'string' ? patch.answer.trim() : undefined;
        if (choice && !before.options.includes(choice)) {
          throw fail(400, before.options.length
            ? `choice "${choice}" is not one of the options of ${qid}: ${before.options.map((o) => JSON.stringify(o)).join(', ')}`
            : `${qid} has no options — send "answer" with the text`);
        }
        if (!choice && !answer) throw fail(400, 'nothing to record — send a choice or an answer (clear:true empties a question)');
        next = {
          ...before,
          choice: choice !== undefined ? choice : before.choice,
          answer: answer !== undefined ? answer : before.answer,
          by, at: now(), relayed: patch.relay === true,
        };
      }
      const questions = current.questions.map((q) => (q.id === qid ? next : q));
      this.db
        .query('UPDATE items SET questions = ?, updated_at = ?, version = version + 1 WHERE id = ?')
        .run(JSON.stringify(questions), now(), itemId);
      // The last answer hands the item back. A set with open questions is the
      // person's move; once every one is answered it is the agent's, and the
      // board says so itself rather than waiting for somebody to remember.
      // Inside this transaction so nine answers landing together produce one
      // message, not nine.
      const finished = questions.length > 0 && questions.every(isAnswered);
      if (patch.clear !== true && finished && current.status === 'needs-decision') {
        this.addMessage(itemId, {
          who: patch.relay === true ? 'agent' : 'you',
          author: by,
          session: patch.session,
          status: 'received',
          text: `All ${questions.length} questions answered`,
        });
      }
      return this.getItem(itemId);
    });
    return run.immediate();
  }

  deleteItem(id: string): boolean {
    const result = this.db.query('DELETE FROM items WHERE id = ?').run(id);
    return result.changes > 0;
  }

  listMessages(itemId: string): Message[] {
    return this.db
      .query('SELECT * FROM messages WHERE item_id = ? ORDER BY created_at ASC')
      .all(itemId)
      .map(rowToMessage);
  }

  // Appending a message is the one write both sides do constantly, so it also
  // carries the status transition rather than leaving it to a second call that
  // can fail on its own. A human reply means the agent has not seen it yet
  // (a needs-* status would be a lie, `received` is the agent's word to give), so
  // the human's own post moves it OFF the needs-* states and the agent's reply marks
  // it received. Callers can still override explicitly.
  addMessage(itemId: string, input: { who: 'you' | 'agent'; text: string; author?: string; session?: string; status?: Status; createdAt?: string }): Message | null {
    const item = this.getItem(itemId);
    if (!item) return null;
    const message: Message = {
      id: randomUUID(),
      itemId,
      who: input.who,
      author: input.author || (input.who === 'you' ? 'you' : 'agent'),
      session: (input.session || '').trim().slice(0, 40),
      text: input.text,
      // Same rule as an item's: supplied only by an import replaying history,
      // and only when it is a real past instant. Without it a restored board
      // has every thread collapsed into the second the import ran, in an
      // interface whose whole job is showing who spoke last and when.
      createdAt: asHistoricInstant(input.createdAt) || now(),
    };
    this.db
      .query('INSERT INTO messages (id, item_id, who, author, session, text, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(message.id, message.itemId, message.who, message.author, message.session, message.text, message.createdAt);

    // A document has no "the agent is working on it" state, so a human replying
    // on one must not drag it to `received` — that is a task transition and it
    // would put a specification into a status its own dropdown cannot show.
    // Documents keep whatever they hold; only an explicit status moves them.
    //
    // The two sides of the handshake are now symmetric, and they were not.
    //
    // A human reply has always moved an issue to `received` automatically. An
    // agent reply moved nothing — so an agent that answered an item and forgot
    // the separate status call left it reading `received`, identical to an item
    // nobody had touched. The contract said "post a message, set the status",
    // and only one of those two was ever enforced by anything. Memory is what
    // fails under load, across a context reset, and at the end of a long round;
    // that is exactly when the board most needs to be true.
    //
    // So an agent replying to an item at `received` claims it. Narrow on
    // purpose: `received` is the one status meaning "yours, nobody has started",
    // so a reply there is unambiguous. An agent adding context to a question
    // still waiting on the human (`needs-decision`, `needs-qa`) leaves the move
    // where it is, and anything else needs an explicit status — which a caller
    // can always pass, and should whenever the reply hands the item back.
    const autoClaim = isWorkKind(item.kind) && input.who === 'agent' && item.status === 'received';
    const wanted: Status = input.status
      ?? (isWorkKind(item.kind) && input.who === 'you' ? 'received' : (autoClaim ? 'in-progress' : item.status));
    const status: Status = isStatusAllowed(item.kind, wanted) ? wanted : item.status;
    // Messages are append-only and never conflict, so posting one is always
    // safe from any number of sessions at once. Only the status it carries
    // touches the item row, and it bumps the version so a concurrent editor
    // holding an older copy is refused rather than silently reverting it.
    //
    // A message that does NOT move the status leaves the item row alone
    // entirely. It used to rewrite `updated_by`/`updated_at` on every message,
    // which meant any comment by anyone repainted who holds the claim — and
    // `updatedBy`/`updatedAt` on an `in-progress` item is the *only* thing
    // "Recovering an abandoned claim" has to tell your own crashed session from
    // somebody else's live one. One passing remark and the item read as though
    // the commenter had taken it. The claim belongs to whoever changed the
    // status, so only a status change may rewrite it.
    if (status !== item.status) {
      this.db
        .query('UPDATE items SET status = ?, updated_at = ?, updated_by = ?, updated_session = ?, version = version + 1 WHERE id = ?')
        .run(status, now(), message.author, message.session, itemId);
    }
    return message;
  }

  getSettings(): Record<string, unknown> {
    const out: Record<string, unknown> = {};
    for (const row of this.db.query('SELECT key, value FROM settings').all() as any[]) {
      try { out[row.key] = JSON.parse(row.value); } catch { out[row.key] = row.value; }
    }
    return out;
  }

  setSettings(patch: Record<string, unknown>): Record<string, unknown> {
    const at = now();
    for (const [key, value] of Object.entries(patch)) {
      this.db
        .query('INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at')
        .run(key, JSON.stringify(value), at);
    }
    return this.getSettings();
  }

  /** The vocabulary actually in use, plus anything declared but unused. */
  sectionsInUse(project: Project): { name: string; count: number; declared: boolean }[] {
    const rows: any[] = this.db
      .query("SELECT section AS name, COUNT(*) AS n FROM items WHERE project_id = ? AND section <> '' GROUP BY section ORDER BY n DESC")
      .all(project.id);
    const out = rows.map((r) => ({ name: r.name, count: r.n, declared: project.sections.includes(r.name) }));
    for (const declared of project.sections) {
      if (!out.some((s) => s.name === declared)) out.push({ name: declared, count: 0, declared: true });
    }
    return out;
  }

  setProjectSections(slug: string, patch: { name?: string; description?: string; sectionMode?: SectionMode; sections?: string[]; groupBy?: GroupBy; sortBy?: SortBy; repos?: string[]; color?: string }): Project | null {
    const project = this.getProject(slug);
    if (!project) return null;
    // The slug is deliberately not editable: it is the key in URLs, exports
    // and every agent's notes. A rebrand changes the name people read.
    const name = patch.name === undefined ? project.name : patch.name.trim();
    const description = patch.description === undefined ? project.description : patch.description;
    const mode = patch.sectionMode ?? project.sectionMode;
    const sections = patch.sections ?? project.sections;
    const groupBy = patch.groupBy ?? project.groupBy;
    const sortBy = patch.sortBy ?? project.sortBy;
    const repos = patch.repos === undefined ? project.repos : normaliseLabels(patch.repos);
    // Membership in PROJECT_COLORS is the caller's job (app.ts refuses
    // anything else with a 400 naming the palette); trusted here the same way
    // groupBy and sortBy are.
    const color = patch.color ?? project.color;
    this.db
      .query('UPDATE projects SET name = ?, description = ?, section_mode = ?, sections = ?, group_by = ?, sort_by = ?, repos = ?, color = ? WHERE id = ?')
      .run(name, description, mode, JSON.stringify(sections), groupBy, sortBy, JSON.stringify(repos), color, project.id);
    return this.getProject(slug);
  }

  /**
   * Run `fn` as one transaction: everything it writes lands, or nothing does
   * if it throws. Nested store transactions inside become savepoints. Used by
   * a project PATCH, which touches mode, key, archive and layout in turn and
   * must never leave half of them applied after a refusal.
   */
  atomically<T>(fn: () => T): T {
    return this.db.transaction(fn).immediate();
  }

  /**
   * Switch a project between board and to-do mode — only while it holds no
   * work. Converting a decision into a to-do (or back) would have to invent a
   * status for it: a `received` decision has no to-do equivalent, and a `todo`
   * has no whose-move answer. Rewriting somebody's record to guess is worse
   * than saying no, so the switch is refused once any issue or to-do exists
   * (documents are fine on either side) and the answer is a new project.
   *
   * Leaving to-do mode puts a due or priority layout back to the defaults,
   * because those layouts mean nothing on a board.
   */
  setProjectMode(slug: string, mode: ProjectMode): { project: Project | null; blocking: number } {
    const project = this.getProject(slug);
    if (!project) return { project: null, blocking: 0 };
    if (project.mode === mode) return { project, blocking: 0 };
    const row: any = this.db.query("SELECT COUNT(*) AS n FROM items WHERE project_id = ? AND kind != 'document'").get(project.id);
    if (row.n > 0) return { project, blocking: row.n };
    const groupBy = mode === 'board' && (project.groupBy === 'due' || project.groupBy === 'priority') ? 'status' : project.groupBy;
    const sortBy = mode === 'board' && (project.sortBy === 'due' || project.sortBy === 'priority') ? 'activity' : project.sortBy;
    this.db.query('UPDATE projects SET mode = ?, group_by = ?, sort_by = ? WHERE id = ?').run(mode, groupBy, sortBy, project.id);
    return { project: this.getProject(slug), blocking: 0 };
  }

  /**
   * Every label in use on this project, commonest first.
   *
   * Read for the same reason `sectionsInUse` is: so a writer reuses a label
   * rather than inventing a near-synonym beside it. Computed rather than stored
   * — a label exists exactly as long as an item carries it, and a list that
   * outlives its last item is a list nobody trusts.
   */
  labelsInUse(projectId: string): { name: string; count: number }[] {
    const counts = new Map<string, { name: string; count: number }>();
    for (const row of this.db.query('SELECT labels FROM items WHERE project_id = ?').all(projectId) as any[]) {
      for (const label of parseLabels(row.labels)) {
        const key = label.toLowerCase();
        const seen = counts.get(key);
        if (seen) seen.count += 1;
        else counts.set(key, { name: label, count: 1 });
      }
    }
    return [...counts.values()].sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
  }

  /**
   * Rename or merge a label across every item that carries it, or remove it
   * when `to` is empty. Same reasoning as renameSection: a vocabulary that
   * cannot be repaired only gets worse, and labels rot faster than sections
   * because nothing governs them on the way in.
   */
  renameLabel(projectId: string, from: string, to: string, actor = ''): number {
    const target = normaliseLabels([to])[0] ?? '';
    const key = String(from).trim().toLowerCase();
    if (!key) return 0;
    let changed = 0;
    const rows: any[] = this.db.query('SELECT id, labels FROM items WHERE project_id = ?').all(projectId);
    for (const row of rows) {
      const labels = parseLabels(row.labels);
      if (!labels.some((label) => label.toLowerCase() === key)) continue;
      // Map then re-normalise: renaming onto an existing label merges rather
      // than producing the same label twice on one item.
      const next = normaliseLabels(labels.map((label) => (label.toLowerCase() === key ? target : label)).filter(Boolean));
      this.db
        .query('UPDATE items SET labels = ?, updated_at = ?, updated_by = ?, version = version + 1 WHERE id = ?')
        .run(JSON.stringify(next), now(), actor, row.id);
      changed += 1;
    }
    return changed;
  }

  /**
   * Rename or merge a section across every item that uses it. Without this,
   * drift is permanent: somebody notices "Deploys" and "Ship it" are the same
   * area and has no way to say so except editing items one at a time.
   */
  renameSection(projectId: string, from: string, to: string, actor = ''): number {
    const result = this.db
      .query('UPDATE items SET section = ?, updated_at = ?, updated_by = ?, version = version + 1 WHERE project_id = ? AND section = ?')
      .run(to, now(), actor, projectId, from);
    return result.changes;
  }

  /**
   * Rename an author across one project: every message they signed and every
   * item they last touched. Exact match, case-insensitive.
   *
   * Exists because the contract's naming rule once offered two answers and the
   * reference board duly ended up with one agent under two names. Without a
   * repair the "who spoke last" column stays wrong forever.
   *
   * `updated_at` is deliberately NOT touched: it is what the stale-claim rule
   * reads, and a rename must not make an abandoned claim look fresh. The version
   * bumps so an editor holding an older copy is refused rather than writing the
   * old name back over the new one.
   */
  renameAuthor(projectId: string, from: string, to: string): { messages: number; items: number } {
    const key = String(from).trim().toLowerCase();
    const target = String(to).trim();
    if (!key || !target) return { messages: 0, items: 0 };
    const messages = this.db
      .query('UPDATE messages SET author = ? WHERE lower(author) = ? AND item_id IN (SELECT id FROM items WHERE project_id = ?)')
      .run(target, key, projectId);
    const items = this.db
      .query('UPDATE items SET updated_by = ?, version = version + 1 WHERE lower(updated_by) = ? AND project_id = ?')
      .run(target, key, projectId);
    return { messages: messages.changes, items: items.changes };
  }

  counts(projectId: string): Record<Status, number> {
    const out = Object.fromEntries(STATUSES.map((s) => [s, 0])) as Record<Status, number>;
    const rows: any[] = this.db.query('SELECT status, COUNT(*) AS n FROM items WHERE project_id = ? GROUP BY status').all(projectId);
    for (const row of rows) if (row.status in out) out[row.status as Status] = row.n;
    return out;
  }

  /**
   * The QA items by kind, and how many are waiting only on an agent. Beside
   * counts() rather than inside it: counts is keyed by status and every reader
   * sums it that way; this is what lets "waiting on you" leave out QA the
   * agent is running. Derived with qaOf, the same function the rows use.
   */
  qaCounts(projectId: string): { human: number; agent: number; mixed: number; waitingOnAgent: number } {
    const out = { human: 0, agent: 0, mixed: 0, waitingOnAgent: 0 };
    const rows: any[] = this.db.query("SELECT checks FROM items WHERE project_id = ? AND kind IN ('issue','questions') AND status = 'needs-qa'").all(projectId);
    for (const row of rows) {
      let checks: any[] = [];
      try { const parsed = JSON.parse(row.checks ?? '[]'); if (Array.isArray(parsed)) checks = parsed; } catch {}
      const { qa, qaWaitingOn } = qaOf(checks);
      if (qa) out[qa] += 1;
      if (qaWaitingOn === 'agent') out.waitingOnAgent += 1;
    }
    return out;
  }
}
