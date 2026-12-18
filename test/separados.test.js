// Pares separados (PARES_SEPARADOS): duas contas que não podem se ver nem se ouvir, só entre elas.
// A terceira conta (carol) é o controle: com ela, os dois continuam normais. Banco TEMPORÁRIO.
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const ROOT = path.join(__dirname, '..');
const { io } = require('socket.io-client');

const PORT = 39898;
const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'squadz-separados-'));
const URL = `http://127.0.0.1:${PORT}`;
let falhas = 0, total = 0;
const ok = (c, nome, extra = '') => { total++; if (!c) falhas++; console.log((c ? 'OK   ' : 'FALHA'), nome, c ? '' : extra); };
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const emit = (s, ev, data) => new Promise((res) => { const t = setTimeout(() => res(null), 1500); s.emit(ev, data, (r) => { clearTimeout(t); res(r); }); });
const once = (s, ev, ms = 1000) => new Promise((res) => { const t = setTimeout(() => { s.off(ev, h); res(null); }, ms); const h = (d) => { clearTimeout(t); res(d === undefined ? true : d); }; s.once(ev, h); });
const connect = () => new Promise((res) => { const s = io(URL, { transports: ['websocket'], reconnection: false }); s.on('connect', () => res(s)); });
const cadastro = (s, nome) => emit(s, 'register', { username: nome, email: `${nome}@x.com`, password: 'senha123' });
const nomesDe = (lista) => (lista || []).map((p) => p.name);

async function main() {
  const env = { ...process.env, PORT: String(PORT), DATA_DIR: DATA, SALA_DE_ESPERA: '0', PARES_SEPARADOS: 'ana:bia' };
  const server = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', 'server.js'], { cwd: ROOT, env, stdio: 'ignore' });
  for (let i = 0; i < 50 && !(await fetch(URL).then(() => true).catch(() => false)); i++) await wait(200);
  const socks = [];
  const con = async () => { const s = await connect(); socks.push(s); return s; };
  try {
    const OC = await con(), IN = await con(), CA = await con();
    const roc = await cadastro(OC, 'ana');
    const rin = await cadastro(IN, 'bia');
    const rca = await cadastro(CA, 'carol');
    const texto = roc.channels.text.find((c) => !c.guide).id;
    const [voz] = roc.channels.voice.filter((c) => !c.afk).map((c) => c.id);
    await wait(300);

    // ---- lista de pessoas ----
    const listas = {};
    for (const [nome, s] of [['ana', OC], ['bia', IN], ['carol', CA]]) {
      listas[nome] = { on: once(s, 'online', 2000), off: once(s, 'offline', 2000) };
    }
    await emit(CA, 'join-voice', voz); // qualquer mudança manda a lista de novo
    const L = {};
    for (const nome of Object.keys(listas)) L[nome] = [...nomesDe(await listas[nome].on), ...nomesDe(await listas[nome].off)];
    ok(!L.ana.includes('bia') && L.ana.includes('carol'), 'ana não enxerga o bia na lista, mas enxerga a carol', JSON.stringify(L.ana));
    ok(!L.bia.includes('ana') && L.bia.includes('carol'), 'bia não enxerga o ana na lista, mas enxerga a carol', JSON.stringify(L.bia));
    ok(L.carol.includes('ana') && L.carol.includes('bia'), 'carol enxerga os dois', JSON.stringify(L.carol));

    // ---- voz ----
    await emit(OC, 'join-voice', voz);
    await wait(100);
    const viuEntrar = { ana: once(OC, 'peer-joined', 600), carol: once(CA, 'peer-joined', 600) };
    const estados = { ana: once(OC, 'voice-state', 1500), carol: once(CA, 'voice-state', 1500), bia: once(IN, 'voice-state', 1500) };
    const peers = await emit(IN, 'join-voice', voz);
    ok(Array.isArray(peers) && peers.includes(CA.id) && !peers.includes(OC.id), 'bia, ao entrar na sala, só recebe a carol para conectar', JSON.stringify(peers));
    ok((await viuEntrar.ana) === null, 'ana não recebe aviso de que o bia entrou na sala');
    ok((await viuEntrar.carol) === IN.id, 'a carol recebe o aviso normalmente');
    const sOC = (await estados.ana)?.[voz]?.map((p) => p.name), sCA = (await estados.carol)?.[voz]?.map((p) => p.name), sIN = (await estados.bia)?.[voz]?.map((p) => p.name);
    ok(sOC && sOC.includes('ana') && sOC.includes('carol') && !sOC.includes('bia'), 'na sala, ana não vê o bia', JSON.stringify(sOC));
    ok(sIN && sIN.includes('bia') && sIN.includes('carol') && !sIN.includes('ana'), 'na sala, bia não vê o ana', JSON.stringify(sIN));
    ok(sCA && ['ana', 'bia', 'carol'].every((n) => sCA.includes(n)), 'a carol vê os dois na sala', JSON.stringify(sCA));

    // transmissão de tela: o convite some junto (vem do voice-state)
    const estTela = { ana: once(OC, 'voice-state', 1500), carol: once(CA, 'voice-state', 1500) };
    IN.emit('media-state', { muted: false, deafened: false, screenId: 'tela-do-bia', cameraId: null });
    const tOC = (await estTela.ana)?.[voz] || [], tCA = (await estTela.carol)?.[voz] || [];
    ok(!tOC.some((p) => p.screenId), 'ana não recebe a transmissão do bia', JSON.stringify(tOC));
    ok(tCA.some((p) => p.screenId === 'tela-do-bia'), 'a carol recebe a transmissão do bia');

    // sinalização (é por aqui que passa o áudio, o vídeo e o pedido para assistir)
    const sinalOC = once(OC, 'signal', 600), sinalCA = once(CA, 'signal', 600);
    IN.emit('signal', { to: OC.id, data: { watch: true } });
    IN.emit('signal', { to: CA.id, data: { watch: true } });
    ok((await sinalOC) === null, 'o bia não consegue mandar sinal de voz/tela para o ana');
    ok((await sinalCA)?.from === IN.id, 'para a carol o sinal passa');
    const sinalIN = once(IN, 'signal', 600);
    OC.emit('signal', { to: IN.id, data: { watch: true } });
    ok((await sinalIN) === null, 'e o ana também não manda para o bia');

    // quem fala não aparece para o outro
    const falaOC = once(OC, 'speaking', 600), falaCA = once(CA, 'speaking', 600);
    IN.emit('speaking', true);
    ok((await falaOC) === null && (await falaCA)?.id === IN.id, 'o "falando" do bia não chega ao ana, chega à carol');

    // ---- mensagens no canal ----
    for (const s of [OC, IN, CA]) s.emit('join-text', texto);
    await wait(300);
    const recebeu = { in: once(IN, 'message', 800), ca: once(CA, 'message', 800) };
    ok((await emit(OC, 'message', { text: 'oi do ana' }))?.ok, 'ana consegue enviar mensagem no canal');
    ok((await recebeu.in) === null, 'o bia não recebe a mensagem do ana');
    ok((await recebeu.ca)?.msg?.text === 'oi do ana', 'a carol recebe a mensagem do ana');
    const recebeuOC = once(OC, 'message', 800);
    await emit(IN, 'message', { text: 'oi do bia' });
    ok((await recebeuOC) === null, 'o ana não recebe a mensagem do bia');

    const digitando = { in: once(IN, 'typing', 800), ca: once(CA, 'typing', 800) };
    OC.emit('typing');
    ok((await digitando.in) === null && (await digitando.ca)?.name === 'ana', '"digitando" do ana não chega ao bia, chega à carol');

    // histórico, mais antigas e busca
    const histIN = once(IN, 'history', 1500);
    IN.emit('join-text', texto);
    const h1 = await histIN;
    ok(h1 && !h1.messages.some((m) => m.author === 'ana') && h1.messages.some((m) => m.author === 'bia'), 'no histórico, o bia não vê as mensagens do ana', JSON.stringify(h1?.messages?.map((m) => m.author)));
    const histCA = once(CA, 'history', 1500);
    CA.emit('join-text', texto);
    const h2 = await histCA;
    ok(h2 && h2.messages.some((m) => m.author === 'ana') && h2.messages.some((m) => m.author === 'bia'), 'a carol vê as mensagens dos dois no histórico');
    await wait(400);
    const busca = await emit(IN, 'search', { query: 'oi do' });
    ok(busca?.ok && busca.results.length === 1 && busca.results[0].author === 'bia', 'na busca, o bia só acha as próprias mensagens', JSON.stringify(busca));

    // reação da carol numa mensagem da carol, vinda do ana: o bia não pode ver quem reagiu
    await emit(CA, 'message', { text: 'msg da carol' });
    await wait(200);
    const hc = await new Promise((r) => { CA.once('history', r); CA.emit('join-text', texto); });
    const idCarol = hc.messages.find((m) => m.author === 'carol').id;
    await emit(OC, 'react', { id: idCarol, emoji: '👍' });
    await wait(300);
    const reIN = once(IN, 'reactions', 800), reCA = once(CA, 'reactions', 800);
    await emit(OC, 'react', { id: idCarol, emoji: '🎉' });
    const rIN = await reIN, rCA = await reCA;
    ok(rIN === null, 'o bia não é avisado da reação do ana');
    ok(rCA && rCA.reactions.some((r) => r.emoji === '🎉'), 'a carol é avisada da reação do ana');
    const histIN2 = await new Promise((r) => { IN.once('history', r); IN.emit('join-text', texto); });
    const reacoesIN = histIN2.messages.find((m) => m.author === 'carol')?.reactions || [];
    ok(reacoesIN.every((r) => !r.userIds.includes(roc.user.id)), 'no histórico, as reações do ana somem para o bia', JSON.stringify(reacoesIN));

    // ---- conversa privada ----
    const dmAberto = once(IN, 'history', 800);
    IN.emit('join-dm', roc.user.id);
    ok((await dmAberto) === null, 'o bia não consegue abrir conversa privada com o ana');
    const dmCarol = once(CA, 'history', 1500);
    CA.emit('join-dm', roc.user.id);
    ok((await dmCarol)?.channel?.startsWith('dm:'), 'com a carol a conversa privada abre');
    await wait(200);
    const dmLista = await new Promise((r) => IN.emit('dm-list', r));
    ok(Array.isArray(dmLista) && !dmLista.some((d) => d.userId === roc.user.id), 'o ana não aparece nas conversas privadas do bia', JSON.stringify(dmLista));
  } catch (e) {
    ok(false, 'o teste rodou até o fim', e.stack);
  } finally {
    socks.forEach((s) => s.close());
    server.kill();
    await wait(500);
    try { fs.rmSync(DATA, { recursive: true, force: true }); } catch {} // no Windows o banco ainda pode estar preso
  }
  console.log(`\n${total - falhas}/${total} passaram`);
  process.exit(falhas ? 1 : 0);
}
main();
