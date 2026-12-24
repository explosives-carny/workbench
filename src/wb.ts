// `wb` — the board from a shell, for agents and people.
//
// Every command here is one the contract asks an agent to make by hand-writing
// an HTTP request with JSON inside it, and that is where the mistakes happen:
// the wrong `who`, a missing `actor`, a forgotten `ifVersion`, a finishing reply
// with no status. A session on the reference machine got tired of it and wrote
// its own helper script. This is that script, once, with the rules baked in:
// every edit reads the version first and retries once on 409; every write is
// signed; `board` returns the actionable set and nothing else.
//
// No dependencies, same as the rest of the tool. Output is plain text for a
// person and `--json` for a program.
import { homedir } from 'os';
import { basename } from 'path';
import { listenerOn, localPort } from './reach.ts';

const BASE = process.env.WORKBENCH_URL || `http://localhost:${process.env.WORKBENCH_PORT || 4317}`;

type Flags = Record<string, string | boolean>;

function parseArgs(argv: string[]): { positional: string[]; flags: Flags } {
  const positional: string[] = [];
  const flags: Flags = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const [k, v] = a.slice(2).split('=', 2);
      if (v !== undefined) flags[k] = v;
      else if (i + 1 < argv.length && !argv[i + 1].startsWith('--')) flags[k] = argv[++i];
      else flags[k] = true;
    } else positional.push(a);
  }
  return { positional, flags };
}

// A refused connection is retried before it is reported. A deploy restarts the
// service and leaves the port silent for about two seconds; a QA agent that hit
// one of those gaps reported the board down and dropped a round of results. Three
// waits totalling ~7 s cover a restart; a board that is really down is still
// reported, with how to start it.
//
// Before each retry, look at the port (see reach.ts). If the board is listening
// and this shell still cannot connect, the shell is what is blocked — waiting
// will not change that and restarting would only knock everybody else off — so
// stop and say so, with exit 3 to tell it apart from a board that is down (2).
const RETRY_MS = [1000, 2000, 4000];

function blockedNotDown(who: string, port: number): never {
  console.error(`wb: the board is running (${who} is listening on port ${port}), but this shell cannot connect to it.`);
  console.error(`    The connection is blocked on this side, usually by an agent sandbox with networking off.`);
  console.error(`    Re-run this command with network access (in a sandboxed agent, ask to run it outside the sandbox).`);
  console.error(`    Do not restart the service: it is not down, and a restart disconnects every other session.`);
  process.exit(3);
}

async function call(method: string, path: string, body?: unknown): Promise<{ status: number; json: any }> {
  let res: Response | null = null;
  let lastError: any = null;
  for (let attempt = 0; attempt <= RETRY_MS.length; attempt++) {
    try {
      res = await fetch(BASE + path, {
        method,
        headers: { 'content-type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      break;
    } catch (error: any) {
      lastError = error;
      const port = localPort(BASE);
      if (port !== null) {
        const listener = listenerOn(port);
        if (listener.state === 'listening') blockedNotDown(listener.who, port);
      }
      if (attempt < RETRY_MS.length) {
        console.error(`wb: board not answering at ${BASE}; retrying in ${RETRY_MS[attempt] / 1000}s (a deploy restart takes ~2s)`);
        await Bun.sleep(RETRY_MS[attempt]);
      }
    }
  }
  if (!res) {
    // Still nothing after ~7 s and nothing listening: the board is really down, not restarting.
    console.error(`wb: cannot reach the board at ${BASE} (${lastError?.cause?.code || lastError?.message || lastError}) after ${RETRY_MS.length + 1} attempts.`);
    console.error(`    If the service is installed: launchctl kickstart -k gui/$(id -u)/dev.workbench.server`);
    console.error(`    Otherwise: cd <workbench repo> && bun run start   (or bun run install-service, once, to keep it running)`);
    process.exit(2);
  }
  const text = await res.text();
  let json: any = null;
  try { json = JSON.parse(text); } catch { json = { ok: false, error: text }; }
  return { status: res.status, json };
}

/**
 * Who this command signs as. In order: --actor, WB_ACTOR, the human's
 * settings.agentNames entry for WB_TOOL (or for the tool this shell is running
 * under), then the tool name itself. One rule, so one agent never ends up
 * signing under two names.
 */
async function actor(flags: Flags): Promise<string> {
  if (typeof flags.actor === 'string' && flags.actor.trim()) return flags.actor.trim();
  if (process.env.WB_ACTOR) return process.env.WB_ACTOR;
  const tool = process.env.WB_TOOL || (process.env.CLAUDECODE ? 'claude-code' : process.env.CODEX_SANDBOX ? 'codex' : 'agent');
  const { json } = await call('GET', '/api/settings');
  const names = json?.settings?.agentNames;
  if (names && typeof names === 'object' && typeof names[tool] === 'string') return names[tool];
  return tool;
}

/**
 * Which session this is. WB_SESSION if the session set one; else the first
 * eight characters of the harness's own session id when it exposes one (Claude
 * Code sets CLAUDE_CODE_SESSION_ID); else nothing — the board stores '' and the
 * clock rule still applies. Sent on every write so a sibling session running
 * under the same name can be told apart, and so a crashed session's claims can
 * be recognised as its own.
 */
function session(): string | undefined {
  if (process.env.WB_SESSION) return process.env.WB_SESSION.slice(0, 40);
  if (process.env.CLAUDE_CODE_SESSION_ID) return process.env.CLAUDE_CODE_SESSION_ID.slice(0, 8);
  return undefined;
}

function fail(message: string, code = 1): never {
  console.error(`wb: ${message}`);
  process.exit(code);
}

function out(flags: Flags, human: string, data: unknown): void {
  if (flags.json) console.log(JSON.stringify(data));
  else console.log(human);
}

async function readBodyArg(arg: string | undefined): Promise<any> {
  if (!arg) fail('expected JSON, a path to a JSON file, or - for stdin');
  if (arg === '-') return JSON.parse(await Bun.stdin.text());
  if (arg.trim().startsWith('{') || arg.trim().startsWith('[')) return JSON.parse(arg);
  return JSON.parse(await Bun.file(arg).text());
}

// The read-then-write every status change needs, done here so no caller
// forgets it. One retry on 409, onto the live item's version; a second refusal
// is reported, not overwritten.
// `patch` may be worked out from the item, and is worked out again on the retry,
// so a choice made from one version is never written over another.
async function patchItem(id: string, patch: Record<string, unknown> | ((item: any) => Record<string, unknown>), who: string): Promise<any> {
  const fields = (item: any) => (typeof patch === 'function' ? patch(item) : patch);
  const path = `/api/items/${encodeURIComponent(id)}`;
  const current = await call('GET', path);
  if (!current.json.ok) fail(current.json.error);
  let attempt = await call('PATCH', path, { ...fields(current.json.item), actor: who, session: session(), ifVersion: current.json.item.version });
  if (attempt.status === 409) {
    attempt = await call('PATCH', path, { ...fields(attempt.json.item), actor: who, session: session(), ifVersion: attempt.json.item.version });
    if (attempt.status === 409) fail(`item ${id} changed twice while writing; read it and decide: ${JSON.stringify(attempt.json.item.status)} by ${attempt.json.item.updatedBy}`);
  }
  if (!attempt.json.ok) fail(attempt.json.error);
  if (attempt.json.warning) console.error(`wb: warning: ${attempt.json.warning}`);
  if (attempt.json.ignored) console.error(`wb: ignored fields: ${attempt.json.ignored.join(', ')}`);
  return attempt.json.item;
}

// People quote refs; the short UUID only identifies items without a project key.
function label(i: any): string {
  return i.ref || String(i.id).slice(0, 8);
}

// Priority is stored as p1/p2/p3 and read as words, as on the page.
const PRIORITY_WORDS: Record<string, string> = { p1: 'High', p2: 'Medium', p3: 'Low' };
const priorityWord = (p: unknown) => (typeof p === 'string' && PRIORITY_WORDS[p]) || p;

// A question set, one line per question: id, label, options, what the agent
// recommends, and either the answer (who, when) or "open". Shared by show and
// questions so the two cannot disagree about how a question reads.
function questionLine(q: any): string {
  const opts = q.options?.length ? `[${q.options.join(' | ')}]` : '[free text]';
  const rec = q.recommended?.length ? `rec: ${q.recommended.join(' | ')}` : 'rec: -';
  const note = q.answer ? (q.choice ? ` — ${q.answer}` : q.answer) : '';
  const state = q.choice || q.answer
    ? `✓ ${q.choice}${note} · ${q.by || '-'} · ${q.at || '-'}${q.relayed ? ' · relayed' : ''}`
    : 'open';
  return `  ${q.id}  ${q.label}  ${opts}  ${rec}  ${state}`;
}

function row(i: any): string {
  const set = i.kind === 'questions' ? `  ${i.answered ?? 0}/${i.questionCount ?? 0} answered` : null;
  const last = i.messages?.length ? i.messages[i.messages.length - 1] : null;
  const tag = (who: string, s?: string) => (s ? `${who}·${s}` : who);
  const lastLine = last ? `${last.who === 'you' ? 'YOU' : tag(last.author, last.session)}: ${String(last.text).replace(/\s+/g, ' ').slice(0, 160)}` : '(no messages)';
  return [
    `${label(i)}  ${i.status.padEnd(14)} v${i.version}  by ${tag(i.updatedBy || '-', i.updatedSession)}  ${i.updatedAt}  id ${i.id}`,
    `  ${i.title}`,
    i.dueAt || i.priority ? `  ${[i.priority ? priorityWord(i.priority) : null, i.dueAt ? `due ${i.dueAt}` : null].filter(Boolean).join('  ')}` : null,
    i.choice ? `  choice: ${i.choice}` : null,
    set,
    `  last: ${lastLine}`,
  ].filter(Boolean).join('\n');
}

const HELP = `wb — the workbench board from a shell (${BASE})

  wb projects                              every project with counts
  wb key <slug> <KEY>                      set a project's display key
  wb resolve <repo-or-path>                the project for a repository (or exit 1)
  wb board <slug> [--all] [--status a,b]   the actionable set: received + in-progress + in-qa (--all: everything)
  wb audit [slug]                          live items out of spec with the current contract (no slug: every project)
  wb show <id|ref>                         one item, full thread and body
  wb brief <id|ref>                        the item as a self-contained Markdown brief, for a second opinion
  wb ask <slug> <json|file|->              create items; an array files a whole set; give each a clientId to make retries safe
  wb reply <id|ref> <text> [--status s]    post a reply; a finishing reply MUST carry --status
  wb claim <id|ref> [<text>]               claim it: in-progress, or in-qa when it is at needs-qa with open steps
  wb status <id|ref> <status>              change the status (reads the version, retries once on 409)
  wb block <id|ref> <what it waits on>     set status blocked and blockedBy (reads the version, retries once on 409)
  wb plan <id|ref> [<what it comes after>] set status planned: agreed future work, not being done now
  wb await <id|ref> <release ref> [--test] accepted: set awaiting-production (or awaiting-test) and name the release item that
                                           carries it; a version label on that item (2.4.0) is copied
  wb promoted <release ref>                it is live: move every item it carried to complete
  wb due <id|ref> <YYYY-MM-DD|none>        to-dos only: set or clear the due date (status is untouched)
  wb priority <id|ref> <high|medium|low|none>  to-dos only: set or clear the priority (p1|p2|p3 also work)
  wb todo <slug> <title> [--due YYYY-MM-DD] [--priority high|medium|low]   add a to-do to a to-do project
  wb todos [slug] [--all]                  open to-dos on every to-do project (or one), due first; --all adds deferred
  wb check <id|ref> <step> <pass|fail|skip> [--note "..."]   record one checklist result
  wb questions <id|ref>                    a question set's questions and their state, open ones first
  wb answer <id|ref> <qid> [--choice "..."] [--note "..."] --relay   record an answer the person gave you (the person answers on the page)
  wb attach <id|ref> <file>... [--text "..."] [--status s]   upload images and post them as one reply
  wb image <file>... [--alt "..."]         upload images and print their Markdown, for a context or a body
  wb export [dir]                          write one JSON per project to the content directory
  wb archive <slug>                        archive a project (its colour frees for reuse)
  wb restore <slug>                        restore an archived project (reclaims its colour if still free)
  wb project <slug> [flags]                print the project, or set any subset of:
                                              --mode board|todo   (todo: a to-do list; only while it holds no work)
                                              --group section|status|move   --sort activity|ref
                                              (to-do projects also: --group due|priority  --sort due|priority)
                                              --color '#rrggbb'             --name <name>
                                              --description <text>         --key <KEY>
                                              --section-mode adhoc|declared --sections a,b,c
                                              --repos owner/name,~/code/*
  wb settings [flags]                      print settings, or set any subset of:
                                              --default-project <slug>     --backup-plan <text>
                                              --auto-capture[=false]       --check-in-on-start[=false]
                                              --post-findings[=false]      --summarise-on-exit[=true]
                                              --agent-name <tool>=<name>
                                            (no --auto-mode: auto is a session's working order, never a setting)

  Refs such as WB-DEMO-14 work anywhere an id does.

  --actor <name>   sign as (else WB_ACTOR, else settings.agentNames[WB_TOOL], else the tool name)
  WB_SESSION       this session's id, sent on every write (else the first 8 chars of CLAUDE_CODE_SESSION_ID)
  --json           machine-readable output
`;

async function main() {
  const { positional, flags } = parseArgs(process.argv.slice(2));
  const [cmd, ...args] = positional;
  if (!cmd || cmd === 'help' || flags.help) { console.log(HELP); return; }

  if (cmd === 'projects') {
    const { json } = await call('GET', '/api/projects');
    if (!json.ok) fail(json.error);
    const lines = json.projects.map((p: any) => p.mode === 'todo'
      ? `${p.slug.padEnd(24)} ${(p.key || '-').padEnd(6)} to-do list  open ${p.counts.todo}  deferred ${p.counts.deferred}`
      : `${p.slug.padEnd(24)} ${(p.key || '-').padEnd(6)} decision ${p.counts['needs-decision']}  qa ${p.counts['needs-qa']}  running ${p.counts['in-qa']}  received ${p.counts.received}  working ${p.counts['in-progress']}  awaiting test ${p.counts['awaiting-test']}  awaiting promotion ${p.counts['awaiting-production']}  ${p.repos?.length ? `repos: ${p.repos.join(', ')}` : ''}`);
    out(flags, lines.join('\n') || '(no projects)', json.projects);
    return;
  }

  if (cmd === 'key') {
    const slug = args[0] || fail('usage: wb key <slug> <KEY>');
    const key = args[1] || fail('key is required');
    const who = await actor(flags);
    const { status, json } = await call('PATCH', `/api/projects/${slug}`, { key, actor: who });
    if (!json.ok) fail(`${status}: ${json.error}`);
    if (json.warning) console.error(`wb: warning: ${json.warning}`);
    out(flags, `${slug}  key ${json.project.key}`, json.project);
    return;
  }

  if (cmd === 'resolve') {
    const ref = args[0] || process.cwd();
    const { json } = await call('GET', `/api/projects?repo=${encodeURIComponent(ref)}`);
    if (!json.ok) fail(json.error);
    if (!json.projects.length) { console.error(`wb: no project claims ${ref}; set project.repos or name the slug`); process.exit(1); }
    out(flags, json.projects[0].slug, json.projects[0]);
    return;
  }

  if (cmd === 'board') {
    const slug = args[0] || fail('usage: wb board <slug>');
    const status = typeof flags.status === 'string' ? flags.status : flags.all ? '' : 'received,in-progress,in-qa';
    const q = status ? `?status=${encodeURIComponent(status)}&messages=last` : '?messages=last';
    const { json } = await call('GET', `/api/projects/${slug}${q}`);
    if (!json.ok) fail(json.error);
    const human = json.items.length
      ? json.items.map(row).join('\n\n')
      : `nothing at ${status || 'any status'} on ${slug}`;
    out(flags, `${slug}  counts ${JSON.stringify(json.counts)}\n\n${human}`, json);
    return;
  }

  if (cmd === 'audit') {
    const slug = args[0];
    const { json } = await call('GET', slug ? `/api/projects/${slug}/audit` : '/api/audit');
    if (!json.ok) fail(json.error);
    const block = (items: any[]) => items.map((i: any) =>
      `${i.ref || String(i.id).slice(0, 8)}  ${i.status}  ${i.title}\n` + i.findings.map((f: any) => `  - ${f.rule}: ${f.message}`).join('\n')).join('\n');
    const human = slug
      ? (json.items.length ? block(json.items) : `${slug}: in spec with contract v${json.contractVersion}`)
      : json.projects.map((p: any) => p.items.length ? `## ${p.slug} (${p.items.length})\n${block(p.items)}` : `## ${p.slug}: in spec`).join('\n\n');
    out(flags, `contract v${json.contractVersion} · ${json.total} out of spec\n\n${human}`, json);
    return;
  }

  if (cmd === 'show') {
    const id = args[0] || fail('usage: wb show <id>');
    const { json } = await call('GET', `/api/items/${encodeURIComponent(id)}`);
    if (!json.ok) fail(json.error);
    const i = json.item;
    const thread = (i.messages || []).map((m: any) => `  [${m.createdAt}] ${m.who === 'you' ? 'YOU' : m.author}${m.session ? '·' + m.session : ''}: ${m.text}`).join('\n');
    const checks = (i.checks || []).map((c: any) => `  [${(c.result || ' ').padEnd(4)}] ${c.id} ${c.owner === 'agent' ? 'agent' : 'human'}: ${c.label}${c.note ? ` — ${c.note}` : ''}${c.by ? ` (${c.by})` : ''}`).join('\n');
    out(flags, [
      `${label(i)}  ${i.kind} ${i.status} v${i.version} by ${i.updatedBy || '-'} ${i.updatedAt}`,
      `id:      ${i.id}`,
      `title:   ${i.title}`,
      i.labels?.length ? `labels:  ${i.labels.join(', ')}` : null,
      i.dueAt ? `due:     ${i.dueAt}` : null,
      i.priority ? `priority: ${priorityWord(i.priority)}` : null,
      i.options?.length ? `options: ${i.options.join(' | ')}` : null,
      i.recommended?.length ? `recommended: ${i.recommended.join(' | ')}` : null,
      i.blockedBy && i.status === 'blocked' ? `blocked by: ${i.blockedBy}` : i.blockedBy && i.status === 'planned' ? `after:   ${i.blockedBy}` : i.blockedBy && String(i.status).startsWith('awaiting-') ? `ships with: ${i.blockedBy}` : null,
      ...['waitsOn', 'waitedOnBy'].map((k) => json.links?.[k]?.length ? `${k === 'waitsOn' ? 'names' : 'waited on by'}: ${json.links[k].map((l: any) => `${l.ref} (${l.status})`).join(', ')}` : null),
      i.choice ? `choice:  ${i.choice}` : null,
      `context: ${i.context}`,
      i.qa ? `qa:      ${i.qa}${i.qaWaitingOn ? ` (open steps: ${i.qaWaitingOn})` : ''}` : null,
      checks ? `checks:\n${checks}` : null,
      i.kind === 'questions' ? `questions (${i.answered ?? 0}/${i.questionCount ?? 0} answered):\n${(i.questions || []).map(questionLine).join('\n') || '  (none)'}` : null,
      i.body ? `body (${i.bodyFormat}, ${i.body.length} chars):\n${i.body}` : null,
      `thread:\n${thread || '  (none)'}`,
    ].filter(Boolean).join('\n'), i);
    return;
  }

  // The second-opinion brief (v21): the same text the item page copies,
  // printed as is so it can be piped to a file or another tool.
  if (cmd === 'brief') {
    const id = args[0] || fail('usage: wb brief <id|ref>');
    const url = `${BASE}/api/items/${encodeURIComponent(id)}/brief`;
    // Text, not JSON, so not through call(); a refused connection goes
    // through call() once for its retries and its blocked-or-down diagnosis.
    let res = await fetch(url).catch(() => null);
    if (!res) { await call('GET', '/api'); res = await fetch(url); }
    const text = await res.text();
    if (!res.ok) {
      let error = text;
      try { error = JSON.parse(text).error; } catch {}
      fail(`${res.status}: ${error}`);
    }
    if (flags.json) console.log(JSON.stringify({ ok: true, brief: text }));
    else process.stdout.write(text);
    return;
  }

  // To-do lists (v19). `wb todo` adds one to-do in the person's words; `wb todos`
  // is the read an agent needs before answering "what is on my list": open
  // to-dos across every to-do project (or one), due first. `wb board` cannot
  // serve here: it shows received and in-progress, which a to-do never holds.
  if (cmd === 'todo') {
    const slug = args[0] || fail('usage: wb todo <slug> <title> [--due YYYY-MM-DD] [--priority high|medium|low] [--client-id id]');
    const title = args.slice(1).join(' ').trim() || fail('a to-do needs a title, in the words the person used');
    // kind is named so a board refuses it (400) instead of filing a decision.
    const body: any = { title, kind: 'todo', actor: await actor(flags), session: session() };
    if (typeof flags.due === 'string') body.dueAt = flags.due;
    if (typeof flags.priority === 'string') body.priority = flags.priority;
    if (typeof flags['client-id'] === 'string') body.clientId = flags['client-id'];
    const { status, json } = await call('POST', `/api/projects/${slug}/items`, body);
    if (!json.ok) fail(`${status}: ${json.error}`);
    if (json.warnings) for (const w of json.warnings) console.error(`wb: warning: ${w}`);
    const i = json.items[0];
    out(flags, `${i.ref || i.id}  ${i.status}  ${[i.priority ? priorityWord(i.priority) : null, i.dueAt ? `due ${i.dueAt}` : null].filter(Boolean).join('  ')}  ${i.title}`.replace(/  +/g, '  '), i);
    return;
  }

  if (cmd === 'todos') {
    const { json: all } = await call('GET', '/api/projects');
    if (!all.ok) fail(all.error);
    const lists = all.projects.filter((p: any) => p.mode === 'todo' && (!args[0] || p.slug === args[0]));
    if (args[0] && !lists.length) fail(`${args[0]} is not a to-do project (wb projects lists them)`);
    if (!lists.length) { out(flags, 'no to-do projects on this board', []); return; }
    const status = flags.all ? 'todo,deferred' : 'todo';
    const rows: any[] = [];
    for (const p of lists) {
      const { json } = await call('GET', `/api/projects/${p.slug}?status=${status}&messages=none`);
      if (!json.ok) fail(json.error);
      for (const i of json.items) rows.push({ ...i, project: p.slug });
    }
    // The person's today, on this machine: a due date is a calendar day, not an instant.
    const now = new Date();
    const today = Date.UTC(now.getFullYear(), now.getMonth(), now.getDate()) / 86400000;
    const dayOf = (d: string) => { const [y, m, dd] = d.split('-').map(Number); return Date.UTC(y, m - 1, dd) / 86400000; };
    const when = (i: any) => {
      if (!i.dueAt) return 'no date';
      const n = dayOf(i.dueAt) - today;
      return n < 0 ? `overdue ${-n}d` : n === 0 ? 'due today' : `due in ${n}d`;
    };
    const rank = (p: any) => ({ p1: 1, p2: 2, p3: 3 } as any)[p] ?? 4;
    rows.sort((a, b) => (a.dueAt ? dayOf(a.dueAt) : Infinity) - (b.dueAt ? dayOf(b.dueAt) : Infinity) || rank(a.priority) - rank(b.priority));
    const human = rows.length
      ? rows.map((i) => `${label(i).padEnd(12)}  ${when(i).padEnd(12)}  ${(i.priority ? priorityWord(i.priority) : '').padEnd(6)}  ${i.status === 'deferred' ? '(deferred) ' : ''}${i.title}${lists.length > 1 ? `  [${i.project}]` : ''}`).join('\n')
      : `nothing open on ${lists.map((p: any) => p.slug).join(', ')}`;
    out(flags, human, rows);
    return;
  }

  if (cmd === 'ask') {
    const slug = args[0] || fail('usage: wb ask <slug> <json|file|->');
    const body = await readBodyArg(args[1]);
    const { status, json } = await call('POST', `/api/projects/${slug}/items`, body);
    if (!json.ok) fail(`${status}: ${json.error}`);
    if (json.warnings) for (const w of json.warnings) console.error(`wb: warning: ${w}`);
    if (json.ignored) console.error(`wb: ignored fields: ${json.ignored.join(', ')}`);
    // The caller's next command takes whatever this prints, and the API resolves
    // a ref or a full UUID but never a UUID prefix, so an unkeyed item prints
    // its whole id here rather than the short label.
    out(flags, json.items.map((i: any) => `${i.ref || i.id}  ${i.status}  ${i.title}`).join('\n'), json.items);
    return;
  }

  // Images (contract v22). The upload is the same POST /api/images a person's
  // browser makes; the file is sent as base64 JSON so `call` keeps its one
  // retry-and-reach path. The type is read from the bytes on the server, so a
  // misnamed file is refused there with the reason, not guessed at here.
  async function upload(file: string, alt?: string): Promise<any> {
    const f = Bun.file(file);
    if (!(await f.exists())) fail(`no such file: ${file}`);
    const data = Buffer.from(await f.arrayBuffer()).toString('base64');
    const { status, json } = await call('POST', '/api/images', { data, alt: alt ?? '' });
    if (!json.ok) fail(`${file}: ${status}: ${json.error}`);
    return json.image;
  }

  if (cmd === 'image') {
    if (!args.length) fail('usage: wb image <file>... [--alt "..."]');
    const images = [];
    for (const file of args) images.push(await upload(file, typeof flags.alt === 'string' ? flags.alt : undefined));
    out(flags, images.map((i) => i.markdown).join('\n'), images);
    return;
  }

  if (cmd === 'attach') {
    const id = args[0] || fail('usage: wb attach <id|ref> <file>... [--text "..."] [--status s]');
    const files = args.slice(1);
    if (!files.length) fail('give one or more image files to attach');
    const images = [];
    for (const file of files) images.push(await upload(file));
    const text = [typeof flags.text === 'string' ? flags.text : '', ...images.map((i) => i.markdown)].filter(Boolean).join('\n\n');
    const payload: any = { who: 'agent', actor: await actor(flags), session: session(), text };
    if (typeof flags.status === 'string') payload.status = flags.status;
    const { status, json } = await call('POST', `/api/items/${encodeURIComponent(id)}/messages`, payload);
    if (!json.ok) fail(`${status}: ${json.error}`);
    if (json.warning) console.error(`wb: warning: ${json.warning}`);
    out(flags, `${images.length} image(s) posted  ${json.item.status} v${json.item.version}  ${json.item.title}`, { ...json, images });
    return;
  }

  if (cmd === 'reply') {
    const id = args[0] || fail('usage: wb reply <id> <text> [--status s]');
    const text = args.slice(1).join(' ') || fail('reply text is required');
    const who = await actor(flags);
    const payload: any = { who: 'agent', actor: who, session: session(), text };
    if (typeof flags.status === 'string') payload.status = flags.status;
    const { status, json } = await call('POST', `/api/items/${encodeURIComponent(id)}/messages`, payload);
    if (!json.ok) fail(`${status}: ${json.error}`);
    if (json.warning) console.error(`wb: warning: ${json.warning}`);
    out(flags, `${json.item.status} v${json.item.version}  ${json.item.title}`, json);
    return;
  }

  if (cmd === 'plan') {
    const id = args[0] || fail('usage: wb plan <id|ref> [<what it comes after>]');
    const after = args.slice(1).join(' ');
    const item = await patchItem(id, { status: 'planned', ...(after ? { blockedBy: after } : {}) }, await actor(flags));
    out(flags, `${item.status} v${item.version}  ${item.title}${item.blockedBy ? `  after: ${item.blockedBy}` : ''}`, item);
    return;
  }

  // How accepted work ships (contract v30): it names the release item, and one
  // command moves everything on when that release is live.
  if (cmd === 'await') {
    const usage = 'usage: wb await <id|ref> <release ref> [--test]';
    const id = args[0] || fail(usage);
    const found = await call('GET', `/api/items/${encodeURIComponent(args[1] || fail(usage))}`);
    if (!found.json.ok) fail(found.json.error);
    const carrier = found.json.item;
    if (!carrier.ref) fail(`"${carrier.title}" has no ref to name; give its project a key first`);
    const isVersion = (l: string) => /^v?\d+(\.\d+)+$/.test(l);
    const version = (carrier.labels || []).filter(isVersion);
    const item = await patchItem(id, (it) => ({
      status: flags.test ? 'awaiting-test' : 'awaiting-production',
      blockedBy: carrier.ref,
      // Moved to another release: the old version label goes.
      ...(version.length ? { labels: [...version, ...(it.labels || []).filter((l: string) => !isVersion(l))] } : {}),
    }), await actor(flags));
    out(flags, `${item.status} v${item.version}  ${item.title}  ships with: ${carrier.ref}${version.length ? ` (${version.join(', ')})` : ''}`, item);
    return;
  }

  if (cmd === 'promoted') {
    const ref = args[0] || fail('usage: wb promoted <release ref>');
    const { json } = await call('GET', `/api/items/${encodeURIComponent(ref)}`);
    if (!json.ok) fail(json.error);
    const who = await actor(flags);
    const moved: any[] = [];
    for (const link of json.links.waitedOnBy.filter((l: any) => l.status.startsWith('awaiting-'))) {
      // Read again under the write: an item taken back in the meantime is left alone.
      const now = await call('GET', `/api/items/${encodeURIComponent(link.ref)}`);
      if (!now.json.item?.status.startsWith('awaiting-')) continue;
      const res = await call('POST', `/api/items/${encodeURIComponent(link.ref)}/messages`, { who: 'agent', actor: who, session: session(), status: 'complete', text: `Live with ${json.item.ref}.` });
      if (!res.json.ok) fail(`${link.ref}: ${res.json.error}`);
      moved.push({ ref: link.ref, title: link.title });
    }
    out(flags, moved.length ? moved.map((m) => `complete  ${m.ref}  ${m.title}`).join('\n') : `nothing awaiting names ${json.item.ref}`, moved);
    return;
  }

  if (cmd === 'claim') {
    const id = args[0] || fail('usage: wb claim <id> [<what you are about to do>]');
    const who = await actor(flags);
    // Claiming a round is not claiming a build: an item waiting for QA with steps
    // still open is claimed as `in-qa`, so nobody has to pick the right word.
    let first = '';
    const item = await patchItem(id, (it) => {
      const runsQa = ['needs-qa', 'in-qa'].includes(it.status) && (it.checks || []).some((c: any) => !c.result);
      if (first === 'in-qa' && !runsQa) fail(`the QA round on ${id} finished while you were claiming it; read it before going on`);
      first = runsQa ? 'in-qa' : 'in-progress';
      return { status: first };
    }, who);
    const text = args.slice(1).join(' ') || 'Picking this up.';
    await call('POST', `/api/items/${encodeURIComponent(id)}/messages`, { who: 'agent', actor: who, session: session(), text: `Picking this up: ${text}` });
    out(flags, `${item.status} v${item.version}  ${item.title}`, item);
    return;
  }

  if (cmd === 'status') {
    const id = args[0] || fail('usage: wb status <id> <status>');
    const next = args[1] || fail('status is required');
    const item = await patchItem(id, { status: next }, await actor(flags));
    out(flags, `${item.status} v${item.version}  ${item.title}`, item);
    return;
  }

  if (cmd === 'block') {
    const id = args[0] || fail('usage: wb block <id|ref> <what it waits on>');
    const blockedBy = args.slice(1).join(' ') || fail('say what it is waiting on: an item ref, a PR, or "deploy of X"');
    const item = await patchItem(id, { status: 'blocked', blockedBy }, await actor(flags));
    out(flags, `${item.status} v${item.version}  ${item.title}  blocked by: ${item.blockedBy}`, item);
    return;
  }

  // Due date and priority are plain fields, not moves: neither changes the
  // status, so these go through the same versioned PATCH as everything else
  // and leave the item where it is. "none" (or "-") clears; the server refuses
  // anything that is not YYYY-MM-DD or p1/p2/p3 and says which shape to send.
  if (cmd === 'due' || cmd === 'priority') {
    const id = args[0] || fail(`usage: wb ${cmd} <id|ref> ${cmd === 'due' ? '<YYYY-MM-DD|none>' : '<high|medium|low|none>'}`);
    const raw = args[1] || fail(cmd === 'due' ? 'give a date as YYYY-MM-DD, or none to clear it' : 'give high, medium or low, or none to clear it');
    const value = ['none', '-', 'null'].includes(raw.toLowerCase()) ? null : raw;
    const field = cmd === 'due' ? 'dueAt' : 'priority';
    const item = await patchItem(id, { [field]: value }, await actor(flags));
    out(flags, `${label(item)}  ${cmd}: ${(cmd === 'priority' ? priorityWord(item[field]) : item[field]) ?? 'none'}  ${item.status} v${item.version}  ${item.title}`, item);
    return;
  }

  if (cmd === 'check') {
    const [id, step, result] = args;
    if (!id || !step || !result) fail('usage: wb check <id> <step> <pass|fail|skip> [--note "..."]');
    const payload: any = { result, actor: await actor(flags), session: session() };
    if (typeof flags.note === 'string') payload.note = flags.note;
    const { status, json } = await call('PATCH', `/api/items/${encodeURIComponent(id)}/checks/${step}`, payload);
    if (!json.ok) fail(`${status}: ${json.error}`);
    const c = json.item.checks.find((x: any) => x.id === step);
    out(flags, `${c?.result} ${step}  item now ${json.item.status}`, json.item);
    return;
  }

  // A question set's questions and where each stands, open ones first so the
  // next thing to read is the next thing the person has to answer.
  if (cmd === 'questions') {
    const id = args[0] || fail('usage: wb questions <id|ref>');
    const { json } = await call('GET', `/api/items/${encodeURIComponent(id)}`);
    if (!json.ok) fail(json.error);
    const i = json.item;
    if (i.kind !== 'questions') fail(`${label(i)} is ${i.kind === 'todo' ? 'a to-do' : 'a ' + i.kind}, not a question set`);
    const open = (i.questions || []).filter((q: any) => !q.choice && !(q.answer || '').trim());
    const done = (i.questions || []).filter((q: any) => q.choice || (q.answer || '').trim());
    out(flags, `${label(i)}  ${i.status}  ${i.answered}/${i.questionCount} answered  ${i.title}\n${[...open, ...done].map(questionLine).join('\n') || '  (no questions)'}`, i.questions);
    return;
  }

  // A relayed answer: the person said it somewhere other than the page and an
  // agent writes it down. Refused here, before the network, without --relay:
  // an answer is the person's, and the page is where they give it.
  if (cmd === 'answer') {
    const [id, qid] = args;
    if (!id || !qid) fail('usage: wb answer <id|ref> <qid> [--choice "..."] [--note "..."] --relay');
    if (!flags.relay) fail("answers are the person's; an agent records one only as a relay, with relay:true — pass --relay to write down what the person told you (they answer on the page)");
    const payload: any = { relay: true, actor: await actor(flags), session: session() };
    if (typeof flags.choice === 'string') payload.choice = flags.choice;
    if (typeof flags.note === 'string') payload.answer = flags.note;
    const { status, json } = await call('PATCH', `/api/items/${encodeURIComponent(id)}/questions/${encodeURIComponent(qid)}`, payload);
    if (!json.ok) fail(`${status}: ${json.error}`);
    if (json.warning) console.error(`wb: warning: ${json.warning}`);
    const q = json.item.questions.find((x: any) => x.id === qid);
    out(flags, `${qid} recorded (relayed)  ${json.item.answered}/${json.item.questionCount} answered  item now ${json.item.status}\n${questionLine(q)}`, json.item);
    return;
  }

  if (cmd === 'export') {
    const dir = args[0] || process.env.WORKBENCH_CONTENT || `${homedir()}/workbench-content`;
    // Delegates to the same code the server uses, through the CLI entry so the
    // database path rules stay in one place.
    const proc = Bun.spawn(['bun', 'run', new URL('./cli.ts', import.meta.url).pathname, 'export', dir], { stdout: 'inherit', stderr: 'inherit' });
    process.exit(await proc.exited);
  }

  if (cmd === 'archive') {
    const slug = args[0] || fail('usage: wb archive <slug>');
    const who = await actor(flags);
    const { status, json } = await call('PATCH', `/api/projects/${slug}`, { archived: true, actor: who });
    if (!json.ok) fail(`${status}: ${json.error}`);
    out(flags, `${slug}  archived (colour ${json.project.color} freed for reuse)`, json.project);
    return;
  }

  if (cmd === 'restore') {
    const slug = args[0] || fail('usage: wb restore <slug>');
    const who = await actor(flags);
    const { status, json } = await call('PATCH', `/api/projects/${slug}`, { archived: false, actor: who });
    if (!json.ok) fail(`${status}: ${json.error}`);
    out(flags, `${slug}  restored (colour ${json.project.color})`, json.project);
    return;
  }

  // Every setting reachable both on the page and through this shell (AGENTS.md
  // "Settings panels on the page"): a subset of these flags in one PATCH, or
  // none of them to just print the project. Unknown flags are refused rather
  // than silently ignored — a typo'd flag name here used to mean "nothing
  // happened, no error", the same failure `ignored` on the HTTP response
  // exists to catch.
  const PROJECT_FLAGS = new Set(['group', 'sort', 'mode', 'color', 'name', 'description', 'key', 'section-mode', 'sections', 'repos', 'json', 'actor']);
  if (cmd === 'project') {
    const slug = args[0] || fail('usage: wb project <slug> [flags] (wb help for the flag list)');
    for (const k of Object.keys(flags)) {
      if (!PROJECT_FLAGS.has(k)) fail(`unknown flag --${k} for "wb project" (wb help for the list)`);
      // A known flag with no value would otherwise be dropped without a word,
      // the same silent no-op the unknown-flag refusal exists to prevent.
      if (flags[k] === true && k !== 'json') fail(`--${k} needs a value, e.g. --${k}=<value>`);
    }
    const patch: Record<string, unknown> = {};
    if (typeof flags.group === 'string') patch.groupBy = flags.group;
    if (typeof flags.sort === 'string') patch.sortBy = flags.sort;
    if (typeof flags.mode === 'string') patch.mode = flags.mode;
    if (typeof flags.color === 'string') patch.color = flags.color;
    if (typeof flags.name === 'string') patch.name = flags.name;
    if (typeof flags.description === 'string') patch.description = flags.description;
    if (typeof flags.key === 'string') patch.key = flags.key;
    if (typeof flags['section-mode'] === 'string') patch.sectionMode = flags['section-mode'];
    if (typeof flags.sections === 'string') patch.sections = flags.sections.split(',').map((s) => s.trim()).filter(Boolean);
    if (typeof flags.repos === 'string') patch.repos = flags.repos.split(',').map((s) => s.trim()).filter(Boolean);
    if (Object.keys(patch).length) {
      (patch as any).actor = await actor(flags);
      const { status, json } = await call('PATCH', `/api/projects/${slug}`, patch);
      if (!json.ok) fail(`${status}: ${json.error}`);
      if (json.warning) console.error(`wb: warning: ${json.warning}`);
      out(flags, `${slug}  updated`, json.project);
      return;
    }
    const { status, json } = await call('GET', `/api/projects/${slug}`);
    if (!json.ok) fail(`${status}: ${json.error}`);
    const p = json.project;
    out(flags, [
      `${p.slug}  ${p.name}`,
      p.key ? `key: ${p.key}` : null,
      p.description ? `description: ${p.description}` : null,
      `mode: ${p.mode}  groupBy: ${p.groupBy}  sortBy: ${p.sortBy}  sectionMode: ${p.sectionMode}  colour: ${p.color}`,
      p.sections?.length ? `sections: ${p.sections.join(', ')}` : null,
      p.repos?.length ? `repos: ${p.repos.join(', ')}` : null,
      `archivedAt: ${p.archivedAt || '-'}  lastActivityAt: ${p.lastActivityAt}`,
    ].filter(Boolean).join('\n'), p);
    return;
  }

  const SETTINGS_FLAGS = new Set(['default-project', 'backup-plan', 'auto-capture', 'check-in-on-start', 'post-findings', 'summarise-on-exit', 'agent-name', 'json', 'actor']);
  if (cmd === 'settings') {
    for (const k of Object.keys(flags)) {
      if (!SETTINGS_FLAGS.has(k)) fail(`unknown flag --${k} for "wb settings" (wb help for the list; there is no --auto-mode — auto is a session order, never a setting)`);
      if (flags[k] === true && ['default-project', 'backup-plan', 'agent-name', 'actor'].includes(k)) fail(`--${k} needs a value, e.g. --${k}=<value>`);
    }
    // A bare boolean flag (--auto-capture) means true; an explicit value other
    // than the literal string "false" also means true, so --auto-capture=1 or
    // a typo does not silently turn a setting off.
    const boolFlag = (v: string | boolean | undefined): boolean | undefined =>
      v === undefined ? undefined : typeof v === 'boolean' ? v : v !== 'false';
    const patch: Record<string, unknown> = {};
    if (typeof flags['default-project'] === 'string') patch.defaultProject = flags['default-project'];
    if (typeof flags['backup-plan'] === 'string') patch.backupPlan = flags['backup-plan'];
    if (flags['auto-capture'] !== undefined) patch.autoCapture = boolFlag(flags['auto-capture']);
    if (flags['check-in-on-start'] !== undefined) patch.checkInOnStart = boolFlag(flags['check-in-on-start']);
    if (flags['post-findings'] !== undefined) patch.postFindings = boolFlag(flags['post-findings']);
    if (flags['summarise-on-exit'] !== undefined) patch.summariseOnExit = boolFlag(flags['summarise-on-exit']);
    if (typeof flags['agent-name'] === 'string') {
      const eq = flags['agent-name'].indexOf('=');
      if (eq < 1) fail('--agent-name expects tool=name, e.g. --agent-name claude-code=Spike');
      const tool = flags['agent-name'].slice(0, eq).trim();
      const agentName = flags['agent-name'].slice(eq + 1).trim();
      if (!tool) fail('--agent-name expects tool=name, e.g. --agent-name claude-code=Spike');
      // Merged onto whatever is already there — a single-entry PATCH must not
      // wipe out every other tool's name, and settings has no per-key route.
      const current = await call('GET', '/api/settings');
      const names = { ...(current.json?.settings?.agentNames && typeof current.json.settings.agentNames === 'object' ? current.json.settings.agentNames : {}) };
      names[tool] = agentName;
      patch.agentNames = names;
    }
    if (Object.keys(patch).length) {
      const { status, json } = await call('PATCH', '/api/settings', patch);
      if (!json.ok) fail(`${status}: ${json.error}`);
      out(flags, 'settings updated', json.settings);
      return;
    }
    const { json } = await call('GET', '/api/settings');
    if (!json.ok) fail(json.error);
    const s = json.settings || {};
    out(flags, [
      `onboardedAt: ${s.onboardedAt || '(not set up yet)'}`,
      `defaultProject: ${s.defaultProject || '-'}`,
      `backupPlan: ${s.backupPlan || '-'}`,
      // Onboarding's own defaults for whichever key was never answered
      // (docs/onboarding.md), so "print settings" reads as "what is actually
      // in effect" rather than only what somebody explicitly set.
      `autoCapture: ${s.autoCapture !== false}`,
      `checkInOnStart: ${s.checkInOnStart !== false}`,
      `postFindings: ${s.postFindings !== false}`,
      `summariseOnExit: ${s.summariseOnExit === true}`,
      `agentNames: ${JSON.stringify(s.agentNames || {})}`,
    ].join('\n'), s);
    return;
  }

  fail(`unknown command "${cmd}" (${basename(process.argv[1])} help)`);
}

main();
