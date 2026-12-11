// Entry point: starts the collectors and the MCP endpoint.
import crypto from 'node:crypto';
import pino from 'pino';
import express from 'express';
import { createMcpExpressApp } from '@modelcontextprotocol/sdk/server/express.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { env, loadConfig, onConfigChange, watchConfig, CONFIG_PATH, DATA_DIR } from './config.js';

const log = pino({ level: env.logLevel, base: undefined, timestamp: pino.stdTimeFunctions.isoTime });

loadConfig();
const { reapplyExclusions } = await import('./db.js');
const { buildServer } = await import('./mcp.js');

if (!env.mcpToken || env.mcpToken.length < 32) {
  log.fatal('MCP_TOKEN manquant ou trop court (32 caractères minimum). Génère-en un avec : npm run token');
  process.exit(1);
}

// Apply the exclusion list now and whenever config.yaml changes.
log.info({ excluded: reapplyExclusions(), config: CONFIG_PATH, data: DATA_DIR }, 'exclusions appliquées');
onConfigChange(() => log.info({ excluded: reapplyExclusions() }, 'exclusions ré-appliquées, messages exclus supprimés'));
watchConfig(log);

// ---- HTTP / MCP --------------------------------------------------------------
// The token is what protects the endpoint. A Host check is added only when
// ALLOWED_HOSTS is set (a quick tunnel's address changes, so it is optional).
let app;
if (env.allowedHosts.length) {
  app = createMcpExpressApp({ host: env.host, allowedHosts: [...env.allowedHosts, 'localhost', '127.0.0.1'] });
} else {
  app = express();
  app.use(express.json({ limit: '1mb' }));
}
app.disable('x-powered-by');

const expected = crypto.createHash('sha256').update(env.mcpToken).digest();
function tokenOk(given) {
  if (!given) return false;
  const h = crypto.createHash('sha256').update(String(given)).digest();
  return crypto.timingSafeEqual(h, expected);
}

// Simple per-IP throttle on failed attempts.
const failures = new Map();
function throttled(ip) {
  const f = failures.get(ip);
  return f && f.count >= 20 && Date.now() - f.first < 15 * 60e3;
}
function fail(ip) {
  const f = failures.get(ip);
  if (!f || Date.now() - f.first > 15 * 60e3) failures.set(ip, { count: 1, first: Date.now() });
  else f.count++;
}

function auth(req, res, next) {
  const ip = req.headers['cf-connecting-ip'] || req.ip;
  if (throttled(ip)) return res.status(429).json({ error: 'too many attempts' });
  const bearer = /^Bearer\s+(.+)$/i.exec(req.headers.authorization || '')?.[1];
  if (tokenOk(req.params.token) || tokenOk(bearer)) return next();
  fail(ip);
  log.warn({ ip, path: req.path.replace(/\/mcp\/.+/, '/mcp/***') }, 'accès refusé');
  return res.status(401).json({ error: 'unauthorized' });
}

async function handle(req, res) {
  // Stateless: a fresh server and transport for each request.
  const server = buildServer();
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  res.on('close', () => { transport.close(); server.close(); });
  try {
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  } catch (err) {
    log.error({ err: err.message }, 'erreur MCP');
    if (!res.headersSent) res.status(500).json({ jsonrpc: '2.0', error: { code: -32603, message: 'Internal error' }, id: null });
  }
}

const methodNotAllowed = (_req, res) =>
  res.status(405).json({ jsonrpc: '2.0', error: { code: -32000, message: 'Method not allowed.' }, id: null });

// Two ways in: the token in the URL (for claude.ai custom connectors) or a Bearer header.
app.post('/mcp/:token', auth, handle);
app.post('/mcp', auth, handle);
app.get(['/mcp', '/mcp/:token'], auth, methodNotAllowed);
app.delete(['/mcp', '/mcp/:token'], auth, methodNotAllowed);
app.get('/health', (_req, res) => res.json({ ok: true }));

app.listen(env.port, env.host, () => log.info(`MCP prêt sur http://${env.host}:${env.port}/mcp`));

// ---- Collectors ---------------------------------------------------------------
if (env.whatsappEnabled) {
  const { startWhatsApp } = await import('./whatsapp.js');
  startWhatsApp(log).catch(err => log.error({ err: err.message }, 'WhatsApp n\'a pas démarré'));
} else {
  log.info('WhatsApp désactivé (WHATSAPP_ENABLED=false)');
}

if (env.discordToken) {
  const { startDiscord } = await import('./discord.js');
  startDiscord(env.discordToken, log).catch(err => log.error({ err: err.message }, 'Discord n\'a pas démarré'));
} else {
  log.info('Discord désactivé (pas de DISCORD_TOKEN)');
}

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, async () => {
    log.info('arrêt');
    const { stopWhatsApp } = await import('./whatsapp.js');
    const { stopDiscord } = await import('./discord.js');
    stopWhatsApp();
    stopDiscord();
    const { db } = await import('./db.js');
    db.close();
    process.exit(0);
  });
}
