// The rules the contract states about an item's shape, in one place, so the
// warnings a write gets and the audit of what is already stored cannot drift
// apart. Pure functions over an item; nothing here reads or writes the store.
import { normaliseRecommended, isWorkKind, QA_STATUSES, PROMOTION_STATUSES, BLOCKED_BY_LIMIT, type LinkedItem, type Item, type Kind, type Status, type Question } from './db.ts';

// A blocked item with nothing named reads exactly like the failure blocked
// exists to fix: work that looks abandoned. Warned, not refused — refusing the
// status over a missing reason would lose the more important fact, that the
// item is blocked at all, and the caller may be about to say what in the next
// message. Checked against the item as it actually landed, not the patch alone,
// so an item that already carries a blockedBy from an earlier block does not
// warn on a status-only PATCH that leaves it unset.
export function blockedWithoutReason(item: { status: Status; blockedBy: string }): string | undefined {
  if (item.status !== 'blocked' || item.blockedBy.trim()) return undefined;
  return 'status is "blocked" with no blockedBy — say what it is waiting on (an item ref, a PR, or "deploy of X") with {"blockedBy":"..."}.';
}

// needs-qa means there is something left to run. An item whose every step
// already carries a result has nothing left, so at needs-qa it reads as
// unchecked work. It happened when a builder posted "QA passed, held for the
// release" with status needs-qa on three signed-off items: the person asked why
// finished QA showed as waiting. Warned, not refused: the status still lands,
// and the warning names where the item belongs.
export function qaWithoutOpenSteps(item: { kind: Kind; status: Status; checks: { result?: string | null }[] }): string | undefined {
  if (!isWorkKind(item.kind) || !QA_STATUSES.includes(item.status) || !item.checks.length) return undefined;
  if (item.checks.some((c) => !c.result)) return undefined;
  return `status is "${item.status}" but every step already has a result, so nothing is left to run. Accepted and not promoted yet: "awaiting-test" or "awaiting-production". Landed: "complete". A new round: send new steps with "replaceChecks": true.`;
}

// Accepted work waiting for a promotion has its own two statuses (contract
// v29). Judged only when the item's own QA is finished and what it waits on
// names a release, because `blocked` is still right for a finished check that
// waits on a person, a device or another item.
const PROMOTION_WORDS = /\b(releases?|promot(e|ed|ion)|production|deploy(ed|ment)?)\b/i;
export function blockedOnPromotion(item: { kind: Kind; status: Status; blockedBy: string; checks: { result?: string | null }[] }): string | undefined {
  if (!isWorkKind(item.kind) || item.status !== 'blocked' || !item.checks.length || item.checks.some((c) => !c.result || c.result === 'fail')) return undefined;
  if (!PROMOTION_WORDS.test(item.blockedBy)) return undefined;
  return 'QA is finished and this waits only on a promotion — use "awaiting-test" or "awaiting-production". Keep "blocked" if it waits on something else.';
}

// The cap is applied by the store; this is what tells the writer.
export function blockedByCut(sent: unknown): string | undefined {
  if (typeof sent !== 'string' || sent.trim().length <= BLOCKED_BY_LIMIT) return undefined;
  return `blockedBy was cut at ${BLOCKED_BY_LIMIT} characters (${sent.trim().length} sent) — name the items by ref and put the explanation in a message`;
}

// `blocked` is for work in hand with something outside in the way; work whose
// turn has not come is `planned` (contract v29). What the item waits on gives
// it away: something nobody is doing now cannot be what holds up live work.
// And when everything it names is finished, nothing is in the way at all.
// Only the refs are judged: "WB-DEMO-4 live for 30 days" may still be waiting,
// so the finished case asks for a look and does not say the status is wrong.
const NOT_NOW: Status[] = ['planned', 'deferred'];
export function waitingOnNothingLive(item: { kind: Kind; status: Status }, waitsOn: LinkedItem[]): Finding | undefined {
  if (!isWorkKind(item.kind) || !['blocked', 'planned', ...PROMOTION_STATUSES].includes(item.status) || !waitsOn.length) return undefined;
  const names = waitsOn.map((l) => l.ref).join(', ');
  if (waitsOn.every((l) => FINISHED.includes(l.status))) {
    return { rule: 'waits-on-finished-work', message: `everything it names is finished (${names}) — move it on, or say in blockedBy what it still waits for` };
  }
  if (item.status === 'blocked' && waitsOn.every((l) => NOT_NOW.includes(l.status))) {
    return { rule: 'blocked-on-future-work', message: `it waits only on work nobody is doing now (${names}) — that makes this "planned" too, with blockedBy naming what it comes after` };
  }
  return undefined;
}

// The two promotion statuses claim QA is accepted, so an open step contradicts
// them.
export function promotionWithOpenSteps(item: { kind: Kind; status: Status; checks: { result?: string | null }[] }): string | undefined {
  if (!isWorkKind(item.kind) || !PROMOTION_STATUSES.includes(item.status)) return undefined;
  const open = item.checks.filter((c) => !c.result).length;
  if (!open) return undefined;
  return `status is "${item.status}", which says QA is accepted, but ${open} of ${item.checks.length} steps have no result — "needs-qa" until they do`;
}

// Accepted work has to say how it ships, or nobody can tell which release to
// look at and nothing moves it on when that release is live.
export function promotionWithoutCarrier(item: { kind: Kind; status: Status; blockedBy: string }): string | undefined {
  if (!isWorkKind(item.kind) || !PROMOTION_STATUSES.includes(item.status) || String(item.blockedBy || '').trim()) return undefined;
  return `status is "${item.status}" but nothing says what carries it — name the release item in blockedBy (\`wb await <ref> <release ref>\`)`;
}

// A failed step is not acceptance by itself. Warned on the write only, and never
// audited: a person may accept a fail, and the thread is where that is said.
export function promotionWithFails(item: { kind: Kind; status: Status; checks: { result?: string | null }[] }): string | undefined {
  if (!isWorkKind(item.kind) || !PROMOTION_STATUSES.includes(item.status)) return undefined;
  const fails = item.checks.filter((c) => c.result === 'fail').length;
  return fails ? `status is "${item.status}", which says QA is accepted, but ${fails} of ${item.checks.length} steps failed — fix and re-run them, or say in the thread who accepted it` : undefined;
}

// `in-progress` is building; running the QA steps is `in-qa`. Warned when a
// write takes an item from waiting-for-QA to in-progress with steps still open,
// which is what an agent does when it claims the round out of habit.
export function qaClaimedAsBuild(before: Status, item: { kind: Kind; status: Status; checks: { result?: string | null }[] }): string | undefined {
  if (!isWorkKind(item.kind) || before !== 'needs-qa' || item.status !== 'in-progress') return undefined;
  if (!item.checks.some((c) => !c.result)) return undefined;
  return 'status is "in-progress", which means building, and QA steps are still open — if you are running them, use "in-qa".';
}

// A title is a headline, not the body (AGENTS.md rule 7). Warned, not refused
// — refusing would lose the item entirely over a formatting mistake, and the
// caller may fix it or may not care. The failure this answers (2026-09-25): a
// real board had 25 of ~350 items with titles over 100 characters, five of
// those with no context and no body at all — the whole message pasted into
// the one field POST requires.
export function titleWarning(item: { title: string; context: string; body: string }): string | undefined {
  const len = item.title.length;
  if (len > 120) {
    return `title is ${len} characters — keep it to a short headline and move the rest into context`;
  }
  if (len > 100 && !item.context.trim() && !item.body.length) {
    return `title reads like a body and the item has no context — move the explanation into context`;
  }
  return undefined;
}

// A decision says which option the agent would pick (AGENTS.md rule 6). The
// person is paying for the recommendation; "here are four options" hands the
// thinking back to them. It used to live as "Recommended." in the context or
// "(Recommended)" in an option's text, which nothing could display, check or
// keep out of `choice` once clicked. Now it is the `recommended` field.
//
// A recommendation that names no option is refused: only a writer that knows
// the field sends it, so refusing breaks nobody. A MISSING one is warned in
// contract v16 and refused by a later version on a write that sets options — the same
// warn-then-refuse the ifVersion rule took, so a writer still on v15 is told
// before it is turned away. A status change alone (the board's status select
// reopening an older decision) is only ever warned: it cannot add a
// recommendation, and refusing it would strand the item. The store's own
// status moves and import never pass through here.
export function recommendationRefusal(options: string[], recommended: string[] | undefined): string | undefined {
  const bad = (recommended || []).find((o) => !o.trim() || !options.includes(o));
  if (bad === undefined) return undefined;
  if (!bad.trim()) return 'recommended entries must be non-empty option text';
  return `recommended "${bad}" is not one of the options — use the exact option text`;
}

export type DecisionShape = { kind: Kind; status: Status; options: string[]; recommended?: string[] };
export function lacksRecommendation(next: DecisionShape): boolean {
  if (next.kind !== 'issue' || next.status !== 'needs-decision' || !next.options.length) return false;
  return normaliseRecommended(next.recommended, next.options).length === 0;
}
export const MISSING_RECOMMENDATION =
  'a decision with options has no recommended — add "recommended":["<one of the options>"]; a later contract version refuses this';

// The old convention, accepted for one contract version: exactly one option
// ending "(Recommended)" and no `recommended` sent becomes that option, with
// the suffix taken off the text. Two or more such options, or a stripped text
// that collides with another option, is left alone and warned about.
//
// An answer already given follows the rename: an item answered "B
// (Recommended)" whose option becomes "B" would otherwise show no button
// pressed. `currentChoice` is the stored answer on a PATCH; a choice sent in
// the same write is the caller's and is renamed only if it names the old text.
const RECOMMENDED_SUFFIX = /\s*\(recommended\)\s*$/i;
export function convertRecommendedSuffix(
  input: { options?: string[]; recommended?: string[]; choice?: string },
  currentChoice?: string
): string | undefined {
  if (!input.options || input.recommended !== undefined) return undefined;
  const marked = input.options.filter((o) => RECOMMENDED_SUFFIX.test(o));
  if (marked.length !== 1) return undefined;
  const plain = marked[0].replace(RECOMMENDED_SUFFIX, '');
  if (!plain.trim() || input.options.includes(plain)) return undefined;
  input.options = input.options.map((o) => (o === marked[0] ? plain : o));
  input.recommended = [plain];
  if ((input.choice ?? currentChoice) === marked[0]) input.choice = plain;
  return `option "${marked[0]}" was stored as "${plain}" with "recommended":["${plain}"] — send the field instead of the suffix`;
}

// Warned, not refused: default status for an issue is needs-decision, so
// refusing an option-less one would refuse every plain create. Only on a write
// that named needs-decision explicitly, or emptied a decision's options.
export function noOptionsWarning(item: { kind: Kind; status: Status; options: string[] }): string | undefined {
  if (item.kind !== 'issue' || item.status !== 'needs-decision' || item.options.length) return undefined;
  return 'a decision with no options gives nothing to click — add "options" and mark at least one in "recommended"';
}

// Whatever the suffix conversion did not take, caught so it does not linger.
export function recommendedInTextWarning(options: string[] | undefined): string | undefined {
  const marked = (options || []).find((o) => /recommend/i.test(o));
  if (!marked) return undefined;
  return `option "${marked}" says recommended in its text — take it out and list the option in "recommended" instead`;
}

// A QA step says who runs it (AGENTS.md rule 8). Warned, not refused: a step
// without one still reads as the person's, which is what needs-qa meant before
// owners existed, so nothing is lost — but the board cannot tell the person
// which QA is theirs until every step says.
export function unownedStepsWarning(item: { kind: Kind; status: Status; checks: { owner: string }[] }): string | undefined {
  if (!isWorkKind(item.kind) || !QA_STATUSES.includes(item.status)) return undefined;
  const unowned = item.checks.filter((c) => !c.owner).length;
  if (!unowned) return undefined;
  return `${unowned} of ${item.checks.length} steps have no owner and count as human QA — set "owner":"human" or "agent" on each`;
}



// Question sets (AGENTS.md, "Question sets", contract v23). Each question is
// held to the same bar a decision is: a recommendation when it offers options,
// the same text on the same fields. Judged per question and named by id, so the
// writer knows which one to fix.
export const QUESTION_SET_HINT_LIMIT = 12;

export function questionWithoutRecommendation(q: Pick<Question, 'id' | 'options' | 'recommended'>): string | undefined {
  if (!q.options.length || normaliseRecommended(q.recommended, q.options).length) return undefined;
  return `question ${q.id}: ${MISSING_RECOMMENDATION}`;
}

export function emptyQuestionSetWarning(item: { kind: Kind; status: Status; questions: unknown[] }): string | undefined {
  if (item.kind !== 'questions' || item.status !== 'needs-decision' || item.questions.length) return undefined;
  return 'a question set with no questions gives nothing to answer — add "questions":[{"label":"…","ask":"…","options":["…"],"recommended":["…"]}]';
}

// A hint, never an audit finding and never a refusal: the limit is about how a
// person answers in one sitting, and the contract's division rule says so.
export function longQuestionSetHint(item: { kind: Kind; questions: unknown[] }): string | undefined {
  if (item.kind !== 'questions' || item.questions.length <= QUESTION_SET_HINT_LIMIT) return undefined;
  return `a question set of ${item.questions.length} questions is long — keep to about ${QUESTION_SET_HINT_LIMIT} and split the rest by the division rule in AGENTS.md ("Question sets"): questions answered by someone else, or that block work on their own, are their own items`;
}

// Every format rule that applies to an item's text, applied to a question's
// ask and options with the field named, as `questions[q2].ask`.
export function questionFormatFindings(item: { questions: Question[]; body: string }): { rule: string; message: string }[] {
  const out: { rule: string; message: string }[] = [];
  for (const q of item.questions) {
    const ask = `questions[${q.id}].ask`;
    const wall = wallOfTextWarning(ask, q.ask);
    if (wall) out.push({ rule: 'context-wall-of-text', message: wall });
    const escaped = escapedNewlineWarning(ask, q.ask);
    if (escaped) out.push({ rule: 'context-escaped-newlines', message: escaped });
    const handLink = refLinkWarning(ask, q.ask);
    if (handLink) out.push({ rule: 'ref-written-as-link', message: handLink });
    for (const f of pointerOptionWarnings(q.options, q.ask, item.body)) {
      out.push({ rule: f.rule, message: `questions[${q.id}].options: ${f.message}` });
    }
  }
  return out;
}

// A numbered or s<n>/q<n> line that ends in a question mark. Four of them in
// one issue's context is a question set filed as an issue: the person has to
// answer each in a reply, one message, and nothing records which are done.
const QUESTION_LINE = /^\s*(?:[-*]\s*)?(?:\d+[.)]|[sq]\d+[.):]?)\s.*\?\s*$/i;
export function issueReadsLikeQuestionSet(item: { kind: Kind; status: Status; context: string }): string | undefined {
  if (item.kind !== 'issue' || item.status !== 'needs-decision') return undefined;
  const lines = item.context.split('\n').filter((l) => QUESTION_LINE.test(l)).length;
  if (lines < 4) return undefined;
  return `the context holds ${lines} numbered questions — file it as kind "questions" with "questions":[{"label":"…","ask":"…","options":[…],"recommended":[…]}] so each is answered where it is asked`;
}

// Refs are links on the page (AGENTS.md "References", contract v26): every
// WB-<KEY>-<n> in a context, a message, a body, an option or a question is
// rendered as a link to that item, on any project and under former keys. So a
// link an agent builds by hand — `[WB-DEMO-14](/p/demo/i/<uuid>)` — is a second
// copy of a fact the board holds, and the copy rots: it names a UUID or a
// slug, it survives a key change wrongly, and it clutters the text. Warned,
// never refused; the audit lists the same. Fenced code is exempt: a body that
// documents the bad pattern is not committing it.
const REF_AS_TEXT = /^\s*WB-[A-Z][A-Z0-9]{1,4}-[1-9][0-9]*(?:\/[a-z]+[0-9]+)?\s*$/i;
// An item page on this board: a path, or the same path under the board's own
// origin (localhost or 127.0.0.1, any port). Another site's /p/x/i/y is not
// an item here.
const ITEM_HREF = /^(?:https?:\/\/(?:localhost|127\.0\.0\.1)(?::\d+)?)?\/(?:p\/[^/\s)]+\/i\/[^\s)]+|i\/[^\s)]+)$/i;
export function refLinkWarning(field: string, text: string | undefined): string | undefined {
  if (!text) return undefined;
  let fence: string | null = null;
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    const open = line.match(/^(```|~~~)/);
    if (open) { fence = fence === open[1] ? null : fence || open[1]; continue; }
    if (fence) continue;
    // Inline code quotes a pattern; it does not commit it. An image whose alt
    // is a ref (`![WB-DEMO-14](/api/images/…)`) is a picture, not a link.
    const prose = line.replace(/`[^`]*`/g, '').replace(/!\[[^\]]*\]\([^)\s]+\)/g, '');
    for (const m of prose.matchAll(/\[([^\]]+)\]\(([^)\s]+)\)/g)) {
      const label = m[1];
      const href = m[2];
      if (ITEM_HREF.test(href)) {
        return `${field} links an item by hand (${m[0].slice(0, 80)}) — write the ref bare, as WB-DEMO-14; the page links every ref it renders, on any project and under a former key`;
      }
      if (REF_AS_TEXT.test(label)) {
        return `${field} uses a ref as link text (${m[0].slice(0, 80)}) — a ref reads as the item, so write it bare and link the other thing (a pull request, a page) by its own name`;
      }
    }
  }
  return undefined;
}

// Formatting (AGENTS.md rule 12, contract v20). Context, messages and bodies
// render as Markdown, so one long paragraph with a table squashed into it shows
// as a wall of pipes. Warned, never refused: the text is still the record.
// Judged per line, not on the whole text: one newline in front of a
// 2,000-character paragraph is still a wall. Table rows and fenced code are
// exempt; a wide table or a long log line is formatted already.
export const WALL_LIMIT = 400;
export function wallOfTextWarning(field: string, text: string | undefined): string | undefined {
  if (!text) return undefined;
  let fenced = false;
  let longest = 0;
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (line.startsWith('```')) { fenced = !fenced; continue; }
    if (fenced || line.startsWith('|')) continue;
    longest = Math.max(longest, line.length);
  }
  if (longest <= WALL_LIMIT) return undefined;
  const one = !/\n/.test(text);
  return `${field} ${one ? 'is one' : 'has a'} ${longest}-character paragraph — it renders as Markdown: break it into short paragraphs, a list or a table`;
}

// Two or more literal backslash-n pairs and no real break: the writer
// double-escaped, and the page would show the escapes instead of lines.
export function escapedNewlineWarning(field: string, text: string | undefined): string | undefined {
  if (!text || /\n/.test(text)) return undefined;
  if ((text.match(/\\n/g) || []).length < 2) return undefined;
  return `${field} contains literal "\\n" — send real line breaks; the escapes show on the page`;
}

function hasMarkdownTable(text: string | undefined): boolean {
  if (!text) return false;
  const lines = text.split('\n').map((l) => l.trim());
  for (let i = 0; i < lines.length - 1; i++) {
    if (lines[i].startsWith('|') && /^\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)*\|?$/.test(lines[i + 1]) && lines[i + 1].includes('|')) return true;
  }
  return false;
}

// An option is read on its own, so it cannot point at its neighbours. Returns
// every finding; callers that want one warning take the first of each kind.
export function pointerOptionWarnings(options: string[] | undefined, context: string | undefined, body: string | undefined): { rule: string; message: string }[] {
  const out: { rule: string; message: string }[] = [];
  const opts = options || [];
  // Positional only: "the table above;", "(see below)". A comparison —
  // "falls below 10", "raise the cap above 500" — is the answer itself.
  const POINTER = /\bsee\s+(above|below)\b|\b(above|below)\b(?=\s*(?:[).,;:\u2014\u2013-]|$))/i;
  const pointer = opts.find((o) => POINTER.test(o));
  if (pointer) {
    const m = pointer.match(POINTER)!;
    const word = (m[1] || m[2]).toLowerCase();
    out.push({ rule: 'option-points-elsewhere', message: `option "${pointer}" points "${word}" — an option is read on its own, apart from the context; name what it means (for example "the posting table") and keep that content in the context` });
  }
  // Only a table the option points at: "drop the users table" is about a
  // table, not a reference to one in this item.
  const tabled = opts.find((o) => /\btable\b/i.test(o) && POINTER.test(o));
  if (tabled && !hasMarkdownTable(context) && !hasMarkdownTable(body)) {
    out.push({ rule: 'option-names-missing-table', message: `option "${tabled}" names a table, but this item has no Markdown table in its context or body` });
  }
  return out;
}

export function pointerOptionWarning(options: string[] | undefined, context: string | undefined, body: string | undefined): string | undefined {
  const found = pointerOptionWarnings(options, context, body);
  return found.length ? found.map((f) => f.message).join(' | ') : undefined;
}

// ---------------------------------------------------------------------------
// Audit: the same rules, applied to what is already on the board.
//
// A contract change makes items filed under the old one out of spec — a
// decision from before `recommended`, QA steps from before owners. Writes are
// only warned, so nothing forces them into line; this lists them so the agent
// that owns the project can. Finished work (complete, cancelled, archived) is
// history and is not audited: it was right under the contract it was filed
// under, and rewriting it would falsify the record.
export type Finding = { rule: string; message: string };
const FINISHED: Status[] = ['complete', 'cancelled', 'archived'];

export function auditItem(item: Item, linked: (text: string) => LinkedItem[] = () => []): Finding[] {
  if (FINISHED.includes(item.status)) return [];
  const out: Finding[] = [];
  const add = (rule: string, message: string | undefined) => { if (message) out.push({ rule, message }); };
  if (lacksRecommendation(item)) add('decision-without-recommendation', MISSING_RECOMMENDATION);
  add('recommended-in-text', recommendedInTextWarning(item.options));
  if (isWorkKind(item.kind) && QA_STATUSES.includes(item.status) && !item.checks.length) {
    add('qa-without-steps', item.status + ' with no steps — attach checks:[{"label":"…","owner":"human"|"agent"}]');
  }
  add('qa-unowned-steps', unownedStepsWarning(item));
  add('qa-without-open-steps', qaWithoutOpenSteps(item));
  add('blocked-without-reason', blockedWithoutReason(item));
  add('blocked-on-promotion', blockedOnPromotion(item));
  const idle = waitingOnNothingLive(item, linked(item.blockedBy));
  if (idle) out.push(idle);
  add('promotion-with-open-steps', promotionWithOpenSteps(item));
  add('promotion-without-carrier', promotionWithoutCarrier(item));
  add('title-reads-like-a-body', titleWarning(item));
  add('context-wall-of-text', wallOfTextWarning('context', item.context));
  add('context-escaped-newlines', escapedNewlineWarning('context', item.context));
  add('ref-written-as-link', refLinkWarning('context', item.context));
  if (item.bodyFormat === 'markdown') add('ref-written-as-link', refLinkWarning('body', item.body));
  for (const f of pointerOptionWarnings(item.options, item.context, item.body)) add(f.rule, f.message);
  if (item.kind === 'questions') {
    if (!item.questions.length) add('question-set-without-questions', 'a question set with no questions gives nothing to answer — add "questions":[{"label":"…","ask":"…","options":["…"],"recommended":["…"]}]');
    for (const q of item.questions) add('question-without-recommendation', questionWithoutRecommendation(q));
    for (const f of questionFormatFindings(item)) add(f.rule, f.message);
  }
  add('issue-reads-like-a-question-set', issueReadsLikeQuestionSet(item));
  return out;
}

export function auditItems(items: Item[], linked?: (text: string) => LinkedItem[]) {
  return items
    .map((item) => ({ id: item.id, ref: item.ref, title: item.title, status: item.status, updatedBy: item.updatedBy, findings: auditItem(item, linked) }))
    .filter((row) => row.findings.length);
}
