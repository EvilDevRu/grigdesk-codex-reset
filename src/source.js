import { codexReset } from './drivers/codexReset.js';

export const TTL_MS = 60 * 60_000;
export const TIMEOUT_MS = 15_000;
export const MAX_BYTES = 2 * 1024 * 1024;

// Значение селекта служит ключом. Сеть получает только адреса из кода драйвера.
// Первый драйвер применяется для установок без сохранённого выбора.
export const drivers = [codexReset];

const RETRY_MS = TTL_MS / 10;
const USER_AGENT = 'GrigDesk-Codex-Reset/0.1 (+https://grigdesk.com/)';

/**
 * Читает поток с ограничением по фактическим байтам, включая распакованный ответ.
 * Content-Length используется только для раннего отказа, таймаут охватывает и тело.
 */
async function readJson(response, signal) {
  if (Number(response.headers.get('content-length')) > MAX_BYTES) {
    await response.body?.cancel();

    throw new Error('response_too_large');
  }

  if (!response.body) {
    throw new Error('invalid_page');
  }

  const chunks = [];
  let size = 0;

  for await (const chunk of response.body) {
    signal.throwIfAborted();
    size += chunk.byteLength;

    if (size > MAX_BYTES) {
      throw new Error('response_too_large');
    }

    chunks.push(chunk);
  }

  signal.throwIfAborted();

  try {
    return JSON.parse(Buffer.concat(chunks, size).toString('utf8'));
  } catch {
    throw new Error('invalid_page');
  }
}

/**
 * Ограничение сервера может быть задано числом секунд или датой HTTP.
 * Собственная пауза после ошибки остаётся минимальной и при отсутствии заголовка.
 */
function retryAfter(response, now) {
  const value = response.headers.get('retry-after');

  if (response.status !== 429 || !value) {
    return 0;
  }

  const until = /^\d+$/.test(value) ? now + Number(value) * 1000 : Date.parse(value);

  return Number.isFinite(until) ? until : 0;
}

/**
 * Выдаём только коды контракта, скрывая сообщения транспорта и текст ответа.
 * Изолированный транспорт ядра ограничивает размер ещё до возврата Response.
 */
function errorCode(cause, signal) {
  if (signal.aborted || cause?.name === 'TimeoutError') {
    return 'timeout';
  }
  if (cause?.cause?.code === 'response_too_large') {
    return 'response_too_large';
  }

  const known = ['http_error', 'invalid_page', 'response_too_large'];

  return known.includes(cause?.message) ? cause.message : 'network_error';
}

/**
 * Каждый ресурс драйвера имеет свой кэш, таймаут и паузу после ошибки.
 * Чтение снимка и повторная подписка не инициируют дублирующий сетевой запрос.
 */
function createReader(resource, { fetchImpl, now, timeoutMs }) {
  let good = null;
  let error = null;
  let triedAt = null;
  let nextTry = 0;
  let inflight = null;
  let controller = null;

  /**
   * Возраст вычисляется при чтении, даже если сеть пока не опрашивали.
   * Источник также может сообщить, что его собственная лента уже устарела.
   */
  function peek() {
    return {
      ...good?.parsed,
      fetchedAt: good ? new Date(good.at).toISOString() : null,
      checkedAt: triedAt === null ? null : new Date(triedAt).toISOString(),
      stale: !good || Boolean(error || good.parsed.stale) || now() - good.at >= TTL_MS,
      error,
    };
  }

  /**
   * Отмена принадлежит конкретной попытке. Даже позднее завершение после
   * повторного включения не меняет ни данные, ни паузу следующей попытки.
   */
  async function request(owner) {
    const signal = AbortSignal.any([owner.signal, AbortSignal.timeout(timeoutMs)]);
    let retryAt = 0;

    try {
      const response = await fetchImpl(resource.url, {
        headers: {
          accept: 'application/json',
          'user-agent': USER_AGENT,
        },
        redirect: 'error',
        credentials: 'omit',
        signal,
      });

      if (!response.ok) {
        retryAt = retryAfter(response, now());
        await response.body?.cancel();

        throw new Error('http_error');
      }

      const data = await readJson(response, signal);
      const parsed = resource.parse(data, now());

      signal.throwIfAborted();
      good = {
        at: now(),
        parsed,
      };
      error = null;
      nextTry = good.at + TTL_MS;
    } catch (cause) {
      if (!owner.signal.aborted) {
        error = errorCode(cause, signal);
        nextTry = Math.max(now() + RETRY_MS, retryAt);
      }
    }
  }

  /**
   * Одна общая попытка обслуживает и таймер, и все одновременные чтения.
   * Отменённая попытка освобождает только собственное место.
   */
  async function read() {
    if (inflight || now() < nextTry) {
      return inflight;
    }

    const owner = new AbortController();

    controller = owner;
    triedAt = now();
    inflight = request(owner).finally(() => {
      if (controller === owner) {
        controller = null;
        inflight = null;
      }
    });

    return inflight;
  }

  /**
   * Освобождаем место до ожидания транспорта, чтобы немедленное включение
   * могло начать новый запрос без паузы за отменённую попытку.
   */
  async function stop() {
    const pending = inflight;

    if (controller) {
      triedAt = null;
      controller.abort();
      controller = null;
      inflight = null;
    }

    await pending;
  }

  return {
    read,
    peek,
    stop,
  };
}

/**
 * Сохраняет прежние поля общего сброса в корне снимка. Наблюдения выдач
 * вынесены в banked, чтобы сбой одного ресурса не менял свежесть второго.
 */
export function createSource({
  driver = drivers[0],
  fetchImpl = fetch,
  now = Date.now,
  timeoutMs = TIMEOUT_MS,
} = {}) {
  const options = {
    fetchImpl,
    now,
    timeoutMs,
  };
  const source = new URL(driver.homepage).hostname;
  const forecast = createReader(driver.forecast, options);
  const banked = driver.banked ? createReader(driver.banked, options) : null;
  let stopped = false;

  /**
   * Отдаём копии вложенных данных. Истёкший срок анонса убираем и при чтении
   * ещё свежего кэша, а при сбое проверки не показываем его как действующий.
   */
  function peek() {
    const current = forecast.peek();
    const active = !current.stale && Date.parse(current.deadlineAt) > now();

    return {
      providerId: 'codex',
      source,
      homepage: driver.homepage,
      fetchedAt: current.fetchedAt,
      checkedAt: current.checkedAt,
      stale: current.stale,
      error: current.error,
      lastReset: current.lastReset ? { ...current.lastReset } : null,
      chance24h: current.chance24h ?? null,
      chance48h: current.chance48h ?? null,
      combined: current.combined ? { ...current.combined } : null,
      deadlineAt: active ? current.deadlineAt : null,
      deadlineScore: active ? current.deadlineScore ?? null : null,
      banked: banked ? {
        lastGrantAt: null,
        ...banked.peek(),
      } : null,
    };
  }

  return {
    driver,
    peek,
    async read() {
      if (!stopped) {
        await Promise.all([forecast.read(), banked?.read()]);
      }

      return peek();
    },
    async stop() {
      stopped = true;
      await Promise.all([forecast.stop(), banked?.stop()]);
    },
    resume() {
      stopped = false;
    },
  };
}
