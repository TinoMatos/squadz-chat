// Testes do DJ Squadz (música por sala de voz). O YouTube é trocado por um servidor falso local, com um contador
// de buscas: nada sai para a internet e nada gasta a cota. Banco TEMPORÁRIO, nada toca a produção.
const { spawn } = require('child_process');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const ROOT = path.join(__dirname, '..');
const { io } = require('socket.io-client');

const PORT = 39871, STUB_PORT = 39870, PORT_SEM_CHAVE = 39869, PORT_BANCO_VELHO = 39866;
const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'squadz-musica-'));
const DATA2 = fs.mkdtempSync(path.join(os.tmpdir(), 'squadz-musica2-'));
const URL_S = `http://127.0.0.1:${PORT}`;
let falhas = 0, total = 0;
const ok = (c, nome, extra = '') => { total++; if (!c) falhas++; console.log((c ? 'OK   ' : 'FALHA'), nome, c ? '' : extra); };
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
// resposta que nunca chega vira falha, não teste travado (e ack pendurado é bug: regra dos handlers)
const emit = (s, ev, data) => new Promise((res) => { const t = setTimeout(() => res({ ok: false, error: 'SEM RESPOSTA: ' + ev }), 8000); s.emit(ev, data, (r) => { clearTimeout(t); res(r); }); });
const once = (s, ev, ms = 1500) => new Promise((res) => { const t = setTimeout(() => { s.off(ev, h); res(null); }, ms); const h = (d) => { clearTimeout(t); res(d); }; s.once(ev, h); });
const connect = (url = URL_S) => new Promise((res) => { const s = io(url, { transports: ['websocket'], reconnection: false }); s.on('connect', () => res(s)); });
const idDe = (n) => String(n).padEnd(11, 'x');
const link = (id) => 'https://www.youtube.com/watch?v=' + id;

let buscas = 0, transcricoes = 0;
// WAV mínimo com uma marca no áudio: o transcritor falso responde conforme a marca
const wav = (marca = 'FALA', bytes = 8000) => {
  const b = Buffer.alloc(44 + bytes);
  b.write('RIFF', 0, 'latin1'); b.write('WAVE', 8, 'latin1'); b.write(marca, 44, 'latin1');
  return b;
};
const stub = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  res.setHeader('Content-Type', 'application/json');
  if (url.pathname === '/ai') {
    transcricoes++;
    let body = '';
    for await (const c of req) body += c;
    if (req.headers.authorization !== 'Bearer token-ia') { res.statusCode = 401; return res.end('{}'); }
    const audio = Buffer.from(JSON.parse(body).audio, 'base64').toString('latin1', 44, 52);
    if (audio.startsWith('CAIU')) { res.statusCode = 500; return res.end('{}'); }
    if (audio.startsWith('LIMITE')) { res.statusCode = 429; return res.end('{}'); }
    const text = audio.startsWith('SILENCIO') ? ' Obrigado por assistir.' : audio.startsWith('NADA') ? ' Toca nada.' : ' Toca Helena do My Chemical Romance, por favor.';
    return res.end(JSON.stringify({ success: true, result: { text } }));
  }
  if (url.pathname === '/oembed') {
    const id = new URL(url.searchParams.get('url')).searchParams.get('v');
    if (id === 'proibidoxxx') { res.statusCode = 401; return res.end('Unauthorized'); }
    if (id === 'caiuxxxxxxx') { res.statusCode = 500; return res.end('erro'); }
    return res.end(JSON.stringify({ title: id === 'xssxxxxxxxx' ? '<img src=x onerror=alert(1)>' : 'Música ' + id }));
  }
  if (url.pathname === '/playlist') {
    if (url.searchParams.get('key') !== 'chave-teste') { res.statusCode = 400; return res.end('{}'); }
    const lista = url.searchParams.get('playlistId');
    const item = (id, title, privacyStatus = 'public') => ({ snippet: { title, resourceId: { videoId: id } }, status: { privacyStatus } });
    if (lista === 'PLnaoexistexx') { res.statusCode = 404; return res.end('{}'); }
    if (lista === 'PLvaziaxxxxxx') return res.end(JSON.stringify({ items: [], pageInfo: { totalResults: 0 } }));
    if (lista === 'PLmistaxxxxxx') return res.end(JSON.stringify({ pageInfo: { totalResults: 4 }, items: [item(idDe(301), 'Boa 1'), item(idDe(302), 'Private video', 'private'), item(idDe(303), 'Deleted video'), item(idDe(304), 'Rock &amp; Roll')] }));
    return res.end(JSON.stringify({ pageInfo: { totalResults: 60 }, items: Array.from({ length: 50 }, (_, i) => item(idDe(400 + i), 'Faixa ' + i)) }));
  }
  buscas++;
  if (url.searchParams.get('key') !== 'chave-teste') { res.statusCode = 400; return res.end('{}'); }
  const q = url.searchParams.get('q');
  if (q === 'cota') { res.statusCode = 403; return res.end('{}'); }
  if (q === 'nada') return res.end('{"items":[]}');
  res.end(JSON.stringify({ items: [{ id: { videoId: 'buscadoxxxx' }, snippet: { title: 'Rock &amp; Roll &#39;ao vivo&#39;' } }] }));
});

function sobe(port, data, extra) {
  return spawn(process.execPath, ['--disable-warning=ExperimentalWarning', 'server.js'], {
    cwd: ROOT, stdio: 'ignore',
    env: { ...process.env, PORT: String(port), DATA_DIR: data, SALA_DE_ESPERA: '0', YT_OEMBED_URL: `http://127.0.0.1:${STUB_PORT}/oembed`, ...extra },
  });
}
async function espera(url) {
  for (let i = 0; i < 50 && !(await fetch(url).then(() => true).catch(() => false)); i++) await wait(200);
}

async function main() {
  await new Promise((r) => stub.listen(STUB_PORT, '127.0.0.1', r));
  const server = sobe(PORT, DATA, { YOUTUBE_API_KEY: 'chave-teste', YT_SEARCH_URL: `http://127.0.0.1:${STUB_PORT}/search`, YT_PLAYLIST_URL: `http://127.0.0.1:${STUB_PORT}/playlist`, CF_ACCOUNT_ID: 'conta', CF_AI_TOKEN: 'token-ia', CF_AI_URL: `http://127.0.0.1:${STUB_PORT}/ai` });
  const semChave = sobe(PORT_SEM_CHAVE, DATA2, { YOUTUBE_API_KEY: '' });
  await espera(URL_S);
  await espera(`http://127.0.0.1:${PORT_SEM_CHAVE}`);
  try {
    const A = await connect(), B = await connect(), C = await connect(), D = await connect();
    const ra = await emit(A, 'register', { username: 'alice', email: 'a@x.com', password: 'senha123' });
    await emit(B, 'register', { username: 'bob', email: 'b@x.com', password: 'senha123' });
    await emit(C, 'register', { username: 'carol', email: 'c@x.com', password: 'senha123' });
    await emit(D, 'register', { username: 'dan', email: 'd@x.com', password: 'senha123' });
    const salas = ra.channels.voice.filter((c) => !c.afk);
    const afk = ra.channels.voice.find((c) => c.afk);
    const [sala1, sala2] = salas.map((c) => c.id);

    // ---- quem pode ----
    const fora = await emit(C, 'music-request', { query: link(idDe(1)) });
    ok(!fora.ok && /sala de voz/.test(fora.error), 'fora de sala de voz não pede música', JSON.stringify(fora));
    const anon = await connect();
    ok(!(await emit(anon, 'music-request', { query: link(idDe(1)) })).ok, 'anônimo não pede música');
    ok(!(await emit(anon, 'music-skip', {})).ok && !(await emit(anon, 'music-stop', {})).ok, 'anônimo não controla música');
    anon.close();

    await emit(A, 'join-voice', sala1);
    await emit(B, 'join-voice', sala1);
    await emit(C, 'join-voice', sala2);
    await emit(D, 'join-voice', afk.id);
    ok(/AFK/.test((await emit(D, 'music-request', { query: link(idDe(1)) })).error), 'sala AFK não tem música');

    // ---- pedido por link: toca na hora, para a sala inteira, e só para ela ----
    let vaiB = once(B, 'music-state');
    const naoC = once(C, 'music-state', 500);
    const r1 = await emit(A, 'music-request', { query: 'https://youtu.be/' + idDe(1) + '?si=abc' });
    const s1 = await vaiB;
    ok(r1.ok && r1.title === 'Música ' + idDe(1), 'pedido por link responde com o nome', JSON.stringify(r1));
    ok(s1?.current?.videoId === idDe(1) && s1.current.by === 'alice' && s1.current.paused === false, 'quem está na sala recebe a música', JSON.stringify(s1));
    ok(s1?.note?.includes('alice pediu'), 'o bot avisa quem pediu');
    ok((await naoC) === null, 'outra sala não recebe nada');
    const seq1 = s1.current.seq;

    // ---- fila ----
    vaiB = once(B, 'music-state');
    await emit(B, 'music-request', { query: link(idDe(2)) });
    let s = await vaiB;
    ok(s?.current?.videoId === idDe(1) && s.queue.length === 1 && s.queue[0].videoId === idDe(2) && s.queue[0].by === 'bob', 'segundo pedido vai para a fila', JSON.stringify(s));
    const qid2 = s.queue[0].qid;

    // ---- quem entra depois recebe a música e o ponto em que ela está ----
    await wait(1200);
    const vaiD = once(D, 'music-state');
    await emit(D, 'join-voice', sala1);
    const sd = await vaiD;
    ok(sd?.current?.seq === seq1 && sd.current.position >= 1, 'quem entra depois recebe a posição atual', JSON.stringify(sd));
    ok(sd?.queue?.length === 1, 'quem entra depois recebe a fila');

    // ---- pausa congela a posição; continuar retoma de onde parou ----
    vaiB = once(B, 'music-state');
    await emit(A, 'music-pause', { paused: true });
    const p1 = (await vaiB)?.current;
    ok(p1?.paused === true, 'pausar vale para a sala');
    await wait(1100);
    vaiB = once(B, 'music-state');
    await emit(B, 'music-pause', { paused: false });
    const p2 = (await vaiB)?.current;
    ok(p2 && !p2.paused && Math.abs(p2.position - p1.position) < 0.5, 'a posição fica parada durante a pausa', JSON.stringify({ p1, p2 }));

    // ---- aviso de fim: atrasado é ignorado, repetido só pula uma ----
    const nada = once(B, 'music-state', 400);
    A.emit('music-ended', { seq: seq1 + 999 });
    ok((await nada) === null, 'aviso de fim de outra música é ignorado');
    vaiB = once(B, 'music-state');
    A.emit('music-ended', { seq: seq1 });
    D.emit('music-ended', { seq: seq1 });
    s = await vaiB;
    ok(s?.current?.videoId === idDe(2) && s.queue.length === 0, 'quando acaba, entra a próxima', JSON.stringify(s));
    const repetiu = once(B, 'music-state', 400);
    ok((await repetiu) === null, 'dois avisos do mesmo fim pulam só uma música');
    const seq2 = s.current.seq;

    // ---- pular e tirar da fila ----
    await emit(A, 'music-request', { query: link(idDe(3)) });
    await wait(50);
    vaiB = once(B, 'music-state');
    await emit(A, 'music-request', { query: link(idDe(4)) });
    s = await vaiB;
    const [q3, q4] = s.queue;
    ok(q3.qid !== qid2, 'cada item da fila tem identificação própria');
    vaiB = once(B, 'music-state');
    await emit(B, 'music-remove', { qid: q3.qid });
    s = await vaiB;
    ok(s.queue.length === 1 && s.queue[0].qid === q4.qid, 'tirar da fila tira só aquele item', JSON.stringify(s.queue));

    vaiB = once(B, 'music-state');
    await emit(D, 'music-skip', { seq: seq2 });
    s = await vaiB;
    ok(s?.current?.videoId === idDe(4) && s.note.includes('dan pulou'), 'pular vai para a próxima', JSON.stringify(s));
    const atrasado = once(B, 'music-state', 400);
    await emit(A, 'music-skip', { seq: seq2 });
    ok((await atrasado) === null, 'clique atrasado em pular não pula a música seguinte');

    // ---- entrada inválida ----
    await wait(2500);
    ok(/YouTube/.test((await emit(A, 'music-request', { query: 'https://open.spotify.com/track/abc' })).error), 'link de outro site é recusado');
    ok(/não pode tocar/.test((await emit(A, 'music-request', { query: link('proibidoxxx') })).error), 'vídeo que proíbe player externo é recusado');
    const caiu = await emit(B, 'music-request', { query: link('caiuxxxxxxx') });
    ok(caiu.ok && caiu.title === 'Vídeo do YouTube', 'se a consulta do nome falhar, entra sem nome', JSON.stringify(caiu));
    ok(!(await emit(B, 'music-request', { query: '   ' })).ok, 'pedido vazio é recusado');
    ok(!(await emit(B, 'music-request', { query: { $ne: 1 } })).ok, 'pedido que não é texto é recusado');
    ok(!(await emit(B, 'music-request', 'só um texto')).ok, 'payload no formato errado responde erro');

    // ---- busca por nome ----
    const F = await connect();
    await emit(F, 'register', { username: 'fred', email: 'f@x.com', password: 'senha123' });
    await emit(F, 'join-voice', sala1);
    const b1 = await emit(F, 'music-request', { query: 'Rock Antigo' });
    ok(b1.ok && b1.title === "Rock & Roll 'ao vivo'", 'busca por nome funciona e decodifica o título', JSON.stringify(b1));
    const antes = buscas;
    const b2 = await emit(F, 'music-request', { query: 'rock antigo' });
    ok(b2.ok && buscas === antes, 'a mesma busca não gasta a cota de novo', `buscas: ${buscas - antes}`);
    ok(/limite/.test((await emit(C, 'music-request', { query: 'cota' })).error), 'cota esgotada vira mensagem clara');
    ok(/Não encontrei/.test((await emit(C, 'music-request', { query: 'nada' })).error), 'busca sem resultado vira mensagem clara');

    // ---- limite de pedidos ----
    await wait(100);
    let barrou = false;
    for (let i = 0; i < 7; i++) {
      const r = await emit(D, 'music-request', { query: link(idDe(100 + i)) });
      if (/Muitos pedidos/.test(r.error || '')) barrou = true;
    }
    ok(barrou, 'pedido em excesso é barrado');

    // ---- parar ----
    const naoPara = await emit(D, 'music-stop');
    ok(naoPara?.ok === false && /admin/.test(naoPara.error || ''), 'membro comum NÃO para a música nem limpa a fila', JSON.stringify(naoPara));
    vaiB = once(B, 'music-state');
    ok((await emit(A, 'music-stop'))?.ok, 'admin para a música');
    s = await vaiB;
    ok(s?.current === null && s.queue.length === 0, 'parar acaba a música e limpa a fila', JSON.stringify(s));
    const fimFila = await emit(A, 'music-skip', {});
    ok(fimFila.ok, 'pular sem música não dá erro');

    // ---- playlist inteira ----
    const pl = (id) => 'https://www.youtube.com/playlist?list=' + id;
    await wait(31000); // limite de pedidos: 5 por 30 s, e o bob já gastou os dele
    ok(/Mix/.test((await emit(B, 'music-request', { query: pl('RDEMabcdefghij') })).error || ''), 'Mix do YouTube explica que não dá');
    ok(/Não achei/.test((await emit(B, 'music-request', { query: pl('PLnaoexistexx') })).error || ''), 'playlist que não existe vira mensagem clara');
    ok(/não tem vídeos/.test((await emit(B, 'music-request', { query: pl('PLvaziaxxxxxx') })).error || ''), 'playlist vazia vira mensagem clara');
    ok(/vídeo do YouTube/i.test((await emit(B, 'music-request', { query: 'https://www.youtube.com/channel/abc' })).error || ''), 'link que não é de vídeo nem de playlist continua barrado');
    vaiB = once(B, 'music-state');
    const rm = await emit(A, 'music-request', { query: pl('PLmistaxxxxxx') });
    s = await vaiB;
    ok(rm.ok && rm.count === 2, 'pula vídeo privado e apagado', JSON.stringify(rm));
    ok(s?.current?.videoId === idDe(301) && s.queue.length === 1 && s.queue[0].videoId === idDe(304) && s.queue[0].title === 'Rock & Roll', 'a primeira toca e o resto vai para a fila, na ordem', JSON.stringify(s));
    ok(s?.note?.includes('playlist'), 'o bot avisa que foi uma playlist');
    await emit(A, 'music-stop');
    vaiB = once(B, 'music-state');
    const rg = await emit(A, 'music-request', { query: pl('PLcheiaxxxxxx') });
    s = await vaiB;
    ok(rg.ok && rg.count === 50 && s?.queue.length === 49, 'playlist grande entra até o limite da fila', JSON.stringify(rg));
    ok(s?.note?.includes('10 ficaram de fora'), 'o aviso diz quantas ficaram de fora', s?.note);
    await emit(A, 'music-stop');
    vaiB = once(B, 'music-state');
    await emit(A, 'music-request', { query: 'https://www.youtube.com/watch?v=' + idDe(9) + '&list=PLmistaxxxxxx' });
    ok((await vaiB)?.current?.videoId === idDe(9), 'link de vídeo com &list= toca só o vídeo');
    await emit(A, 'music-stop');

    // ---- trocar de sala não leva a música junto, e sair não derruba a fila dos outros ----
    await wait(100);
    await emit(C, 'music-request', { query: link(idDe(7)) });
    const vaiA = once(A, 'music-state', 500);
    await emit(A, 'join-voice', sala2);
    ok((await vaiA)?.current?.videoId === idDe(7), 'entrar em outra sala recebe a música dela');
    A.emit('leave-voice');
    C.emit('leave-voice');
    await wait(200);
    const volta = once(C, 'music-state', 800);
    await emit(C, 'join-voice', sala2);
    ok((await volta)?.current?.videoId === idDe(7), 'quem cai e volta logo encontra a fila');

    // ---- segurança: a chave da API não vai para o cliente ----
    ok(!JSON.stringify(sd).includes('chave-teste'), 'a chave da API não vai para o cliente');

    // ---- sem chave: link funciona, nome explica o que fazer ----
    const E = await connect(`http://127.0.0.1:${PORT_SEM_CHAVE}`);
    const re = await emit(E, 'register', { username: 'erin', email: 'e@x.com', password: 'senha123' });
    await emit(E, 'join-voice', re.channels.voice[0].id);
    ok(/Cole o link/.test((await emit(E, 'music-request', { query: 'alguma música' })).error), 'sem chave, a busca por nome explica o que fazer');
    ok((await emit(E, 'music-request', { query: link(idDe(8)) })).ok, 'sem chave, o link funciona');
    ok(re.voiceRequest === false, 'sem a chave da Cloudflare, o app não mostra o microfone');
    ok(/não está ligado/.test((await emit(E, 'music-voice', { audio: wav() })).error || ''), 'sem a chave da Cloudflare, pedido por voz é recusado');
    E.close();

    // ---- pedido falando ----
    ok(ra.voiceRequest === true, 'com a chave da Cloudflare, o app mostra o microfone');
    ok(!JSON.stringify(ra).includes('token-ia'), 'o token da Cloudflare não vai para o cliente');
    await emit(D, 'join-voice', afk.id);
    await wait(30 * 1000); // o dan gastou os pedidos no teste de limite: o falado usa a mesma cota
    const t0 = transcricoes;
    ok(!(await emit(D, 'music-voice', { audio: wav() })).ok && transcricoes === t0, 'na sala AFK não pede por voz');
    await emit(D, 'join-voice', sala1);
    ok(/ler o áudio/.test((await emit(D, 'music-voice', { audio: 'texto' })).error || ''), 'áudio que não é buffer é recusado');
    ok(/ler o áudio/.test((await emit(D, 'music-voice', { audio: Buffer.from('nao e wav'.repeat(200)) })).error || ''), 'áudio que não é WAV é recusado');
    ok(/ler o áudio/.test((await emit(D, 'music-voice', { audio: wav('FALA', 400 * 1024) })).error || ''), 'áudio grande demais é recusado');
    ok(!(await emit(D, 'music-voice', null)).ok && !(await emit(D, 'music-voice', 'x')).ok, 'payload no formato errado responde erro');
    ok(transcricoes === t0, 'nada disso gasta a transcrição', `transcrições: ${transcricoes - t0}`);
    const vozNa = once(B, 'music-state', 3000);
    const voz = await emit(D, 'music-voice', { audio: wav() });
    ok(voz.ok && voz.heard === 'Helena do My Chemical Romance' && voz.title === "Rock & Roll 'ao vivo'", 'pedido falado vira busca, sem o "toca" e o "por favor"', JSON.stringify(voz));
    ok((await vozNa)?.note?.includes('dan pediu'), 'a sala vê o pedido falado');
    ok(/Não entendi/.test((await emit(D, 'music-voice', { audio: wav('SILENCIO') })).error || ''), 'frase inventada no silêncio não vira pedido');
    const naoAchou = await emit(D, 'music-voice', { audio: wav('NADA') });
    ok(/Não encontrei/.test(naoAchou.error || '') && naoAchou.heard === 'nada', 'sem resultado, devolve o que ouviu para corrigir', JSON.stringify(naoAchou));
    ok(/agora/.test((await emit(D, 'music-voice', { audio: wav('CAIU') })).error || ''), 'transcrição fora do ar vira mensagem clara');
    ok(/limite/.test((await emit(D, 'music-voice', { audio: wav('LIMITE') })).error || ''), 'limite da Cloudflare vira mensagem clara');
    let barrouVoz = false;
    for (let i = 0; i < 4 && !barrouVoz; i++) barrouVoz = /Calma/.test((await emit(D, 'music-voice', { audio: wav('SILENCIO') })).error || '');
    ok(barrouVoz, 'pedido falado em excesso é barrado');
    const anon2 = await connect();
    ok(!(await emit(anon2, 'music-voice', { audio: wav() })).ok, 'anônimo não pede por voz');
    anon2.close();

    // ---- saiu da sala no meio da consulta: nada entra na fila ----
    await emit(F, 'join-voice', sala2);
    const pedido = emit(F, 'music-request', { query: link(idDe(9)) });
    F.emit('leave-voice');
    const rx = await pedido;
    ok(!rx.ok && /saiu da sala/.test(rx.error), 'quem sai no meio da consulta não põe música na fila', JSON.stringify(rx));

    // ---- canal de instruções: só leitura, inclusive para admin (alice é a primeira conta, logo admin) ----
    const guia = ra.channels.text.find((c) => c.guide);
    ok(guia?.name === 'DJ Squadz' && ra.channels.text.at(-1).id === guia.id && !ra.channels.text[0].guide, 'o canal de instruções existe e vem por último', JSON.stringify(ra.channels.text));
    const hist = once(B, 'history');
    B.emit('join-text', guia.id);
    const hb = await hist;
    ok(hb?.guide?.commands?.some(([cmd]) => cmd.startsWith('/tocar')), 'quem abre o canal recebe as instruções', JSON.stringify(hb));
    A.emit('join-text', guia.id);
    await wait(200);
    const naoChega = once(B, 'message', 500);
    const tentou = await emit(A, 'message', { text: 'admin tentando escrever' });
    ok(!tentou.ok && /só para leitura/.test(tentou.error), 'nem admin envia mensagem no canal', JSON.stringify(tentou));
    ok((await naoChega) === null, 'a mensagem recusada não chega em ninguém');
    const imagem = await emit(B, 'message', { image: { type: 'image/png', data: Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]) } });
    ok(!imagem.ok, 'membro também não envia imagem no canal', JSON.stringify(imagem));
    const semDigitando = once(B, 'typing', 500);
    A.emit('typing');
    ok((await semDigitando) === null, '"digitando" não aparece no canal');
    ok(/não pode ser alterado/.test((await emit(A, 'rename-channel', { id: guia.id, name: 'outro' })).error), 'nem admin renomeia o canal');
    ok(/não pode ser excluído/.test((await emit(A, 'delete-channel', { id: guia.id })).error), 'nem admin apaga o canal');
    const criado = await emit(A, 'create-server', { name: 'Servidor Novo' });
    const lista = once(A, 'channels');
    await emit(A, 'create-channel', { type: 'text', name: 'extra', serverId: criado.id });
    const canais = await lista;
    const doNovo = (canais?.text ?? []).filter((c) => c.serverId === criado.id);
    ok(doNovo.at(-1)?.guide && doNovo.filter((c) => c.guide).length === 1, 'servidor novo já vem com o canal, e canal criado depois fica acima dele', JSON.stringify(doNovo));
    // apagar as salas de conversa não pode deixar o servidor só com o canal de instruções
    const novos = doNovo.filter((c) => !c.guide);
    ok((await emit(A, 'delete-channel', { id: novos[0].id })).ok, 'apagar canal de conversa continua funcionando');
    ok(/Precisa sobrar/.test((await emit(A, 'delete-channel', { id: novos[1].id })).error), 'o último canal de conversa não pode ser apagado');

    for (const s2 of [A, B, C, D, F]) s2.close();

    // ---- banco de uma versão anterior, sem a coluna nova: ganha o canal uma vez só, mesmo reiniciando ----
    const { DatabaseSync } = require('node:sqlite');
    const DATA3 = fs.mkdtempSync(path.join(os.tmpdir(), 'squadz-musica3-'));
    const velho = new DatabaseSync(path.join(DATA3, 'chat.db'));
    velho.exec("CREATE TABLE channels (id INTEGER PRIMARY KEY AUTOINCREMENT, type TEXT NOT NULL, name TEXT NOT NULL, afk INTEGER NOT NULL DEFAULT 0); INSERT INTO channels (type, name) VALUES ('text', 'geral'), ('voice', 'Sala 1');");
    velho.close();
    for (let vez = 1; vez <= 2; vez++) {
      const s3 = sobe(PORT_BANCO_VELHO, DATA3, {});
      await espera(`http://127.0.0.1:${PORT_BANCO_VELHO}`);
      const G = await connect(`http://127.0.0.1:${PORT_BANCO_VELHO}`);
      const rg = await emit(G, vez === 1 ? 'register' : 'login', { username: 'gabi', email: 'g@x.com', password: 'senha123' });
      const nomes = rg.channels?.text.map((c) => c.name).join(',');
      ok(nomes === 'geral,DJ Squadz', `banco antigo, início ${vez}: canais certos`, nomes);
      G.close();
      s3.kill();
      await wait(500);
    }
  } finally {
    server.kill();
    semChave.kill();
    stub.close();
    stub.closeAllConnections();
  }
  console.log(`\n${total - falhas}/${total} passaram`);
  process.exit(falhas ? 1 : 0);
}
main().catch((e) => { console.error(e); process.exit(1); });
