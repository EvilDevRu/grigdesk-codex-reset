import assert from 'node:assert/strict';
import test from 'node:test';

import { createSource, TTL_MS } from '../src/source.js';
import { providerResources } from '../src/providerResources.js';
import { FEED, FORECAST, HOMEPAGE, feed, forecast } from './fixtures.mjs';

const now = Date.parse('2026-12-27T13:53:28Z');
const endsAt = '2026-12-28T00:00:00.000Z';
const id = '9876543210987654321';
const at = '2026-12-27T01:21:52.000Z';
const alert = {
  id,
  kind: 'watch',
  state: 'active',
  window: null,
  source_at: at,
  score: 83,
};
const signal = {
  tweet_id: id,
  at,
  signal_type: 'promise',
  reset_type: 'global',
  window: null,
};
const outlook = {
  ...forecast.reset_outlook,
  version: 'reset-opportunity-v1',
  display_signal: signal,
};
const data = {
  ...forecast,
  latest_alert: alert,
  official_signal: signal,
  reset_outlook: outlook,
};
const moduleUrl = HOMEPAGE + 'assets/12ab34cd56/home-countdown.js';
const page = '<script type="module" src="/assets/12ab34cd56/app.js"></script>';
const table = (values) => 'export const OBSERVATION_DEADLINES = Object.freeze('
  + JSON.stringify(values) + ');';

/**
 * Подменяем только транспорт. Источник сам выбирает запросы и отвечает за кэш.
 * Фиксируем адреса дополнительных запросов, включая отказы и отмену.
 */
function fixture(options = {}) {
  const calls = [];
  const source = createSource({
    now: options.now ?? (() => now),
    fetchImpl: async (url, init) => {
      calls.push(url);
      assert.equal(init.redirect, 'error');
      assert.equal(init.credentials, 'omit');

      if (url === FORECAST) {
        return Response.json(options.data ?? data);
      }
      if (url === FEED) {
        return Response.json(feed);
      }
      if (url === HOMEPAGE) {
        return new Response(options.page ?? page);
      }
      if (url === moduleUrl) {
        return options.module?.(init) ?? new Response(table({ [id]: endsAt }));
      }

      throw new Error('Неожиданный адрес');
    },
  });

  return { source, calls };
}

test('перенос срока на сутки приходит без часовой задержки и повторного чтения выдач', async () => {
  const start = Date.parse('2026-12-31T04:50:41Z');
  const first = '2026-12-31T07:59:59.999Z';
  const corrected = '2027-01-01T07:59:59.999Z';
  const event = {
    ...forecast.latest_alert,
    id,
    window: { ...forecast.latest_alert.window, target_at: first },
  };
  let time = start;
  const { source, calls } = fixture({
    now: () => time,
    data: { ...forecast, latest_alert: event },
  });

  assert.equal((await source.read()).deadlineAt, first);
  event.window.target_at = corrected;
  time += 59_999;
  assert.equal((await source.read()).deadlineAt, first);
  assert.deepEqual(calls, [FORECAST, FEED]);
  time += 1;

  const [snapshot] = await Promise.all([source.read(), source.read()]);

  assert.equal(snapshot.deadlineAt, corrected);
  assert.equal(Math.ceil((Date.parse(snapshot.deadlineAt) - time) / 1000), 97_699);
  assert.equal(snapshot.deadlineScore, 93);
  assert.equal(snapshot.observation, null);
  assert.deepEqual(calls, [FORECAST, FEED, FORECAST]);
  event.state = 'expired';
  time += 60_000;
  assert.equal((await source.read()).deadlineAt, null);
  time += 60_000;
  await source.read();
  assert.deepEqual(calls, [FORECAST, FEED, FORECAST, FORECAST]);
});

test('при пустом окне API виден срок наблюдения того же сигнала до последней секунды', async () => {
  let time = Date.parse(endsAt) - 25_000;
  const { source, calls } = fixture({ now: () => time });
  const [snapshot] = await Promise.all([source.read(), source.read()]);

  assert.deepEqual(snapshot.observation, { endsAt, score: 83 });
  assert.equal(snapshot.deadlineAt, null);
  assert.equal(snapshot.deadlineScore, null);
  assert.ok(!JSON.stringify(snapshot).includes(id));
  assert.deepEqual(calls, [FORECAST, FEED, HOMEPAGE, moduleUrl]);

  const [row] = providerResources(snapshot, time);

  assert.equal(row.label, 'До конца наблюдения');
  assert.equal(row.summary, '1 мин');
  assert.match(row.note, /83 %/);
  assert.equal(row.translations.en.label, 'Observation window ends in');
  assert.equal(row.translations.en.summary, '1m');
  snapshot.observation.endsAt = 'bad';
  time += 24_999;
  assert.equal(source.peek().observation.endsAt, endsAt);
  time += 1;
  assert.equal((await source.read()).observation, null);
  assert.equal(calls.length, 4);
});

test('при старом снимке окно скрывается независимо от оставшегося времени', async () => {
  let time = now;
  const { source } = fixture({ now: () => time });
  const snapshot = await source.read();

  assert.equal(Date.parse(snapshot.observation.endsAt) - time, 36_392_000);
  time += TTL_MS;
  assert.equal(source.peek().observation, null);
  assert.equal(providerResources(source.peek(), time)[0].label, 'Последний общий сброс');
});

test('без активного анонса того же сброса сайт дополнительно не опрашивается', async () => {
  for (const patch of [
    { latest_alert: forecast.latest_alert },
    { latest_alert: { ...alert, state: 'expired' } },
    { latest_alert: { ...alert, kind: 'reset' } },
    { latest_alert: { ...alert, id: '123' } },
    { last_reset_at: new Date(now - 1000).toISOString() },
    { reset_outlook: { ...outlook, display_signal: { ...signal, reset_type: 'banked' } } },
    { reset_outlook: { ...outlook, display_signal: null } },
  ]) {
    const { source, calls } = fixture({ data: { ...data, ...patch } });

    assert.equal((await source.read()).observation, null);
    assert.deepEqual(calls, [FORECAST, FEED]);
  }
});

test('ошибка страницы, чужой срок или исполняемый код оставляют базовый прогноз свежим', async () => {
  const untrusted = '<script src="https://invalid.example/assets/12ab34cd56/app.js"></script>';
  const code = 'export const OBSERVATION_DEADLINES = Object.freeze({ "id": (globalThis.ranExample = 1) });';

  for (const options of [
    { page: untrusted },
    { module: () => new Response(code) },
    { module: () => new Response(null, { status: 503 }) },
    { module: () => new Response(table({ [id]: at })) },
    { module: () => new Response(table({ different: endsAt })) },
    { module: () => new Response(table({ [id]: '2026-12-29T00:00:00Z' })) },
  ]) {
    const { source, calls } = fixture(options);
    const snapshot = await source.read();

    assert.equal(snapshot.stale, false);
    assert.equal(snapshot.chance24h, 29);
    assert.equal(snapshot.observation, null);
    assert.equal(globalThis.ranExample, undefined);
    assert.deepEqual(calls, [FORECAST, FEED, HOMEPAGE, ...(options.page ? [] : [moduleUrl])]);
  }
});

test('выключение во время проверки окна отменяет запрос и публикацию', async () => {
  const loading = Promise.withResolvers();
  const { source } = fixture({
    module: async ({ signal }) => {
      loading.resolve(signal);
      await new Promise((resolve) => signal.addEventListener('abort', resolve, { once: true }));
      signal.throwIfAborted();
    },
  });
  const reading = source.read();
  const signal = await loading.promise;

  await source.stop();
  await reading;
  assert.ok(signal.aborted);
  assert.equal(source.peek().observation, null);
  assert.equal(source.peek().fetchedAt, null);
});
