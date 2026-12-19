import { createSource, drivers } from './src/source.js';
import { providerResources } from './src/providerResources.js';

const PLUGIN_ID = 'codex-reset';
const TICK_MS = 60_000;

function driverFor(homepage) {
  return drivers.find((driver) => driver.homepage === homepage);
}

/**
 * Серверный плагин единого контракта v1 без собственной панели.
 * Работает при закрытых окнах, останавливает сеть и таймер при выключении/замене.
 */
export default async function codexResetPlugin(app, options = {}) {
  const configured = app.pluginSettings?.(PLUGIN_ID)?.source;
  const makeSource = (driver) => createSource({
    fetchImpl: options.core?.fetch,
    ...options.sourceOptions,
    driver,
  });
  let source = makeSource(driverFor(configured));
  let timer = null;
  let enabled = true;
  let closed = false;
  let revision = 0;
  let published = null;

  /**
   * Читает общий кэш и публикует только новый снимок текущего поколения.
   * Одновременные читатели не порождают повторных событий одного результата.
   */
  async function refresh() {
    const current = revision;
    const signal = await source.read();

    if (current !== revision) {
      return source.peek();
    }

    const serialized = JSON.stringify(signal);

    if (!closed && enabled && published !== serialized) {
      options.core?.emit?.('signal', signal);
      published = serialized;
    }

    return signal;
  }

  function backgroundRefresh() {
    void refresh().catch((cause) => app.log.warn({ err: cause }, 'Codex Reset: сбой публикации'));
  }

  /**
   * Проверяем выбор до записи настроек. Смену активируем только после записи,
   * изолируя кэш и незавершённые чтения предыдущего источника.
   */
  async function prepareChange({ values }) {
    if (!values) {
      return;
    }

    const driver = driverFor(values.source);

    if (!driver) {
      throw Object.assign(new Error('Выберите источник данных из списка.'), {
        statusCode: 400,
        code: 'unknown_reset_source',
      });
    }
    if (source.driver === driver) {
      return;
    }

    const previous = source;
    const next = makeSource(driver);

    return {
      commit() {
        revision += 1;
        source = next;
        published = null;
      },
      async rollback() {
        await next.stop();
      },
      async afterCommit() {
        const stopping = previous.stop();

        if (enabled && !closed) {
          backgroundRefresh();
        }

        await stopping;
      },
    };
  }

  /**
   * Минутный тик проверяет TTL, но успешная загрузка выполняется раз в час.
   * Первый запрос не задерживает запуск GrigDesk и не держит процесс открытым.
   */
  function start() {
    if (closed || timer) {
      return;
    }

    enabled = true;
    source.resume();
    timer = setInterval(backgroundRefresh, TICK_MS);
    timer.unref();
    backgroundRefresh();
  }

  /**
   * Закрывает публикацию до ожидания отмены сетевого запроса.
   * Завершившийся позднее читатель не отправит событие выключенного плагина.
   */
  async function stop() {
    enabled = false;
    revision += 1;
    clearInterval(timer);
    timer = null;
    await source.stop();
  }

  if (options.lifecycle) {
    options.lifecycle.prepareChange = prepareChange;
    options.lifecycle.onDisable = stop;
    options.lifecycle.onEnable = start;
  }

  app.addHook('onReady', async () => {
    start();
  });
  app.addHook('onClose', async () => {
    closed = true;
    await stop();
  });

  app.get('/status', async () => ({
    pluginId: PLUGIN_ID,
    api: 1,
    ...source.peek(),
  }));
  app.get('/signal', async () => refresh());
  app.get('/provider-usage', async (request) => ({
    resources: request.query?.providerId === 'codex' ? providerResources(await refresh()) : [],
  }));
}
