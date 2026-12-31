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
 * Срок задаёт верхнюю границу ожидания. Округление вверх не даёт показать
 * ноль минут до закрытия окна даже при чтении в последнюю секунду.
 */
function countdown(remaining, locale) {
  const total = Math.ceil(remaining / 60_000);
  const hours = Math.floor(total / 60);
  const minutes = total % 60;
  const ru = locale === 'ru';

  return [
    hours && `${hours}${ru ? ' ч' : 'h'}`,
    minutes && `${minutes}${ru ? ' мин' : 'm'}`,
  ].filter(Boolean).join(' ');
}

/**
 * При действующем анонсе главное значение строки — оставшееся время.
 * Часовой пояс браузера неизвестен серверному плагину, поэтому указываем смещение явно.
 */
function resetText(signal, now, remaining, locale) {
  const ru = locale === 'ru';
  const age = resetAge(signal.lastReset?.at, now, locale);

  if (!remaining) {
    return {
      label: ru ? 'Последний общий сброс' : 'Last global reset',
      summary: age || (ru ? 'Нет данных' : 'No data'),
      note: '',
    };
  }

  const observation = signal.observation;
  // В подписи округляем конец окна вверх. Сам отсчёт сохраняет точность источника.
  const endMinute = Math.ceil((now + remaining) / 60_000) * 60_000;
  const deadline = new Intl.DateTimeFormat(ru ? 'ru' : 'en-GB', {
    day: 'numeric',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
    timeZoneName: 'shortOffset',
  }).format(endMinute);
  const duration = countdown(remaining, locale);
  const value = observation ? observation.score : signal.deadlineScore;
  const score = value == null ? '' : percentage(value);

  if (ru) {
    const time = observation ? 'Конец наблюдения' : 'По анонсу — до';

    return {
      label: observation ? 'До конца наблюдения' : 'Общий сброс квоты',
      summary: observation ? duration : `в течение ${duration}`,
      note: `${time} ${deadline}${score ? ` (оценка сайта ${score})` : ''}.`
        + (age ? ` Предыдущий сброс — ${age}.` : ''),
    };
  }

  const time = observation ? `Observation ends at ${deadline}` : `Announced for ${deadline} or earlier`;

  return {
    label: observation ? 'Observation window ends in' : 'Global quota reset',
    summary: observation ? duration : `within ${duration}`,
    note: `${time}${score ? ` (site estimate ${score})` : ''}.`
      + (age ? ` Previous reset ${age}.` : ''),
  };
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
  const untilDeadline = Date.parse(signal.observation?.endsAt ?? signal.deadlineAt) - now;
  const remaining = !signal.stale && untilDeadline > 0 ? untilDeadline : 0;
  const reset = resource('last-reset', signal,
    resetText(signal, now, remaining, 'ru'),
    resetText(signal, now, remaining, 'en'),
  );
  const forecast = resource('forecast', signal, {
    label: 'Сброс квоты · 24 / 48 ч',
    summary: forecastSummary(signal),
    note: remaining > 0
      ? 'По истории сбросов, без учёта анонса.'
      : 'Оценка модели. Сброс не гарантирован.',
  }, {
    label: 'Quota reset · 24 / 48 h',
    note: remaining > 0
      ? 'The historical estimate excludes the announcement.'
      : 'Model estimate. A reset is not guaranteed.',
  });
  const rows = [reset, forecast];
  const { banked, combined } = signal;

  reset.controls = [{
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
      note: 'Вероятность хотя бы одного события по истории сбросов и выдач.',
    }, {
      label: 'Reset or banked grant · 24 / 48 h',
      note: 'Chance of either event based on past resets and grants.',
    }));
  }

  return rows;
}
