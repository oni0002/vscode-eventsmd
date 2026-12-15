import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseEvents } from '../src/parser.ts';

const one = (line: string) => parseEvents(line).events[0];

test('parses sections, tags and nested notes', () => {
  const { sections, events, errors } = parseEvents(
    [
      '# Title',
      '## Release',
      '- 2026-01-10: Fix issue #12 in parser #dev #重要',
      '  - https://example.com',
      '    - child',
      '  - [doc](docs/a.md)',
      '',
      '## Empty',
    ].join('\r\n'),
  );
  assert.deepEqual(sections, ['Release', 'Empty']);
  assert.deepEqual(errors, []);
  assert.equal(events[0].title, 'Fix issue #12 in parser');
  assert.deepEqual(events[0].tags, ['dev', '重要']);
  assert.equal(events[0].line, 2);
  assert.deepEqual(
    events[0].notes.map((n) => [n.text, n.children.map((c) => c.text)]),
    [
      ['https://example.com', ['child']],
      ['[doc](docs/a.md)', []],
    ],
  );
});

test('end date and durations include the start day', () => {
  assert.equal(one('- 2026-01-01: a').end, undefined);
  assert.equal(one('- 2026-01-01/2026-01-03: a').end, '2026-01-03');
  assert.equal(one('- 2026-01-01/2d: a').end, '2026-01-02');
  assert.equal(one('- 2026-01-01/1w: a').end, '2026-01-07');
  assert.equal(one('- 2026-01-15/1M: a').end, '2026-02-14');
  assert.equal(one('- 2026-03-01/1y: a').end, '2027-02-28');
  assert.equal(one('- 2027-01-31/1M: a').end, '2027-02-27');
  assert.equal(one('- 2028-02-29/1y: a').end, '2029-02-27');
});

test('short end dates resolve to the next such date from the start', () => {
  assert.equal(one('- 2026-12-05/10: a').end, '2026-12-10');
  assert.equal(one('- 2026-12-20/10: a').end, '2027-01-10');
  assert.equal(one('- 2026-12-10/10: a').end, '2026-12-10');
  assert.equal(one('- 2026-01-31/30: a').end, '2026-03-30');
  assert.equal(one('- 2026-12-05/12-25: a').end, '2026-12-25');
  assert.equal(one('- 2026-12-20/1-5: a').end, '2027-01-05');
  assert.equal(one('- 2026-12-10/12-01: a').end, '2027-12-01');
  assert.equal(one('- 2026-03-01/02-29: a').end, '2028-02-29');
  assert.equal(one('- 2096-03-01/02-29: a').end, '2104-02-29');
  assert.equal(one('- 2026-01-05/3: a').end, '2026-02-03');
  for (const end of ['04-31', '13-01', '32', '0', '10000y', '100000000d']) assert.equal(one(`- 2026-03-01/${end}: a`), undefined);
});

test('ignores fenced code blocks', () => {
  const { sections, events, errors } = parseEvents(
    ['````md', '```', '## no', '- 2026-01-01: no', '- bad', '````', '~~~', '- 2026-01-01: no', '~~~', '- 2026-01-02: yes'].join(
      '\n',
    ),
  );
  assert.deepEqual(sections, ['']);
  assert.deepEqual(errors, []);
  assert.deepEqual(
    events.map((e) => e.title),
    ['yes'],
  );
});

test('reports invalid lines and drops their notes', () => {
  const { events, errors } = parseEvents(
    [
      '## A',
      '- 2026/01/01: wrong separator',
      '  - orphan',
      '- 2026-02-30: bad date',
      '- 2026-01-02/2026-01-01: reversed',
      '- 2026-01-01/0d: zero',
      '- 2026-01-01: #only-tag',
      '- memo',
      '* [ ] todo',
    ].join('\n'),
  );
  assert.deepEqual(events, []);
  assert.deepEqual(
    errors.map((e) => e.line),
    [1, 3, 4, 5, 6],
  );
});
