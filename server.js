const fs = require('fs');
const path = require('path');
const http = require('http');
const https = require('https');
const crypto = require('crypto');
const express = require('express');
const { Server } = require('socket.io');
const { DatabaseSync } = require('node:sqlite');

const PORT = process.env.PORT || 3000;
const hashToken = (token) => crypto.createHash('sha256').update(token).digest('hex');
const DEFAULT_TEXT_CHANNELS = ['geral', 'jogos', 'memes'];
const DEFAULT_VOICE_CHANNELS = ['Sala 1', 'Sala 2', 'Sala 3'];
const AFK_TIMEOUT_MS = 30 * 60 * 1000; // tempo sem falar até ir para a sala AFK
const HISTORY_LIMIT = 100;
const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
const IMAGE_TYPES = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp' };
const COLORS = ['#5865f2', '#57f287', '#fee75c', '#eb459e', '#ed4245', '#f47b67', '#3ba55c', '#faa61a'];
// admin: tudo, inclusive dar cargos; mod: gerenciar salas e mover/desconectar pessoas
const ROLES = ['admin', 'mod', 'membro'];

// No Railway, aponta para o Volume montado (o disco do container é apagado a cada deploy)
const DATA_DIR = process.env.DATA_DIR || process.env.RAILWAY_VOLUME_MOUNT_PATH || path.join(__dirname, 'data');
const UPLOAD_DIR = path.join(DATA_DIR, 'uploads');
fs.mkdirSync(UPLOAD_DIR, { recursive: true });

// ---------- banco de dados ----------
const db = new DatabaseSync(path.join(DATA_DIR, 'chat.db'));
db.exec(`
  CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    username TEXT NOT NULL UNIQUE COLLATE NOCASE,
    password_hash TEXT NOT NULL,
    salt TEXT NOT NULL,
    color TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS sessions (
    token TEXT PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id),
    created_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS messages (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    channel TEXT NOT NULL,
    user_id INTEGER NOT NULL REFERENCES users(id),
    text TEXT NOT NULL DEFAULT '',
    image TEXT,
    time INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_messages_channel ON messages(channel, id);
  CREATE TABLE IF NOT EXISTS channels (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    type TEXT NOT NULL,
    name TEXT NOT NULL,
    afk INTEGER NOT NULL DEFAULT 0
  );
  CREATE TABLE IF NOT EXISTS servers (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    owner_id INTEGER REFERENCES users(id),
    invite TEXT UNIQUE,
    created_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS server_members (
    server_id INTEGER NOT NULL REFERENCES servers(id),
    user_id INTEGER NOT NULL REFERENCES users(id),
    role TEXT NOT NULL DEFAULT 'membro',
    PRIMARY KEY (server_id, user_id)
  );
`);

// migrações de bancos criados por versões anteriores
const userColumns = db.prepare('PRAGMA table_info(users)').all().map((c) => c.name);
if (!userColumns.includes('avatar')) db.exec('ALTER TABLE users ADD COLUMN avatar TEXT');
if (!userColumns.includes('role')) db.exec("ALTER TABLE users ADD COLUMN role TEXT NOT NULL DEFAULT 'membro'");
// email é guardado em minúsculas; contas antigas podem não ter
if (!userColumns.includes('email')) db.exec('ALTER TABLE users ADD COLUMN email TEXT');
// sala de espera: conta nova nasce com 0 até um moderador liberar; quem já existia na migração fica liberado
if (!userColumns.includes('approved')) {
  db.exec('BEGIN; ALTER TABLE users ADD COLUMN approved INTEGER NOT NULL DEFAULT 0; UPDATE users SET approved = 1; COMMIT;');
}
// invited_server: convite digitado na sala de espera. Sem ele a pessoa não aparece em fila nenhuma
if (!userColumns.includes('invited_server')) db.exec('ALTER TABLE users ADD COLUMN invited_server INTEGER');
// in_main: é membro do Azilado Chat. Dá para ser liberado só para um servidor secundário
if (!userColumns.includes('in_main')) {
  db.exec('BEGIN; ALTER TABLE users ADD COLUMN in_main INTEGER NOT NULL DEFAULT 0; UPDATE users SET in_main = approved; COMMIT;');
}
db.exec(`
  CREATE UNIQUE INDEX IF NOT EXISTS idx_users_email ON users(email);
  CREATE TABLE IF NOT EXISTS password_resets (
    token_hash TEXT PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id),
    expires_at INTEGER NOT NULL
  );
`);

// sessões: o banco guarda só o hash, para uma cópia do banco ou de um backup não dar acesso às contas.
// A migração troca o token pelo hash sem deslogar ninguém, porque o app continua mandando o mesmo token
if (!db.prepare('PRAGMA table_info(sessions)').all().some((c) => c.name === 'token_hash')) {
  const rows = db.prepare('SELECT token, user_id, created_at FROM sessions').all();
  db.exec('BEGIN');
  try {
    db.exec(`CREATE TABLE sessions_new (
      token_hash TEXT PRIMARY KEY,
      user_id INTEGER NOT NULL REFERENCES users(id),
      created_at INTEGER NOT NULL
    )`);
    const insert = db.prepare('INSERT INTO sessions_new (token_hash, user_id, created_at) VALUES (?, ?, ?)');
    for (const r of rows) insert.run(hashToken(r.token), r.user_id, r.created_at);
    db.exec('DROP TABLE sessions; ALTER TABLE sessions_new RENAME TO sessions; COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

// mensagens: edição, resposta a outra mensagem, reações e banimentos
const messageColumns = db.prepare('PRAGMA table_info(messages)').all().map((c) => c.name);
if (!messageColumns.includes('edited_at')) db.exec('ALTER TABLE messages ADD COLUMN edited_at INTEGER');
if (!messageColumns.includes('reply_to')) db.exec('ALTER TABLE messages ADD COLUMN reply_to INTEGER');
db.exec(`
  CREATE TABLE IF NOT EXISTS reactions (
    message_id INTEGER NOT NULL,
    user_id INTEGER NOT NULL,
    emoji TEXT NOT NULL,
    PRIMARY KEY (message_id, user_id, emoji)
  );
  CREATE INDEX IF NOT EXISTS idx_reactions_message ON reactions(message_id);
  CREATE TABLE IF NOT EXISTS bans (
    server_id INTEGER NOT NULL,
    user_id INTEGER NOT NULL,
    banned_at INTEGER NOT NULL,
    banned_by INTEGER,
    PRIMARY KEY (server_id, user_id)
  );
  CREATE TABLE IF NOT EXISTS mod_log (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    server_id INTEGER NOT NULL,
    actor_id INTEGER NOT NULL,
    action TEXT NOT NULL,
    target_id INTEGER,
    detail TEXT,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_mod_log_server ON mod_log(server_id, id);
`);

// O Azilado Chat é o servidor 1: quem é membro dele tem users.in_main = 1 e o cargo lá fica em users.role.
// Os outros servidores são para quem entrou por convite ou foi liberado neles, com cargos em server_members.
const MAIN_SERVER = 1;
db.prepare('INSERT OR IGNORE INTO servers (id, name, created_at) VALUES (?, ?, ?)').run(MAIN_SERVER, 'Azilado Chat', Date.now());
const channelColumns = db.prepare('PRAGMA table_info(channels)').all().map((c) => c.name);
const serverColumns = db.prepare('PRAGMA table_info(servers)').all().map((c) => c.name);
if (!serverColumns.includes('icon')) db.exec('ALTER TABLE servers ADD COLUMN icon TEXT');
if (!channelColumns.includes('server_id')) {
  db.exec(`ALTER TABLE channels ADD COLUMN server_id INTEGER NOT NULL DEFAULT ${MAIN_SERVER}`);
}

if (!channelColumns.includes('guide')) db.exec('ALTER TABLE channels ADD COLUMN guide INTEGER NOT NULL DEFAULT 0');

// os canais eram fixos no código e as mensagens guardavam o nome do canal; agora guardam o id
if (db.prepare('SELECT COUNT(*) AS n FROM channels').get().n === 0) {
  const insert = db.prepare('INSERT INTO channels (type, name, afk) VALUES (?, ?, ?)');
  const relink = db.prepare('UPDATE messages SET channel = ? WHERE channel = ?');
  for (const name of DEFAULT_TEXT_CHANNELS) {
    const { lastInsertRowid } = insert.run('text', name, 0);
    relink.run(String(lastInsertRowid), name);
  }
  for (const name of DEFAULT_VOICE_CHANNELS) insert.run('voice', name, 0);
  insert.run('voice', 'AFK', 1);
}

// a conta mais antiga vira admin se ninguém for
if (!db.prepare("SELECT 1 FROM users WHERE role = 'admin'").get()) {
  db.exec("UPDATE users SET role = 'admin', approved = 1, in_main = 1 WHERE id = (SELECT MIN(id) FROM users)");
}

// todo servidor tem um canal fixo de instruções: ninguém escreve, renomeia nem apaga
const GUIDE_CHANNEL = 'DJ Squadz';
db.prepare(`
  INSERT INTO channels (type, name, server_id, guide)
  SELECT 'text', ?, s.id, 1 FROM servers s
  WHERE NOT EXISTS (SELECT 1 FROM channels c WHERE c.server_id = s.id AND c.guide = 1)`).run(GUIDE_CHANNEL);
// o nome vem sempre do código: mudar aqui muda nos canais que já existem
db.prepare('UPDATE channels SET name = ? WHERE guide = 1').run(GUIDE_CHANNEL);

const q = {
  userByName: db.prepare('SELECT * FROM users WHERE username = ?'),
  userById: db.prepare('SELECT * FROM users WHERE id = ?'),
  countUsers: db.prepare('SELECT COUNT(*) AS n FROM users'),
  // a lista de pessoas: sem quem espera liberação e sem quem foi banido do Azilado Chat
  allUsers: db.prepare(`SELECT id, username AS name, color, avatar, role, in_main AS main FROM users
    WHERE approved = 1 AND id NOT IN (SELECT user_id FROM bans WHERE server_id = ${MAIN_SERVER})`),
  insertUser: db.prepare('INSERT INTO users (username, email, password_hash, salt, color, role, created_at, approved, in_main) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)'),
  approveUser: db.prepare('UPDATE users SET approved = 1, invited_server = NULL WHERE id = ?'),
  setInvitedServer: db.prepare('UPDATE users SET invited_server = ? WHERE id = ?'),
  setServerInvite: db.prepare('UPDATE servers SET invite = ? WHERE id = ?'),
  unapproveUser: db.prepare('UPDATE users SET approved = 0 WHERE id = ?'),
  addToMain: db.prepare('UPDATE users SET in_main = 1 WHERE id = ?'),
  allMemberships: db.prepare('SELECT user_id, server_id FROM server_members'),
  serverMemberIds: db.prepare('SELECT user_id FROM server_members WHERE server_id = ?'),
  // sem email: ele só volta para a própria pessoa. Recusado no Azilado fica em bans e sai da fila até ser desbanido
  waitingUsers: db.prepare(`SELECT u.id, u.username AS name, u.color, u.created_at AS at, s.id AS serverId, s.name AS serverName
    FROM users u LEFT JOIN servers s ON s.id = u.invited_server
    WHERE (u.approved = 0 OR (u.in_main = 0 AND u.invited_server = ${MAIN_SERVER})) AND u.id NOT IN (SELECT user_id FROM bans WHERE server_id = ?) ORDER BY u.id`),
  userByEmail: db.prepare('SELECT * FROM users WHERE email = ?'),
  updateEmail: db.prepare('UPDATE users SET email = ? WHERE id = ?'),
  insertReset: db.prepare('INSERT INTO password_resets (token_hash, user_id, expires_at) VALUES (?, ?, ?)'),
  resetUser: db.prepare('SELECT u.* FROM password_resets r JOIN users u ON u.id = r.user_id WHERE r.token_hash = ? AND r.expires_at > ?'),
  deleteUserResets: db.prepare('DELETE FROM password_resets WHERE user_id = ?'),
  deleteExpiredResets: db.prepare('DELETE FROM password_resets WHERE expires_at <= ?'),
  // token_hash: nunca passar o token puro para estas consultas, sempre hashToken(token)
  insertSession: db.prepare('INSERT INTO sessions (token_hash, user_id, created_at) VALUES (?, ?, ?)'),
  sessionUser: db.prepare('SELECT u.* FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token_hash = ? AND s.created_at > ?'),
  touchSession: db.prepare('UPDATE sessions SET created_at = ? WHERE token_hash = ?'),
  deleteSession: db.prepare('DELETE FROM sessions WHERE token_hash = ?'),
  deleteOtherSessions: db.prepare('DELETE FROM sessions WHERE user_id = ? AND token_hash <> ?'),
  deleteExpiredSessions: db.prepare('DELETE FROM sessions WHERE created_at <= ?'),
  updateProfile: db.prepare('UPDATE users SET username = ?, avatar = ? WHERE id = ?'),
  updateRole: db.prepare('UPDATE users SET role = ? WHERE id = ?'),
  updatePassword: db.prepare('UPDATE users SET password_hash = ?, salt = ? WHERE id = ?'),
  deleteUserSessions: db.prepare('DELETE FROM sessions WHERE user_id = ?'),
  insertMessage: db.prepare('INSERT INTO messages (channel, user_id, text, image, time, reply_to) VALUES (?, ?, ?, ?, ?, ?)'),
  deleteChannelMessages: db.prepare('DELETE FROM messages WHERE channel = ?'),
  deleteChannelReactions: db.prepare('DELETE FROM reactions WHERE message_id IN (SELECT id FROM messages WHERE channel = ?)'),
  // replyAuthor/replyText: um resumo da mensagem respondida, para mostrar a citação sem outra consulta
  history: db.prepare(`
    SELECT * FROM (
      SELECT m.id, m.text, m.image, m.time, m.edited_at AS editedAt, m.reply_to AS replyTo,
             u.id AS userId, u.username AS author, u.color, u.avatar,
             ru.username AS replyAuthor, r.user_id AS replyUserId, substr(r.text, 1, 120) AS replyText, r.image AS replyImage
      FROM messages m JOIN users u ON u.id = m.user_id
      LEFT JOIN messages r ON r.id = m.reply_to
      LEFT JOIN users ru ON ru.id = r.user_id
      WHERE m.channel = ? ORDER BY m.id DESC LIMIT ?
    ) ORDER BY id ASC`),
  messageById: db.prepare('SELECT id, channel, user_id AS userId, text, image FROM messages WHERE id = ?'),
  messageInChannel: db.prepare(`
    SELECT m.id, m.text, m.image, u.username AS author FROM messages m JOIN users u ON u.id = m.user_id
    WHERE m.id = ? AND m.channel = ?`),
  updateMessage: db.prepare('UPDATE messages SET text = ?, edited_at = ? WHERE id = ?'),
  deleteMessage: db.prepare('DELETE FROM messages WHERE id = ?'),
  deleteMessageReactions: db.prepare('DELETE FROM reactions WHERE message_id = ?'),
  searchMessages: db.prepare(`
    SELECT m.id, m.text, m.image, m.time, u.id AS userId, u.username AS author, u.color
    FROM messages m JOIN users u ON u.id = m.user_id
    WHERE m.channel = ? AND m.text LIKE ? ESCAPE '\\' ORDER BY m.id DESC LIMIT 40`),
  hasReaction: db.prepare('SELECT 1 FROM reactions WHERE message_id = ? AND user_id = ? AND emoji = ?'),
  addReaction: db.prepare('INSERT OR IGNORE INTO reactions (message_id, user_id, emoji) VALUES (?, ?, ?)'),
  removeReaction: db.prepare('DELETE FROM reactions WHERE message_id = ? AND user_id = ? AND emoji = ?'),
  reactionsOf: db.prepare('SELECT emoji, user_id AS userId FROM reactions WHERE message_id = ? ORDER BY rowid'),
  historyBefore: db.prepare(`
    SELECT * FROM (
      SELECT m.id, m.text, m.image, m.time, m.edited_at AS editedAt, m.reply_to AS replyTo,
             u.id AS userId, u.username AS author, u.color, u.avatar,
             ru.username AS replyAuthor, r.user_id AS replyUserId, substr(r.text, 1, 120) AS replyText, r.image AS replyImage
      FROM messages m JOIN users u ON u.id = m.user_id
      LEFT JOIN messages r ON r.id = m.reply_to
      LEFT JOIN users ru ON ru.id = r.user_id
      WHERE m.channel = ? AND m.id < ? ORDER BY m.id DESC LIMIT ?
    ) ORDER BY id ASC`),
  insertModLog: db.prepare('INSERT INTO mod_log (server_id, actor_id, action, target_id, detail, created_at) VALUES (?, ?, ?, ?, ?, ?)'),
  modLogOf: db.prepare(`
    SELECT l.id, l.action, l.detail, l.created_at AS at, a.username AS actor, t.username AS target
    FROM mod_log l LEFT JOIN users a ON a.id = l.actor_id LEFT JOIN users t ON t.id = l.target_id
    WHERE l.server_id = ? ORDER BY l.id DESC LIMIT 100`),
  isBanned: db.prepare('SELECT 1 FROM bans WHERE server_id = ? AND user_id = ?'),
  addBan: db.prepare('INSERT OR REPLACE INTO bans (server_id, user_id, banned_at, banned_by) VALUES (?, ?, ?, ?)'),
  removeBan: db.prepare('DELETE FROM bans WHERE server_id = ? AND user_id = ?'),
  bansOf: db.prepare(`
    SELECT b.user_id AS id, u.username AS name, b.banned_at AS bannedAt
    FROM bans b JOIN users u ON u.id = b.user_id WHERE b.server_id = ? ORDER BY b.banned_at DESC`),
  // o canal de instruções vem por último: quem entra cai no primeiro canal de conversa
  channels: db.prepare('SELECT * FROM channels ORDER BY afk, guide, id'),
  channel: db.prepare('SELECT * FROM channels WHERE id = ?'),
  insertChannel: db.prepare('INSERT INTO channels (type, name, server_id) VALUES (?, ?, ?)'),
  insertGuideChannel: db.prepare("INSERT INTO channels (type, name, server_id, guide) VALUES ('text', ?, ?, 1)"),
  renameChannel: db.prepare('UPDATE channels SET name = ? WHERE id = ?'),
  deleteChannel: db.prepare('DELETE FROM channels WHERE id = ?'),
  countChannels: db.prepare('SELECT COUNT(*) AS n FROM channels WHERE type = ? AND server_id = ? AND guide = 0'),
  serverChannels: db.prepare('SELECT * FROM channels WHERE server_id = ?'),
  deleteServerChannels: db.prepare('DELETE FROM channels WHERE server_id = ?'),
  server: db.prepare('SELECT * FROM servers WHERE id = ?'),
  serverByInvite: db.prepare('SELECT * FROM servers WHERE invite = ?'),
  insertServer: db.prepare('INSERT INTO servers (name, owner_id, invite, created_at) VALUES (?, ?, ?, ?)'),
  renameServer: db.prepare('UPDATE servers SET name = ? WHERE id = ?'),
  setServerIcon: db.prepare('UPDATE servers SET icon = ? WHERE id = ?'),
  deleteServer: db.prepare('DELETE FROM servers WHERE id = ?'),
  memberServerIds: db.prepare('SELECT server_id FROM server_members WHERE user_id = ?'),
  userServers: db.prepare(`
    SELECT s.*, m.role FROM server_members m JOIN servers s ON s.id = m.server_id
    WHERE m.user_id = ? ORDER BY s.id`),
  serverMembers: db.prepare('SELECT user_id, role FROM server_members WHERE server_id = ?'),
  member: db.prepare('SELECT role FROM server_members WHERE server_id = ? AND user_id = ?'),
  addMember: db.prepare('INSERT OR IGNORE INTO server_members (server_id, user_id, role) VALUES (?, ?, ?)'),
  removeMember: db.prepare('DELETE FROM server_members WHERE server_id = ? AND user_id = ?'),
  setMemberRole: db.prepare('UPDATE server_members SET role = ? WHERE server_id = ? AND user_id = ?'),
  deleteMembers: db.prepare('DELETE FROM server_members WHERE server_id = ?'),
  // última mensagem de cada conversa privada da pessoa (o canal é "dm:<menor id>:<maior id>")
  dmList: db.prepare(`
    SELECT channel, time, user_id FROM messages WHERE id IN (
      SELECT MAX(id) FROM messages WHERE channel LIKE ? OR channel LIKE ? GROUP BY channel
    ) ORDER BY id DESC`),
};

function hashPassword(password, salt) {
  return crypto.scryptSync(password, salt, 64).toString('hex');
}

function checkPassword(user, password) {
  const hash = Buffer.from(hashPassword(password, user.salt), 'hex');
  return crypto.timingSafeEqual(hash, Buffer.from(user.password_hash, 'hex'));
}

// ---------- limite de tentativas de login ----------
// conta as senhas erradas por IP e por conta; ao passar do limite, bloqueia até a janela acabar
const LOGIN_WINDOW_MS = 15 * 60 * 1000;
const LOGIN_MAX_PER_IP = 10;
const LOGIN_MAX_PER_ACCOUNT = 20;
const REGISTER_MAX_PER_IP = 5;
// cadastro com nome ou email já usados: sem isso, dava para testar sem limite quais emails têm conta
const REGISTER_CONFLICTS_PER_IP = 15;
// todo login roda o scrypt, que trava o servidor por dezenas de ms: conta os certos também
const LOGIN_ATTEMPTS_PER_IP = 60;
const loginFailures = new Map(); // chave -> { count, until }

function loginBlocked(keys) {
  const now = Date.now();
  const wait = Math.max(0, ...keys.map(([key, max]) => {
    const f = loginFailures.get(key);
    return f && f.until > now && f.count >= max ? f.until - now : 0;
  }));
  return wait && Math.ceil(wait / 60000);
}

function loginFailed(keys) {
  const now = Date.now();
  for (const [key] of keys) {
    const f = loginFailures.get(key);
    if (f && f.until > now) f.count++;
    else loginFailures.set(key, { count: 1, until: now + LOGIN_WINDOW_MS });
  }
}

setInterval(() => {
  const now = Date.now();
  for (const [key, f] of loginFailures) if (f.until <= now) loginFailures.delete(key);
}, LOGIN_WINDOW_MS);

// no Railway o IP real vem no último item do X-Forwarded-For (o que o proxy dele acrescentou)
function clientIp(socket) {
  const fwd = String(socket.handshake.headers['x-forwarded-for'] || '').split(',').pop().trim();
  return fwd || socket.handshake.address;
}

// ---------- TURN ----------
// Só com STUN, quem está em 4G ou atrás de CGNAT às vezes não fecha conexão direta e entra na sala
// sem ouvir ninguém. O TURN repassa o áudio/vídeo nesses casos. Configure no Railway uma das opções:
//   Cloudflare: CF_TURN_KEY_ID e CF_TURN_API_TOKEN (credenciais temporárias, renovadas aqui)
//   Outro serviço (metered.ca, coturn): TURN_URLS (separadas por vírgula), TURN_USERNAME e TURN_CREDENTIAL
const STUN_SERVERS = [{ urls: ['stun:stun.l.google.com:19302', 'stun:stun1.l.google.com:19302'] }];
const TURN_TTL_S = 24 * 60 * 60;
let iceServers = STUN_SERVERS;
async function refreshIceServers() {
  const { CF_TURN_KEY_ID, CF_TURN_API_TOKEN, TURN_URLS, TURN_USERNAME, TURN_CREDENTIAL } = process.env;
  try {
    if (CF_TURN_KEY_ID && CF_TURN_API_TOKEN) {
      const res = await fetch(`https://rtc.live.cloudflare.com/v1/turn/keys/${CF_TURN_KEY_ID}/credentials/generate-ice-servers`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${CF_TURN_API_TOKEN}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ ttl: TURN_TTL_S }),
      });
      if (!res.ok) throw new Error(`Cloudflare respondeu ${res.status}`);
      // a porta 53 é bloqueada pelos navegadores e só atrasa a conexão
      const list = [].concat((await res.json()).iceServers || []).map((s) => ({
        ...s,
        urls: [].concat(s.urls).filter((u) => !/:53(\?|$)/.test(u)),
      }));
      iceServers = [...STUN_SERVERS, ...list.filter((s) => s.urls.length)];
    } else if (TURN_URLS) {
      iceServers = [...STUN_SERVERS, { urls: TURN_URLS.split(',').map((u) => u.trim()), username: TURN_USERNAME, credential: TURN_CREDENTIAL }];
    } else {
      return;
    }
    // quem já está conectado recebe as credenciais novas (as antigas expiram)
    io.to('members').emit('ice-servers', iceServers);
  } catch (err) {
    console.warn('Não foi possível obter o TURN:', err.message);
  }
}
// as credenciais da Cloudflare valem 24 h; renova bem antes
setInterval(refreshIceServers, 6 * 60 * 60 * 1000);

// ---------- recuperação de senha por email ----------
// Configure no Railway: SMTP_HOST, SMTP_PORT, SMTP_USER, SMTP_PASS e opcionalmente MAIL_FROM.
// PUBLIC_URL é o endereço usado no link do email (nunca o Host da requisição, que o cliente pode forjar).
const PUBLIC_URL = (process.env.PUBLIC_URL || 'https://www.squadzgg.com.br').replace(/\/$/, '');
const RESET_TTL_MS = 60 * 60 * 1000;
const RESET_MAX_PER_IP = 5;
const RESET_MAX_PER_EMAIL = 3;
const mailer = process.env.SMTP_HOST && require('nodemailer').createTransport({
  host: process.env.SMTP_HOST,
  port: Number(process.env.SMTP_PORT) || 465,
  secure: (Number(process.env.SMTP_PORT) || 465) === 465,
  auth: { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS },
});

function cleanEmail(email) {
  email = String(email || '').trim().toLowerCase();
  return email.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ? email : null;
}

async function sendResetEmail(user) {
  q.deleteExpiredResets.run(Date.now());
  const token = crypto.randomBytes(32).toString('hex');
  q.insertReset.run(hashToken(token), user.id, Date.now() + RESET_TTL_MS);
  const link = `${PUBLIC_URL}/?reset=${token}`;
  await mailer.sendMail({
    from: process.env.MAIL_FROM || `Squadz <${process.env.SMTP_USER}>`,
    to: user.email,
    subject: 'Redefinir sua senha do Squadz',
    text: `Oi, ${user.username}!\n\nAlguém pediu para redefinir a senha da sua conta no Squadz. Para escolher uma nova senha, abra o link abaixo (vale por 1 hora):\n\n${link}\n\nSe não foi você, é só ignorar este email; sua senha continua a mesma.`,
  });
}

function setPassword(userId, password) {
  const salt = crypto.randomBytes(16).toString('hex');
  q.updatePassword.run(hashPassword(password, salt), salt, userId);
}

// confere os primeiros bytes do arquivo, para ninguém mandar HTML ou outro arquivo fingindo ser imagem
function looksLikeImage(ext, data) {
  const starts = (bytes, at = 0) => bytes.every((b, i) => data[at + i] === b);
  if (ext === 'png') return starts([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  if (ext === 'jpg') return starts([0xff, 0xd8, 0xff]);
  if (ext === 'gif') return starts([0x47, 0x49, 0x46, 0x38]);
  if (ext === 'webp') return starts([0x52, 0x49, 0x46, 0x46]) && starts([0x57, 0x45, 0x42, 0x50], 8);
  return false;
}

function saveImage(image) {
  const ext = IMAGE_TYPES[image.type];
  const data = image.data;
  if (!ext || !Buffer.isBuffer(data) || !looksLikeImage(ext, data)) return { error: 'Formato de imagem não suportado' };
  if (data.length > MAX_IMAGE_BYTES) return { error: 'Imagem maior que 5 MB' };
  const file = crypto.randomBytes(12).toString('hex') + '.' + ext;
  fs.writeFileSync(path.join(UPLOAD_DIR, file), data);
  return { url: '/uploads/' + file };
}

function deleteUpload(url) {
  if (!url || !url.startsWith('/uploads/')) return;
  fs.rm(path.join(UPLOAD_DIR, path.basename(url)), () => {});
}

function validUsername(name) {
  return /^[\p{L}\p{N}_. -]{3,24}$/u.test(name);
}

// a sessão vale por SESSION_TTL_MS desde o último uso; quem fica esse tempo sem abrir o app precisa entrar de novo
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;

function newSession(userId) {
  const token = crypto.randomBytes(32).toString('hex');
  q.insertSession.run(hashToken(token), userId, Date.now());
  return token;
}

setInterval(() => q.deleteExpiredSessions.run(Date.now() - SESSION_TTL_MS), 60 * 60 * 1000);

// cargo da pessoa no servidor, ou null se ela não for membro
function roleIn(userId, serverId) {
  if (!userId || !Number.isInteger(serverId)) return null;
  if (serverId === MAIN_SERVER) {
    const user = q.userById.get(userId);
    return user?.approved && user.in_main ? user.role : null; // na espera, ou liberado só em outro servidor
  }
  return q.member.get(serverId, userId)?.role ?? null;
}

// ids dos servidores em que a pessoa está
function serverIdsFor(userId) {
  const ids = new Set(q.memberServerIds.all(userId).map((m) => m.server_id));
  if (roleIn(userId, MAIN_SERVER)) ids.add(MAIN_SERVER);
  return ids;
}

// ---------- pares separados ----------
// Duas contas que não podem se ver: nem na lista de pessoas, nem na voz, nem nas transmissões, nem nas mensagens.
// Vem da variável PARES_SEPARADOS ("nomeA:nomeB,nomeC:nomeD"), guardada por id no banco para valer mesmo se alguém
// trocar de nome. Só o servidor decide; o app dos dois não sabe que isso existe.
db.exec('CREATE TABLE IF NOT EXISTS separados (a INTEGER NOT NULL, b INTEGER NOT NULL, PRIMARY KEY (a, b))');
const separados = new Map(); // userId -> Set de userIds que ele não enxerga
function loadSeparados() {
  separados.clear();
  for (const par of String(process.env.PARES_SEPARADOS || '').split(',')) {
    const [na, nb] = par.split(':').map((n) => n.trim());
    if (!na || !nb) continue;
    const ua = q.userByName.get(na), ub = q.userByName.get(nb);
    if (ua && ub && ua.id !== ub.id) db.prepare('INSERT OR IGNORE INTO separados (a, b) VALUES (?, ?)').run(Math.min(ua.id, ub.id), Math.max(ua.id, ub.id));
    else console.error('[separados] não achei as duas contas:', na, nb);
  }
  for (const { a, b } of db.prepare('SELECT a, b FROM separados').all()) {
    (separados.get(a) || separados.set(a, new Set()).get(a)).add(b);
    (separados.get(b) || separados.set(b, new Set()).get(b)).add(a);
  }
}
loadSeparados();
const hidden = (a, b) => a !== b && !!separados.get(a)?.has(b);

// quem não tem servidor em comum não fica sabendo que o outro existe (nem quem foi separado de você)
function shareServer(a, b) {
  if (hidden(a, b)) return false;
  const mine = serverIdsFor(a);
  return [...serverIdsFor(b)].some((id) => mine.has(id));
}

// tira o acesso de uma conexão na hora: sai do mapa e de todas as salas, e o evento manda o app recarregar
function cutAccess(id, event) {
  const socket = io.sockets.sockets.get(id);
  if (socket) leaveVoice(socket);
  users.delete(id);
  if (socket) for (const room of socket.rooms) if (room !== id) socket.leave(room);
  io.to(id).emit(event);
}

// senha trocada: quem está conectado com a sessão antiga cai agora, não só quando reconectar
function endSessions(userId, exceptToken = null) {
  let ended = false;
  for (const [id, u] of users) {
    if (u.userId !== userId || u.token === exceptToken) continue;
    cutAccess(id, 'session-ended');
    ended = true;
  }
  if (ended) broadcastState();
}

// conta na mesma situação de quem espera: sem nenhum servidor (saiu, foi banida ou o servidor acabou).
// Volta para a fila; a sessão continua valendo e o app dela recarrega na tela de espera
function requeueIfNoServers(userId) {
  const user = q.userById.get(userId);
  if (!user?.approved || user.in_main || q.memberServerIds.all(userId).length) return;
  q.unapproveUser.run(userId);
  for (const [id, u] of users) {
    if (u.userId === userId) cutAccess(id, 'access-changed');
  }
  pushWaitingUsers();
}

// servidores que a pessoa vê na barra da esquerda
function serversFor(userId) {
  const { name, icon, invite } = q.server.get(MAIN_SERVER);
  const mainRole = roleIn(userId, MAIN_SERVER);
  // o código do Azilado Chat fica só com moderadores e admins
  const main = mainRole ? [{ id: MAIN_SERVER, name, icon, role: mainRole, main: true, invite: isManagerRole(mainRole) ? invite : undefined }] : [];
  const others = q.userServers.all(userId).map((s) => ({
    id: s.id,
    name: s.name,
    role: s.role,
    ownerId: s.owner_id,
    invite: s.invite,
    icon: s.icon,
    members: Object.fromEntries(q.serverMembers.all(s.id).map((m) => [m.user_id, m.role])),
  }));
  return [...main, ...others];
}

// só os canais dos servidores em que a pessoa está
function channelList(userId) {
  const allowed = new Set(serversFor(userId).map((s) => s.id));
  const rows = q.channels.all().filter((c) => allowed.has(c.server_id));
  return {
    text: rows.filter((c) => c.type === 'text').map((c) => ({ id: c.id, name: c.name, serverId: c.server_id, guide: !!c.guide })),
    voice: rows.filter((c) => c.type === 'voice').map((c) => ({ id: c.id, name: c.name, afk: !!c.afk, serverId: c.server_id })),
  };
}

// mensagens privadas: o canal guardado nas mensagens é "dm:<menor id>:<maior id>"
const dmKey = (a, b) => `dm:${Math.min(a, b)}:${Math.max(a, b)}`;
const isDm = (channel) => typeof channel === 'string' && channel.startsWith('dm:');

function deleteChannelMessages(channel) {
  q.deleteChannelReactions.run(channel);
  q.deleteChannelMessages.run(channel);
}

// [{ emoji, userIds }] na ordem em que cada emoji apareceu pela primeira vez
function groupReactions(rows) {
  const map = new Map();
  for (const r of rows) {
    if (!map.has(r.emoji)) map.set(r.emoji, []);
    map.get(r.emoji).push(r.userId);
  }
  return [...map].map(([emoji, userIds]) => ({ emoji, userIds }));
}

function withReactions(list) {
  if (!list.length) return list;
  const rows = db.prepare(`SELECT message_id AS id, emoji, user_id AS userId FROM reactions
    WHERE message_id IN (${list.map(() => '?').join(',')}) ORDER BY rowid`).all(...list.map((m) => m.id));
  const byMessage = new Map();
  for (const r of rows) {
    if (!byMessage.has(r.id)) byMessage.set(r.id, []);
    byMessage.get(r.id).push(r);
  }
  for (const m of list) m.reactions = groupReactions(byMessage.get(m.id) || []);
  return list;
}

const historyFor = (channel) => withReactions(q.history.all(String(channel), HISTORY_LIMIT));

// "more": veio a página cheia, então pode haver mensagens mais antigas
function historyPayload(channel, viewerId = null) {
  const messages = viewerId === null ? historyFor(channel) : visibleMessages(viewerId, historyFor(channel));
  return { channel, messages, more: messages.length >= HISTORY_LIMIT };
}
const HISTORY_PAGE = 50;

// manda para quem está numa sala, menos para quem não pode ver 'fromUserId' (par separado)
function emitRoomUnlessHidden(room, fromUserId, event, payload, except = null) {
  for (const sid of io.sockets.adapter.rooms.get(room) || []) {
    if (sid === except) continue;
    const viewer = users.get(sid);
    if (viewer && hidden(viewer.userId, fromUserId)) continue;
    io.to(sid).emit(event, payload);
  }
}

// o que a pessoa que olha pode ver numa lista de reações / num histórico (par separado some)
const visibleReactions = (viewerId, reactions) => reactions
  .map((r) => ({ ...r, userIds: r.userIds.filter((id) => !hidden(viewerId, id)) })).filter((r) => r.userIds.length);
function visibleMessages(viewerId, list) {
  if (!separados.get(viewerId)?.size) return list;
  return list.filter((m) => !hidden(viewerId, m.userId)).map((m) => {
    const out = { ...m, reactions: visibleReactions(viewerId, m.reactions || []) };
    if (hidden(viewerId, m.replyUserId)) Object.assign(out, { replyTo: null, replyAuthor: null, replyText: null, replyImage: null });
    return out;
  });
}

// quem recebe o que acontece num canal: a sala dele, ou as duas pessoas de uma conversa privada.
// authorId = quem causou o aviso: o par separado dele não recebe
function emitChannel(channel, event, payload, authorId = null) {
  if (isDm(String(channel))) {
    const [, a, b] = String(channel).split(':');
    if (hidden(Number(a), Number(b))) return;
    return io.to('user:' + a).to('user:' + b).emit(event, payload);
  }
  if (authorId === null || !separados.size) return io.to('text:' + channel).emit(event, payload);
  emitRoomUnlessHidden('text:' + channel, authorId, event, payload);
}

// pode usar este canal? (conversa privada: só as duas pessoas; sala: só quem ainda é membro do servidor,
// o que também vale para quem acabou de ser banido)
function canUseChannel(userId, channel) {
  if (isDm(String(channel))) {
    const [, a, b] = String(channel).split(':');
    return (Number(a) === userId || Number(b) === userId) && !hidden(Number(a), Number(b));
  }
  const c = q.channel.get(Number(channel));
  return !!c && c.type === 'text' && !!roleIn(userId, c.server_id);
}

// canal de instruções: só leitura para todo mundo, inclusive admin
const isGuideChannel = (channel) => !isDm(String(channel)) && !!q.channel.get(Number(channel))?.guide;

// o texto fica no código (não no banco) para ninguém poder mudar e para sair sempre atualizado no deploy
function guideContent() {
  const canSearch = !!process.env.YOUTUBE_API_KEY;
  return {
    title: '🎵 Como usar o DJ Squadz',
    intro: 'O DJ Squadz toca música para todo mundo que está na mesma sala de voz.',
    steps: [
      'Entre em uma sala de voz.',
      canSearch
        ? 'Em qualquer canal de texto, digite /tocar e o nome da música ou o link do YouTube.'
        : 'Em qualquer canal de texto, digite /tocar e cole o link do YouTube.',
      'A música abre em um painel acima do chat, para toda a sala. Se já tiver música tocando, a sua entra na fila.',
    ],
    commands: [
      [canSearch ? '/tocar nome ou link' : '/tocar link', 'pede uma música (também vale /play, /p ou /pedir)'],
      ...(canSearch ? [['/tocar link-da-playlist', 'põe a playlist inteira na fila (até 50 músicas; precisa ser pública ou não listada, Mix não vale)']] : []),
      ['/pular', 'passa para a próxima'],
      ['/pausar', 'pausa para a sala toda'],
      ['/continuar', 'volta a tocar'],
      ['/parar', 'para a música e limpa a fila (só admin)'],
      ['/fila', 'abre o painel com a fila'],
    ],
    tips: [
      'O botão 🎵, ao lado da câmera, abre o painel sem precisar digitar nada.',
      'Fechar o painel para a música só para você. A sala continua ouvindo.',
      'O volume do painel é só seu.',
      'O botão do olho esconde o vídeo e deixa só o nome e o som. É só para você.',
      ...(voiceRequestOn() && canSearch ? ['No painel, o botão do microfone pede a música falando: clique, diga o nome e clique de novo (ou espere 7 segundos).'] : []),
      'A sala AFK não tem música.',
    ],
  };
}

const isBanned = (serverId, userId) => !!q.isBanned.get(serverId, userId);

// ---------- sala de espera ----------
// Conta não liberada NÃO entra no mapa "users" nem na sala "members". Como todo handler começa por me(),
// ela fica de fora de tudo por padrão, inclusive de handler novo. Só recebe avisos na sala "espera:<id>".
// SALA_DE_ESPERA=0 libera as contas novas na hora (é o que os testes antigos usam); sem a variável, vale a espera.
const WAITING_ROOM = process.env.SALA_DE_ESPERA !== '0';
const isManagerRole = (role) => role === 'admin' || role === 'mod';
const inviteTries = new Map(); // conta na espera -> tentativas de convite (tooFast)

// a fila que a pessoa pode ver: só quem digitou o convite de um servidor que ela modera, inclusive no
// Azilado Chat. Sem código, a conta não aparece para ninguém. null: não modera nada
function waitingFor(userId) {
  const managed = q.userServers.all(userId).filter((s) => isManagerRole(s.role)).map((s) => s.id);
  if (isManagerRole(roleIn(userId, MAIN_SERVER))) managed.push(MAIN_SERVER);
  if (!managed.length) return null;
  return q.waitingUsers.all(MAIN_SERVER).filter((w) => managed.includes(w.serverId));
}

function pushWaitingUsers() {
  for (const [id, u] of users) {
    const list = waitingFor(u.userId);
    if (list) io.to(id).emit('pending-users', list);
  }
}

// conta que ainda dá para liberar ou recusar: nunca serve para mexer em quem já é membro.
// Inclui quem já foi liberado em outro servidor e pediu para entrar no Azilado com o código de lá
function waitingTarget(userId) {
  const target = Number.isInteger(userId) && q.userById.get(userId);
  if (!target || isBanned(MAIN_SERVER, target.id)) return null;
  return !target.approved || isMainRequest(target) ? target : null;
}

function isMainRequest(user) {
  return !!user.approved && !user.in_main && user.invited_server === MAIN_SERVER;
}

// registro do que moderadores/admins fizeram (banir, desbanir, apagar mensagem de outro, mudar cargo)
function logMod(serverId, actorId, action, targetId = null, detail = '') {
  try {
    q.insertModLog.run(serverId, actorId, action, targetId, String(detail || '').slice(0, 200), Date.now());
  } catch (err) {
    console.error('Falha ao gravar o registro de moderação:', err.message); // não pode atrapalhar a ação em si
  }
}

// limite de velocidade por CONTA: abrir mais conexões não multiplica o limite.
// Mais de "max" ações em "windowMs" é rápido demais. As tentativas barradas também contam, então insistir não adianta.
const accountRates = new Map();
function rateOf(userId) {
  if (!accountRates.has(userId)) accountRates.set(userId, {});
  return accountRates.get(userId);
}
function tooFast(u, key, max, windowMs) {
  const now = Date.now();
  const hits = ((u.rate ||= {})[key] ||= []).filter((t) => now - t < windowMs);
  hits.push(now);
  u.rate[key] = hits;
  return hits.length > max;
}
const TOO_FAST = 'Calma! Você está fazendo isso rápido demais.';

// @nome ou @"nome com espaço": quem foi citado (só quem é membro do servidor), no máximo 10
const MENTION = /(?<![\p{L}\p{N}_])@(?:"([^"\n]{3,24})"|([\p{L}\p{N}_.-]{3,24}))/gu;
function mentionedIds(text, serverId) {
  const ids = new Set();
  let n = 0;
  for (const m of String(text).matchAll(MENTION)) {
    if (++n > 10) break;
    const user = q.userByName.get((m[1] ?? m[2]).replace(/[.-]+$/, ''));
    if (user && roleIn(user.id, serverId)) ids.add(user.id);
  }
  return ids;
}

// quem está em OUTRO canal (ou nas conversas privadas) não recebe a mensagem, mas recebe um aviso leve:
// serve pro contador de não lidas, e pro aviso de menção (aí com o trecho)
function pingOthers(sender, channelId, text) {
  const c = q.channel.get(Number(channelId));
  if (!c) return;
  const mentioned = mentionedIds(text, c.server_id);
  for (const [sid, other] of users) {
    if (other.userId === sender.userId || other.textChannel === channelId || hidden(other.userId, sender.userId)) continue;
    if (!roleIn(other.userId, c.server_id)) continue;
    const mention = mentioned.has(other.userId);
    io.to(sid).emit('channel-ping', {
      channel: Number(channelId), serverId: c.server_id, mention,
      ...(mention ? { author: sender.name, text: String(text).slice(0, 140) } : {}),
    });
  }
}

// ---------- backup do banco ----------
// Cópia consistente do chat.db a cada 6 h, guardando as 7 mais recentes (uma por dia, a do dia é
// reescrita). Protege contra banco corrompido e migração ruim; NÃO contra perder o volume inteiro.
const BACKUP_DIR = path.join(DATA_DIR, 'backups');
function backupDb() {
  fs.mkdirSync(BACKUP_DIR, { recursive: true });
  const file = path.join(BACKUP_DIR, 'chat-' + new Date().toISOString().slice(0, 10) + '.db');
  fs.rmSync(file, { force: true });
  db.exec("VACUUM INTO '" + file.replace(/'/g, "''") + "'");
  const old = fs.readdirSync(BACKUP_DIR).filter((f) => /^chat-\d{4}-\d{2}-\d{2}\.db$/.test(f)).sort().slice(0, -7);
  for (const f of old) fs.rmSync(path.join(BACKUP_DIR, f), { force: true });
  return file;
}
function runBackup() {
  try {
    backupDb();
  } catch (err) {
    console.error('Falha no backup do banco:', err.message);
  }
}
setTimeout(runBackup, 60 * 1000); // pouco depois de subir (cada deploy reinicia o servidor)
setInterval(runBackup, 6 * 60 * 60 * 1000);

// escapa % _ \ para o LIKE tratar o texto digitado como texto
const likePattern = (text) => '%' + String(text).replace(/[\\%_]/g, (c) => '\\' + c) + '%';

const ALLOWED_REACTION = /^(?:\p{Extended_Pictographic}(?:\uFE0F|\u200D\p{Extended_Pictographic}|\p{Emoji_Modifier})*|[\u{1F1E6}-\u{1F1FF}]{2})$/u;

function dmList(userId) {
  return q.dmList.all(`dm:${userId}:%`, `dm:%:${userId}`).flatMap((m) => {
    const [, a, b] = m.channel.split(':').map(Number);
    if (a !== userId && b !== userId) return [];
    const other = q.userById.get(a === userId ? b : a);
    if (!other || hidden(userId, other.id)) return [];
    return [{ userId: other.id, name: other.username, color: other.color, avatar: other.avatar, lastTime: m.time, lastAuthor: m.user_id }];
  });
}

function newInvite() {
  let code;
  do code = crypto.randomBytes(4).toString('hex').toUpperCase();
  while (q.serverByInvite.get(code));
  return code;
}
if (!q.server.get(MAIN_SERVER).invite) q.setServerInvite.run(newInvite(), MAIN_SERVER);

function getChannel(id, type) {
  const c = Number.isInteger(id) && q.channel.get(id);
  return c && c.type === type ? c : null;
}

// texto: minúsculas sem espaços, como no Discord; voz: livre
function cleanChannelName(type, name) {
  name = String(name || '').trim().slice(0, 32);
  if (type === 'text') name = name.toLowerCase().replace(/\s+/g, '-');
  return name;
}

// ---------- servidor HTTP ----------
const app = express();
app.disable('x-powered-by');
// cabeçalhos de segurança: sem farejar tipo de arquivo, sem abrir o site dentro de outro site, HTTPS sempre.
// A CSP só deixa rodar scripts do próprio site (o wasm é a supressão de ruído; o blob: é o relógio da transmissão)
// e só libera de fora as miniaturas e o player do YouTube.
const CSP = [
  "default-src 'self'",
  "script-src 'self' 'wasm-unsafe-eval'",
  "worker-src 'self' blob:",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob: https://i.ytimg.com",
  "media-src 'self' blob:",
  "connect-src 'self'",
  'frame-src https://www.youtube-nocookie.com',
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join('; ');
app.use((req, res, next) => {
  res.set({
    'Content-Security-Policy': CSP,
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'strict-origin-when-cross-origin',
    'Strict-Transport-Security': 'max-age=31536000',
  });
  next();
});
app.use(express.static(path.join(__dirname, 'public')));
// arquivos enviados só podem ser exibidos como imagem, nunca rodar script
app.use('/uploads', express.static(UPLOAD_DIR, {
  maxAge: '7d',
  setHeaders: (res) => res.set('Content-Security-Policy', "default-src 'none'; sandbox"),
}));
// supressão de ruído com IA (RNNoise) usada pelo microfone no navegador
app.use('/vendor/noise', express.static(path.join(__dirname, 'node_modules', '@sapphi-red', 'web-noise-suppressor', 'dist'), { maxAge: '7d' }));

// Política de privacidade (exigida pela Microsoft Store)
app.get('/privacidade', (req, res) => res.sendFile(path.join(__dirname, 'public', 'privacidade.html')));

// Download do app para Windows. Em produção, aponte DESKTOP_DOWNLOAD_URL para onde o
// instalador está hospedado (ex.: GitHub Releases); sem ela, serve o que `npm run dist` copiou para downloads/.
const INSTALLER_PATH = path.join(__dirname, 'downloads', 'Squadz-Setup.exe');
const INSTALLER_VERSION_PATH = path.join(__dirname, 'downloads', 'version.txt');
// versão do instalador, para o botão de download mostrar (gravada pelo `npm run dist`)
app.get('/download/version', (req, res) => {
  const version = process.env.DESKTOP_VERSION || (fs.existsSync(INSTALLER_VERSION_PATH) && fs.readFileSync(INSTALLER_VERSION_PATH, 'utf8').trim());
  res.json({ version: version || null });
});
app.get('/download', (req, res) => {
  if (process.env.DESKTOP_DOWNLOAD_URL) return res.redirect(process.env.DESKTOP_DOWNLOAD_URL);
  if (fs.existsSync(INSTALLER_PATH)) return res.download(INSTALLER_PATH, 'Squadz-Setup.exe');
  res.status(404).send('Instalador ainda não disponível');
});

// App do Android (android/): só abre o site em tela cheia, então publicar o site atualiza todo mundo.
// O APK fica fora do Git como o .exe e vai no envio pelo .railwayignore.
const APK_PATH = path.join(__dirname, 'downloads', 'Squadz.apk');
const APK_VERSION_PATH = path.join(__dirname, 'downloads', 'android-version.txt');
app.get('/download/android', (req, res) => {
  if (fs.existsSync(APK_PATH)) return res.download(APK_PATH, 'Squadz.apk');
  res.status(404).send('App do Android ainda não disponível');
});
app.get('/download/android/version', (req, res) => {
  const version = fs.existsSync(APK_VERSION_PATH) && fs.readFileSync(APK_VERSION_PATH, 'utf8').trim();
  res.json({ version: version || null });
});
// Liga o app do Android ao site (Digital Asset Links). Sem isso o app abre com a barra de endereço do Chrome.
// A digital é da chave em android/keystore/, que NÃO está no Git: perder a chave = não dá para atualizar o app.
const ANDROID_PACKAGE = 'br.com.squadzgg.app';
const ANDROID_CERT_SHA256 = process.env.ANDROID_CERT_SHA256
  || '24:57:90:4B:FD:3E:D3:3E:A9:16:12:7C:99:C7:C7:6E:AD:0F:DA:C9:CD:64:41:DF:8D:64:1E:15:09:F7:E1:97';
app.get('/.well-known/assetlinks.json', (req, res) => {
  res.json([{
    relation: ['delegate_permission/common.handle_all_urls'],
    target: { namespace: 'android_app', package_name: ANDROID_PACKAGE, sha256_cert_fingerprints: [ANDROID_CERT_SHA256] },
  }]);
});

// Se existir cert/key.pem e cert/cert.pem, sobe em HTTPS (necessário para
// microfone e compartilhamento de tela fora do localhost).
const keyPath = path.join(__dirname, 'cert', 'key.pem');
const certPath = path.join(__dirname, 'cert', 'cert.pem');
const useHttps = fs.existsSync(keyPath) && fs.existsSync(certPath);
const server = useHttps
  ? https.createServer({ key: fs.readFileSync(keyPath), cert: fs.readFileSync(certPath) }, app)
  : http.createServer(app);

const io = new Server(server, { pingInterval: 20000, pingTimeout: 45000, maxHttpBufferSize: MAX_IMAGE_BYTES + 64 * 1024 });

// versão do que o navegador roda: muda quando o cliente muda, e o app aberto recarrega sozinho depois do deploy
const APP_VERSION = process.env.APP_VERSION || (() => {
  const hash = crypto.createHash('sha256');
  for (const file of ['index.html', 'app.js', 'style.css']) hash.update(fs.readFileSync(path.join(__dirname, 'public', file)));
  return hash.digest('hex').slice(0, 16);
})();

// conexões abertas por IP: quem nem tem conta não pode abrir milhares
const MAX_SOCKETS_PER_IP = 30;
const socketsPerIp = new Map();
io.use((socket, next) => {
  const ip = clientIp(socket);
  const open = socketsPerIp.get(ip) || 0;
  if (open >= MAX_SOCKETS_PER_IP) return next(new Error('Muitas conexões deste endereço'));
  socketsPerIp.set(ip, open + 1);
  socket.once('disconnect', () => {
    const left = socketsPerIp.get(ip) - 1;
    if (left > 0) socketsPerIp.set(ip, left);
    else socketsPerIp.delete(ip);
  });
  next();
});

// socket.id -> { userId, name, color, avatar, role, textChannel, voiceChannel, muted, deafened, sharing, speaking, lastActive }
const users = new Map();

function voiceState(voiceChannels) {
  const state = Object.fromEntries(voiceChannels.map((c) => [c.id, []]));
  for (const [id, u] of users) {
    if (u.voiceChannel && state[u.voiceChannel]) {
      state[u.voiceChannel].push({
        id, userId: u.userId, name: u.name, color: u.color, avatar: u.avatar,
        muted: u.muted, deafened: u.deafened, sharing: u.sharing, screenId: u.screenId, cameraId: u.cameraId,
      });
    }
  }
  return state;
}

function onlineList() {
  // um usuário pode estar em várias abas; mostra cada conta uma vez
  const seen = new Map();
  for (const u of users.values()) {
    seen.set(u.userId, { id: u.userId, name: u.name, color: u.color, avatar: u.avatar, role: u.role });
  }
  return [...seen.values()];
}

// contas cadastradas que não estão conectadas agora
function offlineList(online) {
  const ids = new Set(online.map((u) => u.id));
  return q.allUsers.all().filter((u) => !ids.has(u.id));
}

// nada disso vai para a tela de login; e cada pessoa só vê as salas de voz dos servidores dela e quem
// tem servidor em comum com ela. "main" diz ao cliente quem aparece na lista do Azilado Chat
function broadcastState() {
  const voiceChannels = q.channels.all().filter((c) => c.type === 'voice');
  const state = voiceState(voiceChannels);
  const serversOf = new Map();
  const add = (userId, serverId) => (serversOf.get(userId) || serversOf.set(userId, new Set()).get(userId)).add(serverId);
  const inMain = new Set();
  for (const row of q.allUsers.all()) if (row.main) { inMain.add(row.id); add(row.id, MAIN_SERVER); }
  for (const m of q.allMemberships.all()) add(m.user_id, m.server_id);
  const withMain = (row) => ({ ...row, main: inMain.has(row.id) });
  const online = onlineList().map(withMain);
  const offline = offlineList(online).map(withMain);
  for (const [id, u] of users) {
    const mine = serversOf.get(u.userId) || new Set();
    const sees = (row) => row.id === u.userId || (!hidden(u.userId, row.id) && [...(serversOf.get(row.id) || [])].some((s) => mine.has(s)));
    io.to(id).emit('voice-state', Object.fromEntries(
      voiceChannels.filter((c) => mine.has(c.server_id)).map((c) => [c.id, state[c.id].filter((p) => !hidden(u.userId, p.userId))])));
    io.to(id).emit('online', online.filter(sees));
    io.to(id).emit('offline', offline.filter(sees));
  }
}

// cada pessoa recebe só os próprios servidores e canais
function broadcastChannels() {
  for (const [id, u] of users) {
    io.to(id).emit('servers', serversFor(u.userId));
    io.to(id).emit('channels', channelList(u.userId));
  }
  broadcastState();
}

// tira as pessoas (ou só uma conta) dos canais de um servidor: ao sair dele ou quando ele é excluído
function kickFromServer(serverId, userId = null) {
  const ids = new Set(q.serverChannels.all(serverId).map((c) => c.id));
  for (const [id, u] of users) {
    if (userId !== null && u.userId !== userId) continue;
    if (ids.has(u.voiceChannel)) io.to(id).emit('move-voice', null);
    if (ids.has(u.textChannel)) {
      io.sockets.sockets.get(id)?.leave('text:' + u.textChannel);
      u.textChannel = null;
    }
  }
}

function leaveVoice(socket) {
  const u = users.get(socket.id);
  if (!u || !u.voiceChannel) return;
  const room = 'voice:' + u.voiceChannel;
  const channel = u.voiceChannel;
  socket.leave(room);
  socket.to(room).emit('peer-left', socket.id);
  u.voiceChannel = null;
  u.sharing = false;
  u.screenId = u.cameraId = null;
  u.speaking = false;
  // o último saiu: a música acaba, a não ser que alguém volte logo
  if (musicRooms.has(channel) && !io.sockets.adapter.rooms.get(room)?.size) {
    setTimeout(() => {
      if (!io.sockets.adapter.rooms.get(room)?.size) musicRooms.delete(channel);
    }, MUSIC_EMPTY_GRACE_MS).unref();
  }
}

// move para a sala AFK quem está em voz há AFK_TIMEOUT_MS sem falar
// (só nos servidores que têm sala AFK, ou seja, o Azilado Chat)
// Exceções: quem está com a câmera ligada ou com o microfone silenciado NÃO vai pro AFK. Quem
// silencia o microfone (ou ensurdece, que também silencia) está ouvindo de propósito, e quem
// está com câmera ligada está presente — não falar não quer dizer que saiu.
setInterval(() => {
  const rows = q.channels.all();
  const now = Date.now();
  for (const [id, u] of users) {
    if (!u.voiceChannel || u.speaking || now - u.lastActive < AFK_TIMEOUT_MS) continue;
    if (u.cameraId || u.muted || u.deafened) continue;
    const c = rows.find((r) => r.id === u.voiceChannel);
    const afk = c && !c.afk && rows.find((r) => r.afk && r.server_id === c.server_id);
    if (afk) io.to(id).emit('move-voice', afk.id);
  }
}, 30 * 1000);

// ---------- DJ Squadz: música por sala de voz ----------
// O servidor não toca nem baixa áudio: guarda a fila e em que ponto a música está, e cada pessoa da sala
// toca no próprio player do YouTube, sincronizado. Fica só na memória: um deploy zera as filas.
const MUSIC_QUEUE_MAX = 50;
const MUSIC_EMPTY_GRACE_MS = 60 * 1000; // sala vazia guarda a fila por um tempo (a pessoa pode ter só caído)
const YT_OEMBED_URL = process.env.YT_OEMBED_URL || 'https://www.youtube.com/oembed';
const YT_SEARCH_URL = process.env.YT_SEARCH_URL || 'https://www.googleapis.com/youtube/v3/search';
const YT_PLAYLIST_URL = process.env.YT_PLAYLIST_URL || 'https://www.googleapis.com/youtube/v3/playlistItems';
const YT_TIMEOUT_MS = 5000;
const MUSIC_NO_SEARCH = 'A busca por nome ainda não está ligada. Cole o link do YouTube.';

// sala de voz -> { current: { seq, videoId, title, by }, startedAt, paused, pausedAt, queue: [{ qid, videoId, title, by }] }
const musicRooms = new Map();
let musicCounter = 0; // numera músicas e itens da fila: quem manda "pular" ou "acabou" diz qual, e aviso atrasado não pula a seguinte
const musicSearchCache = new Map(); // busca custa caro na cota do YouTube (100 por dia): a mesma busca não repete

function musicPosition(m) {
  if (!m.current) return 0;
  return m.paused ? m.pausedAt : (Date.now() - m.startedAt) / 1000;
}

function musicPayload(channel, note = null) {
  const m = musicRooms.get(channel);
  return {
    channel,
    note,
    current: m?.current ? { ...m.current, position: musicPosition(m), paused: m.paused } : null,
    queue: m?.queue ?? [],
  };
}

function musicEmit(channel, note) {
  io.to('voice:' + channel).emit('music-state', musicPayload(channel, note));
}

function musicPlay(m, track) {
  m.current = { seq: ++musicCounter, videoId: track.videoId, title: track.title, by: track.by };
  m.startedAt = Date.now();
  m.paused = false;
  m.pausedAt = 0;
}

// vai para a próxima da fila; acabou a fila, a sala deixa de ter música
function musicAdvance(channel, note) {
  const m = musicRooms.get(channel);
  if (!m) return;
  const next = m.queue.shift();
  if (next) musicPlay(m, next);
  else musicRooms.delete(channel);
  musicEmit(channel, note);
}

// o id de um link do YouTube; null se for link de outra coisa; undefined se o texto nem for link
function youtubeIdFromText(text) {
  if (!/^https?:\/\//i.test(text)) return undefined;
  let url;
  try { url = new URL(text.split(/\s/)[0]); } catch { return null; }
  const host = url.hostname.replace(/^(www|m|music)\./, '');
  let id = null;
  if (host === 'youtu.be') id = url.pathname.slice(1);
  else if (host === 'youtube.com' || host === 'youtube-nocookie.com') {
    id = url.searchParams.get('v') || url.pathname.match(/^\/(?:shorts|embed|live)\/([^/]+)/)?.[1];
  }
  return id && /^[\w-]{11}$/.test(id) ? id : null;
}

// o id de um link de playlist (youtube.com/playlist?list=...). 'mix' = Mix/rádio do YouTube (RD...), que a API não lê;
// null = não é link de playlist. Link de vídeo com &list= continua sendo só o vídeo.
function youtubePlaylistFromText(text) {
  if (!/^https?:\/\//i.test(text)) return null;
  let url;
  try { url = new URL(text.split(/\s/)[0]); } catch { return null; }
  const host = url.hostname.replace(/^(www|m|music)\./, '');
  if (host !== 'youtube.com' || url.pathname !== '/playlist') return null;
  const id = url.searchParams.get('list');
  if (!id || !/^[\w-]{10,64}$/.test(id)) return null;
  return /^RD/.test(id) ? 'mix' : id;
}

// vídeos de uma playlist (os 50 primeiros), pela API do YouTube. 1 unidade de cota por consulta.
async function musicPlaylist(listId) {
  const key = process.env.YOUTUBE_API_KEY;
  if (!key) return { error: MUSIC_NO_SEARCH };
  const params = new URLSearchParams({ part: 'snippet,status', maxResults: '50', playlistId: listId, key });
  try {
    const res = await fetch(`${YT_PLAYLIST_URL}?${params}`, { signal: AbortSignal.timeout(YT_TIMEOUT_MS) });
    if (res.status === 404) return { error: 'Não achei essa playlist. Ela precisa ser pública ou não listada.' };
    if (res.status === 403 || res.status === 429) return { error: 'Não consegui ler a playlist (limite de hoje ou playlist privada).' };
    if (!res.ok) {
      console.error('[música] playlist respondeu', res.status);
      return { error: 'Não consegui ler a playlist agora. Tente de novo.' };
    }
    const data = await res.json();
    const tracks = [];
    for (const it of data?.items || []) {
      const id = it?.snippet?.resourceId?.videoId;
      const title = String(it?.snippet?.title || '');
      if (!/^[\w-]{11}$/.test(id || '') || it?.status?.privacyStatus === 'private' || /^(Deleted|Private) video$/i.test(title)) continue;
      tracks.push({ videoId: id, title: title.replace(/&(?:amp|lt|gt|quot|#39);/g, (e) => HTML_ENTITIES[e]).slice(0, 200) || 'Vídeo do YouTube' });
    }
    if (!tracks.length) return { error: 'Essa playlist não tem vídeos que possam tocar' };
    return { tracks, total: Number(data?.pageInfo?.totalResults) || tracks.length };
  } catch (err) {
    console.error('[música] playlist falhou:', err.name);
    return { error: 'Não consegui ler a playlist agora. Tente de novo.' };
  }
}

// nome do vídeo pelo oEmbed, que não precisa de chave. O YouTube responde erro quando o vídeo não existe ou
// proíbe player fora do site dele; se só a consulta falhar, aceita sem o nome (o player ainda pode tocar).
async function musicLookup(videoId) {
  const watch = 'https://www.youtube.com/watch?v=' + videoId;
  try {
    const res = await fetch(`${YT_OEMBED_URL}?format=json&url=${encodeURIComponent(watch)}`, { signal: AbortSignal.timeout(YT_TIMEOUT_MS) });
    if ([400, 401, 403, 404].includes(res.status)) return { error: 'Esse vídeo não existe ou não pode tocar fora do YouTube' };
    if (res.ok) {
      const title = (await res.json())?.title;
      if (typeof title === 'string' && title) return { videoId, title: title.slice(0, 200) };
    }
  } catch (err) {
    console.error('[música] oEmbed falhou:', err.message);
  }
  return { videoId, title: 'Vídeo do YouTube' };
}

const HTML_ENTITIES = { '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"', '&#39;': "'" };

// busca por nome (precisa de YOUTUBE_API_KEY); a resposta da API vem com o título em HTML
async function musicSearch(query) {
  const key = process.env.YOUTUBE_API_KEY;
  if (!key) return { error: MUSIC_NO_SEARCH };
  const cacheKey = query.toLowerCase();
  if (musicSearchCache.has(cacheKey)) return musicSearchCache.get(cacheKey);
  const params = new URLSearchParams({ part: 'snippet', type: 'video', videoEmbeddable: 'true', maxResults: '1', regionCode: 'BR', q: query, key });
  try {
    const res = await fetch(`${YT_SEARCH_URL}?${params}`, { signal: AbortSignal.timeout(YT_TIMEOUT_MS) });
    if (res.status === 403 || res.status === 429) return { error: 'A busca por nome chegou ao limite de hoje. Cole o link do YouTube.' };
    if (!res.ok) {
      console.error('[música] busca respondeu', res.status); // só o status: a URL leva a chave
      return { error: 'Não consegui buscar agora. Tente de novo ou cole o link.' };
    }
    const item = (await res.json())?.items?.[0];
    if (!item?.id?.videoId) return { error: 'Não encontrei essa música' };
    const title = String(item.snippet?.title || 'Vídeo do YouTube').replace(/&(?:amp|lt|gt|quot|#39);/g, (e) => HTML_ENTITIES[e]);
    const found = { videoId: item.id.videoId, title: title.slice(0, 200) };
    if (musicSearchCache.size >= 500) musicSearchCache.delete(musicSearchCache.keys().next().value);
    musicSearchCache.set(cacheKey, found);
    return found;
  } catch (err) {
    console.error('[música] busca falhou:', err.name);
    return { error: 'Não consegui buscar agora. Tente de novo ou cole o link.' };
  }
}

// ---------- pedido de música por voz ----------
// Transcrição pelo Whisper da Cloudflare (Workers AI). Precisa de CF_ACCOUNT_ID e CF_AI_TOKEN (token com
// permissão "Workers AI: Read"); sem eles o botão do microfone nem aparece. CF_AI_URL troca o endereço nos testes.
const STT_MAX_BYTES = 320 * 1024; // ~10 s de WAV 16 kHz mono 16 bits; o app manda no máximo 7 s
const STT_TIMEOUT_MS = 15000;
function voiceRequestOn() { return !!(process.env.CF_ACCOUNT_ID && process.env.CF_AI_TOKEN); }

function isWav(audio) {
  return Buffer.isBuffer(audio) && audio.length > 1000 && audio.length <= STT_MAX_BYTES
    && audio.toString('latin1', 0, 4) === 'RIFF' && audio.toString('latin1', 8, 12) === 'WAVE';
}

async function transcribe(audio) {
  const url = process.env.CF_AI_URL
    || `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(process.env.CF_ACCOUNT_ID)}/ai/run/@cf/openai/whisper-large-v3-turbo`;
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { Authorization: `Bearer ${process.env.CF_AI_TOKEN}`, 'Content-Type': 'application/json' },
      // o texto inicial puxa a transcrição para nomes de música e artista, em português ou inglês
      body: JSON.stringify({ audio: audio.toString('base64'), task: 'transcribe', vad_filter: true, initial_prompt: 'Pedido de música do YouTube: nome da música e do artista.' }),
      signal: AbortSignal.timeout(STT_TIMEOUT_MS),
    });
    if (res.status === 429) return { error: 'O pedido por voz chegou ao limite de hoje. Digite o nome.' };
    if (!res.ok) {
      console.error('[voz] transcrição respondeu', res.status);
      return { error: 'Não consegui entender agora. Tente de novo ou digite.' };
    }
    const text = (await res.json())?.result?.text;
    return { text: typeof text === 'string' ? text : '' };
  } catch (err) {
    console.error('[voz] transcrição falhou:', err.name);
    return { error: 'Não consegui entender agora. Tente de novo ou digite.' };
  }
}

// "Toca Helena do My Chemical Romance." -> "Helena do My Chemical Romance". O Whisper inventa frases de
// legenda quando só ouve silêncio ou música: essas viram vazio.
const STT_NOISE = /^(obrigad[oa]s? (por assistir|pela aten[cç][aã]o)|legendas? (pela|por)|inscreva-se|tchau|thank you|thanks for watching|you|\.+)$/i;
function musicQueryFromSpeech(text) {
  let q = String(text || '').replace(/\s+/g, ' ').trim().replace(/^[\s.,!?¿¡"'«»-]+|[\s.,!?"'«»-]+$/g, '');
  if (!q || STT_NOISE.test(q) || /amara\.org/i.test(q)) return '';
  q = q.replace(/^(ei,? )?(dj( squadz)?,? )?(por favor,? )?((toca|tocar|toque|coloca|colocar|coloque|bota|botar|p[oõ]e|pedir|pe[cç]o|quero ouvir|play)( a)?( m[uú]sica)?:? )?/i, '');
  q = q.replace(/,? por favor$/i, '').trim();
  return q.slice(0, 200);
}

function reportHandlerError(event, err) {
  console.error(`[socket] erro no evento "${event}":`, err && err.message ? err.message : err);
}

// Rede de segurança final: um erro que escape de qualquer lugar vira log em vez de derrubar o servidor
// (e com ele todas as chamadas de voz em andamento).
process.on('uncaughtException', (err) => console.error('Erro não tratado:', err));
process.on('unhandledRejection', (err) => console.error('Promessa rejeitada sem tratamento:', err));

io.on('connection', (socket) => {
  // Antes, um pacote com payload nulo (ex.: "login" com null) lançava TypeError na desestruturação e
  // DERRUBAVA O PROCESSO INTEIRO — qualquer pessoa, sem conta, com uma linha de código. Agora o erro de um
  // handler só perde aquela mensagem: é registrado, e quem espera resposta recebe { ok: false }.
  const rawOn = socket.on.bind(socket);
  socket.on = (event, handler) => rawOn(event, (...args) => {
    try {
      const result = handler(...args);
      if (result && typeof result.catch === 'function') result.catch((err) => reportHandlerError(event, err));
    } catch (err) {
      reportHandlerError(event, err);
      const ack = args.at(-1);
      if (typeof ack === 'function') try { ack({ ok: false }); } catch {}
    }
  });
  // payload nulo vira undefined, para o "= {}" dos handlers valer
  socket.use((packet, next) => {
    for (let i = 1; i < packet.length; i++) if (packet[i] === null) packet[i] = undefined;
    next();
  });

  socket.emit('app-version', APP_VERSION);

  const me = () => users.get(socket.id);
  const canManage = (serverId) => ['admin', 'mod'].includes(roleIn(me()?.userId, serverId));
  const deny = (cb) => typeof cb === 'function' && cb({ ok: false, error: 'Você não tem permissão para isso' });

  function startSession(user, token, cb) {
    // conta banida do Azilado Chat não entra (login, cadastro, sessão guardada e redefinição passam por aqui)
    if (isBanned(MAIN_SERVER, user.id)) {
      q.deleteUserSessions.run(user.id);
      return cb({ ok: false, error: 'Esta conta foi banida do Azilado Chat' });
    }
    // na sala de espera a resposta não leva servidores, canais nem nada do Squadz
    if (!user.approved) {
      socket.join('espera:' + user.id);
      socket.data.waitingUserId = user.id;
      const invitedTo = user.invited_server ? q.server.get(user.invited_server)?.name : undefined;
      return cb({ ok: true, pending: true, token, user: { id: user.id, name: user.username }, invitedTo });
    }
    users.set(socket.id, {
      token,
      rate: rateOf(user.id),
      userId: user.id,
      name: user.username,
      color: user.color,
      avatar: user.avatar,
      role: user.role,
      textChannel: null,
      voiceChannel: null,
      muted: false,
      deafened: false,
      sharing: false,
      speaking: false,
      lastActive: Date.now(),
    });
    cb({
      ok: true,
      token,
      id: socket.id,
      user: { id: user.id, name: user.username, color: user.color, avatar: user.avatar, role: user.role, email: user.email },
      servers: serversFor(user.id),
      channels: channelList(user.id),
      iceServers,
      voiceRequest: voiceRequestOn(),
    });
    socket.join('members');
    // cada conta tem uma sala própria, para as mensagens privadas chegarem em todas as abas dela
    socket.join('user:' + user.id);
    broadcastState();
    const waiting = waitingFor(user.id);
    if (waiting) socket.emit('pending-users', waiting);
  }

  socket.on('register', ({ username, email, password } = {}, cb) => {
    if (typeof cb !== 'function' || users.has(socket.id)) return;
    // contra criação de contas em massa: no máximo REGISTER_MAX_PER_IP contas por IP a cada 15 min
    const keys = [['registro-ip:' + clientIp(socket), REGISTER_MAX_PER_IP]];
    const conflicts = [['registro-conflito:' + clientIp(socket), REGISTER_CONFLICTS_PER_IP]];
    const minutes = loginBlocked([...keys, ...conflicts]);
    if (minutes) return cb({ ok: false, error: `Muitas contas criadas daqui. Tente de novo em ${minutes} min` });
    username = String(username || '').trim();
    password = String(password || '');
    if (!validUsername(username)) {
      return cb({ ok: false, error: 'Nome deve ter de 3 a 24 caracteres (letras, números, _ . -)' });
    }
    email = cleanEmail(email);
    if (!email) return cb({ ok: false, error: 'Digite um email válido' });
    if (password.length < 6) return cb({ ok: false, error: 'A senha deve ter pelo menos 6 caracteres' });
    if (q.userByName.get(username) || q.userByEmail.get(email)) loginFailed(conflicts);
    if (q.userByName.get(username)) return cb({ ok: false, error: 'Esse nome já está em uso' });
    if (q.userByEmail.get(email)) return cb({ ok: false, error: 'Esse email já tem uma conta' });

    const salt = crypto.randomBytes(16).toString('hex');
    const count = q.countUsers.get().n;
    const color = COLORS[count % COLORS.length];
    const role = count === 0 ? 'admin' : 'membro';
    const { lastInsertRowid } = q.insertUser.run(username, email, hashPassword(password, salt), salt, color, role, Date.now(), ...Array(2).fill(count === 0 || !WAITING_ROOM ? 1 : 0));
    loginFailed(keys);
    const user = q.userById.get(lastInsertRowid);
    if (process.env.PARES_SEPARADOS) loadSeparados(); // a segunda conta do par pode ter acabado de nascer
    startSession(user, newSession(user.id), cb);
  });

  socket.on('login', ({ username, password } = {}, cb) => {
    if (typeof cb !== 'function' || users.has(socket.id)) return;
    username = String(username || '').trim().slice(0, 64); // o nome vira chave guardada na memória
    const keys = [['ip:' + clientIp(socket), LOGIN_MAX_PER_IP], ['conta:' + username.toLowerCase(), LOGIN_MAX_PER_ACCOUNT]];
    const attempts = [['login-ip:' + clientIp(socket), LOGIN_ATTEMPTS_PER_IP]];
    const minutes = loginBlocked([...keys, ...attempts]);
    if (minutes) return cb({ ok: false, error: `Muitas tentativas. Tente de novo em ${minutes} min` });
    loginFailed(attempts);
    const user = q.userByName.get(username);
    if (!user || !checkPassword(user, String(password || ''))) {
      loginFailed(keys);
      return cb({ ok: false, error: 'Usuário ou senha incorretos' });
    }
    startSession(user, newSession(user.id), cb);
  });

  // responde igual exista ou não a conta, para não revelar quais emails estão cadastrados
  socket.on('forgot-password', async ({ email } = {}, cb) => {
    if (typeof cb !== 'function') return;
    if (!mailer) return cb({ ok: false, error: 'Recuperação por email indisponível. Peça para um admin redefinir sua senha.' });
    email = cleanEmail(email);
    if (!email) return cb({ ok: false, error: 'Digite um email válido' });
    const keys = [['reset-ip:' + clientIp(socket), RESET_MAX_PER_IP], ['reset-email:' + email, RESET_MAX_PER_EMAIL]];
    const minutes = loginBlocked(keys);
    if (minutes) return cb({ ok: false, error: `Muitos pedidos. Tente de novo em ${minutes} min` });
    loginFailed(keys);
    const user = q.userByEmail.get(email);
    if (user) {
      try {
        await sendResetEmail(user);
      } catch (err) {
        console.error('Falha ao enviar email de recuperação:', err.message);
        return cb({ ok: false, error: 'Não foi possível enviar o email agora. Tente mais tarde.' });
      }
    }
    cb({ ok: true });
  });

  // nova senha pelo link do email; derruba as sessões antigas e já entra
  socket.on('reset-with-token', ({ token, password } = {}, cb) => {
    if (typeof cb !== 'function' || users.has(socket.id)) return;
    const user = typeof token === 'string' && q.resetUser.get(hashToken(token), Date.now());
    if (!user) return cb({ ok: false, error: 'Esse link expirou ou já foi usado. Peça um novo.' });
    password = String(password || '');
    if (password.length < 6) return cb({ ok: false, error: 'A senha deve ter pelo menos 6 caracteres' });
    setPassword(user.id, password);
    q.deleteUserResets.run(user.id);
    q.deleteUserSessions.run(user.id);
    endSessions(user.id);
    loginFailures.delete('conta:' + user.username.toLowerCase());
    startSession(user, newSession(user.id), cb);
  });

  socket.on('resume', (token, cb) => {
    if (typeof cb !== 'function' || users.has(socket.id)) return;
    const user = typeof token === 'string' && q.sessionUser.get(hashToken(token), Date.now() - SESSION_TTL_MS);
    if (!user) return cb({ ok: false });
    q.touchSession.run(Date.now(), hashToken(token));
    startSession(user, token, cb);
  });

  socket.on('logout', (token) => {
    if (typeof token === 'string') q.deleteSession.run(hashToken(token));
    const wasMember = users.has(socket.id); // anônimo não pode fazer o servidor avisar todo mundo
    leaveVoice(socket);
    users.delete(socket.id);
    delete socket.data.waitingUserId;
    socket.leave('members');
    for (const room of socket.rooms) if (room.startsWith('user:') || room.startsWith('espera:')) socket.leave(room);
    if (wasMember) broadcastState();
  });

  socket.on('join-text', (channelId) => {
    const u = me();
    const c = getChannel(channelId, 'text');
    if (!u || !c || !roleIn(u.userId, c.server_id)) return;
    if (tooFast(u, 'open', 30, 10 * 1000)) return; // cada abertura lê e manda 100 mensagens
    if (u.textChannel && !isDm(u.textChannel)) socket.leave('text:' + u.textChannel);
    u.textChannel = channelId;
    socket.join('text:' + channelId);
    socket.emit('history', c.guide ? { ...historyPayload(channelId, u.userId), guide: guideContent() } : historyPayload(channelId, u.userId));
  });

  // abre a conversa privada com outra pessoa; as mensagens enviadas depois vão para ela
  socket.on('join-dm', (otherId) => {
    const u = me();
    const other = Number.isInteger(otherId) && q.userById.get(otherId);
    if (!u || !other || other.id === u.userId || !shareServer(u.userId, other.id)) return;
    if (tooFast(u, 'open', 30, 10 * 1000)) return;
    if (u.textChannel && !isDm(u.textChannel)) socket.leave('text:' + u.textChannel);
    u.textChannel = dmKey(u.userId, other.id);
    socket.emit('history', historyPayload(u.textChannel, u.userId));
  });

  socket.on('dm-list', (cb) => {
    const u = me();
    if (u && typeof cb === 'function') cb(dmList(u.userId));
  });

  // mensagem do canal aberto; replyTo = id de outra mensagem do mesmo canal que esta responde
  socket.on('message', ({ text, image, replyTo } = {}, cb = () => {}) => {
    const u = me();
    if (!u || !u.textChannel || !canUseChannel(u.userId, u.textChannel)) return cb({ ok: false });
    if (isGuideChannel(u.textChannel)) return cb({ ok: false, error: 'Este canal é só para leitura' });
    if (tooFast(u, 'msg', 8, 10 * 1000)) return cb({ ok: false, error: 'Calma! Você está mandando mensagens rápido demais.' });
    text = String(text || '').trim().slice(0, 2000);

    // confere a resposta ANTES de salvar a imagem, pra uma resposta inválida não deixar arquivo órfão
    let reply = null;
    if (replyTo != null) {
      reply = Number.isInteger(replyTo) ? q.messageInChannel.get(replyTo, String(u.textChannel)) : null;
      if (!reply) return cb({ ok: false, error: 'A mensagem que você ia responder não existe mais' });
    }

    let imageUrl = null;
    // imagem é o que mais enche o disco (até 5 MB cada): limite próprio, bem mais apertado que o de texto
    if (image && tooFast(u, 'img', 3, 10 * 1000)) return cb({ ok: false, error: 'Calma! Muitas imagens seguidas.' });
    if (image) {
      const saved = saveImage(image);
      if (saved.error) return cb({ ok: false, error: saved.error });
      imageUrl = saved.url;
    }
    if (!text && !imageUrl) return cb({ ok: false });

    const time = Date.now();
    const { lastInsertRowid } = q.insertMessage.run(String(u.textChannel), u.userId, text, imageUrl, time, reply?.id ?? null);
    const msg = {
      id: Number(lastInsertRowid), userId: u.userId, author: u.name, color: u.color, avatar: u.avatar,
      text, image: imageUrl, time, editedAt: null, reactions: [],
      replyTo: reply?.id ?? null, replyAuthor: reply?.author ?? null,
      replyText: reply ? reply.text.slice(0, 120) : null, replyImage: reply?.image ?? null,
    };
    emitChannel(u.textChannel, 'message', { channel: u.textChannel, msg }, u.userId);
    if (!isDm(String(u.textChannel))) pingOthers(u, u.textChannel, text);
    cb({ ok: true });
  });

  // a mensagem tem que ser do canal que a pessoa está vendo e ela ainda tem que poder usar esse canal
  function messageOfCurrentChannel(id) {
    const u = me();
    if (!u || !u.textChannel || !Number.isInteger(id) || !canUseChannel(u.userId, u.textChannel)) return null;
    const m = q.messageById.get(id);
    return m && m.channel === String(u.textChannel) ? m : null;
  }

  // só o autor edita
  socket.on('edit-message', ({ id, text } = {}, cb = () => {}) => {
    const u = me();
    const m = messageOfCurrentChannel(id);
    if (!m) return cb({ ok: false });
    if (m.userId !== u.userId) return deny(cb);
    if (tooFast(u, 'edit', 10, 10 * 1000)) return cb({ ok: false, error: TOO_FAST });
    text = String(text || '').trim().slice(0, 2000);
    if (!text && !m.image) return cb({ ok: false, error: 'A mensagem não pode ficar vazia' });
    if (text === m.text) return cb({ ok: true });
    const editedAt = Date.now();
    q.updateMessage.run(text, editedAt, m.id);
    emitChannel(u.textChannel, 'message-edited', { channel: u.textChannel, id: m.id, text, editedAt }, u.userId);
    cb({ ok: true });
  });

  // o autor apaga a própria mensagem; admin e moderador apagam as dos outros nas salas do servidor
  socket.on('delete-message', ({ id } = {}, cb = () => {}) => {
    const u = me();
    const m = messageOfCurrentChannel(id);
    if (!m) return cb({ ok: false });
    const c = isDm(m.channel) ? null : q.channel.get(Number(m.channel));
    if (m.userId !== u.userId && !(c && canManage(c.server_id))) return deny(cb);
    if (m.userId !== u.userId && c) logMod(c.server_id, u.userId, 'delete', m.userId, m.text);
    q.deleteMessageReactions.run(m.id);
    q.deleteMessage.run(m.id);
    deleteUpload(m.image);
    emitChannel(u.textChannel, 'message-deleted', { channel: u.textChannel, id: m.id }, m.userId);
    cb({ ok: true });
  });

  // clicar na mesma reação de novo tira ela
  socket.on('react', ({ id, emoji } = {}, cb = () => {}) => {
    const u = me();
    const m = messageOfCurrentChannel(id);
    if (!m) return cb({ ok: false });
    if (tooFast(u, 'react', 12, 5 * 1000)) return cb({ ok: false, error: TOO_FAST });
    emoji = String(emoji || '');
    if (emoji.length > 16 || !ALLOWED_REACTION.test(emoji)) return cb({ ok: false });
    if (q.hasReaction.get(m.id, u.userId, emoji)) {
      q.removeReaction.run(m.id, u.userId, emoji);
    } else {
      const rows = q.reactionsOf.all(m.id);
      const kinds = new Set(rows.map((r) => r.emoji));
      if (!kinds.has(emoji) && kinds.size >= 20) return cb({ ok: false, error: 'Essa mensagem já tem reações demais' });
      q.addReaction.run(m.id, u.userId, emoji);
    }
    const reactions = groupReactions(q.reactionsOf.all(m.id));
    if (!separados.size) emitChannel(u.textChannel, 'reactions', { channel: u.textChannel, id: m.id, reactions });
    else for (const sid of io.sockets.adapter.rooms.get('text:' + u.textChannel) || []) {
      const viewer = users.get(sid);
      if (viewer && !hidden(viewer.userId, m.userId) && !hidden(viewer.userId, u.userId)) io.to(sid).emit('reactions', { channel: u.textChannel, id: m.id, reactions: visibleReactions(viewer.userId, reactions) });
    }
    cb({ ok: true });
  });

  // "fulano está digitando…": só pros outros do canal, no máximo um aviso a cada 2 s por pessoa
  socket.on('typing', () => {
    const u = me();
    if (!u || !u.textChannel || !canUseChannel(u.userId, u.textChannel) || isGuideChannel(u.textChannel)) return;
    const now = Date.now();
    if (now - (u.lastTyping || 0) < 2000) return;
    u.lastTyping = now;
    const payload = { channel: u.textChannel, userId: u.userId, name: u.name };
    if (isDm(String(u.textChannel))) {
      const [, a, b] = String(u.textChannel).split(':');
      socket.to('user:' + (Number(a) === u.userId ? b : a)).emit('typing', payload);
    } else emitRoomUnlessHidden('text:' + u.textChannel, u.userId, 'typing', payload, socket.id);
  });

  // busca no canal que está aberto
  socket.on('search', ({ query } = {}, cb) => {
    const u = me();
    if (!u || typeof cb !== 'function' || !u.textChannel || !canUseChannel(u.userId, u.textChannel)) return;
    const now = Date.now();
    if (now - (u.lastSearch || 0) < 300) return cb({ ok: false });
    u.lastSearch = now;
    query = String(query || '').trim().slice(0, 100);
    if (query.length < 2) return cb({ ok: true, results: [] });
    cb({ ok: true, results: q.searchMessages.all(String(u.textChannel), likePattern(query)).filter((m) => !hidden(u.userId, m.userId)) });
  });

  // avatar: { type, data } para trocar a foto, null para remover, ausente para manter
  // email: só muda se vier diferente do atual, e exige a senha atual em `current`
  socket.on('update-profile', ({ name, avatar, email, current } = {}, cb) => {
    const u = me();
    if (!u || typeof cb !== 'function') return;
    // cada troca de foto grava um arquivo (até 5 MB) e tentativa de senha atual passa por aqui
    if (tooFast(u, 'profile', 6, 60 * 1000)) return cb({ ok: false, error: 'Calma! Muitas alterações seguidas. Tente de novo em um minuto.' });
    const user = q.userById.get(u.userId);
    name = String(name ?? user.username).trim();
    if (!validUsername(name)) {
      return cb({ ok: false, error: 'Nome deve ter de 3 a 24 caracteres (letras, números, _ . -)' });
    }
    const other = q.userByName.get(name);
    if (other && other.id !== user.id) return cb({ ok: false, error: 'Esse nome já está em uso' });

    let newEmail = user.email;
    if (email !== undefined && String(email).trim().toLowerCase() !== (user.email || '')) {
      newEmail = cleanEmail(email);
      if (!newEmail) return cb({ ok: false, error: 'Digite um email válido' });
      if (!checkPassword(user, String(current || ''))) return cb({ ok: false, error: 'Digite sua senha atual para trocar o email' });
      const owner = q.userByEmail.get(newEmail);
      if (owner && owner.id !== user.id) return cb({ ok: false, error: 'Esse email já tem uma conta' });
    }

    let avatarUrl = user.avatar;
    if (avatar === null) avatarUrl = null;
    else if (avatar) {
      const saved = saveImage(avatar);
      if (saved.error) return cb({ ok: false, error: saved.error });
      avatarUrl = saved.url;
    }
    q.updateProfile.run(name, avatarUrl, user.id);
    if (avatarUrl !== user.avatar) deleteUpload(user.avatar);
    if (newEmail !== user.email) q.updateEmail.run(newEmail, user.id);

    // atualiza todas as abas abertas dessa conta
    for (const other of users.values()) {
      if (other.userId === user.id) {
        other.name = name;
        other.avatar = avatarUrl;
      }
    }
    const profile = { id: user.id, name, color: user.color, avatar: avatarUrl, role: user.role };
    for (const [id, other] of users) if (shareServer(user.id, other.userId)) io.to(id).emit('profile-updated', profile);
    broadcastState();
    // o email só volta para a própria pessoa, nunca no aviso para todos
    cb({ ok: true, user: { ...profile, email: newEmail } });
  });

  // ---------- cargos e moderação ----------
  socket.on('set-role', ({ userId, role, serverId } = {}, cb) => {
    const u = me();
    if (!u || roleIn(u.userId, serverId) !== 'admin') return deny(cb);
    const target = Number.isInteger(userId) && q.userById.get(userId);
    if (!target || !ROLES.includes(role) || !roleIn(target.id, serverId)) return cb?.({ ok: false });
    if (target.id === u.userId) return cb?.({ ok: false, error: 'Você não pode mudar o próprio cargo' });
    if (serverId === MAIN_SERVER) {
      q.updateRole.run(role, target.id);
      for (const other of users.values()) if (other.userId === target.id) other.role = role;
    } else {
      if (q.server.get(serverId)?.owner_id === target.id) return cb?.({ ok: false, error: 'O dono do servidor é sempre admin' });
      q.setMemberRole.run(role, serverId, target.id);
    }
    // virou moderador: já vê a fila. Perdeu o cargo: a lista some da tela dele
    io.to('user:' + target.id).emit('pending-users', waitingFor(target.id) || []);
    logMod(serverId, u.userId, 'role', target.id, role);
    broadcastChannels();
    cb?.({ ok: true });
  });

  // quem esqueceu a senha pede para um admin do Azilado Chat gerar uma temporária
  socket.on('reset-password', ({ userId } = {}, cb) => {
    const u = me();
    if (typeof cb !== 'function') return;
    if (!u || roleIn(u.userId, MAIN_SERVER) !== 'admin') return deny(cb);
    const target = Number.isInteger(userId) && q.userById.get(userId);
    if (!target) return cb({ ok: false });
    if (target.id === u.userId) return cb({ ok: false, error: 'Troque a sua senha em Editar perfil' });
    // sem letras que se confundem ao digitar olhando (l/I/1, O/0, -/_): a pessoa costuma copiar à mão
    const ALPHABET = 'abcdefghjkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789';
    const password = Array.from({ length: 10 }, () => ALPHABET[crypto.randomInt(ALPHABET.length)]).join('');
    setPassword(target.id, password);
    q.deleteUserSessions.run(target.id);
    endSessions(target.id);
    cb({ ok: true, password });
  });

  socket.on('change-password', ({ current, password } = {}, cb) => {
    const u = me();
    if (!u || typeof cb !== 'function') return;
    // cada tentativa roda o scrypt, que trava o servidor: sem limite, um membro derrubava a voz de todos
    if (tooFast(u, 'password', 5, 60 * 1000)) return cb({ ok: false, error: TOO_FAST });
    const user = q.userById.get(u.userId);
    if (!checkPassword(user, String(current || ''))) return cb({ ok: false, error: 'Senha atual incorreta' });
    password = String(password || '');
    if (password.length < 6) return cb({ ok: false, error: 'A nova senha deve ter pelo menos 6 caracteres' });
    setPassword(user.id, password);
    // desconecta os outros aparelhos que estavam logados com a senha antiga
    q.deleteOtherSessions.run(user.id, hashToken(u.token));
    endSessions(user.id, u.token);
    cb({ ok: true });
  });

  socket.on('move-user', ({ socketId, channelId } = {}, cb) => {
    const target = users.get(socketId);
    const from = target?.voiceChannel && q.channel.get(target.voiceChannel);
    if (!from) return cb?.({ ok: false });
    // mover e desconectar pessoas é só para admins
    if (roleIn(me()?.userId, from.server_id) !== 'admin') return deny(cb);
    // só dá para mover entre salas do mesmo servidor
    if (channelId !== null && getChannel(channelId, 'voice')?.server_id !== from.server_id) return cb?.({ ok: false });
    // quem executa a troca é o cliente do outro, que refaz as conexões de voz
    io.to(socketId).emit('move-voice', channelId);
    cb?.({ ok: true });
  });

  // mensagens mais antigas que a primeira que a pessoa já tem (rolar pra cima)
  socket.on('history-before', ({ before } = {}, cb) => {
    const u = me();
    if (!u || typeof cb !== 'function') return;
    if (!u.textChannel || !Number.isInteger(before) || !canUseChannel(u.userId, u.textChannel)) return cb({ ok: false });
    if (tooFast(u, 'older', 10, 5 * 1000)) return cb({ ok: false });
    const page = withReactions(q.historyBefore.all(String(u.textChannel), before, HISTORY_PAGE));
    cb({ ok: true, messages: visibleMessages(u.userId, page), more: page.length >= HISTORY_PAGE });
  });

  socket.on('mod-log', ({ serverId } = {}, cb) => {
    if (typeof cb !== 'function') return;
    if (roleIn(me()?.userId, serverId) !== 'admin') return deny(cb);
    cb({ ok: true, entries: q.modLogOf.all(serverId) });
  });

  // ---------- banimento ----------
  // Só admin bane. No Azilado Chat (servidor principal) a conta fica barrada: é derrubada na hora e
  // não consegue mais entrar. Nos outros servidores a pessoa sai dele e não volta pelo convite.
  socket.on('ban-user', ({ userId, serverId } = {}, cb) => {
    const u = me();
    if (!u || roleIn(u.userId, serverId) !== 'admin') return deny(cb);
    const target = Number.isInteger(userId) && q.userById.get(userId);
    if (!target || !roleIn(target.id, serverId)) return cb?.({ ok: false });
    if (target.id === u.userId) return cb?.({ ok: false, error: 'Você não pode banir a si mesmo' });
    if (roleIn(target.id, serverId) === 'admin') return cb?.({ ok: false, error: 'Admin não pode ser banido. Tire o cargo dele antes.' });
    if (serverId !== MAIN_SERVER && q.server.get(serverId)?.owner_id === target.id) {
      return cb?.({ ok: false, error: 'O dono do servidor não pode ser banido' });
    }
    q.addBan.run(serverId, target.id, Date.now(), u.userId);
    logMod(serverId, u.userId, 'ban', target.id);
    if (serverId === MAIN_SERVER) {
      q.deleteUserSessions.run(target.id);
      for (const [sid, other] of users) {
        if (other.userId !== target.id) continue;
        io.to(sid).emit('banned', { serverId });
        // folga para o aviso chegar antes de cortar a conexão
        setTimeout(() => io.sockets.sockets.get(sid)?.disconnect(true), 300);
      }
    } else {
      q.removeMember.run(serverId, target.id);
      kickFromServer(serverId, target.id); // tira das salas de voz e texto do servidor, como ao sair dele
      requeueIfNoServers(target.id);
    }
    broadcastChannels();
    cb?.({ ok: true });
  });

  socket.on('bans-list', ({ serverId } = {}, cb) => {
    if (typeof cb !== 'function') return;
    if (roleIn(me()?.userId, serverId) !== 'admin') return deny(cb);
    cb({ ok: true, bans: q.bansOf.all(serverId) });
  });

  socket.on('unban-user', ({ userId, serverId } = {}, cb) => {
    if (roleIn(me()?.userId, serverId) !== 'admin') return deny(cb);
    if (!Number.isInteger(userId)) return cb?.({ ok: false });
    q.removeBan.run(serverId, userId);
    logMod(serverId, me().userId, 'unban', userId);
    if (serverId === MAIN_SERVER) {
      pushWaitingUsers(); // recusado e desbanido volta para a fila
      broadcastState(); // e quem já era membro volta para a lista de pessoas
    }
    cb?.({ ok: true });
  });

  // ---------- sala de espera ----------
  // Quem está na espera digita o convite: isso NÃO libera nada, só coloca a pessoa na fila do moderador daquele
  // servidor. É o único evento que funciona sem estar no mapa "users"; a tentativa fica limitada por conta
  socket.on('use-invite', (code, cb) => {
    if (typeof cb !== 'function') return;
    const user = socket.data.waitingUserId && q.userById.get(socket.data.waitingUserId);
    if (!user || user.approved) return cb({ ok: false });
    if (!inviteTries.has(user.id)) inviteTries.set(user.id, {});
    if (tooFast(inviteTries.get(user.id), 'convite', 5, 60 * 1000)) return cb({ ok: false, error: TOO_FAST });
    const s = typeof code === 'string' && q.serverByInvite.get(code.trim().toUpperCase());
    if (!s) return cb({ ok: false, error: 'Convite inválido' });
    if (isBanned(s.id, user.id)) return cb({ ok: false, error: 'Sua entrada neste servidor foi recusada' });
    q.setInvitedServer.run(s.id, user.id);
    pushWaitingUsers();
    cb({ ok: true, server: s.name });
  });

  // Quem modera o servidor do convite libera, e a pessoa fica só nele. Quem esperava recarrega e entra
  socket.on('approve-user', ({ userId } = {}, cb) => {
    if (typeof cb !== 'function') return;
    const u = me();
    if (!u) return deny(cb);
    if (tooFast(u, 'espera', 20, 10 * 1000)) return cb({ ok: false, error: TOO_FAST });
    const target = waitingTarget(userId);
    if (!target) return cb({ ok: false, error: 'Essa pessoa não está mais na sala de espera' });
    const serverId = target.invited_server;
    if (!canManage(serverId)) return deny(cb);
    if (isBanned(serverId, target.id)) return cb({ ok: false, error: 'Essa pessoa está banida desse servidor' });
    if (serverId === MAIN_SERVER) q.addToMain.run(target.id);
    else q.addMember.run(serverId, target.id, 'membro');
    q.approveUser.run(target.id);
    logMod(serverId, u.userId, 'approve', target.id);
    io.to('espera:' + target.id).emit('approved');
    pushWaitingUsers();
    broadcastChannels();
    cb({ ok: true });
  });

  // quem foi liberado só em outro servidor e depois passa a fazer parte do Azilado Chat também
  socket.on('add-to-main', ({ userId } = {}, cb) => {
    if (typeof cb !== 'function') return;
    const u = me();
    if (!u || !canManage(MAIN_SERVER)) return deny(cb);
    if (tooFast(u, 'espera', 20, 10 * 1000)) return cb({ ok: false, error: TOO_FAST });
    const target = Number.isInteger(userId) && q.userById.get(userId);
    if (!target?.approved || target.in_main || !shareServer(u.userId, target.id)) return cb({ ok: false });
    q.addToMain.run(target.id);
    logMod(MAIN_SERVER, u.userId, 'approve', target.id);
    broadcastChannels();
    cb({ ok: true });
  });

  // recusar é um banimento só de quem ainda não entrou: fica em Banidos, e um admin pode desfazer.
  // No Azilado Chat barra a conta. Em outro servidor, só a entrada nele: a pessoa continua na espera, sem convite
  socket.on('reject-user', ({ userId } = {}, cb) => {
    if (typeof cb !== 'function') return;
    const u = me();
    if (!u) return deny(cb);
    if (tooFast(u, 'espera', 20, 10 * 1000)) return cb({ ok: false, error: TOO_FAST });
    const target = waitingTarget(userId);
    if (!target) return cb({ ok: false, error: 'Essa pessoa não está mais na sala de espera' });
    if (!canManage(target.invited_server)) return deny(cb);
    // quem já é membro de outro servidor só perde o pedido: barrar a conta tiraria a pessoa de onde ela já está
    if (isMainRequest(target)) {
      logMod(MAIN_SERVER, u.userId, 'reject', target.id);
      q.setInvitedServer.run(null, target.id);
      pushWaitingUsers();
      return cb({ ok: true });
    }
    if (target.invited_server !== MAIN_SERVER) {
      q.addBan.run(target.invited_server, target.id, Date.now(), u.userId);
      logMod(target.invited_server, u.userId, 'reject', target.id);
      q.setInvitedServer.run(null, target.id);
      io.to('espera:' + target.id).emit('invite-refused');
      pushWaitingUsers();
      return cb({ ok: true });
    }
    q.addBan.run(MAIN_SERVER, target.id, Date.now(), u.userId);
    q.deleteUserSessions.run(target.id);
    logMod(MAIN_SERVER, u.userId, 'reject', target.id);
    const room = 'espera:' + target.id;
    io.to(room).emit('banned', { serverId: MAIN_SERVER, refused: true });
    // folga para o aviso chegar antes de cortar a conexão
    setTimeout(() => io.in(room).disconnectSockets(true), 300);
    pushWaitingUsers();
    cb({ ok: true });
  });

  // ---------- salas ----------
  socket.on('create-channel', ({ type, name, serverId } = {}, cb) => {
    if (!canManage(serverId)) return deny(cb);
    if (!['text', 'voice'].includes(type)) return cb?.({ ok: false });
    name = cleanChannelName(type, name);
    if (!name) return cb?.({ ok: false, error: 'Dê um nome para a sala' });
    const { lastInsertRowid } = q.insertChannel.run(type, name, serverId);
    broadcastChannels();
    cb?.({ ok: true, id: Number(lastInsertRowid) });
  });

  socket.on('rename-channel', ({ id, name } = {}, cb) => {
    const c = Number.isInteger(id) && q.channel.get(id);
    if (!c) return cb?.({ ok: false });
    if (!canManage(c.server_id)) return deny(cb);
    if (c.guide) return cb?.({ ok: false, error: 'O canal de instruções não pode ser alterado' });
    name = cleanChannelName(c.type, name);
    if (!name) return cb?.({ ok: false, error: 'Dê um nome para a sala' });
    q.renameChannel.run(name, c.id);
    broadcastChannels();
    cb?.({ ok: true });
  });

  socket.on('delete-channel', ({ id } = {}, cb) => {
    const c = Number.isInteger(id) && q.channel.get(id);
    if (!c) return cb?.({ ok: false });
    if (!canManage(c.server_id)) return deny(cb);
    if (c.afk) return cb?.({ ok: false, error: 'A sala AFK não pode ser excluída' });
    if (c.guide) return cb?.({ ok: false, error: 'O canal de instruções não pode ser excluído' });
    if (q.countChannels.get(c.type, c.server_id).n <= 1) return cb?.({ ok: false, error: 'Precisa sobrar pelo menos uma sala desse tipo' });
    q.deleteChannel.run(c.id);
    if (c.type === 'text') deleteChannelMessages(String(c.id));
    for (const [id, u] of users) {
      if (c.type === 'voice' && u.voiceChannel === c.id) io.to(id).emit('move-voice', null);
      if (c.type === 'text' && u.textChannel === c.id) {
        io.sockets.sockets.get(id)?.leave('text:' + c.id);
        u.textChannel = null;
      }
    }
    broadcastChannels();
    cb?.({ ok: true });
  });

  // ---------- servidores ----------
  socket.on('create-server', ({ name } = {}, cb) => {
    const u = me();
    // só admins do Azilado Chat criam servidores
    if (!u || roleIn(u.userId, MAIN_SERVER) !== 'admin') return deny(cb);
    name = String(name || '').trim().slice(0, 40);
    if (!name) return cb?.({ ok: false, error: 'Dê um nome para o servidor' });
    const { lastInsertRowid } = q.insertServer.run(name, u.userId, newInvite(), Date.now());
    const id = Number(lastInsertRowid);
    q.addMember.run(id, u.userId, 'admin');
    q.insertChannel.run('text', 'geral', id);
    q.insertChannel.run('voice', 'Geral', id);
    q.insertGuideChannel.run(GUIDE_CHANNEL, id);
    broadcastChannels();
    cb?.({ ok: true, id });
  });

  socket.on('join-server', (code, cb) => {
    const u = me();
    if (!u) return;
    if (tooFast(u, 'convite', 10, 60 * 1000)) return cb?.({ ok: false, error: TOO_FAST }); // contra chutar código
    const s = typeof code === 'string' && q.serverByInvite.get(code.trim().toUpperCase());
    if (!s) return cb?.({ ok: false, error: 'Convite inválido' });
    if (isBanned(s.id, u.userId)) return cb?.({ ok: false, error: 'Você foi banido deste servidor' });
    // o código do Azilado Chat não abre a porta sozinho: vira um pedido na fila dos moderadores de lá
    if (s.id === MAIN_SERVER) {
      if (roleIn(u.userId, MAIN_SERVER)) return cb?.({ ok: true, id: s.id });
      q.setInvitedServer.run(MAIN_SERVER, u.userId);
      pushWaitingUsers();
      return cb?.({ ok: false, error: `Pedido enviado. Um moderador do ${s.name} precisa aprovar sua entrada.` });
    }
    q.addMember.run(s.id, u.userId, 'membro');
    broadcastChannels();
    cb?.({ ok: true, id: s.id });
  });

  socket.on('rename-server', ({ id, name } = {}, cb) => {
    if (roleIn(me()?.userId, id) !== 'admin') return deny(cb);
    name = String(name || '').trim().slice(0, 40);
    if (!name) return cb?.({ ok: false, error: 'Dê um nome para o servidor' });
    q.renameServer.run(name, id);
    broadcastChannels();
    cb?.({ ok: true });
  });

  // image: { type, data } para trocar a foto, null para voltar às iniciais
  socket.on('set-server-icon', ({ id, image } = {}, cb) => {
    if (roleIn(me()?.userId, id) !== 'admin') return deny(cb);
    const old = q.server.get(id)?.icon;
    let url = null;
    if (image) {
      const saved = saveImage(image);
      if (saved.error) return cb?.({ ok: false, error: saved.error });
      url = saved.url;
    }
    q.setServerIcon.run(url, id);
    deleteUpload(old);
    broadcastChannels();
    cb?.({ ok: true });
  });

  socket.on('delete-server', (id, cb) => {
    if (id === MAIN_SERVER || roleIn(me()?.userId, id) !== 'admin') return deny(cb);
    kickFromServer(id);
    deleteUpload(q.server.get(id)?.icon);
    for (const c of q.serverChannels.all(id)) if (c.type === 'text') deleteChannelMessages(String(c.id));
    q.deleteServerChannels.run(id);
    const memberIds = q.serverMemberIds.all(id).map((m) => m.user_id);
    q.deleteMembers.run(id);
    q.deleteServer.run(id);
    memberIds.forEach(requeueIfNoServers);
    broadcastChannels();
    cb?.({ ok: true });
  });

  socket.on('leave-server', (id, cb) => {
    const u = me();
    if (!u || id === MAIN_SERVER || !roleIn(u.userId, id)) return cb?.({ ok: false });
    if (q.server.get(id)?.owner_id === u.userId) {
      return cb?.({ ok: false, error: 'Você é o dono desse servidor. Para sair, exclua o servidor.' });
    }
    kickFromServer(id, u.userId);
    q.removeMember.run(id, u.userId);
    requeueIfNoServers(u.userId);
    broadcastChannels();
    cb?.({ ok: true });
  });

  // ---------- voz ----------
  socket.on('join-voice', (channelId, cb) => {
    const u = me();
    const c = getChannel(channelId, 'voice');
    if (!u || !c || !roleIn(u.userId, c.server_id) || typeof cb !== 'function') return;
    if (tooFast(u, 'voice', 30, 10 * 1000)) return cb([]);
    leaveVoice(socket);
    // a mesma conta fica numa sala de voz só uma vez: entrar pelo app e pelo navegador (ou por outro
    // aparelho, ou por uma conexão que caiu e ainda não fechou) tira a conexão antiga da voz
    for (const [id, other] of users) {
      if (id === socket.id || other.userId !== u.userId || !other.voiceChannel) continue;
      const old = io.sockets.sockets.get(id);
      if (!old) { other.voiceChannel = null; continue; }
      leaveVoice(old);
      old.emit('voice-elsewhere');
    }
    const room = 'voice:' + channelId;
    const peers = [...(io.sockets.adapter.rooms.get(room) || [])].filter((sid) => !hidden(u.userId, users.get(sid)?.userId));
    socket.join(room);
    u.voiceChannel = channelId;
    u.lastActive = Date.now();
    emitRoomUnlessHidden(room, u.userId, 'peer-joined', socket.id, socket.id);
    cb(peers);
    broadcastState();
    if (musicRooms.has(channelId)) socket.emit('music-state', musicPayload(channelId));
  });

  socket.on('leave-voice', () => {
    const u = me();
    if (!u || tooFast(u, 'voice', 30, 10 * 1000)) return; // anônimo não pode fazer o servidor avisar todo mundo
    leaveVoice(socket);
    broadcastState();
  });

  // screenId/cameraId: id do stream de vídeo enviado, para os outros saberem se é tela ou câmera
  socket.on('media-state', ({ muted, deafened, screenId, cameraId } = {}) => {
    const u = me();
    if (!u || tooFast(u, 'media', 30, 10 * 1000)) return; // cada aviso vai para todo mundo
    const streamId = (id) => (u.voiceChannel && typeof id === 'string' ? id.slice(0, 100) : null);
    // mexer no mute/câmera/tela é sinal de que a pessoa está ali. Sem isso, quem ficou muito tempo
    // mutado e desmuta seria mandado pro AFK na hora (o "último a falar" ficou velho)
    if (u.muted !== !!muted || u.deafened !== !!deafened || u.cameraId !== streamId(cameraId)) {
      u.lastActive = Date.now();
    }
    u.muted = !!muted;
    u.deafened = !!deafened;
    u.screenId = streamId(screenId);
    u.cameraId = streamId(cameraId);
    u.sharing = !!u.screenId;
    broadcastState();
  });

  socket.on('speaking', (speaking) => {
    const u = me();
    if (!u || !u.voiceChannel || tooFast(u, 'speaking', 100, 10 * 1000)) return;
    const inAfk = !!q.channel.get(u.voiceChannel)?.afk;
    u.speaking = !!speaking && !u.muted && !inAfk;
    // o cliente só avisa quando começa ou para de falar, então qualquer aviso conta como atividade
    if (!inAfk) u.lastActive = Date.now();
    const serverId = q.channel.get(u.voiceChannel)?.server_id;
    for (const [id, other] of users) if (roleIn(other.userId, serverId) && !hidden(other.userId, u.userId)) io.to(id).emit('speaking', { id: socket.id, speaking: u.speaking });
  });

  // ---------- DJ Squadz ----------
  // quem está na sala controla a música. Devolve a sala, ou null depois de já responder o erro.
  function musicChannel(cb) {
    const u = me();
    const c = u?.voiceChannel && q.channel.get(u.voiceChannel);
    if (!c || !roleIn(u.userId, c.server_id)) {
      cb({ ok: false, error: 'Entre em uma sala de voz para usar a música' });
      return null;
    }
    if (c.afk) {
      cb({ ok: false, error: 'A sala AFK não tem música' });
      return null;
    }
    return c.id;
  }
  const ackOf = (cb) => (typeof cb === 'function' ? cb : () => {});

  // pedido digitado ou falado: busca e põe na fila. Devolve a resposta para o ack.
  async function musicRequest(u, channel, query) {
    if (tooFast(u, 'music-request', 5, 30 * 1000)) return { ok: false, error: 'Calma! Muitos pedidos seguidos.' };
    query = typeof query === 'string' ? query.trim().slice(0, 300) : '';
    if (!query) return { ok: false, error: 'Diga o nome da música ou cole o link do YouTube' };
    if ((musicRooms.get(channel)?.queue.length ?? 0) >= MUSIC_QUEUE_MAX) return { ok: false, error: 'A fila está cheia' };

    const list = youtubePlaylistFromText(query);
    if (list === 'mix') return { ok: false, error: 'Mix do YouTube não dá para ler. Use uma playlist de verdade (youtube.com/playlist?list=...).' };
    if (list) return musicPlaylistRequest(u, channel, list);
    const id = youtubeIdFromText(query);
    if (id === null) return { ok: false, error: 'Só dá para pedir com link de vídeo do YouTube' };
    const found = id ? await musicLookup(id) : await musicSearch(query);
    if (found.error) return { ok: false, error: found.error };

    // a consulta demora: a pessoa pode ter saído da sala, ou a fila ter enchido, nesse meio-tempo
    if (me()?.voiceChannel !== channel) return { ok: false, error: 'Você saiu da sala de voz' };
    let m = musicRooms.get(channel);
    if (!m) musicRooms.set(channel, m = { current: null, startedAt: 0, paused: false, pausedAt: 0, queue: [] });
    if (m.queue.length >= MUSIC_QUEUE_MAX) return { ok: false, error: 'A fila está cheia' };
    const track = { qid: ++musicCounter, videoId: found.videoId, title: found.title, by: u.name };
    if (m.current) m.queue.push(track);
    else musicPlay(m, track);
    musicEmit(channel, `${u.name} pediu: ${found.title}`);
    return { ok: true, title: found.title };
  }

  // playlist inteira: até 50 vídeos na fila (o limite da fila vale); a primeira toca na hora se a sala estava quieta
  async function musicPlaylistRequest(u, channel, listId) {
    const found = await musicPlaylist(listId);
    if (found.error) return { ok: false, error: found.error };
    if (me()?.voiceChannel !== channel) return { ok: false, error: 'Você saiu da sala de voz' };
    let m = musicRooms.get(channel);
    if (!m) musicRooms.set(channel, m = { current: null, startedAt: 0, paused: false, pausedAt: 0, queue: [] });
    const room = MUSIC_QUEUE_MAX - m.queue.length;
    if (room <= 0) return { ok: false, error: 'A fila está cheia' };
    const tracks = found.tracks.slice(0, room).map((t) => ({ qid: ++musicCounter, videoId: t.videoId, title: t.title, by: u.name }));
    if (!m.current) musicPlay(m, tracks.shift());
    m.queue.push(...tracks);
    const count = Math.min(found.tracks.length, room);
    const left = found.total - count;
    musicEmit(channel, `${u.name} pediu uma playlist: ${count} músicas${left > 0 ? ` (${left} ficaram de fora)` : ''}`);
    return { ok: true, title: `Playlist com ${count} músicas`, count };
  }

  socket.on('music-request', async ({ query } = {}, cb) => {
    const reply = ackOf(cb);
    const channel = musicChannel(reply);
    if (!channel) return;
    reply(await musicRequest(me(), channel, query));
  });

  // pedido falado: o áudio (WAV curto) vai para a transcrição e o texto vira um pedido normal
  socket.on('music-voice', async ({ audio } = {}, cb) => {
    const reply = ackOf(cb);
    const u = me();
    const channel = musicChannel(reply);
    if (!channel) return;
    if (!voiceRequestOn()) return reply({ ok: false, error: 'O pedido por voz não está ligado' });
    if (!isWav(audio)) return reply({ ok: false, error: 'Não deu para ler o áudio. Tente de novo.' });
    if (tooFast(u, 'music-voice', 6, 60 * 1000)) return reply({ ok: false, error: 'Calma! Muitos pedidos seguidos.' });
    const heard = await transcribe(audio);
    if (heard.error) return reply({ ok: false, error: heard.error });
    const query = musicQueryFromSpeech(heard.text);
    if (!query) return reply({ ok: false, error: 'Não entendi. Fale o nome da música de novo.' });
    if (me()?.voiceChannel !== channel) return reply({ ok: false, error: 'Você saiu da sala de voz' });
    reply({ ...(await musicRequest(u, channel, query)), heard: query });
  });

  socket.on('music-skip', ({ seq } = {}, cb) => {
    const reply = ackOf(cb);
    const u = me();
    const channel = musicChannel(reply);
    if (!channel) return;
    if (tooFast(u, 'music-control', 10, 10 * 1000)) return reply({ ok: false, error: TOO_FAST });
    const m = musicRooms.get(channel);
    // dois cliques (ou duas pessoas) ao mesmo tempo pulam uma música só
    if (m?.current && (seq === undefined || seq === m.current.seq)) musicAdvance(channel, `${u.name} pulou: ${m.current.title}`);
    reply({ ok: true });
  });

  socket.on('music-pause', ({ paused } = {}, cb) => {
    const reply = ackOf(cb);
    const u = me();
    const channel = musicChannel(reply);
    if (!channel) return;
    if (tooFast(u, 'music-control', 10, 10 * 1000)) return reply({ ok: false, error: TOO_FAST });
    const m = musicRooms.get(channel);
    if (m?.current && m.paused !== !!paused) {
      if (paused) m.pausedAt = musicPosition(m);
      else m.startedAt = Date.now() - m.pausedAt * 1000;
      m.paused = !!paused;
      musicEmit(channel, `${u.name} ${paused ? 'pausou' : 'continuou'} a música`);
    }
    reply({ ok: true });
  });

  socket.on('music-stop', (_, cb) => {
    const reply = ackOf(cb);
    const u = me();
    const channel = musicChannel(reply);
    if (!channel) return;
    // limpa a fila de todo mundo: só admin do servidor da sala
    if (roleIn(u.userId, q.channel.get(channel).server_id) !== 'admin') return reply({ ok: false, error: 'Só um admin pode parar a música e limpar a fila' });
    if (tooFast(u, 'music-control', 10, 10 * 1000)) return reply({ ok: false, error: TOO_FAST });
    if (musicRooms.delete(channel)) musicEmit(channel, `${u.name} parou a música e limpou a fila`);
    reply({ ok: true });
  });

  socket.on('music-remove', ({ qid } = {}, cb) => {
    const reply = ackOf(cb);
    const u = me();
    const channel = musicChannel(reply);
    if (!channel) return;
    if (tooFast(u, 'music-control', 10, 10 * 1000)) return reply({ ok: false, error: TOO_FAST });
    const m = musicRooms.get(channel);
    const i = m ? m.queue.findIndex((t) => t.qid === qid) : -1;
    if (i >= 0) {
      const [removed] = m.queue.splice(i, 1);
      musicEmit(channel, `${u.name} tirou da fila: ${removed.title}`);
    }
    reply({ ok: true });
  });

  // o player de alguém da sala avisou que a música acabou, ou que o YouTube se recusou a tocar esse vídeo aqui
  socket.on('music-ended', ({ seq, failed } = {}) => {
    const u = me();
    const channel = u?.voiceChannel;
    const m = channel && musicRooms.get(channel);
    if (!m?.current || m.current.seq !== seq || m.paused || tooFast(u, 'music-ended', 10, 10 * 1000)) return;
    musicAdvance(channel, failed ? `O YouTube não deixou tocar aqui: ${m.current.title}` : null);
  });

  // Sinalização WebRTC: só repassa entre usuários da mesma sala de voz
  socket.on('signal', ({ to, data } = {}) => {
    const from = me();
    const target = users.get(to);
    if (!from || !target || !from.voiceChannel || from.voiceChannel !== target.voiceChannel || hidden(from.userId, target.userId)) return;
    if (tooFast(from, 'signal', 1000, 10 * 1000)) return;
    io.to(to).emit('signal', { from: socket.id, data });
  });

  // voz robótica detectada no app: só vai para o log, para descobrir a causa (perda, atraso, rota pelo TURN)
  socket.on('voice-diag', (d, cb) => {
    const u = me();
    const reply = typeof cb === 'function' ? cb : () => {};
    if (!u || !u.voiceChannel || !d || typeof d !== 'object' || tooFast(u, 'diag', 10, 60 * 1000)) return reply({ ok: false });
    const num = (v) => (Number.isFinite(v) ? Math.round(v) : null);
    const text = (v) => String(v ?? '').replace(/[^\w/?-]/g, '').slice(0, 20);
    console.log('[voz-robotica]', JSON.stringify({ user: u.name, sala: u.voiceChannel, ruim: num(d.bad), perda: num(d.loss), jitterMs: num(d.jitterMs), rota: text(d.route), pessoas: num(d.peers), acao: text(d.action) }));
    reply({ ok: true });
  });

  socket.on('disconnect', (reason) => {
    console.log(`[socket] desconectou ${socket.id} (${users.get(socket.id)?.name || '?'}): ${reason}`);
    const wasMember = users.has(socket.id); // abrir e fechar conexão sem conta não avisa ninguém
    leaveVoice(socket);
    users.delete(socket.id);
    if (wasMember) broadcastState();
  });
});

server.listen(PORT, () => {
  console.log(`Azilado Chat rodando em ${useHttps ? 'https' : 'http'}://localhost:${PORT}`);
  refreshIceServers();
});
