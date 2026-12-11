// O banco guarda só o hash da sessão: quem obtém uma cópia do banco ou de um backup não entra nas contas.
// Inclui a migração de um banco no formato antigo, sem deslogar ninguém. Banco TEMPORÁRIO.
const { spawn } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');
const ROOT = path.join(__dirname, '..');
const { io } = require('socket.io-client');

const PORT = 39899;
const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'squadz-sessao-'));
const URL = `http://127.0.0.1:${PORT}`;
const DB = path.join(DATA, 'chat.db');
let falhas = 0, total = 0;
const ok = (c, nome, extra = '') => { total++; if (!c) falhas++; console.log((c ? 'OK   ' : 'FALHA'), nome, c ? '' : extra); };
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const emit = (s, ev, data) => new Promise((res) => { const t = setTimeout(() => res(null), 3000); s.emit(ev, data, (r) => { clearTimeout(t); res(r); }); });
const connect = () => new Promise((res) => { const s = io(URL, { transports: ['websocket'], reconnection: false }); s.on('connect', () => res(s)); });
const sha = (t) => crypto.createHash('sha256').update(t).digest('hex');

let server;
async function subir() {
  server = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', 'server.js'], { cwd: ROOT, env: { ...process.env, PORT: String(PORT), DATA_DIR: DATA, SALA_DE_ESPERA: '0' }, stdio: 'ignore' });
  for (let i = 0; i < 50 && !(await fetch(URL).then(() => true).catch(() => false)); i++) await wait(200);
}
async function descer() {
  server.kill();
  for (let i = 0; i < 25 && (await fetch(URL).then(() => true).catch(() => false)); i++) await wait(200);
  await wait(400);
}
const comBanco = (fn) => { const d = new DatabaseSync(DB); try { return fn(d); } finally { d.close(); } };
const conteudoSessoes = () => comBanco((d) => JSON.stringify(d.prepare('SELECT * FROM sessions').all()));
const entra = async (token) => { const s = await connect(); const r = await emit(s, 'resume', token); s.disconnect(); return r?.ok === true; };

async function main() {
  await subir();
  try {
    const A = await connect();
    const ra = await emit(A, 'register', { username: 'alice', email: 'a@x.com', password: 'senha123' });
    ok(ra?.ok && ra.token, 'a conta entra e recebe a sessão');
    const salvo = conteudoSessoes();
    ok(!salvo.includes(ra.token), 'o banco não guarda o token da sessão', salvo.slice(0, 200));
    ok(salvo.includes(sha(ra.token)), 'o banco guarda só o hash', salvo.slice(0, 200));
    ok(await entra(ra.token), 'o token de verdade continua entrando');
    ok(!(await entra(sha(ra.token))), 'o valor copiado do banco NÃO entra');

    // ---- trocar a senha mantém esta sessão e apaga as outras ----
    const B = await connect();
    const rb = await emit(B, 'login', { username: 'alice', password: 'senha123' });
    ok(await emit(A, 'change-password', { current: 'senha123', password: 'novasenha1' }).then((r) => r?.ok), 'troca a senha');
    ok(await entra(ra.token), 'quem trocou a senha continua com a sessão');
    ok(!(await entra(rb.token)), 'a outra sessão é apagada');

    // ---- sair apaga a sessão ----
    const C = await connect();
    const rc = await emit(C, 'login', { username: 'alice', password: 'novasenha1' });
    C.emit('logout', rc.token);
    await wait(200);
    ok(!(await entra(rc.token)), 'sair apaga a sessão');
    A.disconnect(); B.disconnect(); C.disconnect();

    // ---- migração: banco antigo, com o token puro ----
    await descer();
    comBanco((d) => d.exec(`DROP TABLE sessions;
      CREATE TABLE sessions (token TEXT PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id), created_at INTEGER NOT NULL);`));
    const tokenAntigo = 'a'.repeat(64);
    comBanco((d) => d.prepare('INSERT INTO sessions (token, user_id, created_at) VALUES (?, 1, ?)').run(tokenAntigo, Date.now()));
    await subir();
    const migrado = conteudoSessoes();
    ok(!migrado.includes(tokenAntigo), 'a migração tira o token puro do banco', migrado.slice(0, 200));
    ok(await entra(tokenAntigo), 'quem já estava logado continua logado depois da migração');

    // ---- reiniciar de novo não pode aplicar o hash duas vezes ----
    await descer();
    await subir();
    ok(await entra(tokenAntigo), 'reiniciar outra vez não derruba ninguém');
    ok(comBanco((d) => d.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE name = 'sessions_new'").get().n) === 0, 'a migração não deixa tabela sobrando');
  } catch (e) {
    ok(false, 'o teste rodou até o fim', e.stack);
  } finally {
    server.kill();
    await wait(500); // o Windows só libera o banco depois que o processo sai
    try { fs.rmSync(DATA, { recursive: true, force: true }); } catch {}
  }
  console.log(`\n${total - falhas}/${total} passaram`);
  process.exit(falhas ? 1 : 0);
}
main();
