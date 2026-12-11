// Discord ingestion through a bot invited to your servers. Read only: the bot
// asks for no write permission and this file never sends anything.
import { ChannelType, Client, Events, GatewayIntentBits, PermissionFlagsBits } from 'discord.js';
import { getConfig } from './config.js';
import { db, editMessageText, insertMessages, kvGet, kvSet, markDeleted, upsertChat } from './db.js';

export const dcState = { status: 'off', user: null, guilds: 0, backfilled: 0, lastError: null };

const TEXT_TYPES = new Set([
  ChannelType.GuildText,
  ChannelType.GuildAnnouncement,
  ChannelType.GuildVoice,          // voice channels have a text chat
  ChannelType.PublicThread,
  ChannelType.PrivateThread,
  ChannelType.AnnouncementThread
]);

let client;
let log;

function chatFor(channel) {
  const isThread = channel.isThread?.();
  return upsertChat({
    id: `dc:${channel.id}`,
    source: 'discord',
    external_id: channel.id,
    name: channel.name,
    kind: isThread ? 'thread' : 'channel',
    guild_id: channel.guild?.id,
    guild_name: channel.guild?.name,
    parent_name: channel.parent?.name // category, or parent channel of a thread
  });
}

function describe(m) {
  const parts = [];
  if (m.content) parts.push(m.content);
  for (const a of m.attachments?.values?.() || []) parts.push(`[fichier: ${a.name}]`);
  for (const e of m.embeds || []) {
    const t = [e.title, e.description].filter(Boolean).join(' - ');
    if (t) parts.push(`[embed: ${t.slice(0, 500)}]`);
  }
  if (m.stickers?.size) parts.push(`[sticker: ${[...m.stickers.values()].map(s => s.name).join(', ')}]`);
  if (m.poll) parts.push(`[sondage] ${m.poll.question?.text || ''}`);
  return parts.join('\n').trim();
}

function toRow(m) {
  const text = describe(m);
  if (!text) return null;
  return {
    id: `dc:${m.id}`,
    chat_id: `dc:${m.channelId}`,
    source: 'discord',
    ts: m.createdTimestamp,
    sender_id: m.author?.id || null,
    sender_name: m.member?.displayName || m.author?.globalName || m.author?.username || null,
    from_me: m.author?.id && m.author.id === process.env.DISCORD_MY_USER_ID,
    kind: m.attachments?.size ? 'attachment' : 'text',
    text,
    reply_to: m.reference?.messageId ? `dc:${m.reference.messageId}` : null,
    edited: !!m.editedTimestamp
  };
}

function canRead(channel) {
  const me = channel.guild?.members?.me;
  const perms = me && channel.permissionsFor(me);
  return !!perms?.has([PermissionFlagsBits.ViewChannel, PermissionFlagsBits.ReadMessageHistory]);
}

const oldestStored = db.prepare("SELECT id FROM messages WHERE chat_id = ? ORDER BY ts ASC LIMIT 1");
const newestStored = db.prepare("SELECT id FROM messages WHERE chat_id = ? ORDER BY ts DESC LIMIT 1");
const countStored = db.prepare("SELECT COUNT(*) AS n FROM messages WHERE chat_id = ?");

/** Catches up on new messages, then goes back in history up to the configured limit. */
async function backfillChannel(channel) {
  if (!TEXT_TYPES.has(channel.type) || !canRead(channel)) return;
  if (chatFor(channel).excluded) return;
  const chatId = `dc:${channel.id}`;
  const limit = Number(getConfig().discord.backfill_per_channel) || 0;

  // 1. Forward from the newest stored message.
  let after = newestStored.get(chatId)?.id?.slice(3);
  while (after) {
    const batch = await channel.messages.fetch({ after, limit: 100 });
    if (!batch.size) break;
    dcState.backfilled += insertMessages([...batch.values()].map(toRow).filter(Boolean));
    after = [...batch.keys()].reduce((a, b) => (BigInt(a) > BigInt(b) ? a : b));
    if (batch.size < 100) break;
  }

  // 2. Backward until the limit (once a channel reached its start, it is marked done).
  if (kvGet(`dc:done:${channel.id}`)) return;
  let before = oldestStored.get(chatId)?.id?.slice(3);
  while (countStored.get(chatId).n < limit) {
    const batch = await channel.messages.fetch({ limit: 100, ...(before ? { before } : {}) });
    if (!batch.size) { kvSet(`dc:done:${channel.id}`, 1); break; }
    dcState.backfilled += insertMessages([...batch.values()].map(toRow).filter(Boolean));
    before = [...batch.keys()].reduce((a, b) => (BigInt(a) < BigInt(b) ? a : b));
    if (batch.size < 100) { kvSet(`dc:done:${channel.id}`, 1); break; }
  }
}

async function backfillGuild(guild) {
  const channels = await guild.channels.fetch();
  const list = [...channels.values()].filter(Boolean);
  if (getConfig().discord.include_threads) {
    try {
      const { threads } = await guild.channels.fetchActiveThreads();
      list.push(...threads.values());
    } catch (err) {
      log.warn({ guild: guild.name, err: err.message }, 'fils actifs non lus');
    }
  }
  for (const ch of list) {
    try {
      await backfillChannel(ch);
    } catch (err) {
      log.warn({ channel: ch.name, err: err.message }, 'salon non lu');
    }
  }
  log.info({ guild: guild.name }, 'serveur Discord à jour');
}

export async function startDiscord(token, logger) {
  log = logger.child({ src: 'discord' });
  client = new Client({
    intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMessages, GatewayIntentBits.MessageContent]
  });
  dcState.status = 'connecting';

  client.once(Events.ClientReady, async c => {
    dcState.status = 'connected';
    dcState.user = c.user.tag;
    dcState.guilds = c.guilds.cache.size;
    log.info({ bot: c.user.tag, guilds: c.guilds.cache.size }, 'bot Discord connecté');
    for (const guild of c.guilds.cache.values()) await backfillGuild(guild);
  });

  client.on(Events.GuildCreate, guild => {
    dcState.guilds = client.guilds.cache.size;
    log.info({ guild: guild.name }, 'bot ajouté à un serveur');
    backfillGuild(guild).catch(err => log.warn({ err: err.message }, 'rattrapage échoué'));
  });

  client.on(Events.MessageCreate, m => {
    if (!m.guild || !TEXT_TYPES.has(m.channel.type)) return;
    if (chatFor(m.channel).excluded) return;
    const row = toRow(m);
    if (row) insertMessages([row]);
  });
  client.on(Events.MessageUpdate, (_old, m) => {
    if (m.partial || !m.guild) return;
    const text = describe(m);
    if (text) editMessageText(`dc:${m.id}`, text);
  });
  client.on(Events.MessageDelete, m => markDeleted(`dc:${m.id}`));
  client.on(Events.ChannelUpdate, (_o, ch) => { if (TEXT_TYPES.has(ch.type) && ch.guild) chatFor(ch); });
  client.on(Events.ThreadCreate, th => { chatFor(th); });
  client.on(Events.Error, err => { dcState.lastError = err.message; log.error({ err: err.message }, 'erreur Discord'); });

  await client.login(token);
}

export function stopDiscord() {
  try { client?.destroy(); } catch { /* ignore */ }
}
