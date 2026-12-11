// Loads settings from environment variables and config.yaml.
// config.yaml is re-read when it changes, so the exclusion list can be edited live.
import fs from 'node:fs';
import path from 'node:path';
import YAML from 'yaml';

export const DATA_DIR = path.resolve(process.env.DATA_DIR || './data');
export const CONFIG_PATH = path.resolve(process.env.CONFIG_PATH || './config.yaml');

export const env = {
  port: Number(process.env.PORT || 8787),
  host: process.env.HOST || '127.0.0.1',
  mcpToken: process.env.MCP_TOKEN || '',
  // Extra host names allowed in the Host header (your tunnel domain), comma separated.
  allowedHosts: (process.env.ALLOWED_HOSTS || '').split(',').map(s => s.trim()).filter(Boolean),
  discordToken: process.env.DISCORD_TOKEN || '',
  whatsappEnabled: (process.env.WHATSAPP_ENABLED || 'true') !== 'false',
  logLevel: process.env.LOG_LEVEL || 'info'
};

const DEFAULTS = {
  exclude: { whatsapp: [], discord: [] },
  whatsapp: { full_history: true, include_status: false, include_channels: false },
  discord: { backfill_per_channel: 1000, include_threads: true }
};

let current = structuredClone(DEFAULTS);
const listeners = new Set();

function readFile() {
  if (!fs.existsSync(CONFIG_PATH)) return structuredClone(DEFAULTS);
  const raw = YAML.parse(fs.readFileSync(CONFIG_PATH, 'utf8')) || {};
  return {
    exclude: {
      whatsapp: asList(raw.exclude?.whatsapp),
      discord: asList(raw.exclude?.discord)
    },
    whatsapp: { ...DEFAULTS.whatsapp, ...(raw.whatsapp || {}) },
    discord: { ...DEFAULTS.discord, ...(raw.discord || {}) }
  };
}

function asList(v) {
  if (!v) return [];
  return (Array.isArray(v) ? v : [v]).map(x => String(x).trim()).filter(Boolean);
}

export function loadConfig() {
  current = readFile();
  return current;
}

export function getConfig() {
  return current;
}

export function onConfigChange(fn) {
  listeners.add(fn);
}

export function watchConfig(log) {
  let timer = null;
  const reload = () => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      try {
        loadConfig();
        log.info('config.yaml rechargé');
        for (const fn of listeners) fn(current);
      } catch (err) {
        // Keep the previous config if the new file does not parse.
        log.error({ err: err.message }, 'config.yaml illisible, ancienne config conservée');
      }
    }, 300);
  };
  // Polling survives editors that replace the file and Docker bind mounts.
  fs.watchFile(CONFIG_PATH, { interval: 3000 }, (cur, prev) => {
    if (cur.mtimeMs !== prev.mtimeMs) reload();
  });
}
