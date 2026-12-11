// Segunda leva de testes do servidor: limite de flood, avisos de canal/menção, paginação do histórico,
// registro de moderação e backup do banco. Banco TEMPORÁRIO, nada toca a produção.
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const ROOT = path.join(__dirname, '..');
const { io } = require('socket.io-client');

const PORT = 39873;
const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'squadz-test2-'));
const URL = `http://127.0.0.1:${PORT}`;
let falhas = 0, total = 0;
const ok = (c, nome, extra = '') => { total++; if (!c) falhas++; console.log((c ? 'OK   ' : 'FALHA'), nome, c ? '' : extra); };
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const emit = (s, ev, data) => new Promise((res) => s.emit(ev, data, res));
const once = (s, ev, ms = 1500) => new Promise((res) => { const t = setTimeout(() => { s.off(ev, h); res(null); }, ms); const h = (d) => { clearTimeout(t); res(d); }; s.once(ev, h); });
const connect = () => new Promise((res) => { const s = io(URL, { transports: ['websocket'], reconnection: false }); s.on('connect', () => res(s)); });

async function main() {
  const server = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', 'server.js'], {
    cwd: ROOT, env: { ...process.env, PORT: String(PORT), DATA_DIR: DATA, SALA_DE_ESPERA: '0' }, stdio: 'ignore',
  });
  for (let i = 0; i < 50 && !(await fetch(URL).then(() => true).catch(() => false)); i++) await wait(200);
  try {
    const A = await connect(), B = await connect(), C = await connect();
    const ra = await emit(A, 'register', { username: 'alice', email: 'a@x.com', password: 'senha123' });
    const rb = await emit(B, 'register', { username: 'bob', email: 'b@x.com', password: 'senha123' });
    const rc = await emit(C, 'register', { username: 'carol', email: 'c@x.com', password: 'senha123' });
    ok(ra.ok && rb.ok && rc.ok, 'cadastro das 3 contas');
    const [geral, jogos] = ra.channels.text.map((c) => c.id);
    A.emit('join-text', geral); B.emit('join-text', jogos); C.emit('join-text', jogos);
    await wait(300);

    // ---- aviso de canal (não lidas): bob e carol estão em #jogos, alice fala em #geral ----
    const pingB = once(B, 'channel-ping');
    await emit(A, 'message', { text: 'oi galera, nada de menção aqui' });
    const p1 = await pingB;
    ok(p1 && p1.channel === geral && p1.mention === false && p1.text === undefined, 'quem está em outro canal recebe aviso leve, sem o texto', JSON.stringify(p1));
    const pingA = once(A, 'channel-ping', 600);
    await emit(A, 'message', { text: 'eu mesma' });
    ok((await pingA) === null, 'quem escreve não recebe aviso da própria mensagem');
    const noPing = once(A, 'channel-ping', 600);
    B.emit('join-text', geral);
    await wait(200);
    await emit(B, 'message', { text: 'bob no geral' });
    const gotA = await noPing; // alice está em #geral: recebe a mensagem, não o aviso
    ok(gotA === null, 'quem já está no canal não recebe aviso (recebe a mensagem)');

    // ---- menção ----
    await wait(2100);
    const pm = once(C, 'channel-ping');
    await emit(A, 'message', { text: 'ei @carol, olha isso' });
    const p2 = await pm;
    ok(p2 && p2.mention === true && p2.author === 'alice' && p2.text.includes('@carol'), 'menção chega com autor e trecho', JSON.stringify(p2));
    const pq = once(C, 'channel-ping');
    await emit(A, 'message', { text: 'agora com aspas @"carol" sim' });
    const p3 = await pq;
    ok(p3 && p3.mention === true, 'menção com aspas também vale');
    const pn = once(C, 'channel-ping');
    await emit(A, 'message', { text: 'e-mail fulano@carol.com não é menção' });
    const p4 = await pn;
    ok(p4 && p4.mention === false, 'e-mail com @ no meio da palavra NÃO é menção', JSON.stringify(p4));
    const pz = once(C, 'channel-ping');
    await emit(A, 'message', { text: 'citando alguém que não existe @fantasma123' });
    const p5 = await pz;
    ok(p5 && p5.mention === false, 'citar nome inexistente não vira menção');

    // ---- limite de velocidade ----
    await wait(10500);
    let bloqueada = null;
    for (let i = 0; i < 12 && !bloqueada; i++) {
      const r = await emit(C, 'message', { text: 'flood ' + i });
      if (!r.ok && /rápido/.test(r.error || '')) bloqueada = i;
    }
    ok(bloqueada !== null && bloqueada <= 8, 'flood de mensagens é barrado em até 8 envios seguidos', String(bloqueada));
    const depois = await emit(C, 'message', { text: 'ainda tentando' });
    ok(depois.ok === false, 'insistir não destrava (tentativa barrada também conta)');
    await wait(10500);
    ok((await emit(C, 'message', { text: 'voltei' })).ok, 'depois da janela volta a poder mandar');

    // ---- paginação do histórico ----
    const D = await connect();
    const rd = await emit(D, 'register', { username: 'dave', email: 'd@x.com', password: 'senha123' });
    const memes = rd.channels.text[2].id;
    // enche o canal #memes direto pelo socket, respeitando o limite (8 por 10 s) com vários usuários
    const writers = [A, B, C, D];
    for (const w of writers) w.emit('join-text', memes);
    await wait(300);
    for (let i = 0; i < 130; i++) {
      const w = writers[i % 4];
      let r = await emit(w, 'message', { text: 'msg ' + String(i).padStart(3, '0') });
      if (!r.ok) { await wait(10500); r = await emit(w, 'message', { text: 'msg ' + String(i).padStart(3, '0') }); }
      if (!r.ok) throw new Error('nao consegui encher o canal: ' + JSON.stringify(r));
    }
    const hist = once(D, 'history');
    D.emit('join-text', jogos); await wait(150);
    D.emit('join-text', memes);
    const h = await hist; // pode ser o de jogos: pega o do memes
    const hm = h && h.channel === memes ? h : await once(D, 'history');
    ok(hm && hm.messages.length === 100 && hm.more === true, 'histórico inicial vem com 100 e "more=true"', JSON.stringify({ n: hm?.messages.length, more: hm?.more }));
    ok(hm.messages[0].text === 'msg 030' && hm.messages.at(-1).text === 'msg 129', 'as 100 são as mais recentes, em ordem');
    const older = await emit(D, 'history-before', { before: hm.messages[0].id });
    ok(older.ok && older.messages.length === 30 && older.more === false && older.messages[0].text === 'msg 000', 'página mais antiga traz as 30 restantes e "more=false"', JSON.stringify({ n: older.messages?.length, more: older.more }));
    ok(older.messages.every((m) => m.id < hm.messages[0].id), 'todas são anteriores à primeira que já havia');
    ok((await emit(D, 'history-before', { before: 'x' })).ok === false, 'before inválido é recusado (e o servidor responde)');
    ok((await emit(D, 'history-before', {})).ok === false, 'sem before também é recusado');

    // ---- registro de moderação ----
    // bane o dave (não a carol): banir derruba o socket da pessoa, e a carol ainda é usada abaixo
    await emit(A, 'ban-user', { userId: rd.user.id, serverId: 1 });
    await emit(A, 'unban-user', { userId: rd.user.id, serverId: 1 });
    await emit(A, 'set-role', { userId: rb.user.id, role: 'mod', serverId: 1 });
    A.emit('join-text', geral); B.emit('join-text', geral);
    await wait(10500); // o bob acabou de encher o canal e ainda está no limite de velocidade
    const pmsg = once(A, 'message');
    await emit(B, 'message', { text: 'mensagem do bob que a alice vai apagar' });
    const bm = (await pmsg).msg;
    await emit(A, 'delete-message', { id: bm.id });
    const log = await emit(A, 'mod-log', { serverId: 1 });
    const acts = (log.entries || []).map((e) => e.action);
    ok(log.ok && acts.includes('ban') && acts.includes('unban') && acts.includes('role') && acts.includes('delete'), 'registro tem banir, desbanir, cargo e apagar', JSON.stringify(acts));
    const del = log.entries.find((e) => e.action === 'delete');
    ok(del && del.actor === 'alice' && del.target === 'bob' && /mensagem do bob/.test(del.detail), 'apagar mostra quem, de quem e o trecho');
    ok((await emit(C, 'mod-log', { serverId: 1 })).ok === false, 'membro NÃO vê o registro');
    await wait(2000);
    const pown = once(A, 'message'); // arma a espera só depois de esperar (o once vence em 1,5 s)
    await emit(B, 'message', { text: 'a bob apaga a propria' });
    const own = (await pown).msg;
    await emit(B, 'delete-message', { id: own.id });
    const log2 = await emit(A, 'mod-log', { serverId: 1 });
    ok(log2.entries.filter((e) => e.action === 'delete').length === 1, 'apagar a PRÓPRIA mensagem não entra no registro');

    // ---- backup ----
    await wait(61000);
    const bk = path.join(DATA, 'backups');
    const files = fs.existsSync(bk) ? fs.readdirSync(bk) : [];
    ok(files.length === 1 && /^chat-\d{4}-\d{2}-\d{2}\.db$/.test(files[0]), 'backup do banco foi criado depois de 1 min', JSON.stringify(files));
    if (files.length) {
      const { DatabaseSync } = require('node:sqlite');
      const copia = new DatabaseSync(path.join(bk, files[0]), { readOnly: true });
      const n = copia.prepare('SELECT COUNT(*) AS n FROM users').get().n;
      const m = copia.prepare('SELECT COUNT(*) AS n FROM messages').get().n;
      ok(n === 4 && m > 130, 'a cópia abre e tem os usuários e as mensagens', JSON.stringify({ n, m }));
      copia.close();
    }
  } catch (e) {
    falhas++; console.log('ERRO NO TESTE:', e.stack || e);
  } finally {
    server.kill();
    await wait(300);
    try { fs.rmSync(DATA, { recursive: true, force: true }); } catch {}
    console.log(`\n${total - falhas}/${total} passaram` + (falhas ? `, ${falhas} FALHARAM` : ''));
    process.exit(falhas ? 1 : 0);
  }
}
main();
