const HOMEPAGE = 'https://codex-reset.com/';
const SOURCE_HOSTS = new Set(['x.com', 'twitter.com', 'openai.com', 'status.openai.com']);
const OBSERVATION_MS = 24 * 60 * 60_000;

/**
 * В ответах API время приходит в UTC. Сверка календарной даты отсекает
 * нормализацию вроде 31 февраля, а проверка формата исключает локальную зону сервера.
 */
function timestamp(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?Z$/.test(value)) {
    return null;
  }

  const at = Date.parse(value);

  if (!Number.isFinite(at) || !new Date(at).toISOString().startsWith(value.slice(0, 19))) {
    return null;
  }

  return at;
}

/**
 * Ссылка на доказательство допускает только HTTPS и известные хосты.
 * Учётные данные, нестандартный порт и похожие имена доменов отбрасываются.
 */
function sourceUrl(value) {
  if (typeof value !== 'string' || value.length > 2048) {
    return null;
  }

  try {
    const url = new URL(value);

    if (url.protocol === 'https:' && SOURCE_HOSTS.has(url.hostname)
      && !url.username && !url.password && !url.port) {
      return url.href;
    }
  } catch {
    return null;
  }

  return null;
}

function chance(value) {
  return Number.isInteger(value) && value >= 0 && value <= 100 ? value : null;
}

function probabilities(values) {
  return {
    chance24h: chance(values?.rounded_24h),
    chance48h: chance(values?.rounded_48h),
  };
}

/**
 * Только last_reset_at относится к состоявшемуся общему сбросу.
 * Ссылку берём из доказательства этого события, текущий анонс может относиться к следующему.
 */
function lastReset(data, now) {
  const at = timestamp(data?.last_reset_at);

  if (at === null || at > now) {
    return null;
  }

  const evidence = Array.isArray(data.evidence)
    ? data.evidence.find((item) => item?.code === 'last_reset')
    : null;
  const url = sourceUrl(evidence?.href);

  return {
    at: new Date(at).toISOString(),
    title: 'Global reset',
    scope: 'global',
    sourceLabel: new URL(url ?? HOMEPAGE).hostname,
    sourceUrl: url,
  };
}

/**
 * Публикуем только явный крайний срок из действующего анонса.
 * Время самого сообщения, обычное окно активности и оценка уверенности сроком не являются.
 */
function announcedDeadline(alert, now) {
  if (alert?.kind !== 'watch' || alert.state !== 'active' || alert.window?.target_kind !== 'deadline') {
    return null;
  }

  const at = timestamp(alert.window.target_at);

  return at !== null && at > now ? new Date(at).toISOString() : null;
}

function alertScore(alert) {
  const score = alert?.score;

  return score === 83 || score === 93 ? score : null;
}

/**
 * На главной показан сигнал совместного прогноза, если такой прогноз есть.
 * Для наблюдения нужен тот же активный анонс общего сброса без явного срока.
 */
function observationStart(data, now) {
  const alert = data.latest_alert;
  const outlook = data.reset_outlook;
  const combined = outlook?.version === 'reset-opportunity-v1' && outlook.scope === 'global_or_new_banked';
  const signal = combined ? outlook.display_signal : data.official_signal;

  if (alert?.kind !== 'watch' || alert.state !== 'active' || alert.window !== null
    || signal?.signal_type !== 'promise' || signal.window != null
    || (combined && signal.reset_type !== 'global')
    || typeof alert.id !== 'string' || !/^\d{1,24}$/.test(alert.id) || alert.id !== signal.tweet_id) {
    return null;
  }

  const at = timestamp(alert.source_at);
  const reset = timestamp(data.last_reset_at);

  if (at === null || at !== timestamp(signal.at) || at > now || now - at >= OBSERVATION_MS
    || (reset !== null && reset >= at)) {
    return null;
  }

  return at;
}

/**
 * Для отдельных анонсов сайт хранит конец наблюдения только в таблице таймера.
 * Берём с главной лишь номер сборки. Из файла читаем JSON, код не исполняем.
 */
async function observation(data, now, read) {
  const start = observationStart(data, now);

  if (start === null) {
    return null;
  }

  const page = await read(HOMEPAGE, 'text/html');
  const build = page.match(/<script\b[^<>]*\ssrc=["']\/assets\/([a-f0-9]{8,64})\/app\.js["']/)?.[1];

  if (!build) {
    return null;
  }

  const url = new URL('/assets/' + build + '/home-countdown.js', HOMEPAGE);
  const text = await read(url.href, 'text/javascript, application/javascript');
  const table = text.match(/\bOBSERVATION_DEADLINES\s*=\s*Object\.freeze\(\s*(\{[^{}]*\})\s*\)/)?.[1];
  const at = table ? timestamp(JSON.parse(table)[data.latest_alert.id]) : null;

  if (at === null || at <= now || at - start > OBSERVATION_MS) {
    return null;
  }

  return {
    endsAt: new Date(at).toISOString(),
    score: alertScore(data.latest_alert),
  };
}

/**
 * Основной прогноз относится к общей квоте. Дополнительный прогноз на главной
 * объединяет общий сброс и новую выдачу в запас. Разность не даёт шанса выдачи.
 */
function parseForecast(data, now) {
  const reset = lastReset(data, now);
  const quota = probabilities(data?.probabilities);
  const outlook = data?.reset_outlook;
  const combined = probabilities(outlook?.probabilities);
  const deadlineAt = announcedDeadline(data?.latest_alert, now);

  if (!reset && quota.chance24h === null && quota.chance48h === null) {
    throw new Error('invalid_page');
  }

  return {
    lastReset: reset,
    ...quota,
    combined: outlook?.scope === 'global_or_new_banked'
      && (combined.chance24h !== null || combined.chance48h !== null) ? combined : null,
    deadlineAt,
    deadlineScore: deadlineAt ? alertScore(data.latest_alert) : null,
  };
}

/**
 * Контрольные аккаунты сайта позволяют отделить наблюдаемую выдачу от анонсов.
 * Сортировка ленты не важна, неизвестные и будущие события не считаем выдачей.
 */
function parseBanked(data, now) {
  if (!Array.isArray(data?.banked_observations)) {
    throw new Error('invalid_page');
  }

  let latest = null;

  for (const entry of data.banked_observations) {
    if (entry?.kind !== 'banked' || entry.source !== 'observed' || entry.banked_state !== 'available') {
      continue;
    }

    const at = timestamp(entry.at);

    if (at !== null && at <= now && (latest === null || at > latest)) {
      latest = at;
    }
  }

  if (data.banked_observations.length && latest === null) {
    throw new Error('invalid_page');
  }

  return {
    lastGrantAt: latest === null ? null : new Date(latest).toISOString(),
    stale: data.stale === true,
  };
}

export const codexReset = {
  homepage: HOMEPAGE,
  forecast: {
    url: new URL('/api/forecast', HOMEPAGE).href,
    parse: parseForecast,
    observation,
  },
  banked: {
    url: new URL('/api/feed', HOMEPAGE).href,
    parse: parseBanked,
  },
};
