export const HOMEPAGE = 'https://codex-reset.com/';
export const FORECAST = HOMEPAGE + 'api/forecast';
export const FEED = HOMEPAGE + 'api/feed';

export const RESET_AT = '2026-10-28T06:29:38.000Z';
export const GRANT_AT = '2026-11-02T03:12:34.000Z';
export const DEADLINE = '2026-11-04T12:15:00.000Z';
export const NOW = Date.parse('2026-11-04T12:00:00Z');

export const forecast = {
  last_reset_at: RESET_AT,
  probabilities: {
    rounded_24h: 29,
    rounded_48h: 50,
    signal_percent: 93,
  },
  reset_outlook: {
    scope: 'global_or_new_banked',
    probabilities: {
      rounded_24h: 40,
      rounded_48h: 65,
    },
  },
  latest_alert: {
    kind: 'watch',
    state: 'active',
    score: 93,
    window: {
      target_kind: 'deadline',
      target_at: DEADLINE,
    },
  },
  evidence: [{
    code: 'last_reset',
    href: 'https://x.com/example/status/1',
  }],
};

export const observation = {
  kind: 'banked',
  source: 'observed',
  banked_state: 'available',
  at: GRANT_AT,
};
export const feed = {
  stale: false,
  banked_observations: [observation],
};
