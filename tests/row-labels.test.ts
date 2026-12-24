// Labels lead a row's second line, in their own group at the left edge; the
// rest of the line stays right.
import { test, expect } from 'bun:test';
import { readFileSync } from 'fs';

const page = readFileSync(new URL('../public/project.html', import.meta.url), 'utf8');
const css = readFileSync(new URL('../public/app.css', import.meta.url), 'utf8');

test('labels are the first thing on the line and push the rest right', () => {
  const group = page.indexOf('meta.appendChild(labelGroup)');
  expect(group).toBeGreaterThan(0);
  for (const later of ['meta.appendChild(prio)', 'meta.appendChild(due)', 'meta.appendChild(doc)', 'meta.appendChild(who)']) {
    expect(page.indexOf(later)).toBeGreaterThan(group);
  }
  expect(css).toMatch(/\.lr-labels\s*\{[^}]*margin-right:\s*auto/);
});
