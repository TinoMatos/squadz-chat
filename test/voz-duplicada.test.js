// A mesma conta não aparece duas vezes numa sala de voz: entrar por outra conexão (app + navegador,
// celular, conexão que caiu e ainda não fechou) tira a antiga. Banco TEMPORÁRIO, nada toca a produção.
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const ROOT = path.join(__dirname, '..');
const { io } = require('socket.io-client');

const PORT = 39897;
const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'squadz-voz-duplicada-'));
const URL = `http://127.0.0.1:${PORT}`;
let falhas = 0, total = 0;
const ok = (c, nome, extra = '') => { total++; if (!c) falhas++; console.log((c ? 'OK   ' : 'FALHA'), nome, c ? '' : extra); };
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const emit = (s, ev, data) => new Promise((res) => { const t = setTimeout(() => res(null), 1500); s.emit(ev, data, (r) => { clearTimeout(t); res(r); }); });
const once = (s, ev, ms = 1500) => new Promise((res) => { const t = setTimeout(() => { s.off(ev, h); res(null); }, ms); const h = (d) => { clearTimeout(t); res(d === undefined ? true : d); }; s.once(ev, h); });
const connect = () => new Promise((res) => { const s = io(URL, { transports: ['websocket'], reconnection: false }); s.on('connect', () => res(s)); });
const cadastro = (s, nome) => emit(s, 'register', { username: nome, email: `${nome}@x.com`, password: 'senha123' });
const joinVoice = (s, id) => emit(s, 'join-voice', id);

async function main() {
  const env = { ...process.env, PORT: String(PORT), DATA_DIR: DATA, SALA_DE_ESPERA: '0' };
  const server = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', 'server.js'], { cwd: ROOT, env, stdio: 'ignore' });
  for (let i = 0; i < 50 && !(await fetch(URL).then(() => true).catch(() => false)); i++) await wait(200);
  const socks = [];
  const con = async () => { const s = await connect(); socks.push(s); return s; };
  try {
    const A1 = await con(), A2 = await con(), B = await con();
    const ra = await cadastro(A1, 'alice');
    const [voz, outra] = ra.channels.voice.map((c) => c.id);
    ok(voz && outra, 'tem duas salas de voz', JSON.stringify(ra.channels.voice));
    ok((await emit(A2, 'resume', ra.token)).ok, 'alice abre uma segunda conexão (app + navegador)');
    const rb = await cadastro(B, 'bob');
    ok(rb.ok !== false && rb.token, 'bob entra');
    await wait(200);

    ok(Array.isArray(await joinVoice(A1, voz)), 'alice entra na sala pela primeira conexão');
    await wait(200); // o voice-state dessa entrada chega depois da resposta: não pode cair na espera abaixo
    const saiu = once(A1, 'voice-elsewhere');
    const estado = once(B, 'voice-state');
    const peers = await joinVoice(A2, voz);
    ok(Array.isArray(peers) && peers.length === 0, 'a segunda conexão não vê a primeira como outra pessoa na sala', JSON.stringify(peers));
    ok(await saiu, 'a primeira conexão recebe o aviso de que saiu');
    const sala = (await estado)?.[voz] || [];
    ok(sala.length === 1 && sala[0].id === A2.id, 'alice aparece uma vez só na sala, pela conexão nova', JSON.stringify(sala));

    const peersB = await joinVoice(B, voz);
    ok(Array.isArray(peersB) && peersB.length === 1 && peersB[0] === A2.id, 'bob, ao entrar, só conecta com a conexão nova da alice', JSON.stringify(peersB));

    // a conexão antiga entra em outra sala: agora a nova é que sai
    await wait(100);
    const saiu2 = once(A2, 'voice-elsewhere');
    const deixou = once(B, 'peer-left');
    const estado2 = once(B, 'voice-state');
    await joinVoice(A1, outra);
    ok(await saiu2, 'entrar em outra sala por outra conexão também tira a anterior');
    ok((await deixou) === A2.id, 'quem estava na sala recebe peer-left da conexão que saiu');
    const s2 = await estado2;
    ok(s2 && s2[voz].length === 1 && s2[voz][0].userId === rb.user.id && s2[outra].length === 1 && s2[outra][0].id === A1.id,
      'alice fica só na outra sala, bob continua na dele', JSON.stringify(s2));

    // pessoas diferentes continuam juntas normalmente
    await wait(100);
    const ninguem = once(B, 'voice-elsewhere', 600);
    await joinVoice(A1, voz);
    ok((await ninguem) === null, 'outra pessoa entrando não tira o bob');
    await wait(100);
    const final = await new Promise((res) => { B.once('voice-state', (s) => res(s[voz])); B.emit('leave-voice'); });
    ok(final.length === 1 && final[0].id === A1.id, 'bob sai e a alice continua uma vez só', JSON.stringify(final));
  } catch (e) {
    ok(false, 'erro inesperado', e.stack);
  } finally {
    for (const s of socks) s.close();
    server.kill();
  }
  console.log(`\n${total - falhas}/${total} passaram`);
  process.exit(falhas ? 1 : 0);
}
main();
