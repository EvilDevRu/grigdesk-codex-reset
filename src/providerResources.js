const relativeFormatters = {
  ru: new Intl.RelativeTimeFormat('ru', { numeric: 'always' }),
  en: new Intl.RelativeTimeFormat('en', { numeric: 'always' }),
};

/**
 * Повторное чтение попапа пересчитывает давность по часам сервера.
 * Кэшированная дата остаётся неизменной, в обоих языках учитывается число.
 */
function resetAge(value, now, locale) {
  const at = typeof value === 'string' ? Date.parse(value) : Number.NaN;
  const elapsed = now - at;

  if (!Number.isFinite(elapsed) || elapsed < 0) {
    return '';
  }

  const minutes = Math.floor(elapsed / 60_000);

  if (minutes === 0) {
    return locale === 'ru' ? 'только что' : 'just now';
  }

  const formatter = relativeFormatters[locale];

  if (minutes >= 24 * 60) {
    return formatter.format(-Math.floor(minutes / (24 * 60)), 'day');
  }
  if (minutes >= 60) {
    return formatter.format(-Math.floor(minutes / 60), 'hour');
  }

  return formatter.format(-minutes, 'minute');
}

function dateLabel(value) {
  return typeof value === 'string' && Number.isFinite(Date.parse(value))
    ? new Date(value).toISOString().slice(0, 16).replace('T', ' ') + ' UTC'
    : '';
}

function percentage(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 100
    ? `${Math.round(value)} %`
    : '—';
}

function forecastSummary(values) {
  return `${percentage(values.chance24h)} / ${percentage(values.chance48h)}`;
}

/**
 * Строка получает свежесть именно своего ресурса. При отказе ленты выдач
 * предупреждение относится только к ней, при отказе прогноза — к обеим оценкам.
 */
function resource(key, snapshot, ru, en) {
  const fetched = dateLabel(snapshot.fetchedAt);
  const staleRu = fetched ? `Данные устарели · получены ${fetched}.` : 'Источник пока недоступен.';
  const staleEn = fetched ? `Stale data · fetched ${fetched}.` : 'Source data is not available yet.';

  return {
    key,
    ...ru,
    note: snapshot.stale ? staleRu : ru.note,
    tone: snapshot.stale ? 'warn' : 'muted',
    translations: {
      en: {
        ...en,
        note: snapshot.stale ? staleEn : en.note,
      },
    },
  };
}

/**
 * Сохраняем две строки общего сброса. Драйвер может дополнить их наблюдениями
 * выдач и совместным прогнозом, всего в слоте допустимо четыре строки.
 */
export function providerResources(signal, now = Date.now()) {
  const deadline = dateLabel(signal.deadlineAt);
  const last = resource('last-reset', signal, {
    label: 'Общий сброс квоты',
    summary: resetAge(signal.lastReset?.at, now, 'ru') || 'Нет данных',
    note: deadline ? `Следующий по анонсу — до ${deadline}.` : '',
  }, {
    label: 'Global quota reset',
    summary: resetAge(signal.lastReset?.at, now, 'en') || 'No data',
    note: deadline ? `Next reset announced for ${deadline} or earlier.` : '',
  });
  const forecast = resource('forecast', signal, {
    label: 'Сброс квоты · 24 / 48 ч',
    summary: forecastSummary(signal),
    note: 'Оценка модели. Сброс не гарантирован.',
  }, {
    label: 'Quota reset · 24 / 48 h',
    note: 'Model estimate. A reset is not guaranteed.',
  });
  const rows = [last, forecast];
  const { banked, combined } = signal;

  last.controls = [{
    id: 'source',
    kind: 'link',
    label: signal.source,
    href: signal.homepage,
  }];

  if (banked) {
    rows.push(resource('banked-grant', banked, {
      label: 'Выдача «банки»',
      summary: resetAge(banked.lastGrantAt, now, 'ru') || 'Нет данных',
      note: 'Сброс в запас. Дата по контрольным аккаунтам сайта.',
    }, {
      label: 'Banked reset granted',
      summary: resetAge(banked.lastGrantAt, now, 'en') || 'No data',
      note: 'Resets saved for later on monitoring accounts.',
    }));
  }

  if (combined) {
    rows.push(resource('combined-forecast', signal, {
      label: 'Сброс или «банка» · 24 / 48 ч',
      summary: forecastSummary(combined),
      note: 'Вероятность хотя бы одного из двух событий.',
    }, {
      label: 'Reset or banked grant · 24 / 48 h',
      note: 'Chance of at least one of the two events.',
    }));
  }

  return rows;
}
