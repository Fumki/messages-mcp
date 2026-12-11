// The MCP tools Claude sees. All of them only read the local database, and
// every query skips excluded chats (whose messages are also deleted on disk).
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { db } from './db.js';
import { waState } from './whatsapp.js';
import { dcState } from './discord.js';

const TZ = process.env.DISPLAY_TZ || 'Europe/Paris';
const fmt = new Intl.DateTimeFormat('fr-CH', {
  timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23'
});
const when = ts => {
  const p = Object.fromEntries(fmt.formatToParts(new Date(ts)).map(x => [x.type, x.value]));
  return `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}`;
};
const clip = (s, n = 2000) => (s && s.length > n ? `${s.slice(0, n)}…` : s || '');
const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
const text = t => ({ content: [{ type: 'text', text: t }] });

/** "24h", "7d", "30m", "2w" or an ISO date -> unix ms. */
function parseTime(v) {
  if (v == null || v === '') return null;
  const m = /^(\d+(?:\.\d+)?)\s*(m|min|h|d|j|w|s)$/i.exec(String(v).trim());
  if (m) {
    const n = Number(m[1]);
    const unit = { s: 1e3, m: 6e4, min: 6e4, h: 36e5, d: 864e5, j: 864e5, w: 6048e5 }[m[2].toLowerCase()];
    return Date.now() - n * unit;
  }
  const t = Date.parse(v);
  if (Number.isNaN(t)) throw new Error(`Date non comprise : "${v}". Utilise par ex. "24h", "7d" ou "2026-12-01".`);
  return t;
}

function ftsQuery(q, any) {
  const tokens = (q.match(/"[^"]+"|\S+/g) || [])
    .map(t => (t.startsWith('"') ? t : t.replace(/[^\p{L}\p{N}_@.+-]/gu, '')))
    .filter(t => t && t !== '""')
    .map(t => (t.startsWith('"') ? t : `"${t.replace(/"/g, '')}"*`));
  if (!tokens.length) throw new Error('Recherche vide.');
  return tokens.join(any ? ' OR ' : ' ');
}

const sourceEnum = z.enum(['whatsapp', 'discord']).optional().describe('Limiter à une source.');

function chatLabel(c) {
  if (c.source === 'discord') return `${c.guild_name || 'Discord'} / #${c.name || c.external_id}`;
  return c.name || c.external_id.split('@')[0];
}

const fold = s => String(s ?? '').normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();

/** Finds a chat by its id or by (part of) its name. */
function resolveChat(ref) {
  const byId = db.prepare('SELECT * FROM chats WHERE (id = ? OR external_id = ?) AND is_excluded = 0').get(ref, ref);
  if (byId) return { chat: byId };
  const all = db.prepare('SELECT * FROM chats WHERE is_excluded = 0 ORDER BY last_ts DESC').all();
  const needle = fold(ref);
  const exact = all.filter(c => fold(c.name) === needle || fold(chatLabel(c)) === needle);
  const partial = exact.length ? exact : all.filter(c => fold(chatLabel(c)).includes(needle));
  if (partial.length === 1) return { chat: partial[0] };
  return { candidates: partial.slice(0, 15) };
}

function lineFor(m, withChat = true, withId = false) {
  const who = m.from_me ? 'moi' : (m.sender_name || '?');
  const chat = withChat ? ` [${m.source === 'discord' ? `${m.guild_name} / #${m.chat_name}` : (m.chat_name || m.external_id?.split('@')[0])}]` : '';
  const flags = `${m.edited ? ' (modifié)' : ''}${m.deleted ? ' (supprimé)' : ''}`;
  const id = withId ? ` {${m.id}}` : '';
  return `${when(m.ts)}${chat} ${who}${flags} : ${clip(m.text).replace(/\n/g, '\n    ')}${id}`;
}

const MSG_COLS = `m.id, m.ts, m.source, m.sender_name, m.from_me, m.text, m.edited, m.deleted, m.chat_id,
  c.name AS chat_name, c.guild_name, c.external_id`;

export function buildServer() {
  const server = new McpServer({ name: 'messages-local', version: '1.0.0' });

  server.registerTool('sources_status', {
    title: 'État des sources',
    description: 'Montre si WhatsApp et Discord sont connectés, combien de conversations et de messages sont stockés, et la date du dernier message. Les conversations exclues ne sont jamais comptées.',
    inputSchema: {},
    annotations: READ_ONLY
  }, async () => {
    const rows = db.prepare(`
      SELECT c.source, COUNT(DISTINCT c.id) AS chats, COUNT(m.id) AS messages, MAX(m.ts) AS last
      FROM chats c LEFT JOIN messages m ON m.chat_id = c.id
      WHERE c.is_excluded = 0 GROUP BY c.source`).all();
    const by = Object.fromEntries(rows.map(r => [r.source, r]));
    const line = (name, st, r) =>
      `${name} : ${st}. ${r ? `${r.chats} conversations, ${r.messages} messages, dernier le ${r.last ? when(r.last) : '-'}` : 'rien de stocké'}.`;
    return text([
      line('WhatsApp', waState.status + (waState.lastError ? ` (${waState.lastError})` : ''), by.whatsapp),
      line('Discord', dcState.status + (dcState.user ? ` en tant que ${dcState.user}, ${dcState.guilds} serveurs` : ''), by.discord),
      `Heures affichées en ${TZ}.`
    ].join('\n'));
  });

  server.registerTool('list_chats', {
    title: 'Lister les conversations',
    description: 'Liste les conversations (discussions et groupes WhatsApp, salons et fils Discord), les plus récentes en premier. Utile pour trouver l\'id ou le nom exact d\'une conversation avant get_messages.',
    inputSchema: {
      source: sourceEnum,
      query: z.string().optional().describe('Filtrer par nom (partie du nom, sans casse ni accents).'),
      active_since: z.string().optional().describe('Seulement les conversations actives depuis : "24h", "7d", ou une date ISO.'),
      limit: z.number().int().min(1).max(500).default(50)
    },
    annotations: READ_ONLY
  }, async ({ source, query, active_since, limit }) => {
    const since = parseTime(active_since);
    let rows = db.prepare(`
      SELECT c.*, (SELECT COUNT(*) FROM messages m WHERE m.chat_id = c.id) AS n
      FROM chats c
      WHERE c.is_excluded = 0 AND (@source IS NULL OR c.source = @source) AND (@since IS NULL OR c.last_ts >= @since)
      ORDER BY COALESCE(c.last_ts, 0) DESC`).all({ source: source ?? null, since });
    if (query) rows = rows.filter(c => fold(chatLabel(c)).includes(fold(query)));
    rows = rows.slice(0, limit);
    if (!rows.length) return text('Aucune conversation trouvée.');
    return text(rows.map(c =>
      `${chatLabel(c)} (${c.source}, ${c.kind || '?'}) id=${c.id} — ${c.n} messages, dernier : ${c.last_ts ? when(c.last_ts) : '-'}`
    ).join('\n'));
  });

  server.registerTool('search_messages', {
    title: 'Chercher dans les messages',
    description: 'Recherche plein texte dans tous les messages stockés (accents ignorés, les mots sont cherchés en début de mot). Mets une expression entre guillemets pour la chercher telle quelle. Chaque résultat finit par son id entre accolades, à passer à get_message_context pour voir la discussion autour.',
    inputSchema: {
      query: z.string().min(1).describe('Mots à chercher. Par défaut tous les mots doivent apparaître.'),
      any_word: z.boolean().default(false).describe('true : un seul des mots suffit.'),
      source: sourceEnum,
      chat: z.string().optional().describe('Id ou nom d\'une conversation pour limiter la recherche.'),
      sender: z.string().optional().describe('Partie du nom de l\'expéditeur.'),
      since: z.string().optional().describe('"24h", "7d", ou date ISO.'),
      until: z.string().optional().describe('"24h", "7d", ou date ISO.'),
      limit: z.number().int().min(1).max(200).default(30)
    },
    annotations: READ_ONLY
  }, async ({ query, any_word, source, chat, sender, since, until, limit }) => {
    let chatId = null;
    if (chat) {
      const r = resolveChat(chat);
      if (!r.chat) return text(ambiguous(chat, r.candidates));
      chatId = r.chat.id;
    }
    const rows = db.prepare(`
      SELECT ${MSG_COLS}
      FROM messages_fts f JOIN messages m ON m.rowid = f.rowid JOIN chats c ON c.id = m.chat_id
      WHERE messages_fts MATCH @q AND c.is_excluded = 0
        AND (@source IS NULL OR m.source = @source)
        AND (@chat IS NULL OR m.chat_id = @chat)
        AND (@since IS NULL OR m.ts >= @since) AND (@until IS NULL OR m.ts <= @until)
      ORDER BY m.ts DESC LIMIT @lim`).all({
      q: ftsQuery(query, any_word), source: source ?? null, chat: chatId,
      since: parseTime(since), until: parseTime(until), lim: sender ? limit * 10 : limit
    });
    const filtered = (sender ? rows.filter(m => fold(m.from_me ? 'moi' : m.sender_name).includes(fold(sender))) : rows).slice(0, limit);
    if (!filtered.length) return text('Aucun message trouvé.');
    return text(`${filtered.length} résultat(s), du plus récent au plus ancien :\n` + filtered.map(m => lineFor(m, true, true)).join('\n'));
  });

  server.registerTool('get_messages', {
    title: 'Lire une conversation',
    description: 'Lit les messages d\'une conversation dans l\'ordre chronologique. Par défaut, les derniers messages. Pour remonter plus loin, passe before = la date du plus ancien message reçu.',
    inputSchema: {
      chat: z.string().min(1).describe('Id (ex. "wa:33612345678@s.whatsapp.net", "dc:123...") ou nom de la conversation.'),
      since: z.string().optional().describe('"24h", "7d", ou date ISO.'),
      before: z.string().optional().describe('Date ISO ou relative : messages strictement avant.'),
      limit: z.number().int().min(1).max(500).default(80)
    },
    annotations: READ_ONLY
  }, async ({ chat, since, before, limit }) => {
    const r = resolveChat(chat);
    if (!r.chat) return text(ambiguous(chat, r.candidates));
    const s = parseTime(since);
    const rows = db.prepare(`
      SELECT ${MSG_COLS} FROM messages m JOIN chats c ON c.id = m.chat_id
      WHERE m.chat_id = @chat AND (@since IS NULL OR m.ts >= @since) AND (@before IS NULL OR m.ts < @before)
      ORDER BY m.ts ${s ? 'ASC' : 'DESC'} LIMIT @lim`).all({ chat: r.chat.id, since: s, before: parseTime(before), lim: limit });
    if (!s) rows.reverse();
    if (!rows.length) return text(`Aucun message dans ${chatLabel(r.chat)} pour cette période.`);
    return text(`${chatLabel(r.chat)} (${r.chat.source}) — ${rows.length} messages :\n` + rows.map(m => lineFor(m, false)).join('\n'));
  });

  server.registerTool('get_message_context', {
    title: 'Contexte d\'un message',
    description: 'Montre les messages juste avant et juste après un message trouvé par search_messages.',
    inputSchema: {
      message_id: z.string().min(1).describe('L\'id entre accolades dans un résultat de recherche.'),
      around: z.number().int().min(1).max(100).default(10)
    },
    annotations: READ_ONLY
  }, async ({ message_id, around }) => {
    const m = db.prepare(`SELECT m.* FROM messages m JOIN chats c ON c.id = m.chat_id WHERE m.id = ? AND c.is_excluded = 0`).get(message_id);
    if (!m) return text('Message introuvable.');
    const q = op => db.prepare(`
      SELECT ${MSG_COLS} FROM messages m JOIN chats c ON c.id = m.chat_id
      WHERE m.chat_id = ? AND (m.ts ${op} ? OR (m.ts = ? AND m.id ${op}= ?))
      ORDER BY m.ts ${op === '<' ? 'DESC' : 'ASC'}, m.id LIMIT ?`);
    const beforeRows = q('<').all(m.chat_id, m.ts, m.ts, m.id, around).filter(x => x.id !== m.id).reverse();
    const afterRows = q('>').all(m.chat_id, m.ts, m.ts, m.id, around + 1);
    const chat = db.prepare('SELECT * FROM chats WHERE id = ?').get(m.chat_id);
    const lines = [...beforeRows, ...afterRows].map(x => (x.id === m.id ? `>>> ${lineFor(x, false)}` : lineFor(x, false)));
    return text(`${chatLabel(chat)} :\n${lines.join('\n')}`);
  });

  server.registerTool('recent_messages', {
    title: 'Messages récents',
    description: 'Tout ce qui est arrivé récemment, regroupé par conversation (les plus actives en premier). Idéal pour « qu\'est-ce que j\'ai raté ».',
    inputSchema: {
      since: z.string().default('24h').describe('"6h", "24h", "3d", ou date ISO.'),
      source: sourceEnum,
      include_mine: z.boolean().default(true).describe('Inclure mes propres messages.'),
      per_chat: z.number().int().min(1).max(100).default(15).describe('Messages max par conversation (les plus récents).'),
      max_chats: z.number().int().min(1).max(100).default(30)
    },
    annotations: READ_ONLY
  }, async ({ since, source, include_mine, per_chat, max_chats }) => {
    const s = parseTime(since);
    const chats = db.prepare(`
      SELECT c.*, COUNT(m.id) AS n, MAX(m.ts) AS last FROM messages m JOIN chats c ON c.id = m.chat_id
      WHERE c.is_excluded = 0 AND m.ts >= @s AND (@source IS NULL OR m.source = @source) AND (@mine = 1 OR m.from_me = 0)
      GROUP BY c.id ORDER BY last DESC LIMIT @max`).all({ s, source: source ?? null, mine: include_mine ? 1 : 0, max: max_chats });
    if (!chats.length) return text(`Aucun message depuis ${when(s)}.`);
    const msgs = db.prepare(`
      SELECT ${MSG_COLS} FROM messages m JOIN chats c ON c.id = m.chat_id
      WHERE m.chat_id = @chat AND m.ts >= @s AND (@mine = 1 OR m.from_me = 0) ORDER BY m.ts DESC LIMIT @lim`);
    const blocks = chats.map(c => {
      const rows = msgs.all({ chat: c.id, s, mine: include_mine ? 1 : 0, lim: per_chat }).reverse();
      const more = c.n > rows.length ? ` (${c.n - rows.length} plus anciens non affichés)` : '';
      return `## ${chatLabel(c)} — ${c.n} messages${more} — id=${c.id}\n${rows.map(m => lineFor(m, false)).join('\n')}`;
    });
    return text(`Depuis ${when(s)} :\n\n${blocks.join('\n\n')}`);
  });

  return server;
}

function ambiguous(ref, candidates = []) {
  if (!candidates.length) return `Aucune conversation ne correspond à "${ref}".`;
  return `Plusieurs conversations correspondent à "${ref}", précise avec l'id :\n` +
    candidates.map(c => `- ${chatLabel(c)} (${c.source}) id=${c.id}`).join('\n');
}
