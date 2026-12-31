import assert from 'node:assert/strict';
import test from 'node:test';

import { providerResources } from '../src/providerResources.js';
import { HOMEPAGE } from './fixtures.mjs';

const signal = {
  source: 'codex-reset.com',
  homepage: HOMEPAGE,
  stale: false,
  lastReset: { at: '2026-10-28T06:29:38.000Z' },
  fetchedAt: '2026-11-04T01:00:00.000Z',
  chance24h: 0,
  chance48h: 50,
};
const NOW = Date.parse('2026-11-04T01:00:00.000Z');

test('ресурсы popup показывают давность сброса, нулевую оценку и атрибуцию', () => {
  const resources = providerResources(signal, NOW);

  assert.equal(resources[0].summary, '6 дней назад');
  assert.equal(resources[0].translations.en.summary, '6 days ago');
  assert.equal(resources[0].controls[0].href, HOMEPAGE);
  assert.equal(resources[0].controls[0].label, signal.source);
  assert.equal(resources[1].summary, '0 % / 50 %');
  assert.match(resources[1].note, /не гарантирован/);
  assert.match(resources[1].translations.en.note, /not guaranteed/);
  assert.equal(resources.length, 2);
});

test('выдача и общий прогноз имеют отдельные строки и свою маркировку давности', () => {
  const rows = providerResources({
    ...signal,
    deadlineAt: '2026-11-05T05:30:00Z',
    banked: {
      lastGrantAt: new Date(NOW - 60_000).toISOString(),
      fetchedAt: signal.fetchedAt,
      stale: true,
    },
    combined: { chance24h: 2, chance48h: 51 },
  }, NOW);

  assert.equal(rows.length, 4);
  assert.equal(rows[0].summary, 'в течение 28 ч 30 мин');
  assert.match(rows[0].note, /По анонсу/);
  assert.doesNotMatch(rows[0].note, /%/);
  assert.match(rows[0].translations.en.note, /Announced/);
  assert.equal(rows[1].summary, '0 % / 50 %');
  assert.equal(rows[2].summary, '1 минуту назад');
  assert.equal(rows[2].translations.en.summary, '1 minute ago');
  assert.match(rows[2].note, /устарели/);
  assert.equal(rows[3].summary, '2 % / 51 %');
  assert.match(rows[3].label, /или/);
  assert.match(rows[3].translations.en.label, /or banked/);
  assert.deepEqual(rows.map((row) => row.tone), ['muted', 'muted', 'warn', 'muted']);
});

test('первым виден отсчёт до срока анонса, отдельно от давности и двух прогнозов', () => {
  const now = Date.parse('2026-12-19T06:55:00Z');
  const [reset, model] = providerResources({
    ...signal,
    deadlineAt: '2026-12-20T00:00:00Z',
    deadlineScore: 93,
    lastReset: { at: '2026-12-12T04:00:02Z' },
    chance24h: 10,
    chance48h: 19,
  }, now);

  assert.equal(reset.summary, 'в течение 17 ч 5 мин');
  assert.equal(reset.translations.en.summary, 'within 17h 5m');
  assert.match(reset.note, /GMT.*93 %.*7 дней назад/);
  assert.match(reset.translations.en.note, /GMT.*93 %.*7 days ago/);
  assert.equal(model.summary, '10 % / 19 %');
  assert.match(model.note, /без учёта анонса/);
  assert.match(model.translations.en.note, /excludes the announcement/);
});

test('в подписи срок 14:59:59,999 виден как 15:00, отсчёт заканчивается точно в срок', () => {
  const end = new Date(2027, 0, 1, 14, 59, 59, 999).getTime();
  const deadlineAt = new Date(end).toISOString();
  const active = { ...signal, deadlineAt };
  const [reset] = providerResources(active, end - 1);

  assert.match(reset.note, /15:00/);
  assert.match(reset.translations.en.note, /15:00/);
  assert.equal(reset.summary, 'в течение 1 мин');
  assert.equal(providerResources(active, end)[0].label, 'Последний общий сброс');
});

test('отсчёт округляется вверх, исчезает при истечении срока или устаревании данных', () => {
  const cases = [
    [60 * 60_000, 'в течение 1 ч', 'within 1h'],
    [59 * 60_000 + 1, 'в течение 1 ч', 'within 1h'],
    [60_001, 'в течение 2 мин', 'within 2m'],
    [1, 'в течение 1 мин', 'within 1m'],
  ];

  for (const [ms, ru, en] of cases) {
    const deadlineAt = new Date(NOW + ms).toISOString();
    const [reset] = providerResources({
      ...signal,
      lastReset: null,
      deadlineAt,
    }, NOW);

    assert.equal(reset.summary, ru);
    assert.equal(reset.translations.en.summary, en);
    assert.doesNotMatch(reset.note, /Предыдущий/);
  }

  for (const patch of [
    { deadlineAt: new Date(NOW).toISOString() },
    { deadlineAt: new Date(NOW - 1).toISOString() },
    { deadlineAt: 'invalid' },
    { deadlineAt: new Date(NOW + 60_000).toISOString(), stale: true },
  ]) {
    const [reset] = providerResources({
      ...signal,
      deadlineScore: 93,
      ...patch,
    }, NOW);

    assert.equal(reset.summary, '6 дней назад');
    assert.doesNotMatch(reset.note, /анонсу|93 %/);
  }
});

test('давность сброса: минуты, часы и дни с правильными окончаниями RU/EN', () => {
  const cases = [
    [0, 'только что', 'just now'],
    [59_999, 'только что', 'just now'],
    [60_000, '1 минуту назад', '1 minute ago'],
    [2 * 60_000, '2 минуты назад', '2 minutes ago'],
    [5 * 60_000, '5 минут назад', '5 minutes ago'],
    [11 * 60_000, '11 минут назад', '11 minutes ago'],
    [21 * 60_000, '21 минуту назад', '21 minutes ago'],
    [60 * 60_000 - 1, '59 минут назад', '59 minutes ago'],
    [60 * 60_000, '1 час назад', '1 hour ago'],
    [2 * 60 * 60_000, '2 часа назад', '2 hours ago'],
    [5 * 60 * 60_000, '5 часов назад', '5 hours ago'],
    [24 * 60 * 60_000 - 1, '23 часа назад', '23 hours ago'],
    [24 * 60 * 60_000, '1 день назад', '1 day ago'],
    [2 * 24 * 60 * 60_000, '2 дня назад', '2 days ago'],
    [5 * 24 * 60 * 60_000, '5 дней назад', '5 days ago'],
    [11 * 24 * 60 * 60_000, '11 дней назад', '11 days ago'],
    [21 * 24 * 60 * 60_000, '21 день назад', '21 days ago'],
  ];

  for (const [elapsed, ru, en] of cases) {
    const lastReset = { at: new Date(NOW - elapsed).toISOString() };
    const [resource] = providerResources({ ...signal, lastReset }, NOW);

    assert.equal(resource.summary, ru, `RU: ${elapsed} ms`);
    assert.equal(resource.translations.en.summary, en, `EN: ${elapsed} ms`);
  }
});

test('отсутствующая, неверная и будущая дата не становятся давностью сброса', () => {
  for (const at of [undefined, null, '', 'invalid', 0, new Date(NOW + 1).toISOString()]) {
    const [resource] = providerResources({ ...signal, lastReset: { at } }, NOW);

    assert.equal(resource.summary, 'Нет данных');
    assert.equal(resource.translations.en.summary, 'No data');
  }
});

test('устаревшая и отсутствующая информация явно помечаются на обоих языках', () => {
  const stale = providerResources({ ...signal, stale: true }, NOW);
  const missing = providerResources({
    source: signal.source,
    homepage: HOMEPAGE,
    stale: true,
  }, NOW);

  assert.equal(stale[0].summary, '6 дней назад');
  assert.equal(stale[0].translations.en.summary, '6 days ago');
  assert.ok(stale.every((resource) => resource.tone === 'warn' && resource.note.includes('устарели')));
  assert.ok(stale.every((resource) => resource.translations.en.note.includes('Stale data')));
  assert.match(stale[0].note, /получены 2026-11-04 01:00 UTC/);
  assert.equal(missing[0].summary, 'Нет данных');
  assert.equal(missing[0].translations.en.summary, 'No data');
  assert.equal(missing[1].summary, '— / —');
  assert.match(missing[0].note, /пока недоступен/);
});
