// Decides whether a conversation is excluded, from the rules in config.yaml.
//
// Rule syntax (one string per rule):
//   "+33 6 12 34 56 78"        WhatsApp: a phone number (spaces, +, dashes ignored)
//   "1203630xxxx@g.us"         WhatsApp: a chat id (group or person)
//   "Maman"                    a conversation name, exact (case and accents ignored)
//   "name:Maman"               same, explicit
//   "contains:famille"         any conversation whose name contains this text
//   "id:123456789012345678"    an exact id (Discord channel or WhatsApp chat)
//   "guild:123456789012345678" Discord: a whole server, by id or by name
//   "channel:123456789012345678" Discord: one channel or thread, by id or by name
import { getConfig } from './config.js';

const fold = s => String(s ?? '').normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().trim();
const digits = s => String(s ?? '').replace(/\D/g, '');
const looksLikePhone = s => /^[+\d][\d\s().-]*$/.test(s) && digits(s).length >= 6;

// "+33 6 12..." and "0033 6 12..." are full numbers; "06 12..." is a national
// number, matched against any country code of 1 to 3 digits.
function samePhone(waUser, rule) {
  let d = digits(rule);
  if (d.startsWith('00')) d = d.slice(2);
  if (waUser === d) return true;
  if (d.startsWith('0') && !rule.trim().startsWith('+')) {
    const national = d.slice(1);
    const cc = waUser.length - national.length;
    return cc >= 1 && cc <= 3 && waUser.endsWith(national);
  }
  return false;
}

/**
 * @param {object} chat { source: 'whatsapp'|'discord', external_id, name, guild_id, guild_name, alt_ids? }
 * @returns {string|null} the rule that matched, or null
 */
export function matchExclusion(chat, rules = getConfig().exclude[chat.source] || []) {
  const ids = [chat.external_id, ...(chat.alt_ids || [])].filter(Boolean).map(String);
  const name = fold(chat.name);
  const waUsers = chat.source === 'whatsapp' ? ids.map(id => digits(id.split('@')[0])) : [];

  for (const rule of rules) {
    const m = /^(name|contains|id|guild|channel):(.*)$/i.exec(rule);
    const kind = m ? m[1].toLowerCase() : null;
    const value = (m ? m[2] : rule).trim();
    if (!value) continue;

    switch (kind) {
      case 'name':
        if (name && name === fold(value)) return rule;
        break;
      case 'contains':
        if (name && name.includes(fold(value))) return rule;
        break;
      case 'id':
        if (ids.includes(value)) return rule;
        break;
      case 'guild':
        if (chat.source === 'discord' &&
            (chat.guild_id === value || (chat.guild_name && fold(chat.guild_name) === fold(value)))) return rule;
        break;
      case 'channel':
        if (chat.source === 'discord' && (ids.includes(value) || (name && name === fold(value)))) return rule;
        break;
      default:
        // Bare rule: id, phone number, Discord server id, or exact name.
        if (ids.includes(value)) return rule;
        if (chat.source === 'whatsapp' && looksLikePhone(value) && waUsers.some(u => samePhone(u, value))) return rule;
        if (chat.source === 'discord' && /^\d{15,22}$/.test(value) && chat.guild_id === value) return rule;
        if (name && name === fold(value)) return rule;
    }
  }
  return null;
}
