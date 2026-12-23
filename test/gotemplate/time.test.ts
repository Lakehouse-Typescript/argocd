import assert from 'node:assert/strict';
import { test } from 'node:test';
import { type RenderOptions, renderTemplate } from '../../src/gotemplate/index.ts';

const NOW = new Date('2024-03-31T00:30:00.25Z');
const render = (text: string, options: RenderOptions = {}): string =>
  renderTemplate(text, {}, { now: () => NOW, ...options });

test('the clock can be replaced', () => {
  assert.equal(render('{{ now | date "2006-01-02 15:04:05" }}'), '2024-03-31 00:30:00');
  assert.equal(render('{{ now | unixEpoch }}'), String(Math.floor(NOW.getTime() / 1000)));
  assert.equal(
    render('{{ date "2006" nil }} {{ htmlDate "x" }} {{ dateInZone "15:04" 1.5 "UTC" }}'),
    '2024 2024-03-31 00:30',
  );
  assert.equal(
    render('{{ ago (now | date_modify "-90m") }} {{ durationRound (now | date_modify "-49h") }}'),
    '1h30m0s 2d',
  );
});

test('without a replacement the time of the system is used', () => {
  const seconds = Number(renderTemplate('{{ now | unixEpoch }}', {}));
  assert.ok(Math.abs(seconds - Date.now() / 1000) < 60);
  assert.match(
    renderTemplate('{{ now }}', {}),
    /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d(\.\d+)? \+0000 UTC m=\+\d+\.\d{9}$/,
  );
});

test('the local zone', () => {
  const layout = '{{ now | date "2006-01-02 15:04 MST -0700" }}';
  assert.equal(render(layout), '2024-03-31 00:30 UTC +0000');
  assert.equal(render(layout, { timeZone: 'Europe/Berlin' }), '2024-03-31 01:30 CET +0100');
  assert.equal(render(layout, { timeZone: 'America/New_York' }), '2024-03-30 20:30 EDT -0400');
  // One hour later summer time has begun.
  const later = '{{ now | date_modify "1h" | date "15:04 MST" }}';
  assert.equal(render(later, { timeZone: 'Europe/Berlin' }), '03:30 CEST');
});
