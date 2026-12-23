import assert from 'node:assert/strict';
import { test } from 'node:test';
import { releaseNotesReason, releaseNotesRequired } from './releaseNotes';

// The server's cases: ui/src/lib/releaseNotes.test.ts and
// api/internal/controllers/release_notes_test.go in the marketplace.
for (const [changelog, reason] of [
  ['', 'empty'],
  [' \n\t\r\n ', 'empty'],
  ['# Kubernetes 1.2.3\n\n## Fixed\n###\n', 'headings_only'],
  ['Kubernetes 1.2.3\n===\nFixed\n---\n', 'headings_only'],
  ['Kubernetes 1.0.11\r\n===\r\n', 'headings_only'],
  ['\uFEFF# 1.0.9\n', 'headings_only'],
  ['# 1.0.4\n<!-- describe\nthe change -->\n', 'headings_only'],
  ['<!-- what changed? -->\n\n<!-- and why -->\n', 'comments_only'],
  ['<!-- todo\nFix a crash', 'comments_only'],
  ['***\n- \n* * *\n', 'no_text'],
  ['# 1.0.6\n\nFix pod log streaming.', null],
  ['- Fix a crash\n---\n', null],
  ['https://example.com/changes', null],
  ['ログの不具合を修正', null],
  ['# a\u2028b', 'headings_only'],
  ['# a\u2029b', 'headings_only'],
  ['# a\rb', 'headings_only'],
] as const) {
  test(`judges ${JSON.stringify(changelog)} as ${reason}`, () => {
    assert.equal(releaseNotesReason(changelog), reason);
  });
}

test('requires notes for stable versions only', () => {
  assert.equal(releaseNotesRequired('1.0.0'), true);
  assert.equal(releaseNotesRequired('1.2.3+build-1'), true);
  assert.equal(releaseNotesRequired('1.1.0-rc.1'), false);
  assert.equal(releaseNotesRequired('1.2.0-feature-xy.1.1', 'feature-xy'), false);
  assert.equal(releaseNotesRequired('1.0.0', 'feature-xy'), false);
  assert.equal(releaseNotesRequired('1.2.3-'), true);
  assert.equal(releaseNotesRequired('1.2.3+'), true);
});

test('judges long carriage return runs in linear time', () => {
  const start = performance.now();
  assert.equal(releaseNotesReason(`#\n${'\r'.repeat(100_000)}.`), 'headings_only');
  assert.ok(performance.now() - start < 1000);
});
