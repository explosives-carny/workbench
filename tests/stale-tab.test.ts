// A tab open across an update: the server says which build it is, the page
// reloads when that changes, and never over something half-typed.
import { test, expect } from 'bun:test';
import { readFileSync } from 'fs';
import { join } from 'path';
import { openDb, Store } from '../src/db.ts';
import { createHandler } from '../src/app.ts';

const publicDir = join(import.meta.dir, '..', 'public');
const source = readFileSync(join(publicDir, 'app.js'), 'utf8');

test('every API answer carries one build id, refusals included', async () => {
  const handler = createHandler(new Store(openDb(':memory:')), { publicDir, agentsMdPath: join(publicDir, '..', 'AGENTS.md') });
  const a = await handler(new Request('http://localhost/api/projects'));
  const b = await handler(new Request('http://localhost/api/items/none'));
  expect(a.headers.get('x-board-build')).toMatch(/^[0-9a-f]{12}$/);
  expect(b.headers.get('x-board-build')).toBe(a.headers.get('x-board-build'));
});

// Runs the real noteBuild and hasUnsavedText against a stand-in page.
function page(opts: { active?: any; dialog?: boolean; draft?: boolean; typed?: any[] } = {}) {
  let reloads = 0;
  const window = { location: { reload: () => { reloads += 1; } }, WB: { unsaved: () => !!opts.draft } };
  const document = {
    activeElement: opts.active ?? { tagName: 'BODY' },
    querySelector: () => (opts.dialog ? {} : null),
    addEventListener: (_: string, fn: any) => { for (const target of opts.typed ?? []) fn({ target }); },
  };
  const body = source.slice(source.indexOf('  let build = null;'), source.indexOf('  async function req('));
  const note = new Function('window', 'document', body + '\nreturn noteBuild;')(window, document);
  return { note, reloads: () => reloads };
}

test('reloads when the build changes, and only then', () => {
  const p = page();
  p.note('one'); p.note('one'); p.note(null);
  expect(p.reloads()).toBe(0);
  p.note('two');
  expect(p.reloads()).toBe(1);
});

test('waits while something is unsaved', () => {
  for (const opts of [{ active: { tagName: 'TEXTAREA' } }, { dialog: true }, { draft: true }, { typed: [{ value: 'half a rep', isConnected: true }] }]) {
    const p = page(opts);
    p.note('one'); p.note('two');
    expect(p.reloads()).toBe(0);
  }
});

test('a field that was cleared or is gone holds nothing back', () => {
  const p = page({ typed: [{ value: '', isConnected: true }, { value: 'sent', isConnected: false }] });
  p.note('one'); p.note('two');
  expect(p.reloads()).toBe(1);
});

test('an item no group claims gets a row under Other', () => {
  const html = readFileSync(join(publicDir, 'project.html'), 'utf8');
  const body = html.slice(html.indexOf('  function groups(shown) {'), html.indexOf('  function groupsFor(shown) {'));
  const groups = new Function('groupsFor', body + '\nreturn groups;')((s: any[]) => [{ label: 'Open', items: s.filter((i) => i.status === 'received') }]);
  const out = groups([{ id: 'a', status: 'received' }, { id: 'b', status: 'from-the-future' }]);
  expect(out.map((g: any) => [g.label, g.items.map((i: any) => i.id)])).toEqual([['Open', ['a']], ['Other', ['b']]]);
  expect(groups([{ id: 'a', status: 'received' }]).length).toBe(1);
});
