// Teste de interface (Chrome de verdade, microfone falso que apita): quem está há muito tempo na sala continua
// ouvindo e sendo ouvido por quem entra depois. Mede o som que CHEGA (pacotes e energia do áudio recebido), não só
// se a conexão abriu. Cenários do que muda numa sala aberta há horas: entra e sai de gente, TURN renovado, Windows
// pausando o áudio ou desligando o microfone, internet caindo e voltando, duas pessoas entrando juntas.
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const ROOT = path.join(__dirname, '../..');
const puppeteer = require('puppeteer-core');

const PORT = 39903;
const URL = `http://127.0.0.1:${PORT}/`;
const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'squadz-ui-voz-'));
let falhas = 0, total = 0;
const ok = (c, nome, extra = '') => { total++; if (!c) falhas++; console.log((c ? 'OK   ' : 'FALHA'), nome, c ? '' : extra); };
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (page, fn, arg, ms = 20000) => { try { await page.waitForFunction(fn, { timeout: ms }, arg); return true; } catch { return false; } };

// perfil Estúdio: portão aberto e sem RNNoise, senão o apito do microfone falso é cortado como ruído
const VOZ = JSON.stringify({ profile: 'estudio', aiNoise: false, sounds: false });

async function entrar(browser, nome) {
  const ctx = await browser.createBrowserContext();
  const page = await ctx.newPage();
  const erros = [];
  page.on('pageerror', (e) => erros.push(e.message));
  page.erros = erros;
  await page.evaluateOnNewDocument((v) => localStorage.setItem('azilado-voz', v), VOZ);
  await page.goto(URL, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('#login:not(.hidden)');
  await page.click('#login-switch');
  await page.type('#login-name', nome);
  await page.type('#login-email', `${nome}@teste.com`);
  await page.type('#login-pass', 'senha123');
  await page.click('#login-submit');
  await page.waitForSelector('#app:not(.hidden)', { timeout: 8000 });
  await until(page, () => channels.voice.some((c) => !c.afk));
  return page;
}

const naSala = (page) => page.evaluate(() => joinVoice(channels.voice.find((c) => !c.afk).id));
const sair = (page) => page.evaluate(() => leaveVoice());
const idDe = (page) => page.evaluate(() => myId);

// som que chega em "quem" vindo de "de": pacotes novos e energia do áudio em ~2 s, e se há <audio> tocando
async function ouve(quem, de, ms = 2000) {
  const peerId = await idDe(de);
  const medir = () => quem.evaluate(async (id) => {
    const p = peers.get(id);
    if (!p) return null;
    let pkts = 0, energia = 0;
    (await p.pc.getStats()).forEach((r) => {
      if (r.type === 'inbound-rtp' && r.kind === 'audio') { pkts += r.packetsReceived || 0; energia += r.totalAudioEnergy || 0; }
    });
    const el = [...document.querySelectorAll('#audio-sink audio')].find((a) => a.dataset.peer === id);
    const tocando = !!el && !el.paused && el.srcObject?.getAudioTracks()[0]?.readyState === 'live';
    return { pkts, energia, tocando, estado: p.pc.connectionState, sinal: p.pc.signalingState, ice: p.pc.iceConnectionState, coleta: p.pc.iceGatheringState, local: p.pc.currentLocalDescription?.type, remoto: p.pc.currentRemoteDescription?.type, educado: p.polite, eu: myId, ele: id };
  }, peerId);
  const a = await medir();
  await wait(ms);
  const b = await medir();
  if (!a || !b) return { ok: false, motivo: 'sem conexão com essa pessoa' };
  const r = { ...b, pkts: b.pkts - a.pkts, energia: b.energia - a.energia };
  r.ok = r.pkts > 20 && r.energia > 0 && r.tocando;
  return r;
}

// todos ouvem todos (quem está na sala)
async function todosOuvem(paginas, nome) {
  const pares = [];
  for (const [nq, q] of paginas) for (const [nd, d] of paginas) if (q !== d) pares.push([nq, q, nd, d]);
  const res = await Promise.all(pares.map(([, q, , d]) => ouve(q, d)));
  const falhou = pares.map((p, i) => [p, res[i]]).filter(([, r]) => !r.ok).map(([[nq, , nd], r]) => `${nq} não ouve ${nd}: ${JSON.stringify(r)}`);
  ok(!falhou.length, nome, falhou.join(' | '));
}

const esperaConexoes = (page, n) => until(page, (k) => [...peers.values()].filter((p) => p.pc.connectionState === 'connected').length >= k, n, 15000);

async function main() {
  const server = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', 'server.js'], {
    cwd: ROOT, env: { ...process.env, PORT: String(PORT), DATA_DIR: DATA, SALA_DE_ESPERA: '0' }, stdio: 'ignore',
  });
  for (let i = 0; i < 50 && !(await fetch(URL).then(() => true).catch(() => false)); i++) await wait(200);
  const browser = await puppeteer.launch({
    executablePath: process.env.CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe',
    headless: true,
    args: ['--no-sandbox', '--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', '--autoplay-policy=no-user-gesture-required', '--disable-features=WebRtcHideLocalIpsWithMdns'],
  });
  const so = process.argv[2]; // rodar um cenário só: node ui-voz-longa.test.js 3
  const cen = (n) => !so || so === String(n);
  try {
    const A = await entrar(browser, 'alice');
    const B = await entrar(browser, 'bob');
    const C = await entrar(browser, 'carol');
    const D = await entrar(browser, 'dave');

    // ---- 1. normal: alice e bob na sala, carol chega ----
    await naSala(A); await naSala(B);
    await esperaConexoes(A, 1);
    await naSala(C);
    await esperaConexoes(C, 2);
    await todosOuvem([['alice', A], ['bob', B], ['carol', C]], '1. quem chega ouve e é ouvido');
    await sair(C);

    // ---- 2. sala aberta há horas: bob entra e sai muitas vezes ----
    if (cen(2)) {
      const ruins = [];
      for (let i = 0; i < 12; i++) {
        await sair(B);
        await wait(300 + (i % 3) * 400);
        await naSala(B);
        await esperaConexoes(B, 1);
        if (i % 4 === 3) {
          const r1 = await ouve(A, B), r2 = await ouve(B, A);
          if (!r1.ok || !r2.ok) ruins.push(`volta ${i}: alice→bob ${JSON.stringify(r1)} bob→alice ${JSON.stringify(r2)}`);
        }
      }
      ok(!ruins.length, '2. depois de 12 entradas e saídas, alice e bob se ouvem', ruins.join(' | '));
      const sobra = await A.evaluate(() => ({ peers: peers.size, audios: document.querySelectorAll('#audio-sink audio').length }));
      ok(sobra.peers === 1 && sobra.audios === 1, '2. não sobra conexão nem <audio> velho na alice', JSON.stringify(sobra));
    }

    // ---- 3. TURN renovado no meio da chamada (acontece a cada 6 h) ----
    if (cen(3)) {
      await A.evaluate(() => socket.listeners('ice-servers').forEach((f) => f([{ urls: 'stun:127.0.0.1:3478' }])));
      await naSala(C);
      await esperaConexoes(C, 2);
      await todosOuvem([['alice', A], ['bob', B], ['carol', C]], '3. depois de renovar o TURN, quem chega ouve e é ouvido');
      await sair(C);
    }

    // ---- 4. Windows pausa o áudio do app e depois desliga o microfone ----
    if (cen(4)) {
      await A.evaluate(() => audioCtx.suspend());
      await wait(1000);
      ok((await A.evaluate(() => audioCtx.state)) === 'running', '4. o áudio pausado volta sozinho');
      await A.evaluate(() => micStream.getAudioTracks()[0].dispatchEvent(new Event('ended')));
      await wait(1500);
      await naSala(C);
      await esperaConexoes(C, 2);
      await todosOuvem([['alice', A], ['bob', B], ['carol', C]], '4. com o áudio pausado e o microfone religado, quem chega ouve e é ouvido');
      await sair(C);
    }

    // ---- 5. internet da alice cai e volta ----
    if (cen(5)) {
      await A.evaluate(() => socket.io.engine.close());
      ok(await until(A, () => socket.connected && currentVoice && peers.size >= 1, null, 15000), '5. alice volta sozinha para a sala');
      await esperaConexoes(A, 1);
      await naSala(C);
      await esperaConexoes(C, 2);
      await todosOuvem([['alice', A], ['bob', B], ['carol', C]], '5. depois da queda, quem chega ouve e é ouvido');
      await sair(C);
    }

    // ---- 6. duas pessoas entram juntas ----
    if (cen(6)) {
      await Promise.all([naSala(C), naSala(D)]);
      await Promise.all([esperaConexoes(C, 3), esperaConexoes(D, 3)]);
      await todosOuvem([['alice', A], ['bob', B], ['carol', C], ['dave', D]], '6. entrando juntas, as quatro se ouvem');
    }

    // ---- 7. voz robótica: o app refaz sozinho só a conexão com quem chega picotado ----
    if (cen(7)) {
      if (!(await C.evaluate(() => !!currentVoice))) { await naSala(C); await esperaConexoes(C, 2); }
      const conta = await A.evaluate(() => audioHealth(
        { totalSamplesReceived: 0, concealedSamples: 0, silentConcealedSamples: 0, insertedSamplesForDeceleration: 0, removedSamplesForAcceleration: 0, totalSamplesDuration: 0, totalAudioEnergy: 0, packetsLost: 0, packetsReceived: 0 },
        { totalSamplesReceived: 96000, concealedSamples: 9600, silentConcealedSamples: 0, insertedSamplesForDeceleration: 4800, removedSamplesForAcceleration: 0, totalSamplesDuration: 2, totalAudioEnergy: 0.02, packetsLost: 10, packetsReceived: 90, jitter: 0.03 }));
      ok(Math.abs(conta.bad - 0.15) < 0.001 && conta.speaking && Math.abs(conta.loss - 0.1) < 0.001 && conta.jitterMs === 30, '7. a conta do áudio inventado/esticado está certa', JSON.stringify(conta));
      const silencio = await A.evaluate(() => audioHealth(
        { totalSamplesReceived: 0, concealedSamples: 0, totalSamplesDuration: 0, totalAudioEnergy: 0 },
        { totalSamplesReceived: 96000, concealedSamples: 50000, totalSamplesDuration: 2, totalAudioEnergy: 0 }));
      ok(!silencio.speaking, '7. calado não conta como voz robótica');

      // alice passa a "ouvir" a voz do bob picotada
      const idB = await idDe(B), idC = await idDe(C);
      // só a voz do bob vem picotada: as outras pessoas continuam medidas de verdade
      await A.evaluate((b) => { window.antes = peers.get(b); window.audioHealthReal = audioHealth; window.voiceReceiverReal = voiceReceiver; voiceReceiver = (id, pc) => (id === b ? voiceReceiverReal(id, pc) : null); audioHealth = () => ({ bad: 0.5, speaking: true, loss: 0.02, jitterMs: 40 }); }, idB);
      ok(await until(A, (b) => peers.get(b) && peers.get(b) !== window.antes, idB, 15000), '7. picotado por ~6 s: a conexão com o bob é refeita sozinha');
      await A.evaluate(() => { audioHealth = window.audioHealthReal; voiceReceiver = window.voiceReceiverReal; });
      await esperaConexoes(A, 2);
      await esperaConexoes(B, 2);
      const r1 = await ouve(A, B), r2 = await ouve(B, A);
      ok(r1.ok && r2.ok, '7. depois de refeita, alice e bob se ouvem', JSON.stringify({ r1, r2 }));
      const r3 = await ouve(A, C);
      ok(r3.ok, '7. a conexão com a carol não foi mexida', JSON.stringify(r3));
      ok(await A.evaluate((c) => !lastPeerReset.has(c), idC), '7. só a do bob foi refeita');

      // logo depois, mesmo picotado de novo, não refaz em loop
      await A.evaluate((b) => { window.antes = peers.get(b); voiceReceiver = (id, pc) => (id === b ? voiceReceiverReal(id, pc) : null); audioHealth = () => ({ bad: 0.5, speaking: true, loss: 0, jitterMs: 0 }); }, idB);
      await wait(8000);
      ok(await A.evaluate((b) => peers.get(b) === window.antes, idB), '7. não refaz de novo em menos de 1 min');
      await A.evaluate(() => { audioHealth = window.audioHealthReal; voiceReceiver = window.voiceReceiverReal; });

      // o bob com o app antigo (não manda a versão): mesmo picotado, não refaz, que quebraria a voz dos dois
      await A.evaluate(() => lastPeerReset.clear());
      await A.evaluate((b) => { window.antes = peers.get(b); peers.get(b).remoteProtocol = undefined; voiceReceiver = (id, pc) => (id === b ? voiceReceiverReal(id, pc) : null); audioHealth = () => ({ bad: 0.5, speaking: true, loss: 0, jitterMs: 0 }); }, idB);
      await wait(8000);
      ok(await A.evaluate((b) => peers.get(b) === window.antes, idB), '7. com o app antigo do outro lado, não refaz');
      await A.evaluate((b) => { audioHealth = window.audioHealthReal; voiceReceiver = window.voiceReceiverReal; peers.get(b).remoteProtocol = 2; }, idB);
      ok((await A.evaluate((b) => peers.get(b).remoteProtocol, idB)) === 2, '7. a versão do outro lado chega junto com a negociação');

      // a carol pede (seja ela "polite" ou não, quem refaz é sempre um lado só)
      await C.evaluate(() => lastPeerReset.clear());
      await A.evaluate(() => lastPeerReset.clear());
      const antesAC = await A.evaluate((c) => { window.antesAC = peers.get(c); return true; }, idC);
      await C.evaluate((a) => resetPeer(a), await idDe(A));
      ok(antesAC && await until(A, (c) => peers.get(c) && peers.get(c) !== window.antesAC && peers.get(c).pc.connectionState === 'connected', idC, 15000), '7. refazer pedido pelo outro lado também funciona');
      const r4 = await ouve(A, C), r5 = await ouve(C, A);
      ok(r4.ok && r5.ok, '7. alice e carol se ouvem depois', JSON.stringify({ r4, r5 }));
    }

    for (const [n, p] of [['alice', A], ['bob', B], ['carol', C], ['dave', D]]) ok(p.erros.length === 0, `nenhum erro de JavaScript (${n})`, p.erros.join(' | '));
  } catch (e) {
    ok(false, 'o teste rodou até o fim', e.stack);
  } finally {
    await browser.close();
    server.kill();
    await wait(500);
    try { fs.rmSync(DATA, { recursive: true, force: true }); } catch {}
  }
  console.log(`\n${total - falhas}/${total} passaram`);
  process.exit(falhas ? 1 : 0);
}
main();
