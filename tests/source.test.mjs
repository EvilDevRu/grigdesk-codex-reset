import assert from 'node:assert/strict';
import { test } from 'node:test';

import { codexReset } from '../src/drivers/codexReset.js';
import { createSource, drivers, MAX_BYTES, TTL_MS } from '../src/source.js';
import {
  DEADLINE, FEED, FORECAST, GRANT_AT, HOMEPAGE, NOW, RESET_AT, feed, forecast, observation,
} from './fixtures.mjs';

const parseForecast = (data) => codexReset.forecast.parse(data, NOW);
const parseBanked = (entries) => codexReset.banked.parse({ banked_observations: entries }, NOW);

test('два прогноза не смешиваются с оценкой анонса, выдачей или последним сбросом', () => {
  const result = parseForecast(forecast);

  assert.equal(result.lastReset.at, RESET_AT);
  assert.equal(result.lastReset.sourceUrl, forecast.evidence[0].href);
  assert.equal(result.lastReset.scope, 'global');
  assert.equal(result.chance24h, 29);
  assert.equal(result.chance48h, 50);
  assert.deepEqual(result.combined, { chance24h: 40, chance48h: 65 });
  assert.equal(result.deadlineAt, DEADLINE);
  assert.equal(result.deadlineScore, 93);
  assert.equal(parseForecast({ ...forecast, latest_alert: null }).deadlineAt, null);
  assert.equal(parseForecast({ ...forecast, reset_outlook: null }).combined, null);
  assert.equal(parseForecast({
    ...forecast,
    reset_outlook: { ...forecast.reset_outlook, scope: 'other' },
  }).combined, null);
  assert.equal(parseForecast({
    ...forecast,
    latest_alert: { ...forecast.latest_alert, state: 'expired' },
  }).deadlineAt, null);
});

test('оценка относится только к действующему анонсу с явным сроком', () => {
  const alert = forecast.latest_alert;
  const parse = (patch) => parseForecast({ ...forecast, latest_alert: { ...alert, ...patch } });

  assert.equal(parse({ score: 83 }).deadlineScore, 83);
  assert.equal(parse({ state: 'expired' }).deadlineScore, null);
  assert.equal(parse({ window: null }).deadlineScore, null);

  for (const score of [null, undefined, '93', 120, 45]) {
    const result = parse({ score });

    assert.equal(result.deadlineAt, DEADLINE);
    assert.equal(result.deadlineScore, null);
  }
});

test('будущая дата, некорректный календарь и посторонняя ссылка не считаются подтверждением', () => {
  for (const date of [DEADLINE, '2026-02-31T12:00:00Z', '2026-10-10', 0, null]) {
    assert.equal(parseForecast({ ...forecast, last_reset_at: date }).lastReset, null);
  }

  for (const href of ['javascript:alert(1)', 'https://x.com.evil.test/a', 'http://x.com/a',
    'https://u:p@x.com/a', 'https://x.com:444/a']) {
    const evidence = [{ code: 'last_reset', href }];

    assert.equal(parseForecast({ ...forecast, evidence }).lastReset.sourceUrl, null);
  }
});

test('границы процентов сохраняются, отсутствующие поля и чужие значения не заменяют прогноз', () => {
  const result = parseForecast({ probabilities: { rounded_24h: 0, rounded_48h: 100 } });

  assert.equal(result.chance24h, 0);
  assert.equal(result.chance48h, 100);

  for (const value of [-1, 101, '42', null, false, NaN]) {
    const probabilities = { rounded_24h: value, rounded_48h: value };
    const parsed = parseForecast({ ...forecast, probabilities });

    assert.equal(parsed.chance24h, null);
    assert.equal(parsed.chance48h, null);
    assert.throws(() => parseForecast({ probabilities }), /invalid_page/);
  }

  assert.throws(() => parseForecast({ reset_outlook: forecast.reset_outlook }), /invalid_page/);
});

test('выдача требует наблюдения на контрольном аккаунте, учитывается самая поздняя дата', () => {
  const result = parseBanked([
    { ...observation, at: DEADLINE },
    {
      ...observation,
      at: new Date(NOW).toISOString(),
      banked_state: 'announced',
    },
    observation,
    {
      ...observation,
      source: 'live',
      at: new Date(NOW).toISOString(),
    },
    { ...observation, at: RESET_AT },
  ]);

  assert.equal(result.lastGrantAt, GRANT_AT);
  assert.equal(parseBanked([]).lastGrantAt, null);
  assert.throws(() => parseBanked([{ ...observation, banked_state: 'arriving' }]), /invalid_page/);
  assert.throws(() => parseBanked([null, {}, { ...observation, at: DEADLINE }]), /invalid_page/);
});

test('по одному запросу на ресурс, фиксированные адреса, часовой кэш и истечение срока', async () => {
  let at = NOW;
  const calls = [];
  const source = createSource({
    now: () => at,
    fetchImpl: async (url, options) => {
      calls.push({ url, options });

      return Response.json(url === FORECAST ? forecast : feed);
    },
  });
  const results = await Promise.all([source.read(), source.read(), source.read()]);

  assert.deepEqual(drivers.map((driver) => driver.homepage), [HOMEPAGE]);
  assert.deepEqual(calls.map(({ url }) => url), [FORECAST, FEED]);
  assert.ok(results.every((entry) => entry.chance24h === 29 && !entry.stale && !entry.banked.stale));

  for (const { options } of calls) {
    assert.equal(options.redirect, 'error');
    assert.equal(options.credentials, 'omit');
    assert.equal(options.headers.authorization, undefined);
    assert.equal(options.headers.cookie, undefined);
    assert.equal(options.headers.accept, 'application/json');
    assert.match(options.headers['user-agent'], /GrigDesk.*https:/);
  }

  assert.equal(results[0].deadlineAt, DEADLINE);
  assert.equal(results[0].deadlineScore, 93);
  results[0].lastReset.at = 'changed';
  results[0].combined.chance24h = 99;
  results[0].banked.lastGrantAt = 'changed';
  at = Date.parse(DEADLINE);

  const cached = source.peek();

  assert.equal(cached.deadlineAt, null);
  assert.equal(cached.deadlineScore, null);
  assert.equal(cached.lastReset.at, RESET_AT);
  assert.equal(cached.combined.chance24h, 40);
  assert.equal(cached.banked.lastGrantAt, GRANT_AT);
  assert.equal(calls.length, 2);
  at = NOW + TTL_MS;
  await source.read();
  assert.equal(calls.length, 4);
  await source.stop();
});

test('сбой одного ресурса оставляет свежим другой, повторяются только неудачные запросы', async () => {
  let at = NOW;
  const calls = [];
  const source = createSource({
    now: () => at,
    fetchImpl: async (url) => {
      calls.push(url);

      if (at === NOW + TTL_MS && url === FEED) {
        return new Response('unavailable', { status: 503 });
      }
      if (at === NOW + 2 * TTL_MS && url === FORECAST) {
        return new Response('<script>globalThis.__codexResetExecution = true;</script>');
      }

      return Response.json(url === FORECAST ? forecast : feed);
    },
  });
  const first = await source.read();

  at += TTL_MS;

  const staleFeed = await source.read();

  assert.equal(staleFeed.stale, false);
  assert.equal(staleFeed.banked.error, 'http_error');
  assert.equal(staleFeed.banked.stale, true);
  assert.equal(staleFeed.banked.lastGrantAt, GRANT_AT);
  assert.equal(staleFeed.banked.fetchedAt, first.banked.fetchedAt);
  await source.read();
  assert.equal(calls.length, 4);
  at += TTL_MS / 10;
  assert.equal((await source.read()).banked.stale, false);
  assert.deepEqual(calls, [FORECAST, FEED, FORECAST, FEED, FEED]);
  at = NOW + 2 * TTL_MS;

  const staleForecast = await source.read();

  assert.equal(staleForecast.error, 'invalid_page');
  assert.equal(staleForecast.stale, true);
  assert.equal(staleForecast.fetchedAt, staleFeed.fetchedAt);
  assert.equal(staleForecast.chance24h, 29);
  assert.equal(staleForecast.banked.stale, false);
  assert.equal(globalThis.__codexResetExecution, undefined);
  await source.stop();
});

test('при ошибке обновления срока таймер скрыт до успешного ответа после Retry-After', async () => {
  let time = NOW;
  let attempts = 0;
  const source = createSource({
    now: () => time,
    fetchImpl: async (url) => {
      if (url === FEED) {
        return Response.json(feed);
      }

      attempts += 1;

      if (attempts === 2) {
        return new Response(null, { status: 429, headers: { 'Retry-After': '600' } });
      }

      return Response.json(forecast);
    },
  });

  assert.equal((await source.read()).deadlineAt, DEADLINE);
  time += 60_000;

  const failed = await source.read();

  assert.equal(failed.stale, true);
  assert.equal(failed.deadlineAt, null);
  assert.equal(failed.deadlineScore, null);
  assert.equal(failed.banked.stale, false);
  time += 599_999;
  assert.equal((await source.read()).deadlineAt, null);
  assert.equal(attempts, 2);
  time += 1;
  assert.equal((await source.read()).deadlineAt, DEADLINE);
  assert.equal(attempts, 3);
});

test('ограничение Retry-After и собственная пометка устаревшей ленты учитываются отдельно', async () => {
  let at = NOW;
  let attempts = 0;
  const source = createSource({
    now: () => at,
    fetchImpl: async (url) => {
      if (url === FEED) {
        return Response.json({ ...feed, stale: true });
      }

      attempts += 1;

      return new Response(null, {
        status: 429,
        headers: { 'Retry-After': '900' },
      });
    },
  });
  const signal = await source.read();

  assert.equal(signal.error, 'http_error');
  assert.equal(signal.banked.stale, true);
  assert.equal(signal.banked.lastGrantAt, GRANT_AT);
  at += TTL_MS / 10;
  await source.read();
  assert.equal(attempts, 1);
  at = NOW + 900_000;
  await source.read();
  assert.equal(attempts, 2);
  await source.stop();
});

test('размер ограничен по заголовку и по потоку без Content-Length', async () => {
  for (const header of [false, true]) {
    const source = createSource({
      now: () => NOW,
      fetchImpl: async () => new Response(
        'x'.repeat(MAX_BYTES + 1),
        { headers: header ? { 'content-length': String(MAX_BYTES + 1) } : {} },
      ),
    });

    assert.equal((await source.read()).error, 'response_too_large');
    await source.stop();
  }
});

test('быстрое включение не принимает запоздалый ответ отменённого поколения', async () => {
  const pending = Promise.withResolvers();
  let calls = 0;
  const source = createSource({
    now: () => NOW,
    fetchImpl: async (url) => {
      calls += 1;

      if (calls <= 2) {
        await pending.promise;

        return Response.json(url === FORECAST ? { ...forecast, last_reset_at: GRANT_AT } : {});
      }

      return Response.json(url === FORECAST ? forecast : feed);
    },
  });
  const reading = source.read();
  const stopping = source.stop();

  source.resume();
  await source.read();
  pending.resolve();
  await stopping;
  await reading;
  assert.equal(source.peek().lastReset.at, RESET_AT);
  assert.equal(source.peek().banked.error, null);
  await source.stop();
  await source.read();
  assert.equal(calls, 4);
});

test('таймаут действует на оба запроса и не возвращает текст внешней ошибки', async () => {
  const source = createSource({
    now: () => NOW,
    timeoutMs: 20,
    fetchImpl: async (_url, { signal }) => {
      await new Promise((resolve) => signal.addEventListener('abort', resolve, { once: true }));
      signal.throwIfAborted();
    },
  });
  const keeper = setTimeout(() => {}, 1000);

  try {
    const result = await source.read();

    assert.equal(result.error, 'timeout');
    assert.equal(result.banked.error, 'timeout');
  } finally {
    clearTimeout(keeper);
    await source.stop();
  }
});
