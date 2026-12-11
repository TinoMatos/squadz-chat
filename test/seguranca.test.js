// Abusos que já funcionaram contra o servidor (provados antes da correção) e varredura de dados sensíveis.
// Banco TEMPORÁRIO, nada toca a produção.
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const ROOT = path.join(__dirname, '..');
const { io } = require('socket.io-client');

const PORT = 39898;
const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'squadz-seguranca-'));
const URL = `http://127.0.0.1:${PORT}`;
let falhas = 0, total = 0;
const ok = (c, nome, extra = '') => { total++; if (!c) falhas++; console.log((c ? 'OK   ' : 'FALHA'), nome, c ? '' : extra); };
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const emit = (s, ev, data) => new Promise((res) => { const t = setTimeout(() => res(null), 3000); s.emit(ev, data, (r) => { clearTimeout(t); res(r); }); });
const dmList = (s) => new Promise((res) => { const t = setTimeout(() => res(null), 800); s.emit('dm-list', (r) => { clearTimeout(t); res(r); }); });
const connect = () => new Promise((res, rej) => { const s = io(URL, { transports: ['websocket'], reconnection: false }); s.on('connect', () => res(s)); s.on('connect_error', rej); });
const once = (s, ev, ms = 1500) => new Promise((res) => { const t = setTimeout(() => { s.off(ev, h); res(null); }, ms); const h = (d) => { clearTimeout(t); res(d === undefined ? true : d); }; s.once(ev, h); });
const cadastro = (s, nome) => emit(s, 'register', { username: nome, email: `${nome}@segredo.com`, password: 'senha123' });

async function main() {
  const server = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', 'server.js'], {
    cwd: ROOT, env: { ...process.env, PORT: String(PORT), DATA_DIR: DATA, SALA_DE_ESPERA: '0' }, stdio: 'ignore',
  });
  for (let i = 0; i < 50 && !(await fetch(URL).then(() => true).catch(() => false)); i++) await wait(200);
  const socks = [];
  const con = async () => { const s = await connect(); socks.push(s); return s; };
  try {
    const A = await con(), B = await con();
    const ra = await cadastro(A, 'alice');
    const rb = await cadastro(B, 'bob');
    const C = await con();
    const rc = await cadastro(C, 'carol'); // antes da rajada de cadastros, que bate no limite por IP
    const geral = ra.channels.text[0].id;
    A.emit('join-text', geral);
    await wait(100);

    // ---- varredura: tudo que a alice recebe ----
    const recebeu = [];
    A.onAny((ev, ...args) => recebeu.push(ev + ' ' + JSON.stringify(args)));

    // ---- anônimo não faz o servidor avisar todo mundo ----
    let listas = 0;
    A.on('online', () => listas++);
    const anon = await con();
    for (let i = 0; i < 200; i++) { anon.emit('leave-voice'); anon.emit('logout'); }
    await wait(400);
    ok(listas === 0, 'leave-voice e logout de anônimo não avisam ninguém', `${listas} listas`);
    listas = 0;
    for (let i = 0; i < 10; i++) { const s = await connect(); s.disconnect(); }
    await wait(300);
    ok(listas === 0, 'abrir e fechar conexão sem conta não avisa ninguém', `${listas} listas`);

    // ---- email de outra pessoa não dá para testar sem limite ----
    let confirmou = 0, barrou = false;
    for (let i = 0; i < 40; i++) {
      const r = await emit(anon, 'register', { username: `tenta${i}`, email: 'alice@segredo.com', password: 'senha123' });
      if (/já tem uma conta/.test(r?.error || '')) confirmou++;
      if (/Muitas contas/.test(r?.error || '')) barrou = true;
    }
    ok(barrou && confirmou <= 15, 'testar emails no cadastro bate no limite', `${confirmou} confirmados, barrou=${barrou}`);

    // ---- senha errada em série não trava o servidor ----
    const respostas = [];
    for (let i = 0; i < 60; i++) B.emit('change-password', { current: 'errada', password: 'nova123456' }, (r) => respostas.push(r));
    const t0 = Date.now();
    await fetch(URL);
    const atraso = Date.now() - t0;
    await wait(1200);
    ok(atraso < 1500, 'trocar senha em série não trava o servidor', `${atraso} ms`);
    ok(respostas.length === 60 && respostas.filter((r) => /rápido demais/.test(r.error || '')).length >= 55, 'trocar senha em série bate no limite', JSON.stringify(respostas.slice(-2)));

    // ---- limite vale por conta, não por conexão ----
    const conexoes = [];
    for (let c = 0; c < 4; c++) {
      const s = await con();
      await emit(s, 'resume', ra.token);
      s.emit('join-text', geral);
      conexoes.push(s);
    }
    await wait(150);
    let aceitas = 0;
    for (const s of conexoes) for (let i = 0; i < 8; i++) if ((await emit(s, 'message', { text: 'flood' }))?.ok) aceitas++;
    ok(aceitas === 8, 'limite de mensagens vale para a conta, em qualquer conexão', `${aceitas} aceitas`);
    conexoes.forEach((s) => s.disconnect());
    await wait(150);

    // ---- chutar código de convite ----
    let barrouConvite = false;
    for (let i = 0; i < 15; i++) if (/rápido demais/.test((await emit(B, 'join-server', `CHUTE00${i}`))?.error || '')) barrouConvite = true;
    ok(barrouConvite, 'chutar código com a conta liberada bate no limite');

    // ---- trocar a senha derruba quem está com a sessão antiga ----
    const ladrao = await con();
    ok((await emit(ladrao, 'resume', rc.token))?.ok, 'uma segunda conexão entra com a mesma sessão');
    ok(Array.isArray(await dmList(ladrao)), 'antes da troca, ela tem acesso');
    const dono = await con();
    const login = await emit(dono, 'login', { username: 'carol', password: 'senha123' });
    ok(login?.ok, 'o dono entra em outra sessão');
    const avisado = once(ladrao, 'session-ended');
    const troca = await emit(dono, 'change-password', { current: 'senha123', password: 'novasenha1' });
    ok(troca?.ok, 'o dono troca a senha', JSON.stringify(troca));
    ok(await avisado, 'a sessão antiga é avisada');
    ok((await dmList(ladrao)) === null, 'a sessão antiga perde o acesso na hora');
    ok(Array.isArray(await dmList(dono)), 'quem trocou a senha continua dentro');
    const volta = await con();
    ok((await emit(volta, 'resume', rc.token))?.ok === false, 'a sessão antiga não volta a valer');

    // ---- admin redefine: derruba todas ----
    const avisadoDono = once(dono, 'session-ended');
    const nova = await emit(A, 'reset-password', { userId: rc.user.id });
    ok(nova?.ok && (await avisadoDono), 'redefinir a senha derruba a pessoa');
    ok((await dmList(dono)) === null, 'e ela perde o acesso na hora');

    // ---- nome gigante no login ----
    const G = await con();
    const gigante = await emit(G, 'login', { username: 'x'.repeat(2 * 1024 * 1024), password: 'y' });
    ok(gigante?.ok === false, 'login com nome gigante é recusado');

    // ---- logins em série ----
    let barrouLogin = false;
    for (let i = 0; i < 70 && !barrouLogin; i++) {
      const s = await connect();
      const r = await emit(s, 'login', { username: 'bob', password: 'senha123' });
      if (/Muitas tentativas/.test(r?.error || '')) barrouLogin = true;
      s.disconnect();
    }
    ok(barrouLogin, 'login certo em série bate no limite por IP');

    // ---- conexões abertas por IP ----
    const muitas = [];
    let recusada = false;
    for (let i = 0; i < 60 && !recusada; i++) {
      try { muitas.push(await connect()); } catch { recusada = true; }
    }
    ok(recusada && muitas.length < 35, 'conexões abertas do mesmo IP têm limite', `${muitas.length} abertas`);
    muitas.forEach((s) => s.disconnect());
    await wait(200);
    const depois = await connect();
    ok(depois.connected, 'fechando as conexões, volta a entrar');
    depois.disconnect();

    // ---- nada sensível de outra pessoa chegou na alice ----
    const tudo = recebeu.join('\n');
    ok(recebeu.length > 0, 'a varredura viu eventos', String(recebeu.length));
    ok(!/password_hash|"salt"/.test(tudo), 'senha e salt nunca são enviados');
    ok(!/bob@segredo|carol@segredo/.test(tudo), 'email de outra pessoa nunca é enviado');
    ok(!tudo.includes(rb.token) && !tudo.includes(rc.token), 'sessão de outra pessoa nunca é enviada');
    const hist = await new Promise((res) => { A.once('history', res); A.emit('join-text', geral); });
    ok(hist?.messages && !/email|password|salt/.test(JSON.stringify(hist.messages)), 'o histórico não traz dados da conta');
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
