// Sala de espera: conta nova não vê NADA do Squadz até um moderador liberar. O teste manda todos os eventos
// do servidor como conta pendente e confere que nada vaza. Banco TEMPORÁRIO, nada toca a produção.
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');
const ROOT = path.join(__dirname, '..');
const { io } = require('socket.io-client');

const PORT = 39892;
const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'squadz-espera-'));
const URL = `http://127.0.0.1:${PORT}`;
let falhas = 0, total = 0;
const ok = (c, nome, extra = '') => { total++; if (!c) falhas++; console.log((c ? 'OK   ' : 'FALHA'), nome, c ? '' : extra); };
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const emit = (s, ev, data) => new Promise((res) => s.emit(ev, data, res));
const once = (s, ev, ms = 1500) => new Promise((res) => { const t = setTimeout(() => { s.off(ev, h); res(null); }, ms); const h = (d) => { clearTimeout(t); res(d === undefined ? true : d); }; s.once(ev, h); });
const connect = () => new Promise((res) => { const s = io(URL, { transports: ['websocket'], reconnection: false }); s.on('connect', () => res(s)); });
const cadastro = (s, nome) => emit(s, 'register', { username: nome, email: `${nome}@x.com`, password: 'senha123' });

function subir() {
  return new Promise(async (res) => {
    const env = { ...process.env, PORT: String(PORT), DATA_DIR: DATA };
    delete env.SALA_DE_ESPERA;
    const server = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', 'server.js'], { cwd: ROOT, env, stdio: 'ignore' });
    for (let i = 0; i < 50 && !(await fetch(URL).then(() => true).catch(() => false)); i++) await wait(200);
    res(server);
  });
}
const descer = async (server) => { server.kill(); for (let i = 0; i < 25 && (await fetch(URL).then(() => true).catch(() => false)); i++) await wait(200); await wait(300); };

const SOURCE = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');
const EVENTOS = [...new Set([...SOURCE.matchAll(/socket\.on\('([a-z-]+)'/g)].map((m) => m[1]))]
  // use-invite funciona na espera de propósito: está coberto em sala-convite.test.js
  .filter((e) => !['disconnect', 'login', 'register', 'resume', 'logout', 'forgot-password', 'reset-with-token', 'use-invite'].includes(e));

async function main() {
  let server = await subir();
  const socks = [];
  const con = async () => { const s = await connect(); socks.push(s); return s; };
  try {
    const A = await con(), B = await con(), C = await con();

    // ---- primeira conta entra direto e é admin ----
    const ra = await cadastro(A, 'alice');
    ok(ra.ok && !ra.pending && ra.user.role === 'admin' && ra.channels.text.length > 0, 'a primeira conta do banco entra direto, como admin', JSON.stringify(ra));
    const geral = ra.channels.text[0].id;
    A.emit('join-text', geral);
    await wait(200);

    // ---- a conta nova entra na espera, sem receber nada do Squadz ----
    const codigo = ra.servers.find((s) => s.main).invite;
    const semCodigo = once(A, 'pending-users', 500);
    const rb = await cadastro(B, 'bob');
    ok(rb.ok && rb.pending === true, 'conta nova fica na sala de espera', JSON.stringify(rb));
    const vazou = ['servers', 'channels', 'iceServers', 'id'].filter((k) => k in rb);
    ok(!vazou.length && Object.keys(rb.user).sort().join() === 'id,name', 'a resposta não leva servidores, canais, ICE nem dados extras', JSON.stringify(rb));
    ok((await semCodigo) === null, 'sem digitar o código, ninguém vê a pessoa na fila');
    const avisoA = once(A, 'pending-users');
    ok((await emit(B, 'use-invite', codigo)).ok, 'digitando o código, ela entra na fila do servidor');
    const fila = await avisoA;
    ok(fila?.length === 1 && fila[0].name === 'bob', 'o admin é avisado na hora de quem está esperando', JSON.stringify(fila));
    ok(fila && !('email' in fila[0]), 'o email de quem espera não vai na lista', JSON.stringify(fila));

    // ---- com o bob esperando: ele não recebe nenhum evento, mesmo com movimento no servidor ----
    const recebidos = [];
    B.onAny((ev, ...args) => recebidos.push([ev, JSON.stringify(args).slice(0, 200)]));
    const offline = once(A, 'offline');
    const rc = await cadastro(C, 'carol');
    ok(rc.pending === true, 'a segunda conta nova também espera');
    await emit(C, 'use-invite', codigo);
    await emit(A, 'message', { text: 'segredo do grupo, @bob' });
    A.emit('media-state', { muted: true });
    await wait(300);
    const off = await offline;
    ok(off && !off.some((u) => ['bob', 'carol'].includes(u.name)), 'quem espera não aparece na lista de pessoas', JSON.stringify(off));

    // ---- ele tenta todos os eventos, com vários formatos de payload ----
    const convite = (await emit(A, 'create-server', { name: 'Secreto' })).id;
    const servidores = await once(A, 'servers', 800);
    const code = (servidores || []).find((s) => s.id === convite)?.invite;
    const aceitos = [];
    const payloads = [
      undefined, {}, geral, String(geral), code, ra.user.id,
      { userId: rb.user.id }, { userId: ra.user.id }, { userId: rb.user.id, role: 'admin' }, { id: geral, text: 'oi', name: 'novo' },
      { text: 'oi', serverId: 1 }, { query: 'segredo' }, { serverId: 1 }, { type: 'text', name: 'hack', serverId: 1 }, { before: 999999 },
    ];
    for (const ev of EVENTOS) {
      // eventos que recebem só o ack, como dm-list: com payload eles nem responderiam
      const semPayload = await Promise.race([new Promise((res) => B.emit(ev, res)), wait(40).then(() => null)]);
      if (semPayload && (semPayload.ok || Array.isArray(semPayload))) aceitos.push([ev, 'sem payload', JSON.stringify(semPayload).slice(0, 150)]);
      for (const p of payloads) {
        const resp = await Promise.race([emit(B, ev, p), wait(40).then(() => null)]);
        if (resp && (resp.ok || Array.isArray(resp) || Object.keys(resp).some((k) => !['ok', 'error'].includes(k)))) aceitos.push([ev, JSON.stringify(p), JSON.stringify(resp).slice(0, 150)]);
      }
    }
    await wait(400);
    ok(EVENTOS.length > 30, `testou todos os eventos do servidor (${EVENTOS.length})`);
    ok(aceitos.length === 0, 'nenhum evento responde com dados para quem espera', JSON.stringify(aceitos));
    ok(recebidos.length === 0, 'quem espera não recebeu nenhum evento do servidor', JSON.stringify(recebidos));
    const banco = new DatabaseSync(path.join(DATA, 'chat.db'), { readOnly: true });
    const linha = banco.prepare("SELECT approved, role FROM users WHERE username = 'bob'").get();
    const hack = banco.prepare("SELECT COUNT(*) AS n FROM channels WHERE name = 'hack'").get().n;
    const msgs = banco.prepare('SELECT COUNT(*) AS n FROM messages WHERE user_id = ?').get(rb.user.id).n;
    banco.close();
    ok(linha.approved === 0 && linha.role === 'membro', 'ele não se liberou nem mudou o próprio cargo', JSON.stringify(linha));
    ok(hack === 0 && msgs === 0, 'ele não criou canal nem mandou mensagem');
    A.emit('join-dm', rb.user.id);
    await wait(200);
    await emit(A, 'message', { text: 'tentando falar em privado' });
    await wait(200);
    const banco3 = new DatabaseSync(path.join(DATA, 'chat.db'), { readOnly: true });
    const privadas = banco3.prepare("SELECT COUNT(*) AS n FROM messages WHERE channel LIKE 'dm:%'").get().n;
    banco3.close();
    ok(privadas === 0 && recebidos.length === 0, 'mensagem privada para quem espera não é aceita', String(privadas));

    // ---- voltar com a sessão guardada continua na espera ----
    const B2 = await con();
    const res2 = await emit(B2, 'resume', rb.token);
    ok(res2.ok && res2.pending === true && !('channels' in res2), 'reabrir o app continua na espera', JSON.stringify(res2));
    const B3 = await con();
    const log3 = await emit(B3, 'login', { username: 'bob', password: 'senha123' });
    ok(log3.ok && log3.pending === true && !('channels' in log3), 'fazer login de novo continua na espera', JSON.stringify(log3));
    B3.disconnect();

    // ---- membro comum não libera; mod e admin liberam ----
    const aprovado = once(B, 'approved');
    const aprovado2 = once(B2, 'approved');
    const filaDepois = once(A, 'pending-users');
    ok((await emit(A, 'approve-user', { userId: rb.user.id })).ok, 'o admin libera o bob');
    ok(await aprovado && await aprovado2, 'todas as abas de quem esperava recebem o aviso');
    const f2 = await filaDepois;
    ok(f2?.length === 1 && f2[0].name === 'carol', 'quem foi liberado sai da fila', JSON.stringify(f2));
    ok((await emit(A, 'approve-user', { userId: rb.user.id })).ok === false, 'liberar duas vezes é recusado');

    const B4 = await con();
    const entrou = await emit(B4, 'resume', rb.token);
    ok(entrou.ok && !entrou.pending && entrou.channels.text.length > 0 && entrou.servers.length === 1, 'liberado, a mesma sessão entra com tudo', JSON.stringify(entrou).slice(0, 200));
    ok(!entrou.channels.text.some((c) => c.serverId === convite), 'liberado não entra sozinho nos servidores secundários');
    ok((await emit(B4, 'approve-user', { userId: rc.user.id })).ok === false, 'membro comum NÃO libera ninguém');
    ok((await emit(B4, 'reject-user', { userId: rc.user.id })).ok === false, 'membro comum NÃO recusa ninguém');
    const semLista = once(B4, 'pending-users', 500);
    const D = await con();
    const rd = await cadastro(D, 'dave');
    ok(rd.pending === true, 'mais uma conta na espera');
    await emit(D, 'use-invite', codigo);
    ok((await semLista) === null, 'membro comum não recebe a fila');

    const virouMod = once(B4, 'pending-users');
    await emit(A, 'set-role', { userId: rb.user.id, role: 'mod', serverId: 1 });
    const listaMod = await virouMod;
    ok(listaMod?.length === 2, 'quem vira moderador já recebe a fila', JSON.stringify(listaMod));
    const aprovaCarol = once(C, 'approved');
    ok((await emit(B4, 'approve-user', { userId: rc.user.id })).ok, 'o moderador libera a carol');
    ok(await aprovaCarol, 'a carol recebe o aviso');
    ok((await emit(B4, 'reject-user', { userId: ra.user.id })).ok === false, 'recusar não serve contra quem já é membro');
    const banco2 = new DatabaseSync(path.join(DATA, 'chat.db'), { readOnly: true });
    ok(!banco2.prepare('SELECT 1 FROM bans WHERE user_id = ?').get(ra.user.id), 'o admin continua sem ban');
    banco2.close();

    // ---- recusar: derruba, barra o login e o admin pode desfazer ----
    const recusa = once(D, 'banned');
    const caiu = once(D, 'disconnect', 2000);
    ok((await emit(B4, 'reject-user', { userId: rd.user.id })).ok, 'o moderador recusa o dave');
    const r = await recusa;
    ok(r?.refused === true, 'o dave recebe o aviso de recusa', JSON.stringify(r));
    ok(await caiu, 'a conexão do dave é cortada');
    const D2 = await con();
    ok((await emit(D2, 'resume', rd.token)).ok === false, 'a sessão do recusado não vale mais');
    const relog = await emit(D2, 'login', { username: 'dave', password: 'senha123' });
    ok(relog.ok === false, 'o recusado não entra de novo', JSON.stringify(relog));
    const bans = await emit(A, 'bans-list', { serverId: 1 });
    ok(bans.bans.some((b) => b.name === 'dave'), 'o recusado aparece em Banidos');
    const volta = once(A, 'pending-users');
    await emit(A, 'unban-user', { userId: rd.user.id, serverId: 1 });
    const f3 = await volta;
    ok(f3?.length === 1 && f3[0].name === 'dave', 'desbanido volta para a fila, sem entrar sozinho', JSON.stringify(f3));
    const D3 = await con();
    const relog2 = await emit(D3, 'login', { username: 'dave', password: 'senha123' });
    ok(relog2.ok && relog2.pending === true, 'desbanido continua esperando', JSON.stringify(relog2));

    const log = await emit(A, 'mod-log', { serverId: 1 });
    const acoes = log.entries.map((e) => `${e.action}:${e.target}`);
    ok(['approve:bob', 'approve:carol', 'reject:dave'].every((a) => acoes.includes(a)), 'liberar e recusar entram no registro de moderação', JSON.stringify(acoes));

    // ---- migração: quem já tinha conta antes da sala de espera NÃO cai nela ----
    for (const s of socks) s.disconnect();
    await descer(server);
    const antigo = new DatabaseSync(path.join(DATA, 'chat.db'));
    antigo.exec('ALTER TABLE users DROP COLUMN in_main; ALTER TABLE users DROP COLUMN approved;');
    antigo.close();
    server = await subir();
    const M = await con();
    const velho = await emit(M, 'login', { username: 'dave', password: 'senha123' });
    ok(velho.ok && !velho.pending && velho.channels?.text.length > 0, 'na migração, as contas que já existem ficam liberadas', JSON.stringify(velho).slice(0, 200));
    const N = await con();
    const novo = await cadastro(N, 'erin');
    ok(novo.ok && novo.pending === true, 'depois da migração, conta nova espera', JSON.stringify(novo).slice(0, 200));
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
