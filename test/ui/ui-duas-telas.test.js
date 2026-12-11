// Teste de interface (três Chromes de verdade, WebRTC real): quem já assiste a uma transmissão tem que
// conseguir abrir a segunda sem fechar a primeira. Servidor e banco TEMPORÁRIOS.
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const ROOT = path.join(__dirname, '../..');
const puppeteer = require('puppeteer-core');

const PORT = 39878;
const URL = `http://127.0.0.1:${PORT}/`;
const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'squadz-ui5-'));
const TENTATIVAS = 4;
let falhas = 0, total = 0;
const ok = (c, nome, extra = '') => { total++; if (!c) falhas++; console.log((c ? 'OK   ' : 'FALHA'), nome, c ? '' : extra); };
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (page, fn, arg, ms = 5000) => { try { await page.waitForFunction(fn, { timeout: ms }, arg); return true; } catch { return false; } };

async function abrir(browser, nome) {
  const ctx = await browser.createBrowserContext();
  const page = await ctx.newPage();
  await page.setViewport({ width: 1200, height: 800 });
  page.erros = [];
  page.on('pageerror', (e) => page.erros.push(e.message));
  await page.evaluateOnNewDocument(() => {
    navigator.mediaDevices.getDisplayMedia = async () => {
      const c = document.createElement('canvas');
      c.width = 640; c.height = 360;
      const g = c.getContext('2d');
      setInterval(() => { g.fillStyle = `hsl(${Date.now() % 360},70%,50%)`; g.fillRect(0, 0, 640, 360); }, 100);
      return c.captureStream(10);
    };
  });
  await page.goto(URL, { waitUntil: 'domcontentloaded' });
  await page.click('#login-switch');
  await page.type('#login-name', nome);
  await page.type('#login-email', `${nome}@teste.com`);
  await page.type('#login-pass', 'senha123');
  await page.click('#login-submit');
  await page.waitForSelector('#app:not(.hidden)', { timeout: 8000 });
  await until(page, () => document.querySelector('#voice-channels .channel'));
  await page.evaluate(() => document.querySelector('#voice-channels .channel').click());
  await until(page, () => !document.getElementById('voice-panel').classList.contains('hidden'));
  return page;
}

// retrato do que quem assiste enxerga, para o relatório de falha dizer onde parou
const retrato = (page) => page.evaluate(() => JSON.stringify({
  watching: [...watching.keys()].length,
  convites: [...document.querySelectorAll('#stage .invite:not(.self-invite)')].map((t) => t.textContent),
  telas: [...document.querySelectorAll('#stage .tile:not(.invite)')].map((t) => ({
    label: t.querySelector('.label')?.textContent,
    largura: t.querySelector('video')?.videoWidth,
    carregando: !!t.querySelector('.loading'),
  })),
  peers: [...peers.values()].map((p) => ({ sinal: p.pc.signalingState, con: p.pc.connectionState })),
})).then(async (r) => r + ' ' + JSON.stringify(await page.evaluate(async () => Promise.all([...peers.entries()].map(async ([id, p]) => {
  const v = [];
  (await p.pc.getStats()).forEach((x) => { if (x.kind === 'video' && /bound-rtp/.test(x.type)) v.push(x.type[0] + ':' + (x.framesDecoded ?? x.framesEncoded ?? '-') + '/' + (x.framesReceived ?? x.framesSent ?? '-') + ' ' + (x.trackIdentifier || '').slice(0, 6)); });
  const recv = p.pc.getTransceivers().filter((t) => t.receiver.track?.kind === 'video').map((t) => t.mid + ':' + t.currentDirection + ':' + t.receiver.track.readyState + ':' + t.receiver.track.muted);
  return { id: id.slice(0, 4), v, recv };
})))));

const idDe = (page) => page.evaluate(() => myId);
const clicarAssistir = (page, id) => page.evaluate((peer) => {
  document.querySelector(`#stage .invite[data-peer="${CSS.escape(peer)}"]`)?.click();
}, id);
const videosRodando = (page, n, ms) => until(page, (qtd) =>
  [...document.querySelectorAll('#stage .tile:not(.invite) video')].filter((v) => v.videoWidth > 0).length === qtd, n, ms);
const telaDe = (page, id, ms) => until(page, (peer) =>
  document.querySelector(`#stage .tile:not(.invite)[data-peer="${CSS.escape(peer)}"]`), id, ms);
// a próxima tela enviada não manda nenhum quadro: a negociação termina e o cartão de vídeo abre do outro lado,
// mas fica em "Carregando vídeo…". O reenvio cria uma faixa nova, que funciona. (repete `n` envios)
const congelarProximosEnvios = (page, n) => page.evaluate((qtd) => {
  window.__congelar = qtd;
  if (window.__original) return;
  window.__original = addStreamToPeer;
  addStreamToPeer = (peer, stream, kind) => {
    window.__original(peer, stream, kind);
    if (kind !== 'screen' || window.__congelar <= 0) return;
    window.__congelar--;
    peer.senders.screen.find((s) => s.track?.kind === 'video')?.replaceTrack(null);
  };
}, n);
// o vídeo que já estava aberto continua recebendo enquanto o outro se recupera
const continuaRecebendo = async (page, id) => {
  const quadros = () => page.evaluate(async (peer) => {
    const video = document.querySelector(`#stage .tile:not(.invite)[data-peer="${CSS.escape(peer)}"] video`);
    const [track] = video?.srcObject?.getVideoTracks() || [];
    if (!track) return -1;
    let n = 0;
    for (const s of (await peers.get(peer).pc.getStats(track)).values()) if (s.type === 'inbound-rtp') n = s.framesDecoded;
    return n;
  }, id);
  const antes = await quadros();
  await wait(2000);
  return antes >= 0 && (await quadros()) > antes;
};

// false: a voz não conectou (Chrome headless sem candidatos ICE, ver CLAUDE.md) e a rodada não testou nada
async function tentativa(browser, n) {
  const um = await abrir(browser, `primeiro${n}`);
  const dois = await abrir(browser, `segundo${n}`);
  const quem = await abrir(browser, `espectador${n}`);
  const conectou = (p) => until(p, () => peers.size === 2 && [...peers.values()].every((x) => x.pc.connectionState === 'connected'), undefined, 15000);
  if (!(await Promise.all([um, dois, quem].map(conectou))).every(Boolean)) {
    console.log('AVISO a voz não conectou; repetindo a rodada:', await retrato(quem));
    return false;
  }
  await wait(1000);
  const idUm = await idDe(um);
  const idDois = await idDe(dois);

  await um.click('#btn-share');
  await dois.click('#btn-share');
  ok(await until(quem, () => document.querySelectorAll('#stage .invite:not(.self-invite)').length === 2),
    'aparecem dois cartões de "Assistir transmissão"');

  // "Esconder transmissões": some com os cartões e o botão diz quantas estão escondidas
  ok(await until(quem, () => !document.getElementById('btn-toggle-invites').classList.contains('hidden')),
    'o botão "Esconder transmissões" aparece');
  await quem.evaluate(() => document.getElementById('btn-toggle-invites').click());
  ok(await until(quem, () => !document.querySelector('#stage .invite')
    && document.getElementById('btn-toggle-invites').textContent === 'Mostrar transmissões (2)'),
    'esconder tira os cartões e o botão vira "Mostrar transmissões (2)"', await retrato(quem));
  await quem.evaluate(() => document.getElementById('btn-toggle-invites').click());
  ok(await until(quem, () => document.querySelectorAll('#stage .invite:not(.self-invite)').length === 2),
    'mostrar traz os dois cartões de volta');

  await clicarAssistir(quem, idUm);
  ok(await videosRodando(quem, 1, 25000), 'a primeira transmissão abre', await retrato(quem));

  await clicarAssistir(quem, idDois);
  ok(await videosRodando(quem, 2, 25000), 'a segunda abre sem fechar a primeira', await retrato(quem));

  // ---- destaque: com uma tela em foco a segunda também tem que abrir ----
  await quem.evaluate((id) => stopWatching(id), idDois);
  await wait(1500);
  await quem.evaluate((id) => document.querySelector(`#stage .tile:not(.invite)[data-peer="${CSS.escape(id)}"]`)?.click(), idUm);
  await clicarAssistir(quem, idDois);
  ok(await videosRodando(quem, 2, 25000), 'com a primeira em destaque, a segunda abre', await retrato(quem));

  // ---- a segunda abre o cartão de vídeo, mas nenhum quadro chega ----
  await quem.evaluate((id) => stopWatching(id), idDois);
  await wait(1500);
  await congelarProximosEnvios(dois, 1);
  await clicarAssistir(quem, idDois);
  ok(await telaDe(quem, idDois, 5000), 'sem quadros: o cartão de vídeo abre', await retrato(quem));
  ok(await videosRodando(quem, 2, 15000), 'sem quadros: a segunda se recupera sozinha, sem fechar a primeira', await retrato(quem));
  ok(await continuaRecebendo(quem, idUm), 'sem quadros: a primeira não foi afetada', await retrato(quem));

  // ---- nunca chega nenhum quadro: não pode ficar em "Carregando vídeo…" para sempre ----
  await quem.evaluate((id) => stopWatching(id), idDois);
  await wait(1500);
  await congelarProximosEnvios(dois, 1000);
  await clicarAssistir(quem, idDois);
  const liberou = await until(quem, (id) => {
    const btn = document.querySelector(`#stage .invite[data-peer="${CSS.escape(id)}"] .invite-btn`);
    return btn && !btn.disabled && btn.textContent.includes('Tentar de novo');
  }, idDois, 40000);
  ok(liberou, 'nunca chega: o botão vira "Tentar de novo"', await retrato(quem));
  await congelarProximosEnvios(dois, 0);
  await clicarAssistir(quem, idDois);
  ok(await videosRodando(quem, 2, 15000), 'nunca chega: clicar em "Tentar de novo" abre a transmissão', await retrato(quem));

  ok([um, dois, quem].every((p) => p.erros.length === 0), 'nenhum erro de JavaScript nas páginas',
    [um, dois, quem].flatMap((p) => p.erros).join(' | '));
  return true;
}

async function main() {
  try {
    let testou = false;
    for (let n = 1; n <= TENTATIVAS && !testou; n++) {
      // servidor novo a cada tentativa: cada uma cria 3 contas e o limite de cadastro por IP fica na memória dele
      const server = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', 'server.js'], {
        cwd: ROOT, env: { ...process.env, PORT: String(PORT), DATA_DIR: DATA, SALA_DE_ESPERA: '0' }, stdio: 'ignore',
      });
      for (let i = 0; i < 50 && !(await fetch(URL).then(() => true).catch(() => false)); i++) await wait(200);
      const browser = await puppeteer.launch({
        executablePath: process.env.CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe',
        headless: true,
        args: ['--no-sandbox', '--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream'],
      });
      try {
        testou = await tentativa(browser, n);
      } finally {
        await browser.close();
        server.kill();
        await wait(500); // o Windows só libera a porta e o banco depois que o processo sai
      }
    }
    ok(testou, `o teste chegou a rodar (voz conectada em até ${TENTATIVAS} tentativas)`);
  } catch (e) {
    ok(false, 'o teste rodou até o fim', e.stack);
  } finally {
    try { fs.rmSync(DATA, { recursive: true, force: true }); } catch {}
  }
  console.log(`\n${total - falhas}/${total} passaram`);
  process.exit(falhas ? 1 : 0);
}
main();
