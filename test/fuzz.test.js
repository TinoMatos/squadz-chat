// Fuzz do Squadz: manda payloads malformados em TODOS os eventos do socket (anônimo e logado como membro e admin)
// e confirma que o servidor continua de pé, respondendo, e sem processo derrubado.
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const ROOT = path.join(__dirname, '..');
const { io } = require('socket.io-client');

const PORT = 39876;
const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'squadz-fuzz-'));
const URL = `http://127.0.0.1:${PORT}`;
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const alive = () => fetch(URL).then((r) => r.ok).catch(() => false);
const connect = () => new Promise((res) => { const s = io(URL, { transports: ['websocket'], reconnection: false }); s.on('connect', () => res(s)); });
const emit = (s, ev, data) => new Promise((res) => s.emit(ev, data, res));

const source = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');
const EVENTS = [...new Set([...source.matchAll(/socket\.on\('([a-z-]+)'/g)].map((m) => m[1]))].filter((e) => e !== 'disconnect');

const cyc = {}; cyc.self = cyc;
const PAYLOADS = [
  null, undefined, 0, -1, 1.5, NaN, 'x', '', true, [], [1, 2, 3], {}, { id: 'a' }, { id: {} }, { id: [] }, { id: -1 }, { id: 1e21 },
  { text: {} }, { text: [] }, { text: 12 }, { userId: {} }, { userId: 'abc' }, { serverId: 'x' }, { serverId: {} }, { channelId: {} },
  { type: {}, name: {} }, { name: 'x'.repeat(10000) }, { text: 'x'.repeat(200000) }, { image: 'não é imagem' }, { image: { type: {}, data: 1 } },
  { image: { type: 'image/png', data: Buffer.alloc(10) } }, { replyTo: {} }, { emoji: {} }, { before: {} }, { query: {} }, { query: 'x'.repeat(50000) },
  { __proto__: { admin: true } }, JSON.parse('{"__proto__":{"role":"admin"},"constructor":{"prototype":{"x":1}}}'),
  { username: {}, password: [] }, { username: 'a'.repeat(5000), password: 'b'.repeat(5000) }, { email: {}, current: {} },
  { socketId: {}, channelId: 1 }, { to: {}, data: {} }, { token: {} }, 'a'.repeat(100000),
];

async function bateria(s, rotulo, vivo, log) {
  let enviados = 0;
  for (const ev of EVENTS) {
    for (const p of PAYLOADS) {
      try { s.emit(ev, p, () => {}); } catch { /* payload que nem serializa: o cliente recusa */ }
      try { s.emit(ev, p); } catch {}
      enviados += 2;
    }
    await wait(8);
    if (!vivo()) { console.log(`SERVIDOR CAIU em "${ev}" (${rotulo})`); log(); return false; }
  }
  console.log(`OK   ${rotulo}: ${enviados} pacotes malformados em ${EVENTS.length} eventos, servidor de pé`);
  return true;
}

(async () => {
  let log = '';
  let exited = null;
  const server = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', process.env.SERVER_FILE || 'server.js'], {
    cwd: ROOT, env: { ...process.env, PORT: String(PORT), DATA_DIR: DATA, SALA_DE_ESPERA: '0' }, stdio: ['ignore', 'pipe', 'pipe'],
  });
  server.stdout.on('data', (d) => (log += d)); server.stderr.on('data', (d) => (log += d));
  server.on('exit', (c) => (exited = c));
  for (let i = 0; i < 50 && !(await alive()); i++) await wait(200);
  const vivo = () => exited === null;
  const mostraLog = () => console.log(log.split('\n').filter((l) => /Error|TypeError|at /.test(l)).slice(0, 6).join('\n'));
  let ok = true;

  const anon = await connect();
  ok = (await bateria(anon, 'anônimo', vivo, mostraLog)) && ok;
  anon.close();

  if (vivo()) {
    const admin = await connect();
    const r = await emit(admin, 'register', { username: 'admin1', email: 'a@x.com', password: 'senha123' });
    admin.emit('join-text', r.channels.text[0].id);
    ok = (await bateria(admin, 'logado como admin', vivo, mostraLog)) && ok;
    const m = await connect();
    const rm = await emit(m, 'register', { username: 'membro1', email: 'm@x.com', password: 'senha123' });
    m.emit('join-text', rm.channels.text[0].id);
    ok = (await bateria(m, 'logado como membro', vivo, mostraLog)) && ok;
  }

  if (vivo()) {
    // depois de tudo: ainda atende de verdade?
    const c = await connect();
    const res = await emit(c, 'register', { username: 'depois', email: 'd@x.com', password: 'senha123' });
    const bom = res && res.ok;
    console.log((bom ? 'OK   ' : 'FALHA') + ' servidor ainda cadastra e responde depois do fuzz');
    ok = ok && bom;
    c.close();
    const erros = (log.match(/\[socket\] erro/g) || []).length;
    console.log(`     (${erros} erros de handler capturados e registrados — antes cada um seria um crash)`);
  } else ok = false;

  console.log(ok ? '\nFUZZ OK' : '\nFUZZ FALHOU');
  server.kill();
  await wait(300);
  try { fs.rmSync(DATA, { recursive: true, force: true }); } catch {}
  process.exit(ok ? 0 : 1);
})();
