// Liberar para um servidor só: a pessoa fica naquele servidor e não fica sabendo de quem é só de outro.
// O teste procura o nome de quem não deveria aparecer em TUDO que chega. Banco TEMPORÁRIO, nada toca a produção.
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');
const ROOT = path.join(__dirname, '..');
const { io } = require('socket.io-client');

const PORT = 39894;
const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'squadz-por-servidor-'));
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
    // alice: admin de tudo. bob: só do Azilado Chat. carol: será liberada só no SileGamer
    const A = await con(), B0 = await con(), C0 = await con();
    const ra = await cadastro(A, 'alice');
    const geral = ra.channels.text[0].id;
    const voz = ra.channels.voice[0].id;
    const sile = (await emit(A, 'create-server', { name: 'SileGamer' })).id;
    ok(Number.isInteger(sile), 'cria o servidor SileGamer');
    // cada servidor é independente: a sala nasce no servidor pedido, e sem servidor não nasce em lugar nenhum
    let canais = once(A, 'channels', 800);
    const salaSile = await emit(A, 'create-channel', { type: 'voice', name: 'SalaSile', serverId: sile });
    const sala = (await canais)?.voice.find((c) => c.id === salaSile.id);
    ok(sala?.serverId === sile, 'sala criada no SileGamer fica no SileGamer', JSON.stringify(sala));
    ok((await emit(A, 'create-channel', { type: 'voice', name: 'SemServidor' })).ok === false, 'criar sala sem dizer o servidor é recusado');
    const codigoDe = async (id, name) => {
      const sv = once(A, 'servers', 800);
      await emit(A, 'rename-server', { id, name });
      return (await sv).find((s) => s.id === id).invite;
    };
    const codigoSile = await codigoDe(sile, 'SileGamer');
    A.emit('join-text', geral);
    const rb = await cadastro(B0, 'bob');
    await emit(B0, 'use-invite', ra.servers.find((s) => s.main).invite);
    await emit(A, 'approve-user', { userId: rb.user.id });
    const B = await con();
    const rb2 = await emit(B, 'resume', rb.token);
    ok(rb2.servers.length === 1 && rb2.servers[0].main, 'com o código do Azilado, fica no Azilado Chat', JSON.stringify(rb2.servers));
    B.emit('join-text', geral);
    await wait(150);
    const rc = await cadastro(C0, 'carol');
    ok(rc.pending === true, 'carol entra na espera');
    ok((await emit(A, 'approve-user', { userId: rc.user.id })).ok === false, 'sem convite, ninguém libera');
    await emit(C0, 'use-invite', codigoSile);

    // ---- quem pode liberar em qual servidor ----
    await emit(A, 'set-role', { userId: rb.user.id, role: 'mod', serverId: 1 });
    ok((await emit(B, 'approve-user', { userId: rc.user.id })).ok === false, 'moderador do Azilado NÃO libera quem pediu outro servidor');
    ok((await emit(B, 'reject-user', { userId: rc.user.id })).ok === false, 'moderador do Azilado NÃO recusa quem pediu outro servidor');
    await emit(A, 'set-role', { userId: rb.user.id, role: 'membro', serverId: 1 });

    // ---- liberada só no SileGamer ----
    const aprovou = once(C0, 'approved');
    ok((await emit(A, 'approve-user', { userId: rc.user.id })).ok, 'admin libera a carol no SileGamer');
    ok(await aprovou, 'carol recebe o aviso');
    const C = await con();
    const recebidos = [];
    C.onAny((ev, ...args) => recebidos.push(ev + ' ' + JSON.stringify(args)));
    const rc2 = await emit(C, 'resume', rc.token);
    ok(rc2.ok && !rc2.pending && rc2.servers.length === 1 && rc2.servers[0].id === sile, 'carol vê só o SileGamer', JSON.stringify(rc2.servers));
    ok(rc2.channels.text.every((c) => c.serverId === sile) && rc2.channels.voice.every((c) => c.serverId === sile), 'carol recebe só os canais do SileGamer', JSON.stringify(rc2.channels));
    const canalSile = rc2.channels.text.find((c) => !c.guide).id;
    await wait(300);

    // ---- movimento no Azilado Chat: nada disso chega nela ----
    await emit(A, 'message', { text: 'segredo-do-azilado' });
    await emit(B, 'message', { text: 'bob falando no azilado' });
    await emit(B, 'update-profile', { name: 'bob', email: 'bob@x.com' });
    await new Promise((res) => B.emit('join-voice', voz, res));
    B.emit('speaking', true);
    await wait(400);
    const tudo = recebidos.join('\n');
    ok(recebidos.some((r) => r.startsWith('online')), 'carol recebe a lista de pessoas', tudo.slice(0, 300));
    ok(!tudo.includes('bob') && !tudo.includes(rb.user.id + ',"name"'), 'o nome do bob nunca chega nela', tudo.slice(0, 800));
    ok(!tudo.includes('segredo-do-azilado'), 'mensagem do Azilado nunca chega nela');
    ok(!recebidos.some((r) => r.startsWith('channel-ping') || r.startsWith('speaking')), 'nem aviso de canal nem "falando" do Azilado', tudo.slice(0, 500));

    // ---- ela tenta entrar à força ----
    C.emit('join-text', geral);
    const hist = once(C, 'history', 400);
    ok((await hist) === null, 'não abre canal do Azilado pelo id');
    const entrouVoz = await Promise.race([new Promise((res) => C.emit('join-voice', voz, res)), wait(400).then(() => 'recusado')]);
    ok(entrouVoz === 'recusado', 'não entra em sala de voz do Azilado pelo id', JSON.stringify(entrouVoz));
    C.emit('join-dm', rb.user.id);
    await wait(200);
    C.emit('join-text', canalSile);
    await wait(200);
    ok((await emit(C, 'mod-log', { serverId: 1 })).ok === false, 'não vê o registro do Azilado');
    ok((await emit(C, 'approve-user', { userId: rb.user.id })).ok === false, 'não libera ninguém');
    const banco = new DatabaseSync(path.join(DATA, 'chat.db'), { readOnly: true });
    ok(banco.prepare("SELECT COUNT(*) AS n FROM messages WHERE channel LIKE 'dm:%'").get().n === 0, 'não abre conversa privada com quem não tem servidor em comum');
    banco.close();

    // ---- quem é só do Azilado também não vê a carol ----
    const listaB = once(B, 'online');
    const listaA = once(A, 'online');
    B.emit('leave-voice');
    const [olhaB, olhaA] = [await listaB, await listaA];
    ok(olhaB && !olhaB.some((u) => u.id === rc.user.id), 'bob não vê a carol', JSON.stringify(olhaB));
    const carolNaA = olhaA?.find((u) => u.id === rc.user.id);
    ok(carolNaA && carolNaA.main === false, 'alice vê a carol, marcada como fora do Azilado', JSON.stringify(olhaA));

    // ---- as duas se falam no SileGamer ----
    await new Promise((r) => { A.emit('join-text', canalSile); setTimeout(r, 200); });
    const chegou = once(A, 'message');
    ok((await emit(C, 'message', { text: 'oi do sile' })).ok, 'carol manda mensagem no SileGamer');
    ok((await chegou)?.msg?.text === 'oi do sile', 'alice recebe');

    // ---- depois, adicionada ao Azilado ----
    ok((await emit(B, 'add-to-main', { userId: rc.user.id })).ok === false, 'membro comum não adiciona ao Azilado');
    const novosServidores = once(C, 'servers');
    ok((await emit(A, 'add-to-main', { userId: rc.user.id })).ok, 'alice adiciona a carol ao Azilado');
    const sv = await novosServidores;
    ok(sv?.length === 2 && sv.some((s) => s.main), 'carol passa a ver os dois servidores', JSON.stringify(sv));
    ok((await emit(A, 'add-to-main', { userId: rc.user.id })).ok === false, 'adicionar de novo é recusado');

    // ---- quem fica sem servidor volta para a fila ----
    const D0 = await con();
    const rd = await cadastro(D0, 'dave');
    await emit(D0, 'use-invite', codigoSile);
    await emit(A, 'approve-user', { userId: rd.user.id });
    const D = await con();
    await emit(D, 'resume', rd.token);
    const mudou = once(D, 'access-changed');
    const fila = once(A, 'pending-users');
    ok((await emit(D, 'leave-server', sile)).ok, 'dave sai do único servidor');
    ok(await mudou, 'o app dele é avisado');
    ok(!(await fila)?.some((u) => u.id === rd.user.id), 'sem servidor, dave só volta para uma fila se digitar um código');
    ok((await dmList(D)) === null && (await emit(D, 'mod-log', { serverId: 1 }))?.ok === false, 'sem servidor, o socket perde o acesso na hora');
    const D2 = await con();
    const volta = await emit(D2, 'resume', rd.token);
    ok(volta.ok && volta.pending === true && !('channels' in volta), 'reabrindo, cai na tela de espera', JSON.stringify(volta));
    socks.splice(socks.indexOf(D), 1); D.disconnect();

    // ---- banido do único servidor: volta para a fila, mas não dá para liberar lá de novo ----
    await emit(D2, 'use-invite', codigoSile);
    await emit(A, 'approve-user', { userId: rd.user.id });
    const D3 = await con();
    await emit(D3, 'resume', rd.token);
    ok((await emit(A, 'ban-user', { userId: rd.user.id, serverId: sile })).ok, 'alice bane o dave do SileGamer');
    await wait(200);
    const naoLibera = await emit(D2, 'use-invite', codigoSile);
    ok(naoLibera.ok === false && /recusada/.test(naoLibera.error || ''), 'banido do servidor não usa o convite de lá de novo', JSON.stringify(naoLibera));

    // ---- servidor excluído: quem só estava nele volta para a fila ----
    const outro = (await emit(A, 'create-server', { name: 'Outro' })).id;
    await emit(D2, 'use-invite', await codigoDe(outro, 'Outro'));
    await emit(A, 'approve-user', { userId: rd.user.id });
    const D4 = await con();
    await emit(D4, 'resume', rd.token);
    const mudou2 = once(D4, 'access-changed');
    ok((await emit(A, 'delete-server', outro)).ok, 'alice exclui o servidor');
    ok(await mudou2, 'quem só estava nele é avisado');
    const D5 = await con();
    ok((await emit(D5, 'resume', rd.token)).pending === true, 'e volta para a sala de espera');

    const log = await emit(A, 'mod-log', { serverId: sile });
    ok(log.entries.some((e) => e.action === 'approve' && e.target === 'carol'), 'liberar entra no registro do servidor escolhido', JSON.stringify(log.entries));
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
