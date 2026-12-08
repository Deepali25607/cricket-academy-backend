import { db } from './db.js';
import { DEFAULT_CONFIG } from './defaults.js';

export { DEFAULT_CONFIG };

function merge(base, override) {
  if (override == null || typeof override !== 'object' || Array.isArray(override)) return override ?? base;
  const out = { ...base };
  for (const [k, v] of Object.entries(override)) {
    out[k] = base && typeof base[k] === 'object' && !Array.isArray(base[k]) ? merge(base[k], v) : v;
  }
  return out;
}

export function getConfig() {
  const row = db.prepare("SELECT value FROM config WHERE key = 'settings'").get();
  return merge(structuredClone(DEFAULT_CONFIG), row ? JSON.parse(row.value) : {});
}

export function saveConfig(cfg) {
  db.prepare(
    "INSERT INTO config (key, value) VALUES ('settings', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value"
  ).run(JSON.stringify(cfg));
}
