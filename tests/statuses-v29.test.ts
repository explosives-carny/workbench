// Contract v29: a QA round that is running says so, accepted work says which
// environment it is waiting for, future work is not `blocked`, and the links
// between items carry their status at both ends.
import { describe, test, expect, beforeEach, afterEach } from 'bun:test';
import { openDb, Store, BLOCKED_BY_LIMIT } from '../src/db.ts';
import { createHandler } from '../src/app.ts';
import { exportAll, importAll } from '../src/export.ts';
import { renderPage } from './helpers/page.ts';
import { tmpdir } from 'os';
import { join } from 'path';
import { mkdtempSync, rmSync, readFileSync } from 'fs';

const PUBLIC_DIR = new URL('../public/', import.meta.url).pathname;
const AGENTS_MD = new URL('../AGENTS.md', import.meta.url).pathname;

let dir: string;
let store: Store;
let handler: (req: Request) => Promise<Response>;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'workbench-v29-'));
  store = new Store(openDb(join(dir, 'main.db')));
  handler = createHandler(store, { publicDir: PUBLIC_DIR, agentsMdPath: AGENTS_MD });
  store.createProject({ name: 'Demo', key: 'DEMO' });
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

async function api(method: string, path: string, body?: unknown): Promise<{ status: number; json: any }> {
  const res = await handler(new Request(`http://localhost${path}`, {
    method, headers: { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  }));
  return { status: res.status, json: await res.json() };
}
const make = async (input: Record<string, unknown>) => (await api('POST', '/api/projects/demo/items', input)).json.items[0];
const read = async (id: string) => (await api('GET', `/api/items/${id}`)).json;
const steps = (...owners: string[]) => owners.map((owner, i) => ({ id: `s${i + 1}`, label: `Step ${i + 1}`, owner }));
const record = async (id: string, step: string, body: Record<string, unknown> = {}) =>
  (await api('PATCH', `/api/items/${id}/checks/${step}`, { result: 'pass', actor: 'qa', session: 'aaaa1111', ...body })).json.item;

describe('a QA round that is running', () => {
  test('an agent recording a step moves needs-qa to in-qa, signed', async () => {
    const it = await make({ title: 'Check it', status: 'needs-qa', checks: steps('human', 'human') });
    expect(await record(it.id, 's1')).toMatchObject({ status: 'in-qa', updatedBy: 'qa', updatedSession: 'aaaa1111' });
  });

  test('a person ticking a step moves nothing', async () => {
    const it = await make({ title: 'Check it', status: 'needs-qa', checks: steps('human', 'human') });
    const res = await api('PATCH', `/api/items/${it.id}/checks/s1`, { result: 'pass' });
    expect(res.json.item.status).toBe('needs-qa');
  });

  test('a round claimed as in-qa finishes at received like any other', async () => {
    const it = await make({ title: 'Check it', status: 'needs-qa', checks: steps('human', 'agent') });
    const claimed = await api('PATCH', `/api/items/${it.id}`, { status: 'in-qa', actor: 'qa', ifVersion: it.version });
    expect(claimed.json.warning).toBeUndefined();
    await record(it.id, 's1');
    expect((await record(it.id, 's2')).status).toBe('received');
  });

  test('an agent done with its own steps hands a mixed round back to the person', async () => {
    const it = await make({ title: 'Check it', status: 'needs-qa', checks: steps('agent', 'agent', 'human') });
    expect((await record(it.id, 's1')).status).toBe('in-qa');
    expect((await record(it.id, 's2')).status).toBe('needs-qa');
  });

  test('an agent running the person\'s steps too keeps the round', async () => {
    const it = await make({ title: 'Check it', status: 'needs-qa', checks: steps('human', 'agent', 'human') });
    await record(it.id, 's1');
    expect((await record(it.id, 's2')).status).toBe('in-qa');
  });

  test('a builder recording a pre-check while building keeps in-progress', async () => {
    const it = await make({ title: 'Build it', status: 'in-progress', checks: steps('agent', 'human') });
    expect((await record(it.id, 's1')).status).toBe('in-progress');
  });

  test('taking open QA steps to in-progress is warned, naming in-qa', async () => {
    const it = await make({ title: 'Check it', status: 'needs-qa', checks: steps('human') });
    const res = await api('PATCH', `/api/items/${it.id}`, { status: 'in-progress', actor: 'qa', ifVersion: it.version });
    expect(res.json.item.status).toBe('in-progress');
    expect(String(res.json.warning)).toContain('"in-qa"');
  });

  test('a person\'s reply still hands a running round to the agent', async () => {
    const it = await make({ title: 'Check it', status: 'in-qa', checks: steps('human') });
    expect((await api('POST', `/api/items/${it.id}/messages`, { who: 'you', text: 'Stop here.' })).json.item.status).toBe('received');
  });
});

describe('findings of the v29 review', () => {
  test('a failed step is warned on the way to a promotion, and never recommended one', async () => {
    const it = await make({ title: 'Ship it', status: 'needs-qa', checks: steps('agent') });
    await record(it.id, 's1', { result: 'fail', note: 'broken' });
    const v = (await read(it.id)).item.version;
    const held = await api('PATCH', `/api/items/${it.id}`, { status: 'blocked', blockedBy: 'release 2.0', actor: 'b', ifVersion: v });
    expect(held.json.warning).toBeUndefined();
    const res = await api('PATCH', `/api/items/${it.id}`, { status: 'awaiting-production', actor: 'b', ifVersion: held.json.item.version });
    expect(String(res.json.warning)).toContain('1 of 1 steps failed');
  });

  test('taking a result back takes accepted work out of the release queue', async () => {
    const it = await make({ title: 'Ship it', status: 'awaiting-production', checks: [{ id: 's1', label: 'Look', result: 'pass' }] });
    const res = await api('PATCH', `/api/items/${it.id}/checks/s1`, { result: '' });
    expect(res.json.item.status).toBe('needs-qa');
  });

  test('a person\'s note on a step leaves the round with the runner', async () => {
    const it = await make({ title: 'Check it', status: 'needs-qa', checks: steps('human', 'human') });
    await record(it.id, 's1');
    const res = await api('PATCH', `/api/items/${it.id}/checks/s2`, { note: 'look at the header' });
    expect(res.json.item).toMatchObject({ status: 'in-qa', updatedBy: 'qa', updatedSession: 'aaaa1111' });
  });

  test('another runner\'s earlier result does not hold a mixed round', async () => {
    const it = await make({ title: 'Check it', status: 'needs-qa', checks: steps('human', 'agent', 'human') });
    await record(it.id, 's1', { actor: 'first' });
    expect((await record(it.id, 's2', { actor: 'second' })).status).toBe('needs-qa');
  });

  test('a token that only starts like a ref links nothing; a former key links under the name it was written with', async () => {
    const one = await make({ title: 'Phase one', status: 'in-progress' });
    const no = await make({ title: 'A', status: 'blocked', blockedBy: `${one.ref}-backup` });
    expect((await read(no.id)).links.waitsOn).toEqual([]);
    const old = await make({ title: 'B', status: 'blocked', blockedBy: `${one.ref} merged` });
    store.setProjectKey('demo', 'NEW');
    expect((await read(old.id)).links.waitsOn).toEqual([{ ref: 'WB-NEW-1', title: 'Phase one', status: 'in-progress', named: 'WB-DEMO-1' }]);
    const page = await renderPage(handler, 'item.html', `/p/demo/i/${old.id}`);
    expect(page.byId('links').byClass('blocked-line')[0].textContent).toBe('Blocked by: WB-DEMO-1 Working merged');
  });

  test('a create whose blockedBy is cut says so', async () => {
    const res = await api('POST', '/api/projects/demo/items', { title: 'Release', status: 'blocked', blockedBy: 'x'.repeat(BLOCKED_BY_LIMIT + 1) });
    expect(JSON.stringify(res.json.warnings)).toContain('was cut at');
  });
});

describe('accepted work waiting for a promotion', () => {
  for (const status of ['awaiting-test', 'awaiting-production']) {
    test(`${status} is clean when every step has a result, and warned when one does not`, async () => {
      const it = await make({ title: 'Ship it', status: 'needs-qa', checks: steps('agent') });
      const early = await api('PATCH', `/api/items/${it.id}`, { status, actor: 'b', ifVersion: it.version });
      expect(String(early.json.warning)).toContain('1 of 1 steps have no result');
      await record(it.id, 's1');
      const now = await read(it.id);
      const ok = await api('PATCH', `/api/items/${it.id}`, { status, blockedBy: 'release 2.4.0', actor: 'b', ifVersion: now.item.version });
      expect(ok.json.item.status).toBe(status);
      expect((await api('GET', '/api/projects/demo/audit')).json.total).toBe(0);
    });
  }

  test('blocked on a release with QA finished is warned and audited; blocked on something else is not', async () => {
    const it = await make({ title: 'Ship it', status: 'needs-qa', checks: steps('agent') });
    await record(it.id, 's1');
    let v = (await read(it.id)).item.version;
    const held = await api('PATCH', `/api/items/${it.id}`, { status: 'blocked', blockedBy: 'release 2.0', actor: 'b', ifVersion: v });
    expect(String(held.json.warning)).toContain('"awaiting-test" or "awaiting-production"');
    expect(JSON.stringify((await api('GET', '/api/projects/demo/audit')).json)).toContain('blocked-on-promotion');
    v = held.json.item.version;
    const other = await api('PATCH', `/api/items/${it.id}`, { status: 'blocked', blockedBy: 'a second printer on site', actor: 'b', ifVersion: v });
    expect(other.json.warning).toBeUndefined();
  });

  test('a reply can carry the status', async () => {
    const it = await make({ title: 'Ship it', status: 'received' });
    const res = await api('POST', `/api/items/${it.id}/messages`, { text: 'QA accepted.', status: 'awaiting-production', actor: 'b' });
    expect(res.json.item.status).toBe('awaiting-production');
  });
});

describe('future work and links', () => {
  test('planned needs no reason, and round-trips through export and import', async () => {
    const it = await make({ title: 'Phase two' });
    const res = await api('PATCH', `/api/items/${it.id}`, { status: 'planned', actor: 'b', ifVersion: it.version });
    expect(res.json).toMatchObject({ item: { status: 'planned' } });
    expect(res.json.warning).toBeUndefined();
    const out = join(dir, 'export');
    exportAll(store, out);
    const fresh = new Store(openDb(join(dir, 'fresh.db')));
    importAll(fresh, out, () => {});
    expect(fresh.listItems(fresh.getProject('demo')!.id, 'none')[0].status).toBe('planned');
  });

  test('both ends of a link are read back with their status, by exact ref and across projects', async () => {
    store.createProject({ name: 'Other', key: 'OTH' });
    const first = await make({ title: 'Phase one', status: 'in-progress' });
    for (let i = 0; i < 9; i++) await make({ title: `Filler ${i}` });
    const tenth = await make({ title: 'Eleventh', status: 'in-progress' });
    expect(tenth.ref).toBe('WB-DEMO-11');
    await make({ title: 'Phase two', status: 'planned', blockedBy: `after ${first.ref}` });
    await api('POST', '/api/projects/other/items', { title: 'Stuck there', status: 'blocked', blockedBy: `${first.ref} merged` });
    await make({ title: 'Not this one', status: 'blocked', blockedBy: tenth.ref });
    const links = (await read(first.id)).links;
    expect(links.waitedOnBy.map((l: any) => [l.ref, l.status])).toEqual([['WB-DEMO-12', 'planned'], ['WB-OTH-1', 'blocked']]);
    expect((await read('WB-OTH-1')).links.waitsOn).toEqual([{ ref: 'WB-DEMO-1', title: 'Phase one', status: 'in-progress' }]);
  });

  test('blocked only on work nobody is doing now is told it is planned too', async () => {
    const later = await make({ title: 'Phase one', status: 'planned' });
    const live = await make({ title: 'In hand', status: 'in-progress' });
    const it = await make({ title: 'Phase two' });
    const res = await api('PATCH', `/api/items/${it.id}`, { status: 'blocked', blockedBy: later.ref, actor: 'b', ifVersion: it.version });
    expect(String(res.json.warning)).toContain('"planned" too');
    expect(JSON.stringify((await api('GET', '/api/projects/demo/audit')).json)).toContain('blocked-on-future-work');
    const both = await api('PATCH', `/api/items/${it.id}`, { blockedBy: `${later.ref} and ${live.ref}`, actor: 'b', ifVersion: res.json.item.version });
    expect(both.json.warning).toBeUndefined();
  });

  test('the audit lists an item whose every named blocker is finished', async () => {
    const done = await make({ title: 'Done', status: 'complete' });
    await make({ title: 'Waiting', status: 'blocked', blockedBy: `${done.ref} merged` });
    expect(JSON.stringify((await api('GET', '/api/projects/demo/audit')).json)).toContain('waits-on-finished-work');
  });

  test('a blockedBy past the limit is cut and says so', async () => {
    const it = await make({ title: 'Release' });
    const res = await api('PATCH', `/api/items/${it.id}`, { status: 'blocked', blockedBy: 'x'.repeat(BLOCKED_BY_LIMIT + 1), actor: 'b', ifVersion: it.version });
    expect(res.json.item.blockedBy.length).toBe(BLOCKED_BY_LIMIT);
    expect(String(res.json.warning)).toContain('was cut at');
    const list = 'WB-DEMO-1, '.repeat(20);
    const kept = await api('PATCH', `/api/items/${it.id}`, { blockedBy: list, actor: 'b', ifVersion: res.json.item.version });
    expect(kept.json.item.blockedBy).toBe(list.trim());
  });

  test('the pages draw the links with the other item\'s status, both ways', async () => {
    const one = await make({ title: 'Phase one', status: 'in-qa', checks: steps('human') });
    const two = await make({ title: 'Phase two', status: 'planned', blockedBy: one.ref });
    const three = await make({ title: 'Fix', status: 'blocked', blockedBy: `${one.ref} merged` });
    const at = async (id: string) => (await renderPage(handler, 'item.html', `/p/demo/i/${id}`)).byId('links').byClass('blocked-line').map((l) => l.textContent);
    expect(await at(two.id)).toEqual([`After: ${one.ref} QA running`]);
    expect(await at(three.id)).toEqual([`Blocked by: ${one.ref} QA running merged`]);
    expect(await at(one.id)).toEqual([`Blocks: ${three.ref}`, `Followed by: ${two.ref}`]);
    const board = await renderPage(handler, 'project.html', '/p/demo');
    expect(board.byId('items').byClass('sec-head').map((h) => h.children[0].textContent)).toEqual(['Open', 'Planned']);
  });
});

test('every status has a colour on every surface that shows one', () => {
  const css = readFileSync(join(PUBLIC_DIR, 'app.css'), 'utf8');
  for (const s of ['in-qa', 'awaiting-test', 'awaiting-production', 'planned']) {
    for (const on of ['button.filter', '.listrow', '.item', '.chip', 'select.status', '.link-status']) expect(css).toContain(`${on}.s-${s} {`);
  }
});

describe('accepted work names the release that ships it (v30)', () => {
  test('both ends show the link, the page reads Awaiting promotion, and a missing release is warned and audited', async () => {
    const release = await make({ title: 'Release 2.4.0', status: 'blocked', blockedBy: 'QA' });
    const work = await make({ title: 'New list', status: 'awaiting-production', blockedBy: release.ref });
    expect((await read(release.id)).links.waitedOnBy).toEqual([{ ref: work.ref, title: 'New list', status: 'awaiting-production' }]);
    const at = async (id: string) => (await renderPage(handler, 'item.html', `/p/demo/i/${id}`)).byId('links').byClass('blocked-line').map((l) => l.textContent);
    expect(await at(work.id)).toEqual([`Ships with: ${release.ref} Blocked`]);
    expect(await at(release.id)).toEqual(['Blocked by: QA', `Ships: ${work.ref}`]);
    expect((await (await handler(new Request(`http://localhost/api/items/${work.id}/brief`))).text())).toContain(`**Ships with:** ${release.ref}`);

    const lost = await make({ title: 'No release', status: 'received' });
    const res = await api('PATCH', `/api/items/${lost.id}`, { status: 'awaiting-production', actor: 'a', ifVersion: lost.version });
    expect(res.json.warning).toContain('nothing says what carries it');
    const rules = async () => (await api('GET', '/api/projects/demo/audit')).json.items.flatMap((i: any) => i.findings.map((f: any) => `${i.ref} ${f.rule}`));
    expect(await rules()).toContain(`${lost.ref} promotion-without-carrier`);
    expect(await rules()).not.toContain(`${work.ref} promotion-without-carrier`);

    const now = (await read(release.id)).item;
    await api('PATCH', `/api/items/${release.id}`, { status: 'complete', actor: 'a', ifVersion: now.version });
    expect(await rules()).toContain(`${work.ref} waits-on-finished-work`);
  });
});
