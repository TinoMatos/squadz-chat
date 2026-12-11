// Convite digitado na sala de espera: sem ele a pessoa não aparece em fila nenhuma; com ele, só na do servidor do
// código, e ainda precisa de um moderador de lá.
// Banco TEMPORÁRIO, nada toca a produção.
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const ROOT = path.join(__dirname, '..');
const { io } = require('socket.io-client');

const PORT = 39895;
const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'squadz-convite-'));
const URL = `http://127.0.0.1:${PORT}`;
let falhas = 0, total = 0;
const ok = (c, nome, extra = '') => { total++; if (!c) falhas++; console.log((c ? 'OK   ' : 'FALHA'), nome, c ? '' : extra); };
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
// sem acesso, vários eventos nem respondem: a espera vence e devolve null
const emit = (s, ev, data) => new Promise((res) => { const t = setTimeout(() => res(null), 1500); s.emit(ev, data, (r) => { clearTimeout(t); res(r); }); });
const once = (s, ev, ms = 1500) => new Promise((res) => { const t = setTimeout(() => { s.off(ev, h); res(null); }, ms); const h = (d) => { clearTimeout(t); res(d === undefined ? true : d); }; s.once(ev, h); });
const dmList = (s) => new Promise((res) => { const t = setTimeout(() => res(null), 800); s.emit('dm-list', (r) => { clearTimeout(t); res(r); }); });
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
    // alice: admin. bob: moderador só do SileGamer. carol e dan: contas novas
    const A = await con(), B0 = await con(), C = await con(), D = await con();
    const ra = await cadastro(A, 'alice');
    const main = ra.servers.find((s) => s.main);
    ok(/^[0-9A-F]{8}$/.test(main.invite || ''), 'o Azilado Chat tem convite', JSON.stringify(main));
    const sile = (await emit(A, 'create-server', { name: 'SileGamer' })).id;
    await wait(100);
    const servidores = once(A, 'servers', 500);
    await emit(A, 'rename-server', { id: sile, name: 'SileGamer' });
    const codigoSile = (await servidores).find((s) => s.id === sile).invite;

    const anonimo = await con();
    ok((await emit(anonimo, 'use-invite', codigoSile)).ok === false, 'sem conta, o convite não vale');

    const rb = await cadastro(B0, 'bob');
    await emit(B0, 'use-invite', codigoSile);
    await emit(A, 'approve-user', { userId: rb.user.id });
    await emit(A, 'set-role', { userId: rb.user.id, role: 'mod', serverId: sile });
    const B = await con();
    const entrouB = once(B, 'pending-users');
    const rb2 = await emit(B, 'resume', rb.token);
    ok(rb2.servers.length === 1 && rb2.servers[0].id === sile, 'bob é só do SileGamer', JSON.stringify(rb2.servers));
    ok(Array.isArray(await entrouB), 'moderador de outro servidor recebe a fila ao entrar');
    ok((await emit(B, 'join-server', main.invite)).ok === false, 'quem está fora do Azilado NÃO entra lá com o código');
    ok((await emit(B, 'approve-user', { userId: ra.user.id })).ok === false, 'bob não libera ninguém no Azilado');

    // ---- carol chega sem convite: bob ainda não vê ----
    const semConvite = once(B, 'pending-users', 600);
    const filaA = once(A, 'pending-users', 600);
    const rc = await cadastro(C, 'carol');
    ok(rc.pending === true && rc.invitedTo === undefined, 'carol espera, sem convite');
    ok((await filaA) === null, 'sem código, nem o admin do Azilado vê a carol');
    ok((await emit(A, 'approve-user', { userId: rc.user.id })).ok === false, 'sem código, nem o admin libera');
    const vazia = await semConvite;
    ok(!vazia || !vazia.some((w) => w.id === rc.user.id), 'bob não vê quem não tem convite do servidor dele', JSON.stringify(vazia));
    ok((await emit(B, 'approve-user', { userId: rc.user.id })).ok === false, 'bob não libera quem não usou o convite dele');
    ok((await emit(B, 'reject-user', { userId: rc.user.id })).ok === false, 'bob não recusa quem não usou o convite dele');

    // ---- códigos ----
    ok((await emit(C, 'use-invite', 'NAOEXISTE')).ok === false, 'código errado é recusado');
    ok((await emit(C, 'use-invite', { x: 1 })).ok === false, 'código com tipo errado é recusado');
    const avisoBob = once(B, 'pending-users');
    const usou = await emit(C, 'use-invite', ` ${codigoSile.toLowerCase()} `);
    ok(usou.ok && usou.server === 'SileGamer', 'código certo, mesmo em minúsculas', JSON.stringify(usou));
    const lista = await avisoBob;
    const carolNaFila = lista?.find((w) => w.id === rc.user.id);
    ok(carolNaFila?.serverId === sile && carolNaFila.serverName === 'SileGamer', 'bob é avisado da carol, com o servidor', JSON.stringify(lista));

    // ---- o convite sozinho não libera nada ----
    const C2 = await con();
    const resumo = await emit(C2, 'resume', rc.token);
    ok(resumo.pending === true && resumo.invitedTo === 'SileGamer' && !('channels' in resumo), 'o convite sozinho NÃO libera, e fica lembrado', JSON.stringify(resumo));
    ok((await dmList(C2)) === null, 'na espera continua sem acesso a nada');

    // ---- moderador do servidor recusa: ela continua na espera, fora daquele servidor ----
    const recusa = once(C, 'invite-refused');
    ok((await emit(B, 'reject-user', { userId: rc.user.id })).ok, 'bob recusa a entrada no SileGamer');
    ok(await recusa, 'carol é avisada');
    ok(C.connected, 'carol continua conectada');
    const de = await emit(C2, 'resume', rc.token);
    ok(de.pending === true && de.invitedTo === undefined, 'ela segue na espera, sem convite', JSON.stringify(de));
    const denovo = await emit(C, 'use-invite', codigoSile);
    ok(denovo.ok === false && /recusada/.test(denovo.error), 'não adianta usar o mesmo convite de novo', JSON.stringify(denovo));
    await emit(A, 'unban-user', { userId: rc.user.id, serverId: sile });
    ok((await emit(C, 'use-invite', codigoSile)).ok, 'desfeita a recusa, o convite volta a valer');

    // ---- moderador do servidor libera: ela fica só lá ----
    const aprovou = once(C, 'approved');
    ok((await emit(B, 'approve-user', { userId: rc.user.id })).ok, 'bob libera a carol no SileGamer, sem ser moderador do Azilado');
    ok(await aprovou, 'carol recebe o aviso');
    const C3 = await con();
    const final = await emit(C3, 'resume', rc.token);
    ok(final.servers.length === 1 && final.servers[0].id === sile, 'carol fica só no SileGamer', JSON.stringify(final.servers));
    ok(Array.isArray(await dmList(C3)), 'liberada, passa a ter acesso');
    ok(final.servers[0].invite === codigoSile, 'membro do servidor secundário vê o código de lá, como sempre');

    // ---- convite do Azilado Chat ----
    const rd = await cadastro(D, 'dan');
    await wait(300); // o aviso do cadastro não pode ser confundido com o do convite
    const avisoA = once(A, 'pending-users');
    const semBob = once(B, 'pending-users', 800);
    ok((await emit(D, 'use-invite', main.invite)).ok, 'dan usa o convite do Azilado Chat');
    const fa = await avisoA;
    ok(fa?.find((w) => w.id === rd.user.id)?.serverId === main.id, 'moderador do Azilado vê o pedido', JSON.stringify(fa));
    const fb = await semBob;
    ok(!fb || !fb.some((w) => w.id === rd.user.id), 'moderador de outro servidor não vê', JSON.stringify(fb));
    ok((await dmList(D)) === null, 'o código do Azilado também não libera sozinho');
    const aprovouD = once(D, 'approved');
    ok((await emit(A, 'approve-user', { userId: rd.user.id })).ok, 'alice libera o dan');
    ok(await aprovouD, 'dan recebe o aviso');
    const D2 = await con();
    const dan = await emit(D2, 'resume', rd.token);
    ok(dan.servers.length === 1 && dan.servers[0].main, 'dan fica no Azilado Chat', JSON.stringify(dan.servers));
    ok(dan.servers[0].invite === undefined, 'membro comum não vê o código do Azilado', JSON.stringify(dan.servers[0]));
    ok((await emit(A, 'join-server', main.invite)).ok, 'quem já é do Azilado não dá erro com o código');

    // ---- limite: não dá para ficar chutando código ----
    const E = await con();
    const re = await cadastro(E, 'erin');
    await emit(A, 'set-role', { userId: rd.user.id, role: 'mod', serverId: 1 });
    await wait(200);
    const filaDan = once(D2, 'pending-users', 600);
    await emit(E, 'use-invite', codigoSile);
    const fd = await filaDan;
    ok(!fd || !fd.some((w) => w.id === re.user.id), 'moderador do Azilado não vê quem pediu outro servidor', JSON.stringify(fd));
    const respostas = [];
    for (let i = 0; i < 7; i++) respostas.push(await emit(E, 'use-invite', `CHUTE${i}`));
    ok(/rápido demais/.test(respostas.at(-1).error || ''), 'chutar código bate no limite', JSON.stringify(respostas.at(-1)));
    const E2 = await con();
    await emit(E2, 'resume', re.token);
    ok(/rápido demais/.test((await emit(E2, 'use-invite', 'CHUTE9')).error || ''), 'reconectar não zera o limite');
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
