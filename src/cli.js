// Helper commands (run inside the container through messages.sh):
//   chats [texte]       lists conversations with their ids
//   excluded            lists the conversations currently excluded
//   pick                numbered list, type the numbers to exclude
//   add <source> <règle>...  adds rules to config.yaml
import fs from 'node:fs';
import readline from 'node:readline/promises';
import YAML from 'yaml';
import { CONFIG_PATH, loadConfig } from './config.js';

loadConfig();
const { db, reapplyExclusions } = await import('./db.js');
const [cmd, ...rest] = process.argv.slice(2);

const label = c => (c.source === 'discord' ? `${c.guild_name} / #${c.name}` : c.name || c.external_id.split('@')[0]);
const src = s => (s === 'whatsapp' ? 'WhatsApp' : 'Discord ');

/** Adds rules to config.yaml, keeping its comments. */
function addRules(source, rules) {
  const text = fs.existsSync(CONFIG_PATH) ? fs.readFileSync(CONFIG_PATH, 'utf8') : 'exclude:\n  whatsapp: []\n  discord: []\n';
  const doc = YAML.parseDocument(text);
  if (!doc.hasIn(['exclude', source]) || doc.getIn(['exclude', source]) == null) doc.setIn(['exclude', source], doc.createNode([]));
  const list = doc.getIn(['exclude', source]);
  const existing = new Set(list.items.map(i => String(i.value ?? i)));
  let added = 0;
  for (const r of rules) {
    if (!r || existing.has(r)) continue;
    list.add(doc.createNode(r));
    existing.add(r);
    added++;
  }
  list.flow = false;
  fs.writeFileSync(CONFIG_PATH, doc.toString());
  loadConfig();
  reapplyExclusions();
  return added;
}

if (cmd === 'excluded') {
  reapplyExclusions();
  const rows = db.prepare('SELECT * FROM chats WHERE is_excluded = 1 ORDER BY source, name').all();
  if (!rows.length) console.log('Aucune conversation exclue.');
  for (const c of rows) console.log(`${src(c.source)}  ${label(c)}   (règle "${c.excluded_by}")`);
} else if (cmd === 'add') {
  const [source, ...rules] = rest;
  if (!['whatsapp', 'discord'].includes(source) || !rules.length) {
    console.error('Usage : add whatsapp|discord "<règle>" ...');
    process.exit(1);
  }
  console.log(`${addRules(source, rules)} règle(s) ajoutée(s).`);
} else if (cmd === 'pick') {
  const rows = db.prepare(`
    SELECT c.*, (SELECT COUNT(*) FROM messages m WHERE m.chat_id = c.id) AS n
    FROM chats c WHERE c.is_excluded = 0 ORDER BY COALESCE(last_ts, 0) DESC`).all();
  if (!rows.length) {
    console.log('Aucune conversation pour l\'instant. Attends que l\'historique arrive, puis relance.');
  } else {
    rows.forEach((c, i) => console.log(`${String(i + 1).padStart(4)}. ${src(c.source)}  ${label(c)}  (${c.n} msg)`));
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    const answer = await rl.question('\nNuméros à exclure, séparés par des virgules (ex. 3,7,12), ou Entrée pour rien : ');
    rl.close();
    const picked = [...new Set(answer.split(/[\s,;]+/).map(Number).filter(n => n >= 1 && n <= rows.length))].map(n => rows[n - 1]);
    for (const source of ['whatsapp', 'discord']) {
      const chosen = picked.filter(c => c.source === source);
      if (chosen.length) addRules(source, chosen.map(c => `id:${c.external_id}`));
    }
    if (picked.length) {
      console.log('\nExclues, et leurs messages effacés :');
      for (const c of picked) console.log(`  - ${label(c)}`);
    } else {
      console.log('Rien de changé.');
    }
  }
} else {
  const filter = rest.join(' ').toLowerCase();
  const rows = db.prepare(`
    SELECT c.*, (SELECT COUNT(*) FROM messages m WHERE m.chat_id = c.id) AS n
    FROM chats c ORDER BY COALESCE(last_ts, 0) DESC`).all()
    .filter(c => !filter || label(c).toLowerCase().includes(filter));
  for (const c of rows) {
    const tag = c.is_excluded ? ' [EXCLUE]' : '';
    console.log(`${src(c.source)}  ${label(c)}${tag}\n          id: ${c.external_id}${c.guild_id ? `   serveur: ${c.guild_id}` : ''}   (${c.n} messages)`);
  }
  console.log(`\n${rows.length} conversation(s).`);
}
db.close();
