import assert from 'node:assert/strict';
import { copyFile, cp, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

import plugin from '../server.js';
import { drivers } from '../src/source.js';
import { FEED, FORECAST, GRANT_AT, HOMEPAGE, feed, forecast } from './fixtures.mjs';

const SOURCE_ROOT = process.env.GRIGDESK_SOURCE_ROOT;

assert.ok(SOURCE_ROOT, 'Задайте GRIGDESK_SOURCE_ROOT для интеграционных тестов');

const require = createRequire(path.join(path.resolve(SOURCE_ROOT), 'server/package.json'));
const Fastify = require('fastify');
const { scanUserPlugins } = await import(pathToFileURL(
  path.join(SOURCE_ROOT, 'server/src/lib/pluginsRegistry.ts'),
).href);
const { default: pluginsModule } = await import(pathToFileURL(
  path.join(SOURCE_ROOT, 'server/src/modules/plugins/index.ts'),
).href);
const { validatePluginPackage } = await import(pathToFileURL(
  path.join(SOURCE_ROOT, 'server/src/lib/packageInstall/validatePackage.ts'),
).href);
const { parseProviderPluginUsage, localizeProviderPluginResource } = await import(pathToFileURL(
  path.join(SOURCE_ROOT, 'shared/plugins/providerUsageResources.ts'),
).href);
const PLUGIN_ROOT = fileURLToPath(new URL('../', import.meta.url));

/**
 * Загружает копию поставки настоящим runtime, без рабочей папки приложения.
 * Внешняя сеть заменена фикстурой только в тестовом процессе.
 */
async function fixture(t, fetchForecast = async () => Response.json(forecast)) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'grigdesk-codex-reset-test-'));
  const directory = path.join(root, 'codex-reset');

  await mkdir(directory);

  for (const file of ['plugin.json', 'package.json']) {
    await copyFile(path.join(PLUGIN_ROOT, file), path.join(directory, file));
  }

  // Ядро изолирует fetch в дочернем процессе. Временная точка входа подставляет
  // транспорт теста до запуска фонового опроса и оставляет прочие сервисы ядра.
  await copyFile(path.join(PLUGIN_ROOT, 'server.js'), path.join(directory, 'originalServer.js'));
  await writeFile(path.join(directory, 'server.js'), [
    "import plugin from './originalServer.js';",
    'export default async function fixturePlugin(app, options) {',
    '  await plugin(app, { ...options, core: { ...options.core, fetch: globalThis.fetch } });',
    '}',
  ].join('\n'));
  await cp(path.join(PLUGIN_ROOT, 'src'), path.join(directory, 'src'), { recursive: true });
  await mkdir(path.join(directory, 'docs/assets'), { recursive: true });
  await copyFile(path.join(PLUGIN_ROOT, 'docs/assets/codex-reset.png'),
    path.join(directory, 'docs/assets/codex-reset.png'));
  t.after(() => rm(root, { recursive: true, force: true }));

  const requests = [];

  t.mock.method(globalThis, 'fetch', async (url, init) => {
    requests.push(url);

    return url === FEED ? Response.json(feed) : fetchForecast(url, init);
  });

  const events = [];
  const app = Fastify({ logger: false });
  const broadcast = (event, data) => events.push({ event, data });
  let prefsData = { plugins: { 'codex-reset': true } };
  const prefs = {
    read: () => prefsData,
    write(patch) {
      prefsData = { ...prefsData, ...patch };
    },
  };

  app.decorateRequest('authKind', 'session');
  app.decorate('sse', { broadcast });
  await app.register(pluginsModule, {
    config: { userPluginsDir: root },
    prefs,
    grigDeskVersion: '0.1.0',
  });
  t.after(() => app.close());

  const toggle = (enabled) => app.inject({
    method: 'POST',
    url: '/api/plugins/codex-reset/toggle',
    payload: { enabled },
  });
  const signals = () => events.filter((entry) => entry.event === 'plugin-event');
  const save = (values) => app.inject({
    method: 'PUT',
    url: '/api/plugins/codex-reset/settings',
    payload: { values },
  });

  return {
    app,
    root,
    directory,
    toggle,
    signals,
    save,
    requests,
  };
}

test('манифест v1: сервер, явный слот, PNG-иконка и gate выключенного плагина', async (t) => {
  let calls = 0;
  const host = await fixture(t, async () => {
    calls += 1;

    return Response.json(forecast);
  });
  const manifests = await scanUserPlugins(host.root, undefined, '0.1.0');
  const manifest = manifests.find((entry) => entry.id === 'codex-reset');

  assert.equal(manifest.api, 1);
  assert.equal(manifest.compatibility.status, 'compatible');
  assert.equal(manifest.hasServer, true);
  assert.equal(manifest.serverEntry, 'server.js');
  assert.equal(manifest.entrypoints.web, null);
  assert.equal(manifest.nav, null);
  assert.deepEqual(manifest.placements, [{ slot: 'provider.popover.after-bars', default: true }]);
  assert.deepEqual(manifest.contributes.slots, [{
    slot: 'provider.popover.after-bars',
    kind: 'provider-usage',
    default: true,
  }]);
  assert.match(manifest.icon, /^\/api\/plugins\/codex-reset\/icon\/[a-f0-9]{64}$/);

  const signal = await host.app.inject('/api/ext/codex-reset/signal');

  assert.equal(signal.statusCode, 200);
  assert.equal(signal.json().chance24h, 29);
  assert.equal(signal.json().source, 'codex-reset.com');
  assert.equal(signal.json().homepage, HOMEPAGE);
  assert.equal(signal.json().banked.lastGrantAt, GRANT_AT);
  assert.equal(signal.json().combined.chance48h, 65);
  assert.equal(calls, 1);
  assert.equal(host.signals().length, 1);
  assert.equal(host.signals()[0].data.pluginId, 'codex-reset');
  assert.equal(host.signals()[0].data.event, 'signal');
  assert.deepEqual(host.signals()[0].data.data, signal.json());

  const card = (await host.app.inject('/api/plugins')).json().plugins
    .find((entry) => entry.id === 'codex-reset');
  const icon = await host.app.inject(card.icon);

  assert.equal(card.compatibility.status, 'compatible');
  assert.equal(card.contributes.slots[0].kind, 'provider-usage');
  assert.equal(card.nav, null);
  assert.equal(icon.statusCode, 200);
  assert.match(icon.headers['content-type'], /image\/png/);
  assert.equal(icon.rawPayload.readUInt32BE(16), 256);
  assert.equal(icon.rawPayload.readUInt32BE(20), 256);

  const popup = await host.app.inject('/api/ext/codex-reset/provider-usage?providerId=codex');
  const other = await host.app.inject('/api/ext/codex-reset/provider-usage?providerId=claude');

  assert.equal(popup.statusCode, 200);
  assert.equal(popup.json().resources[1].summary, '29 % / 50 %');

  const rows = parseProviderPluginUsage('codex-reset', popup.json());

  assert.equal(rows[0].controls[0].href, HOMEPAGE);
  assert.equal(localizeProviderPluginResource(rows[2], 'en').label, 'Banked reset granted');
  assert.equal(rows[3].summary, '40 % / 65 %');
  assert.deepEqual(other.json(), { resources: [] });
  assert.equal(calls, 1);
  assert.equal((await host.toggle(false)).statusCode, 200);
  assert.equal((await host.app.inject('/api/ext/codex-reset/signal')).statusCode, 404);
  assert.equal((await host.app.inject(card.icon)).statusCode, 200);
  assert.equal((await host.toggle(true)).statusCode, 200);
  assert.equal((await host.app.inject('/api/ext/codex-reset/signal')).statusCode, 200);
  assert.equal(calls, 1);
});

test('установщик принимает пакет v1 с сервером, слотом и растровой иконкой без npm', async (t) => {
  const host = await fixture(t);
  const result = await validatePluginPackage(host.directory, {
    version: '0.1.7',
    expectedId: 'codex-reset',
    reservedIds: new Set(),
    grigDeskVersion: '0.1.0',
  });

  assert.equal(result.id, 'codex-reset');
  assert.equal(result.hasServer, true);
  assert.equal(result.serverEntry, 'server.js');
  assert.equal(result.webModuleDir, null);
  assert.deepEqual(result.npmDirs, []);
});

test('всплывашка пересчитывает срок и давность из кэша на обоих языках', async (t) => {
  let now = Date.parse('2026-11-04T12:00:30.000Z');
  const resetAt = '2026-11-04T11:59:00.000Z';
  let calls = 0;

  t.mock.method(Date, 'now', () => now);

  const host = await fixture(t, async () => {
    calls += 1;

    return Response.json({ ...forecast, last_reset_at: resetAt });
  });
  const url = '/api/ext/codex-reset/provider-usage?providerId=codex';
  const first = await host.app.inject(url);
  const [resource] = parseProviderPluginUsage('codex-reset', first.json());

  assert.equal(first.statusCode, 200);
  assert.equal(localizeProviderPluginResource(resource, 'ru').summary, 'в течение 15 мин');
  assert.equal(localizeProviderPluginResource(resource, 'en').summary, 'within 15m');
  assert.match(resource.note, /93 %.*1 минуту назад/);

  now += 30_000;

  const next = await host.app.inject(url);
  const [updated] = parseProviderPluginUsage('codex-reset', next.json());

  assert.equal(next.statusCode, 200);
  assert.equal(localizeProviderPluginResource(updated, 'ru').summary, 'в течение 14 мин');
  assert.equal(localizeProviderPluginResource(updated, 'en').summary, 'within 14m');
  assert.match(updated.note, /2 минуты назад/);
  assert.match(localizeProviderPluginResource(updated, 'en').note, /2 minutes ago/);
  assert.equal(calls, 1, 'пересчёт давности не требует нового запроса к источнику');
  assert.equal(host.signals().length, 1, 'пересчёт текста не меняет снимок источника');
  assert.equal((await host.app.inject('/api/ext/codex-reset/signal')).json().lastReset.at, resetAt);

  now += 14 * 60_000;

  const expired = await host.app.inject(url);
  const [history] = parseProviderPluginUsage('codex-reset', expired.json());

  assert.equal(history.summary, '16 минут назад');
  assert.doesNotMatch(history.note, /93 %/);
  assert.deepEqual(host.requests, [FORECAST, FEED, FORECAST]);
});

test('фоновый тик публикует перенос объявленного срока и обновляет статус без открытия панели', async (t) => {
  const now = Date.parse('2026-11-04T12:00:00Z');
  const alert = structuredClone(forecast.latest_alert);
  const moved = '2026-11-05T12:15:00.000Z';

  t.mock.timers.enable({ apis: ['Date', 'setInterval'], now });

  const host = await fixture(t, async () => Response.json({ ...forecast, latest_alert: alert }));
  const first = await host.app.inject('/api/ext/codex-reset/signal');

  assert.equal(first.json().deadlineAt, alert.window.target_at);
  alert.window.target_at = moved;
  t.mock.timers.tick(60_000);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(host.requests, [FORECAST, FEED, FORECAST]);
  assert.equal(host.signals().length, 2);
  assert.equal(host.signals()[1].data.data.deadlineAt, moved);

  const status = await host.app.inject('/api/ext/codex-reset/status');

  assert.equal(status.json().deadlineAt, moved);
  assert.equal(status.json().deadlineScore, 93);
  assert.equal(host.requests.length, 3);
});

test('параллельные читатели получают один сетевой ответ и одно событие', async (t) => {
  const started = Promise.withResolvers();
  const response = Promise.withResolvers();
  let calls = 0;
  const host = await fixture(t, async () => {
    calls += 1;
    started.resolve();
    await response.promise;

    return Response.json(forecast);
  });

  await host.app.ready();
  await started.promise;

  const reads = Array.from({ length: 3 }, () => host.app.inject('/api/ext/codex-reset/signal'));

  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(host.signals().length, 0);
  response.resolve();

  const results = await Promise.all(reads);

  assert.ok(results.every((entry) => entry.statusCode === 200 && entry.json().chance48h === 50));
  assert.equal(calls, 1);
  assert.equal(host.signals().length, 1);
});

test('выключение отменяет фон до публикации, повторное включение восстанавливает загрузку', async (t) => {
  const started = Promise.withResolvers();
  let calls = 0;
  let aborted = false;
  const host = await fixture(t, async (_url, { signal }) => {
    calls += 1;

    if (calls === 1) {
      started.resolve();
      await new Promise((resolve) => signal.addEventListener('abort', resolve, { once: true }));
      aborted = signal.aborted;
      signal.throwIfAborted();
    }

    return Response.json(forecast);
  });

  await host.app.ready();
  await started.promise;
  assert.equal((await host.toggle(false)).statusCode, 200);
  assert.equal(aborted, true);
  assert.equal(host.signals().length, 0);
  assert.equal((await host.toggle(true)).statusCode, 200);

  const signal = await host.app.inject('/api/ext/codex-reset/signal');

  assert.equal(signal.json().chance24h, 29);
  assert.equal(calls, 2);
  assert.equal(host.signals().length, 1);
});

test('селект в настройках, применение и отказ неизвестному адресу без запроса', async (t) => {
  const host = await fixture(t);
  const card = async () => (await host.app.inject('/api/plugins')).json().plugins
    .find((entry) => entry.id === 'codex-reset');
  const initial = await card();

  assert.deepEqual(initial.settings, [{
    key: 'source',
    label: 'Источник данных',
    type: 'select',
    options: [HOMEPAGE],
    default: HOMEPAGE,
  }]);
  assert.deepEqual(initial.values, { source: HOMEPAGE });
  assert.equal((await host.save({ source: HOMEPAGE })).statusCode, 200);
  assert.equal((await host.save({})).statusCode, 200);

  for (const source of ['https://unlisted.example/', '__proto__', null, [HOMEPAGE]]) {
    const rejected = await host.save({ source });

    assert.equal(rejected.statusCode, 400);
    assert.equal(rejected.json().error, 'unknown_reset_source');
  }

  const status = (await host.app.inject('/api/ext/codex-reset/status')).json();

  assert.deepEqual((await card()).values, { source: HOMEPAGE });
  assert.equal(status.homepage, HOMEPAGE);
  assert.equal(status.banked.lastGrantAt, GRANT_AT);
  assert.deepEqual(host.requests, [FORECAST, FEED]);
});

test('выбранный драйвер, отмена смены и переход на другой источник без старого кэша', async (t) => {
  const alternative = {
    homepage: 'https://other.example/',
    forecast: {
      url: 'https://other.example/stats',
      parse: (data) => ({ chance24h: data.example }),
    },
  };
  const app = Fastify({ logger: false });
  const lifecycle = {};
  const calls = [];
  const events = [];

  drivers.push(alternative);
  t.after(() => drivers.pop());
  t.after(() => app.close());
  app.decorate('pluginSettings', () => ({ source: alternative.homepage }));
  t.mock.method(globalThis, 'fetch', () => {
    throw new Error('Вместо транспорта ядра вызван native fetch');
  });
  await app.register(plugin, {
    lifecycle,
    core: {
      emit: (_name, signal) => events.push(signal),
      /**
       * Другой формат ответа проверяет, что переключился именно разбор данных.
       * Оба варианта должны обращаться только к предоставленному транспорту.
       */
      async fetch(url) {
        calls.push(url);

        if (url === alternative.forecast.url) {
          return Response.json({ example: 7 });
        }

        return Response.json(url === FORECAST ? forecast : feed);
      },
    },
  });

  const other = (await app.inject('/signal')).json();
  const change = { values: { source: HOMEPAGE } };

  assert.equal(other.chance24h, 7);
  assert.equal(other.banked, null);
  assert.equal(other.source, 'other.example');
  await (await lifecycle.prepareChange(change)).rollback();
  assert.equal((await app.inject('/signal')).json().chance24h, 7);
  assert.deepEqual(calls, [alternative.forecast.url]);

  const transition = await lifecycle.prepareChange(change);

  transition.commit();
  assert.equal((await app.inject('/status')).json().chance24h, null);
  await transition.afterCommit();

  const signal = (await app.inject('/signal')).json();

  assert.equal(signal.chance24h, 29);
  assert.equal(signal.banked.lastGrantAt, GRANT_AT);
  assert.deepEqual(calls, [alternative.forecast.url, FORECAST, FEED]);
  assert.deepEqual(events.map((event) => event.homepage), [alternative.homepage, HOMEPAGE]);
});
