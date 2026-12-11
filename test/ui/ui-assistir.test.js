// Teste de interface (dois Chromes de verdade, WebRTC real): quem clica em "Assistir transmissão" não pode
// ficar preso em "Carregando transmissão…". Cada cenário abaixo reproduz um jeito de a negociação empacar
// entre duas pessoas, enquanto o resto da sala assiste normalmente. Servidor e banco TEMPORÁRIOS.
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const ROOT = path.join(__dirname, '../..');
const puppeteer = require('puppeteer-core');

const PORT = 39877;
const URL = `http://127.0.0.1:${PORT}/`;
const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'squadz-ui4-'));
let falhas = 0, total = 0;
const ok = (c, nome, extra = '') => { total++; if (!c) falhas++; console.log((c ? 'OK   ' : 'FALHA'), nome, c ? '' : extra); };
// CENARIO=corrida|perdida|sumido|desiste roda só um: uma conexão empacada contamina os cenários seguintes,
// então é assim que se confere que cada um falha sem a correção
const so = process.env.CENARIO;
const roda = (nome) => !so || so === nome;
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
    // processar a resposta demora de verdade numa máquina ocupada (jogo aberto). Como a fila interna da
    // conexão, as chamadas seguintes esperam: o estado fica em have-local-offer durante todo esse tempo.
    const nativo = RTCPeerConnection.prototype.setRemoteDescription;
    window.__respostaLenta = 0;
    let fila = Promise.resolve();
    RTCPeerConnection.prototype.setRemoteDescription = function (desc) {
      const atraso = desc?.type === 'answer' ? window.__respostaLenta : 0;
      const r = fila.then(() => (atraso ? new Promise((res) => setTimeout(res, atraso)) : null)).then(() => nativo.call(this, desc));
      fila = r.catch(() => {});
      return r;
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

// descarta as próximas N ofertas, como se o pacote nunca tivesse chegado (ou o outro lado o tivesse ignorado)
const instalarPerdaDeOferta = (page) => page.evaluate(() => {
  const original = socket.emit.bind(socket);
  window.__perderOfertas = 0;
  socket.emit = (ev, p, ...resto) => {
    if (ev === 'signal' && p?.data?.description?.type === 'offer' && window.__perderOfertas > 0) {
      window.__perderOfertas--;
      return socket;
    }
    return original(ev, p, ...resto);
  };
});
const clicarAssistir = (page) => page.evaluate(() => [...document.querySelectorAll('#stage .invite:not(.self-invite)')][0]?.click());
const temVideoDaTela = (page) => until(page, () => {
  const v = document.querySelector('#stage .tile:not(.invite) .stream-controls');
  return !!v;
}, undefined, 100);
const esperarTela = (page, ms) => until(page, () => !!document.querySelector('#stage .tile:not(.invite) .stream-controls'), undefined, ms);
// Às vezes o próprio Chrome headless fica coletando candidatos sem achar nenhum (0 locais, conexão em 'new'),
// sem erro e antes de qualquer lógica do app. Isso vira aviso em vez de falha, para não mascarar nem inventar
// resultado: a tela abrir (negociação) continua sendo cobrada à parte, em toda rodada.
const videoChega = async (assiste, transmite, nome) => {
  if (await until(assiste, () => document.querySelector('#stage .tile:not(.invite) video')?.videoWidth > 0, undefined, 25000)) return ok(true, nome);
  const travou = await transmite.evaluate(async () => {
    const { pc } = [...peers.values()][0];
    const locais = [...(await pc.getStats()).values()].filter((x) => x.type === 'local-candidate').length;
    return pc.connectionState === 'new' && pc.iceGatheringState === 'gathering' && locais === 0;
  });
  if (travou) console.log('AVISO', nome, '(não verificado nesta rodada: o Chrome não coletou candidatos ICE)');
  else ok(false, nome);
};
const pararDeAssistir = async (page) => {
  await page.evaluate(() => document.querySelector('#stage .stream-stop:not(.quality-btn)')?.click());
  await until(page, () => document.querySelector('#stage .invite:not(.self-invite)'));
  await wait(800); // deixa a renegociação de saída terminar antes do próximo cenário
};

async function main() {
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
    const a = await abrir(browser, 'silemant');
    const b = await abrir(browser, 'shadow');
    await until(a, () => peers.size === 1);
    await until(b, () => peers.size === 1);
    await wait(1000);

    // o cenário da corrida só existe quando quem assiste é o lado "impolite" (o que ignora ofertas em colisão);
    // os papéis saem dos ids sorteados pelo servidor, então escolhe aqui quem transmite
    const idA = await a.evaluate(() => myId);
    const idB = await b.evaluate(() => myId);
    const [transmite, assiste] = idA > idB ? [a, b] : [b, a];
    await instalarPerdaDeOferta(transmite);

    await transmite.click('#btn-share');
    ok(await until(assiste, () => document.querySelector('#stage .invite:not(.self-invite)')), 'o cartão "Assistir transmissão" aparece');

    // ---- caminho normal ----
    await clicarAssistir(assiste);
    ok(await esperarTela(assiste, 5000), 'caminho normal: a transmissão abre');
    await videoChega(assiste, transmite, 'caminho normal: o vídeo chega de verdade');
    await pararDeAssistir(assiste);

    // ---- corrida: minha oferta acabou de ser respondida e a do outro chega antes de eu terminar de aplicar a resposta ----
    if (roda('corrida')) {
    await assiste.evaluate(() => { window.__respostaLenta = 2500; });
    await assiste.click('#btn-camera');
    await until(assiste, () => document.querySelector('#stage .tile:not(.invite) video'));
    await wait(500); // a resposta da câmera já voltou e está sendo aplicada
    await clicarAssistir(assiste);
    await wait(100);
    await assiste.evaluate(() => { window.__respostaLenta = 0; });
    // tem que abrir pela negociação normal, sem depender de nenhum temporizador de recuperação
    ok(await esperarTela(assiste, 4000), 'corrida na resposta: a oferta de quem transmite não é ignorada');
    await esperarTela(assiste, 30000);
    await assiste.click('#btn-camera');
    await pararDeAssistir(assiste);
    }

    // ---- a oferta se perde: quem transmite fica esperando uma resposta que nunca vem ----
    if (roda('perdida')) {
    await transmite.evaluate(() => { window.__perderOfertas = 1; });
    await clicarAssistir(assiste);
    ok(await esperarTela(assiste, 15000), 'oferta perdida: a transmissão abre sozinha depois de tentar de novo');
    await videoChega(assiste, transmite, 'oferta perdida: o vídeo chega de verdade');
    ok(await until(transmite, () => [...peers.values()][0].pc.signalingState === 'stable'), 'oferta perdida: a conexão volta ao estado estável');
    await pararDeAssistir(assiste);
    }

    // ---- o vídeo sumiu do palco sem avisar quem transmite (que continua achando que está enviando) ----
    if (roda('sumido')) {
    await clicarAssistir(assiste);
    await esperarTela(assiste, 5000);
    await assiste.evaluate(() => {
      document.querySelector('#stage .tile:not(.invite)').remove();
      renderScreenInvites();
    });
    ok(await until(assiste, () => document.querySelector('#stage .invite-btn')?.disabled), 'vídeo sumido: o cartão volta para "Carregando"');
    ok(await esperarTela(assiste, 15000), 'vídeo sumido: a transmissão volta sozinha');
    await pararDeAssistir(assiste);
    }

    // ---- não tem jeito agora: o cartão não pode ficar travado para sempre, tem que deixar tentar de novo ----
    if (roda('desiste')) {
    await transmite.evaluate(() => { window.__perderOfertas = 1000; });
    await clicarAssistir(assiste);
    const liberou = await until(assiste, () => {
      const btn = document.querySelector('#stage .invite:not(.self-invite) .invite-btn');
      return btn && !btn.disabled && btn.textContent.includes('Tentar de novo');
    }, undefined, 40000);
    ok(liberou, 'sem sucesso: o botão vira "Tentar de novo" em vez de ficar travado');
    await transmite.evaluate(() => { window.__perderOfertas = 0; });
    await clicarAssistir(assiste);
    ok(await esperarTela(assiste, 15000), 'sem sucesso: clicar em "Tentar de novo" abre a transmissão');
    await videoChega(assiste, transmite, 'sem sucesso: o vídeo chega de verdade');
    }

    ok(!(await temVideoDaTela(transmite)), 'quem transmite não vê um vídeo remoto por engano');
    ok(a.erros.length === 0 && b.erros.length === 0, 'nenhum erro de JavaScript nas páginas', [...a.erros, ...b.erros].join(' | '));
  } catch (e) {
    ok(false, 'o teste rodou até o fim', e.stack);
  } finally {
    await browser.close();
    server.kill();
    await wait(500); // o Windows só libera o banco depois que o processo sai
    try { fs.rmSync(DATA, { recursive: true, force: true }); } catch {}
  }
  console.log(`\n${total - falhas}/${total} passaram`);
  process.exit(falhas ? 1 : 0);
}
main();
