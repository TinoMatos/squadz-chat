// Quem já foi liberado em outro servidor e digita o código do Azilado Chat: vira um pedido na fila dos
// moderadores do Azilado (não entra sozinho). Aprovar coloca a pessoa lá sem tirar do outro servidor; recusar só
// apaga o pedido, sem barrar a conta. Banco TEMPORÁRIO, nada toca a produção.
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');
const ROOT = path.join(__dirname, '..');
const { io } = require('socket.io-client');

const PORT = 39902;
const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'squadz-pedido-'));
const URL = `http://127.0.0.1:${PORT}`;
let falhas = 0, total = 0;
const ok = (c, nome, extra = '') => { total++; if (!c) falhas++; console.log((c ? 'OK   ' : 'FALHA'), nome, c ? '' : extra); };
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const emit = (s, ev, data) => new Promise((res) => { const t = setTimeout(() => res(null), 1500); s.emit(ev, data, (r) => { clearTimeout(t); res(r); }); });
const once = (s, ev, ms = 1500) => new Promise((res) => { const t = setTimeout(() => { s.off(ev, h); res(null); }, ms); const h = (d) => { clearTimeout(t); res(d === undefined ? true : d); }; s.once(ev, h); });
const connect = () => new Promise((res) => { const s = io(URL, { transports: ['websocket'], reconnection: false }); s.on('connect', () => res(s)); });
const cadastro = (s, nome) => emit(s, 'register', { username: nome, email: `${nome}@x.com`, password: 'senha123' });

async function main() {
  const env = { ...process.env, PORT: String(PORT), DATA_DIR: DATA };
  delete env.SALA_DE_ESPERA;
  const server = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', 'server.js'], { cwd: ROOT, env, stdio: 'ignore' });
  for (let i = 0; i < 50 && !(await fetch(URL).then(() => true).catch(() => false)); i++) await wait(200);
  const socks = [];
  const con = async () => { const s = await connect(); socks.push(s); return s; };
  try {
    const A = await con(), B0 = await con();
    const ra = await cadastro(A, 'alice');
    const main = ra.servers.find((s) => s.main);
    const sile = (await emit(A, 'create-server', { name: 'SileGamer' })).id;
    const banco = new DatabaseSync(path.join(DATA, 'chat.db'), { readOnly: true });
    const codigoSile = banco.prepare('SELECT invite FROM servers WHERE id = ?').get(sile).invite;
    banco.close();

    // bob entra só no SileGamer
    const rb = await cadastro(B0, 'bob');
    await emit(B0, 'use-invite', codigoSile);
    ok((await emit(A, 'approve-user', { userId: rb.user.id })).ok, 'bob é liberado no SileGamer');
    const B = await con();
    const rb2 = await emit(B, 'resume', rb.token);
    ok(rb2.servers.length === 1 && rb2.servers[0].id === sile, 'bob é só do SileGamer', JSON.stringify(rb2.servers));

    // ---- código do Azilado vira pedido ----
    const filaA = once(A, 'pending-users');
    const pedido = await emit(B, 'join-server', main.invite);
    ok(pedido.ok === false && /Pedido enviado/.test(pedido.error || ''), 'o código do Azilado não entra sozinho, mas avisa que o pedido foi', JSON.stringify(pedido));
    const fila = await filaA;
    ok(fila?.some((w) => w.id === rb.user.id && w.serverId === main.id), 'o admin do Azilado vê o pedido do bob na fila', JSON.stringify(fila));

    // ---- recusar só apaga o pedido ----
    const filaVazia = once(A, 'pending-users');
    ok((await emit(A, 'reject-user', { userId: rb.user.id })).ok, 'alice recusa o pedido');
    const fv = await filaVazia;
    ok(fv && !fv.some((w) => w.id === rb.user.id), 'o pedido sai da fila', JSON.stringify(fv));
    ok(B.connected, 'recusar não derruba o bob');
    const msg = await emit(B, 'message', { text: 'ainda aqui' });
    ok(msg !== null, 'bob continua usando o SileGamer');
    ok((await emit(A, 'approve-user', { userId: rb.user.id })).ok === false, 'sem pedido, não dá para aprovar');

    // ---- pede de novo e é aprovado ----
    await emit(B, 'join-server', main.invite);
    const novosServidores = once(B, 'servers');
    ok((await emit(A, 'approve-user', { userId: rb.user.id })).ok, 'alice aprova o novo pedido');
    const sv = await novosServidores;
    ok(sv?.length === 2 && sv.some((s) => s.main) && sv.some((s) => s.id === sile), 'bob passa a ver os dois servidores', JSON.stringify(sv));
    ok((await emit(B, 'join-server', main.invite)).ok === true, 'depois de aprovado, o código do Azilado só abre o servidor');
    ok((await emit(A, 'approve-user', { userId: rb.user.id })).ok === false, 'não aprova de novo quem já entrou');
  } catch (e) {
    ok(false, 'o teste rodou até o fim', e.stack);
  } finally {
    for (const s of socks) s.disconnect();
    server.kill();
    await wait(500); // o Windows só libera o banco depois que o processo sai
    try { fs.rmSync(DATA, { recursive: true, force: true }); } catch {}
  }
  console.log(`\n${total - falhas}/${total} passaram`);
  process.exit(falhas ? 1 : 0);
}
main();
