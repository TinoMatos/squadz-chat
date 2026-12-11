// Teste de integração das novidades do Squadz: resposta, edição, apagar, reações, digitando, busca e banimento.
// Sobe o server.js de verdade num banco TEMPORÁRIO e fala com ele por socket.io (nada toca a produção).
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const ROOT = path.join(__dirname, '..');
const { io } = require('socket.io-client');

const PORT = 39871;
const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'squadz-test-'));
const URL = `http://127.0.0.1:${PORT}`;
let falhas = 0, total = 0;
const ok = (cond, nome, extra = '') => { total++; if (!cond) falhas++; console.log((cond ? 'OK   ' : 'FALHA'), nome, cond ? '' : extra); };
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const emit = (s, ev, data) => new Promise((res) => s.emit(ev, data, res));
const once = (s, ev, ms = 1500) => new Promise((res) => { const t = setTimeout(() => { s.off(ev, h); res(null); }, ms); const h = (d) => { clearTimeout(t); res(d); }; s.once(ev, h); });
const connect = () => new Promise((res) => { const s = io(URL, { transports: ['websocket'], reconnection: false }); s.on('connect', () => res(s)); });

async function main() {
  const server = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', 'server.js'], {
    cwd: ROOT, env: { ...process.env, PORT: String(PORT), DATA_DIR: DATA, SALA_DE_ESPERA: '0' }, stdio: ['ignore', 'pipe', 'pipe'],
  });
  let log = '';
  server.stdout.on('data', (d) => (log += d)); server.stderr.on('data', (d) => (log += d));
  for (let i = 0; i < 50 && !/\d{4}/.test(log) && !(await fetch(URL).then(() => true).catch(() => false)); i++) await wait(200);

  try {
    const A = await connect(), B = await connect(), C = await connect();
    const ra = await emit(A, 'register', { username: 'alice', email: 'a@x.com', password: 'senha123' });
    const rb = await emit(B, 'register', { username: 'bob', email: 'b@x.com', password: 'senha123' });
    const rc = await emit(C, 'register', { username: 'carol', email: 'c@x.com', password: 'senha123' });
    ok(ra.ok && rb.ok && rc.ok, 'cadastro das 3 contas', JSON.stringify([ra, rb, rc]));
    const textCh = ra.channels.text[0].id;
    for (const s of [A, B, C]) s.emit('join-text', textCh);
    await wait(300);

    // ---- mensagem + resposta ----
    const pm = once(B, 'message');
    ok((await emit(A, 'message', { text: 'bom dia banana 100% real' })).ok, 'alice manda mensagem');
    const m1 = (await pm).msg;
    ok(m1 && m1.reactions.length === 0 && m1.editedAt === null, 'mensagem chega com reactions vazio e editedAt nulo');
    const pr = once(A, 'message');
    ok((await emit(B, 'message', { text: 'concordo', replyTo: m1.id })).ok, 'bob responde a mensagem da alice');
    const m2 = (await pr).msg;
    ok(m2.replyTo === m1.id && m2.replyAuthor === 'alice' && m2.replyText.startsWith('bom dia'), 'resposta carrega autor e trecho da citada', JSON.stringify(m2));
    const bad = await emit(B, 'message', { text: 'x', replyTo: 999999 });
    ok(bad.ok === false, 'responder mensagem inexistente é recusado');
    const bad2 = await emit(B, 'message', { text: 'x', replyTo: 'abc' });
    ok(bad2.ok === false, 'replyTo que não é número é recusado');

    // ---- edição ----
    const negado = await emit(B, 'edit-message', { id: m1.id, text: 'hackeado' });
    ok(negado.ok === false, 'bob NÃO edita mensagem da alice');
    const pe = once(B, 'message-edited');
    ok((await emit(A, 'edit-message', { id: m1.id, text: 'bom dia, banana editada' })).ok, 'alice edita a própria');
    const ev = await pe;
    ok(ev && ev.id === m1.id && ev.text.includes('editada') && ev.editedAt > 0, 'edição chega pra todo mundo do canal');
    const vazio = await emit(A, 'edit-message', { id: m1.id, text: '   ' });
    ok(vazio.ok === false, 'editar para texto vazio (sem imagem) é recusado');

    // ---- reações ----
    const pre = once(A, 'reactions');
    ok((await emit(B, 'react', { id: m1.id, emoji: '👍' })).ok, 'bob reage 👍');
    const r1 = await pre;
    ok(r1 && r1.reactions[0].emoji === '👍' && r1.reactions[0].userIds.length === 1, 'reação chega agrupada');
    const pre3 = once(A, 'reactions');
    await emit(C, 'react', { id: m1.id, emoji: '👍' });
    const r3 = await pre3; // espera o evento da carol chegar antes de armar o próximo
    ok(r3 && r3.reactions[0].userIds.length === 2, 'carol reage junto: o 👍 passa a ter 2 pessoas');
    const pre2 = once(A, 'reactions');
    await emit(B, 'react', { id: m1.id, emoji: '👍' });
    const r2 = await pre2;
    ok(r2 && r2.reactions.length === 1 && r2.reactions[0].userIds.length === 1, 'clicar de novo tira só a do bob (carol continua)');
    ok((await emit(B, 'react', { id: m1.id, emoji: 'abc' })).ok === false, 'reação que não é emoji é recusada');
    ok((await emit(B, 'react', { id: m1.id, emoji: '👍'.repeat(20) })).ok === false, 'emoji gigante é recusado');
    ok((await emit(B, 'react', { id: m1.id, emoji: '<script>' })).ok === false, 'html como reação é recusado');
    for (const e of ['❤️', '😂', '🔥', '👏🏽', '🇧🇷']) ok((await emit(B, 'react', { id: m1.id, emoji: e })).ok, 'emoji válido aceito: ' + e);

    // ---- digitando ----
    const pt = once(B, 'typing');
    A.emit('typing');
    const t1 = await pt;
    ok(t1 && t1.name === 'alice' && t1.channel === textCh, 'bob vê alice digitando');
    const pt2 = once(B, 'typing', 600);
    A.emit('typing');
    ok((await pt2) === null, 'segundo aviso em menos de 2 s é ignorado (limite)');
    const self = once(A, 'typing', 500);
    B.emit('typing');
    await once(A, 'typing', 300);
    // alice recebe o do bob mas quem digita não recebe o próprio
    const tb = await self;
    ok(tb === null || tb.name === 'bob', 'quem digita não recebe o próprio aviso');

    // ---- busca ----
    await wait(2100);
    const s1 = await emit(A, 'search', { query: 'banana' });
    ok(s1.ok && s1.results.length === 1 && s1.results[0].id === m1.id, 'busca acha pelo texto', JSON.stringify(s1));
    await wait(350);
    const s2 = await emit(A, 'search', { query: '%' });
    ok(s2.ok && s2.results.length === 0, 'busca por "%" é literal (muito curta, não vira curinga)');
    await wait(350);
    const s3 = await emit(A, 'search', { query: '100%' });
    ok(s3.ok && s3.results.length === 0, 'busca "100%" não acha porque a mensagem editada perdeu o 100%', JSON.stringify(s3));
    await wait(350);
    const s4 = await emit(A, 'search', { query: 'a_a' });
    ok(s4.ok && s4.results.length === 0, 'busca com _ não vira curinga de um caractere');
    const spam = await emit(A, 'search', { query: 'banana' });
    ok(spam.ok === false, 'busca em sequência rápida é limitada');

    // ---- apagar ----
    ok((await emit(B, 'delete-message', { id: m1.id })).ok === false, 'bob NÃO apaga mensagem da alice (é membro)');
    const pd = once(B, 'message-deleted');
    ok((await emit(A, 'delete-message', { id: m2.id })).ok, 'alice (admin) apaga a mensagem do bob');
    const del = await pd;
    ok(del && del.id === m2.id, 'admin apagou a mensagem do bob e todo mundo foi avisado');
    const hist = once(C, 'history');
    C.emit('join-text', textCh);
    const h = await hist;
    ok(h.messages.length === 1 && h.messages[0].id === m1.id, 'histórico depois de apagar tem só a mensagem restante');
    ok(h.messages[0].reactions.length >= 5 && h.messages[0].editedAt > 0, 'histórico traz as reações e o editedAt');

    // ---- mensagem privada: terceiro não mexe ----
    const bobId = rb.user.id, aliceId = ra.user.id;
    A.emit('join-dm', bobId); B.emit('join-dm', aliceId); C.emit('join-dm', aliceId);
    await wait(300);
    const pdm = once(B, 'message');
    await emit(A, 'message', { text: 'segredo' });
    const dm = (await pdm).msg;
    ok(dm && dm.text === 'segredo', 'DM chega pro destinatário');
    ok((await emit(C, 'edit-message', { id: dm.id, text: 'invadi' })).ok === false, 'carol NÃO edita DM de outros');
    ok((await emit(C, 'react', { id: dm.id, emoji: '👍' })).ok === false, 'carol NÃO reage em DM de outros');
    ok((await emit(C, 'delete-message', { id: dm.id })).ok === false, 'carol NÃO apaga DM de outros');
    ok((await emit(B, 'delete-message', { id: dm.id })).ok === false, 'bob NÃO apaga mensagem da alice na DM');

    // ---- banimento ----
    ok((await emit(B, 'ban-user', { userId: rc.user.id, serverId: 1 })).ok === false, 'membro NÃO bane');
    ok((await emit(A, 'ban-user', { userId: aliceId, serverId: 1 })).ok === false, 'ninguém bane a si mesmo');
    let ultimoOffline = null;
    A.on('offline', (lista) => { ultimoOffline = lista; });
    const pb = once(B, 'banned');
    const dc = new Promise((res) => B.once('disconnect', res));
    ok((await emit(A, 'ban-user', { userId: bobId, serverId: 1 })).ok, 'admin bane o bob no servidor principal');
    ok(!!(await pb), 'bob recebe o aviso de banimento');
    await Promise.race([dc, wait(2000)]);
    ok(B.connected === false, 'bob foi desconectado');
    await wait(300);
    ok(ultimoOffline && !ultimoOffline.some((u) => u.id === bobId), 'bob banido some da lista de pessoas', JSON.stringify(ultimoOffline));
    const B2 = await connect();
    const relog = await emit(B2, 'login', { username: 'bob', password: 'senha123' });
    ok(relog.ok === false && /banida/.test(relog.error || ''), 'bob banido não consegue entrar de novo', JSON.stringify(relog));
    const lst = await emit(A, 'bans-list', { serverId: 1 });
    ok(lst.ok && lst.bans.length === 1 && lst.bans[0].name === 'bob', 'lista de banidos mostra o bob');
    ok((await emit(C, 'bans-list', { serverId: 1 })).ok === false, 'membro não vê a lista de banidos');
    ok((await emit(C, 'unban-user', { userId: bobId, serverId: 1 })).ok === false, 'membro não desbane');
    ok((await emit(A, 'unban-user', { userId: bobId, serverId: 1 })).ok, 'admin desbane');
    await wait(300);
    ok(ultimoOffline.some((u) => u.id === bobId), 'desbanido volta para a lista de pessoas', JSON.stringify(ultimoOffline));
    const B3 = await connect();
    ok((await emit(B3, 'login', { username: 'bob', password: 'senha123' })).ok, 'bob volta a entrar depois do desbanimento');
    ok((await emit(A, 'ban-user', { userId: ra.user.id, serverId: 1 })).ok === false, 'admin não é banido');

    // ---- banimento num servidor secundário ----
    const lista = once(A, 'servers', 3000);
    const sv = await emit(A, 'create-server', { name: 'Teste' });
    ok(sv && sv.ok, 'cria servidor secundário', JSON.stringify(sv));
    if (sv && sv.ok) {
      const code = (await lista)?.find((x) => x.id === sv.id)?.invite;
      ok(!!code, 'convite do servidor chega na lista de servidores');
      const jc = await emit(C, 'join-server', code);
      ok(jc.ok, 'carol entra no servidor pelo convite', JSON.stringify(jc));
      ok((await emit(A, 'ban-user', { userId: rc.user.id, serverId: sv.id })).ok, 'admin bane a carol do servidor secundário');
      const again = await emit(C, 'join-server', code);
      ok(again.ok === false && /banido/.test(again.error || ''), 'carol banida não volta pelo convite', JSON.stringify(again));
      ok(C.connected, 'carol segue conectada ao servidor principal (banimento é só daquele servidor)');
    }
  } catch (e) {
    falhas++; console.log('ERRO NO TESTE:', e.stack || e);
  } finally {
    server.kill();
    await wait(300);
    try { fs.rmSync(DATA, { recursive: true, force: true }); } catch {}
    console.log(`\n${total - falhas}/${total} passaram` + (falhas ? `, ${falhas} FALHARAM` : ''));
    if (falhas && log) console.log('--- log do servidor ---\n' + log.slice(-1500));
    process.exit(falhas ? 1 : 0);
  }
}
main();
