// WhatsApp ingestion through a "linked device" (Baileys). Read only: this file
// never calls a send function. Messages of excluded chats are never stored.
import fs from 'node:fs';
import path from 'node:path';
import qrcode from 'qrcode-terminal';
import makeWASocket, {
  Browsers,
  DisconnectReason,
  fetchLatestBaileysVersion,
  fetchLatestWaWebVersion,
  getContentType,
  isJidBroadcast,
  isJidGroup,
  isJidNewsletter,
  isJidStatusBroadcast,
  isLidUser,
  jidNormalizedUser,
  normalizeMessageContent,
  useMultiFileAuthState
} from 'baileys';
import { DATA_DIR, getConfig } from './config.js';
import { db, editMessageText, insertMessages, markDeleted, upsertChat } from './db.js';

export const waState = { status: 'off', qr: null, me: null, lastError: null, historyMessages: 0 };

const lidToPn = new Map(db.prepare('SELECT lid, pn FROM lid_map').all().map(r => [r.lid, r.pn]));
const saveLid = db.prepare('INSERT INTO lid_map (lid, pn) VALUES (?, ?) ON CONFLICT(lid) DO UPDATE SET pn = excluded.pn');
const saveContact = db.prepare(`
  INSERT INTO contacts (source, id, name, notify) VALUES ('whatsapp', ?, ?, ?)
  ON CONFLICT(source, id) DO UPDATE SET name = COALESCE(excluded.name, contacts.name), notify = COALESCE(excluded.notify, contacts.notify)`);
const getContact = db.prepare("SELECT name, notify FROM contacts WHERE source = 'whatsapp' AND id = ?");

function rememberLid(lid, pn) {
  if (!lid || !pn) return;
  lid = jidNormalizedUser(lid);
  pn = jidNormalizedUser(pn);
  if (lidToPn.get(lid) === pn) return;
  lidToPn.set(lid, pn);
  saveLid.run(lid, pn);
}

/** One id per person: the phone-number form when known, else the LID form. */
function canonical(jid, alt) {
  if (!jid) return jid;
  if (isJidGroup(jid)) return jid;
  jid = jidNormalizedUser(jid);
  if (isLidUser(jid)) {
    if (alt && !isLidUser(alt)) {
      rememberLid(jid, alt);
      return jidNormalizedUser(alt);
    }
    return lidToPn.get(jid) || jid;
  }
  return jid;
}

function altIdsFor(jid) {
  const ids = [];
  for (const [lid, pn] of lidToPn) if (pn === jid) ids.push(lid);
  return ids;
}

function contactName(jid) {
  const c = getContact.get(jid);
  return c?.name || c?.notify || null;
}

function skipJid(jid) {
  const cfg = getConfig().whatsapp;
  if (!jid) return true;
  if (isJidStatusBroadcast(jid)) return !cfg.include_status;
  if (isJidNewsletter(jid)) return !cfg.include_channels;
  if (isJidBroadcast(jid)) return true;
  return false;
}

function ensureChat(jid, name) {
  const group = isJidGroup(jid);
  return upsertChat({
    id: `wa:${jid}`,
    source: 'whatsapp',
    external_id: jid,
    alt_ids: group ? null : altIdsFor(jid),
    name: name || (group ? null : contactName(jid)) || null,
    kind: group ? 'group' : 'dm'
  });
}

/** Turns any WhatsApp message into { kind, text }, or null for things not worth keeping. */
function describe(message) {
  const content = normalizeMessageContent(message);
  if (!content) return null;
  const type = getContentType(content);
  const m = content[type];
  const cap = t => (t ? ` ${t}` : '');
  switch (type) {
    case 'conversation': return { kind: 'text', text: content.conversation };
    case 'extendedTextMessage': return { kind: 'text', text: m.text };
    case 'imageMessage': return { kind: 'image', text: `[photo]${cap(m.caption)}` };
    case 'videoMessage': return { kind: 'video', text: `[vidéo]${cap(m.caption)}` };
    case 'ptvMessage': return { kind: 'video', text: '[vidéo ronde]' };
    case 'audioMessage': return { kind: 'audio', text: m.ptt ? `[vocal ${m.seconds || '?'} s]` : '[audio]' };
    case 'documentMessage': return { kind: 'document', text: `[document: ${m.fileName || m.title || 'fichier'}]${cap(m.caption)}` };
    case 'documentWithCaptionMessage': return describe(m.message);
    case 'stickerMessage': return { kind: 'sticker', text: '[sticker]' };
    case 'locationMessage':
    case 'liveLocationMessage':
      return { kind: 'location', text: `[position ${m.degreesLatitude}, ${m.degreesLongitude}]${cap(m.name || m.address)}` };
    case 'contactMessage': return { kind: 'contact', text: `[contact: ${m.displayName}]` };
    case 'contactsArrayMessage': return { kind: 'contact', text: `[contacts: ${(m.contacts || []).map(c => c.displayName).join(', ')}]` };
    case 'pollCreationMessage':
    case 'pollCreationMessageV2':
    case 'pollCreationMessageV3':
      return { kind: 'poll', text: `[sondage] ${m.name}: ${(m.options || []).map(o => o.optionName).join(' / ')}` };
    case 'eventMessage': return { kind: 'event', text: `[évènement] ${m.name || ''}` };
    case 'buttonsResponseMessage': return { kind: 'text', text: m.selectedDisplayText };
    case 'listResponseMessage': return { kind: 'text', text: m.title };
    case 'templateButtonReplyMessage': return { kind: 'text', text: m.selectedDisplayText };
    default: return null; // reactions, receipts, protocol messages, keys...
  }
}

function toRow(msg) {
  const key = msg.key || {};
  const raw = key.remoteJid;
  if (skipJid(raw)) return null;
  const content = normalizeMessageContent(msg.message);
  const type = content && getContentType(content);

  const chatJid = canonical(raw, key.remoteJidAlt);

  // Edits and deletions arrive as protocol messages.
  if (type === 'protocolMessage') {
    const p = content.protocolMessage;
    const target = p.key?.id && `wa:${chatJid}:${p.key.id}`;
    if (target && p.type === 0) return { after: () => markDeleted(target) }; // REVOKE
    if (target && p.editedMessage) {
      const d = describe(p.editedMessage);
      if (d?.text) return { after: () => editMessageText(target, d.text) };
    }
    return null;
  }
  if (type === 'editedMessage') {
    const inner = content.editedMessage?.message?.protocolMessage;
    if (inner?.key?.id && inner.editedMessage) {
      const d = describe(inner.editedMessage);
      if (d?.text) return { after: () => editMessageText(`wa:${chatJid}:${inner.key.id}`, d.text) };
    }
    return null;
  }

  const d = describe(msg.message);
  if (!d || !d.text) return null;

  const fromMe = !!key.fromMe;
  const senderJid = fromMe
    ? waState.me
    : canonical(isJidGroup(raw) ? key.participant : raw, isJidGroup(raw) ? key.participantAlt : key.remoteJidAlt);
  if (senderJid && msg.pushName && !fromMe) saveContact.run(senderJid, null, msg.pushName);

  const ts = Number(msg.messageTimestamp?.toNumber?.() ?? msg.messageTimestamp ?? 0) * 1000;
  const ctx = content?.[type]?.contextInfo;
  return {
    chatJid,
    row: {
      id: `wa:${chatJid}:${key.id}`,
      chat_id: `wa:${chatJid}`,
      source: 'whatsapp',
      ts: ts || Date.now(),
      sender_id: senderJid || null,
      sender_name: fromMe ? 'moi' : (contactName(senderJid) || msg.pushName || senderJid?.split('@')[0] || null),
      from_me: fromMe,
      kind: d.kind,
      text: d.text,
      reply_to: ctx?.stanzaId ? `wa:${chatJid}:${ctx.stanzaId}` : null
    }
  };
}

function ingest(messages) {
  const rows = [];
  const afterwards = []; // edits and deletions, applied once the batch is stored
  const seenChats = new Map();
  for (const msg of messages) {
    try {
      const r = toRow(msg);
      if (!r) continue;
      if (r.after) { afterwards.push(r.after); continue; }
      if (!seenChats.has(r.chatJid)) seenChats.set(r.chatJid, ensureChat(r.chatJid).excluded);
      if (!seenChats.get(r.chatJid)) rows.push(r.row);
    } catch (err) {
      log?.debug({ err: err.message }, 'message WhatsApp ignoré');
    }
  }
  const stored = insertMessages(rows);
  for (const fn of afterwards) fn();
  return stored;
}

function ingestContacts(contacts = []) {
  for (const c of contacts) {
    if (c.lid && c.phoneNumber) rememberLid(c.lid, c.phoneNumber);
    const jid = canonical(c.id, c.phoneNumber);
    if (!jid || isJidGroup(jid)) continue;
    saveContact.run(jid, c.name || null, c.notify || c.verifiedName || null);
    // Refresh the name of an existing chat; may newly match a name rule.
    if (db.prepare('SELECT 1 FROM chats WHERE id = ?').get(`wa:${jid}`)) ensureChat(jid);
  }
}

function ingestChats(chats = []) {
  for (const c of chats) {
    if (skipJid(c.id)) continue;
    const jid = canonical(c.id);
    ensureChat(jid, c.name || null);
  }
}

let log;
let sock;
let stopping = false;
// WhatsApp cuts "Mac OS Desktop" clients before the QR (code 428), so present as Windows Desktop,
// which still gets the full history. If that keeps failing before any QR, fall back to a plain browser.
let cutsBeforeQr = 0;
let qrSeen = false;
let justPaired = false;
// "browser" once WhatsApp has refused the desktop identity; kept across restarts.
const MODE_FILE = () => path.join(DATA_DIR, 'whatsapp-mode');
const browserMode = () => { try { return fs.readFileSync(MODE_FILE(), 'utf8').trim() === 'browser'; } catch { return false; } };

export async function startWhatsApp(logger) {
  log = logger.child({ src: 'whatsapp' });
  log.info('WhatsApp : démarrage');
  const { state, saveCreds } = await useMultiFileAuthState(path.join(DATA_DIR, 'whatsapp-auth'));
  // WhatsApp refuses clients that announce an old version (code 405), so ask WhatsApp Web for the current one.
  let version;
  const within = (p, ms) => Promise.race([p, new Promise((_, reject) => setTimeout(() => reject(new Error('délai dépassé')), ms))]);
  for (const [name, fetchVersion] of [['web.whatsapp.com', fetchLatestWaWebVersion], ['Baileys', fetchLatestBaileysVersion]]) {
    try {
      const r = await within(fetchVersion(), 8000);
      if (r?.isLatest && r.version) { version = r.version; log.info({ version: version.join('.') }, `version WhatsApp Web lue sur ${name}`); break; }
      log.warn({ err: r?.error?.message || 'inconnue' }, `version WhatsApp Web non lue sur ${name}`);
    } catch (err) {
      log.warn({ err: err.message }, `version WhatsApp Web non lue sur ${name}`);
    }
  }

  const fullHistory = !!getConfig().whatsapp.full_history;
  waState.status = 'connecting';
  log.info('WhatsApp : connexion en cours, le QR code arrive');
  sock = makeWASocket({
    ...(version ? { version } : {}),
    auth: state,
    logger: log.child({ lib: 'baileys' }, { level: 'warn' }),
    browser: browserMode() || (cutsBeforeQr >= 3 && !qrSeen && !state.creds.registered) ? Browsers.windows('Chrome') : Browsers.windows('Desktop'),
    markOnlineOnConnect: false,          // don't show you as "online"
    syncFullHistory: fullHistory,
    shouldSyncHistoryMessage: () => fullHistory,
    getMessage: async () => undefined
  });

  sock.ev.on('creds.update', saveCreds);

  sock.ev.on('connection.update', async ({ connection, lastDisconnect, qr, isNewLogin }) => {
    if (isNewLogin) { justPaired = true; log.info('QR scanné, WhatsApp finalise la liaison'); }
    if (qr) {
      qrSeen = true;
      waState.qr = qr;
      waState.status = 'waiting_for_qr';
      log.info('Scanne ce QR code dans WhatsApp > Appareils connectés > Connecter un appareil :');
      qrcode.generate(qr, { small: true });
    }
    if (connection === 'open') {
      waState.status = 'connected';
      waState.qr = null;
      waState.me = jidNormalizedUser(sock.user?.id);
      justPaired = false;
      if (sock.user?.lid) rememberLid(sock.user.lid, sock.user.id);
      log.info({ me: waState.me }, 'WhatsApp connecté');
      try {
        const groups = await sock.groupFetchAllParticipating();
        for (const g of Object.values(groups)) ensureChat(g.id, g.subject);
      } catch (err) {
        log.warn({ err: err.message }, 'noms des groupes non récupérés');
      }
    }
    if (connection === 'close') {
      const code = lastDisconnect?.error?.output?.statusCode;
      const data = lastDisconnect?.error?.data;
      const detail = data?.tag ? [data.tag, data.attrs?.type || data.attrs?.reason].filter(Boolean).join(' ') : '';
      waState.lastError = [lastDisconnect?.error?.message, detail].filter(Boolean).join(' / ') || null;
      if (code === DisconnectReason.loggedOut && justPaired && !browserMode()) {
        // WhatsApp dropped the desktop identity right after the scan: start over as a plain browser.
        justPaired = false; qrSeen = false; cutsBeforeQr = 0;
        try { fs.writeFileSync(MODE_FILE(), 'browser\n'); } catch {}
        fs.rmSync(path.join(DATA_DIR, 'whatsapp-auth'), { recursive: true, force: true });
        log.warn({ err: waState.lastError }, 'WhatsApp a refusé le mode bureau juste après le scan. Nouveau QR en mode navigateur dans 5 s : rescanne-le');
        if (!stopping) setTimeout(() => startWhatsApp(logger).catch(e => log.error(e)), 5000);
        return;
      }
      if (code === DisconnectReason.loggedOut) {
        waState.status = 'logged_out';
        log.error({ err: waState.lastError }, 'WhatsApp a déconnecté cet appareil. Supprime data/whatsapp-auth puis relance pour rescanner le QR.');
        return;
      }
      waState.status = 'reconnecting';
      if (!qrSeen) {
        cutsBeforeQr++;
        if (cutsBeforeQr === 3) log.warn('WhatsApp refuse le mode bureau, essai en mode navigateur (historique plus court)');
      }
      log.warn({ code, err: waState.lastError }, `WhatsApp coupé (code ${code ?? '?'}), nouvel essai dans 5 s`);
      if (!stopping) setTimeout(() => startWhatsApp(logger).catch(e => log.error(e)), 5000);
    }
  });

  sock.ev.on('messaging-history.set', ({ chats, contacts, messages, lidPnMappings, progress }) => {
    for (const m of lidPnMappings || []) rememberLid(m.lid, m.pn);
    ingestContacts(contacts);
    ingestChats(chats);
    const n = ingest(messages || []);
    waState.historyMessages += n;
    log.info({ stored: n, progress }, 'historique WhatsApp reçu');
  });
  sock.ev.on('lid-mapping.update', m => rememberLid(m.lid, m.pn));
  sock.ev.on('contacts.upsert', ingestContacts);
  sock.ev.on('contacts.update', ingestContacts);
  sock.ev.on('chats.upsert', ingestChats);
  sock.ev.on('groups.upsert', groups => { for (const g of groups) ensureChat(g.id, g.subject); });
  sock.ev.on('groups.update', groups => { for (const g of groups) if (g.subject) ensureChat(g.id, g.subject); });
  sock.ev.on('messages.upsert', ({ messages }) => ingest(messages));
  sock.ev.on('messages.update', updates => {
    for (const { key, update } of updates) {
      if (!key?.id || !key.remoteJid) continue;
      const id = `wa:${canonical(key.remoteJid, key.remoteJidAlt)}:${key.id}`;
      if (update?.message) {
        const inner = normalizeMessageContent(update.message);
        const edited = inner?.editedMessage?.message?.protocolMessage?.editedMessage || inner?.protocolMessage?.editedMessage;
        const d = describe(edited || update.message);
        if (d?.text) editMessageText(id, d.text);
      }
      if (update?.messageStubType === 1) markDeleted(id); // REVOKE stub
    }
  });
}

export function stopWhatsApp() {
  stopping = true;
  try { sock?.end(undefined); } catch { /* ignore */ }
}
