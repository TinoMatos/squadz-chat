// Teste de interface (Chrome de verdade): monitor em pé e palco sem barra preta quando há uma tela só.
// Câmera falsa do Chrome; a captura de tela é um canvas 4:3, que muda de formato no meio do teste. Servidor e banco TEMPORÁRIOS.
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const ROOT = path.join(__dirname, '../..');
const puppeteer = require('puppeteer-core');

const PORT = 39891;
const URL = `http://127.0.0.1:${PORT}/`;
const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'squadz-ui-pe-'));
const SHOTS = process.env.SHOTS_DIR; // opcional: onde salvar capturas para olhar o resultado
let falhas = 0, total = 0;
const ok = (c, nome, extra = '') => { total++; if (!c) falhas++; console.log((c ? 'OK   ' : 'FALHA'), nome, c ? '' : extra); };
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (page, fn, arg, ms = 5000) => { try { await page.waitForFunction(fn, { timeout: ms }, arg); return true; } catch { return false; } };
const shot = async (page, nome) => { if (SHOTS) await page.screenshot({ path: path.join(SHOTS, `${nome}.png`) }); };

const medir = (page) => page.evaluate(() => {
  const r = (el) => { const b = el.getBoundingClientRect(); return { x: b.left, y: b.top, w: b.width, h: b.height, bottom: b.bottom }; };
  const video = document.querySelector('#stage .tile:not(.invite) video');
  const header = document.querySelector('.main-header');
  return {
    main: r(document.querySelector('.main')), stage: r(document.getElementById('stage')),
    tiles: [...document.querySelectorAll('#stage .tile')].filter((t) => t.getBoundingClientRect().height).map(r),
    ratio: video?.videoWidth ? video.videoWidth / video.videoHeight : 16 / 9,
    panel: r(document.getElementById('music-panel')), player: r(document.getElementById('music-player')),
    side: r(document.querySelector('.music-side')),
    botao: document.getElementById('btn-see-own').innerText.trim(),
    cabe: header.scrollWidth <= header.clientWidth,
  };
});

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
    const page = await browser.newPage();
    await page.setViewport({ width: 1080, height: 1920 });
    const erros = [];
    page.on('pageerror', (e) => erros.push(e.message));
    await page.evaluateOnNewDocument(() => {
      navigator.mediaDevices.getDisplayMedia = async () => {
        const c = document.createElement('canvas');
        c.width = 640; c.height = 480;
        window.telaFalsa = c;
        const g = c.getContext('2d');
        setInterval(() => { g.fillStyle = `hsl(${Date.now() % 360},70%,50%)`; g.fillRect(0, 0, c.width, c.height); }, 100);
        return c.captureStream(10);
      };
    });
    await page.goto(URL, { waitUntil: 'domcontentloaded' });
    await page.click('#login-switch');
    await page.type('#login-name', 'alice');
    await page.type('#login-email', 'alice@teste.com');
    await page.type('#login-pass', 'senha123');
    await page.click('#login-submit');
    await page.waitForSelector('#app:not(.hidden)', { timeout: 8000 });
    await until(page, () => document.querySelector('#voice-channels .channel'));
    await page.evaluate(() => document.querySelector('#voice-channels .channel').click());
    ok(await until(page, () => !document.getElementById('voice-panel').classList.contains('hidden')), 'entra na sala de voz');
    await wait(500);

    // ---- só o cartão da minha transmissão: 16:9, sem sobra ----
    await page.click('#btn-share');
    ok(await until(page, () => document.querySelector('#stage .tile.invite')), 'o cartão da minha transmissão aparece');
    await wait(300);
    let m = await medir(page);
    const semBarra = (m, nome) => {
      const t = m.tiles[0];
      ok(m.tiles.length === 1 && Math.abs(t.h - t.w / m.ratio) <= 2, `${nome}: a tela tem a altura do vídeo, sem barra preta`, JSON.stringify(m));
      ok(m.stage.h < m.main.h * 0.54, `${nome}: o palco devolve a sobra para o chat`, JSON.stringify(m));
    };
    semBarra(m, 'cartão em pé');

    // ---- uma tela só: a câmera ----
    await page.click('#btn-camera');
    ok(await until(page, () => document.querySelector('#stage .tile:not(.invite) video')?.videoWidth > 0), 'a câmera aparece');
    await wait(300);
    m = await medir(page);
    semBarra(m, 'câmera em pé');
    await shot(page, 'uma-tela-em-pe');

    // ---- o botão mostra o texto inteiro: em pé a barra tem espaço ----
    ok(m.botao === '🔴 Ver minha transmissão', 'em pé, o botão mostra "Ver minha transmissão"', JSON.stringify(m.botao));
    ok(m.cabe, 'em pé, os botões cabem na barra de cima', JSON.stringify(m));

    // ---- a música em pé: player na largura toda e o menu embaixo ----
    await page.evaluate(() => document.getElementById('music-panel').classList.remove('hidden'));
    await wait(200);
    m = await medir(page);
    ok(Math.abs(m.player.w - (m.panel.w - 32)) <= 1, 'em pé, o player ocupa a largura toda', JSON.stringify(m.player));
    ok(m.player.h >= 200 && Math.abs(m.player.h - (m.player.w * 9) / 16) <= 2, 'em pé, o player fica em 16:9 e com o mínimo de 200 px', JSON.stringify(m.player));
    ok(m.side.y >= m.player.bottom, 'em pé, o menu fica embaixo do player', JSON.stringify(m));
    ok(Math.abs(m.side.w - m.player.w) <= 1, 'em pé, o menu tem a largura do player', JSON.stringify(m));
    await shot(page, 'musica-em-pe');
    await page.evaluate(() => document.getElementById('music-panel').classList.add('hidden'));

    // ---- com duas telas continua valendo o tamanho normal ----
    await page.click('#btn-see-own');
    ok(await until(page, () => document.querySelector('#stage .hide-self')), 'a prévia abre');
    await wait(300);
    m = await medir(page);
    ok(m.tiles.length === 2 && Math.abs(m.stage.h - m.main.h * 0.55) <= 2, 'com duas telas, o palco volta aos 55%', JSON.stringify(m));
    await page.evaluate(() => document.querySelector('#stage .hide-self').click());
    await until(page, () => !document.querySelector('#stage .hide-self'));
    await wait(300);

    // ---- chat escondido: o palco fica com tudo ----
    await page.click('#btn-toggle-chat');
    await wait(300);
    m = await medir(page);
    ok(m.stage.h > m.main.h * 0.8, 'com o chat escondido, o palco ocupa a altura toda', JSON.stringify(m));
    await page.click('#btn-toggle-chat');
    await wait(300);

    // ---- uma tela só em 4:3, e o palco acompanha quando o formato muda no ar ----
    await page.click('#btn-see-own');
    await until(page, () => document.querySelector('#stage .hide-self'));
    await page.click('#btn-camera');
    await until(page, () => document.querySelectorAll('#stage .tile:not(.invite)').length === 1 && document.querySelector('#stage .tile video').videoWidth > 0);
    await wait(300);
    m = await medir(page);
    ok(Math.abs(m.ratio - 4 / 3) < 0.01, 'a tela do teste está em 4:3', String(m.ratio));
    semBarra(m, 'tela 4:3');
    await page.evaluate(() => { window.telaFalsa.width = 640; window.telaFalsa.height = 360; });
    ok(await until(page, () => { const v = document.querySelector('#stage .tile video'); return v.videoWidth / v.videoHeight > 1.7; }), 'a tela muda para 16:9 no ar');
    await wait(300);
    m = await medir(page);
    semBarra(m, 'depois de mudar o formato');
    await shot(page, 'tela-deitada');

    // ---- transmitindo um monitor em pé: a tela preenche e o palco cresce junto ----
    await page.evaluate(() => { window.telaFalsa.width = 360; window.telaFalsa.height = 640; });
    ok(await until(page, () => { const v = document.querySelector('#stage .tile video'); return v.videoWidth / v.videoHeight < 0.6; }), 'a tela muda para em pé no ar');
    await wait(300);
    m = await medir(page);
    semBarra(m, 'tela em pé');
    await shot(page, 'tela-em-pe');
    await page.click('#btn-camera');
    await until(page, () => document.querySelectorAll('#stage .tile:not(.invite)').length === 2);
    await page.evaluate(() => document.querySelector('#stage .hide-self').click());
    await until(page, () => !document.querySelector('#stage .hide-self'));
    await wait(300);

    // ---- monitor deitado: nada muda na música, e o palco respeita a janela baixa ----
    await page.setViewport({ width: 1920, height: 1080 });
    await page.evaluate(() => document.getElementById('music-panel').classList.remove('hidden'));
    await wait(300);
    m = await medir(page);
    ok(m.player.w === 356 && m.player.h === 200 && m.side.x > m.player.x, 'deitado, o menu fica ao lado do player', JSON.stringify(m));
    await page.evaluate(() => document.getElementById('music-panel').classList.add('hidden'));
    await page.setViewport({ width: 1920, height: 600 });
    await wait(300);
    m = await medir(page);
    ok(m.stage.h <= m.main.h * 0.55 + 1, 'mudar só a altura da janela reajusta o palco', JSON.stringify(m));

    // ---- janela estreita: o botão encurta e continua cabendo ----
    await page.setViewport({ width: 700, height: 800 });
    await wait(300);
    m = await medir(page);
    ok(m.botao === '🔴 Ver' && m.cabe, 'em janela estreita, o botão encurta e tudo cabe', JSON.stringify(m));

    ok(erros.length === 0, 'nenhum erro de JavaScript na página', erros.join(' | '));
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
