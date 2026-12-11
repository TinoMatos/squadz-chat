// Teste de interface (Chrome de verdade): a minha própria transmissão só ocupa espaço se eu pedir.
// Câmera e microfone são os falsos do Chrome; a captura de tela é um canvas. Servidor e banco TEMPORÁRIOS.
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const ROOT = path.join(__dirname, '../..');
const puppeteer = require('puppeteer-core');

const PORT = 39876;
const URL = `http://127.0.0.1:${PORT}/`;
const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'squadz-ui3-'));
let falhas = 0, total = 0;
const ok = (c, nome, extra = '') => { total++; if (!c) falhas++; console.log((c ? 'OK   ' : 'FALHA'), nome, c ? '' : extra); };
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (page, fn, arg, ms = 5000) => { try { await page.waitForFunction(fn, { timeout: ms }, arg); return true; } catch { return false; } };

// mede o cartão da minha transmissão e as tiles que disputam o espaço do palco
const medir = (page) => page.evaluate(() => {
  const stage = document.getElementById('stage');
  const invite = [...stage.querySelectorAll('.tile.invite')].find((t) => t.textContent.includes('Você está transmitindo'));
  const videos = [...stage.querySelectorAll('.tile:not(.invite)')];
  const r = (el) => { const b = el.getBoundingClientRect(); return { w: b.width, h: b.height }; };
  const btn = document.getElementById('btn-see-own');
  const b = btn?.getBoundingClientRect(), s = stage.getBoundingClientRect();
  // o botão de ver a minha transmissão fica fora do palco: não pode cobrir vídeo nenhum
  const foraDoPalco = !!b && (b.bottom <= s.top || b.top >= s.bottom || b.right <= s.left || b.left >= s.right);
  return { stage: r(stage), invite: invite && r(invite), videos: videos.map(r), botao: !!b && b.height > 0, foraDoPalco };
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
    await page.setViewport({ width: 1380, height: 1000 });
    const erros = [];
    page.on('pageerror', (e) => erros.push(e.message));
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
    await page.type('#login-name', 'alice');
    await page.type('#login-email', 'alice@teste.com');
    await page.type('#login-pass', 'senha123');
    await page.click('#login-submit');
    await page.waitForSelector('#app:not(.hidden)', { timeout: 8000 });
    await until(page, () => document.querySelector('#voice-channels .channel'));

    await page.evaluate(() => document.querySelector('#voice-channels .channel').click());
    ok(await until(page, () => !document.getElementById('voice-panel').classList.contains('hidden')), 'entra na sala de voz');
    await wait(500);

    // ---- transmitindo sozinha, sem mais nada no palco: o cartão pode ser grande ----
    await page.click('#btn-share');
    ok(await until(page, () => document.querySelector('#stage .tile.invite')), 'o cartão da minha transmissão aparece');
    let m = await medir(page);
    ok(m.invite && m.invite.h > m.stage.h * 0.5, 'sem mais nada no palco, o cartão usa o espaço livre', JSON.stringify(m));
    ok(!m.botao, 'com o cartão grande, o botão da barra de cima fica escondido', JSON.stringify(m));

    // ---- com a câmera ligada: cartão pequeno e a câmera fica com o palco ----
    await page.click('#btn-camera');
    ok(await until(page, () => document.querySelector('#stage .tile:not(.invite) video')), 'a câmera aparece');
    await wait(300);
    m = await medir(page);
    ok(m.invite && m.invite.h === 0, 'com câmera ligada, nada da minha transmissão fica sobre o palco', JSON.stringify(m));
    ok(m.botao && m.foraDoPalco, 'o botão aparece na barra de cima, fora do palco', JSON.stringify(m));
    ok(m.videos.length === 1 && m.videos[0].h > m.stage.h * 0.9, 'a câmera ocupa o palco inteiro, sem célula vazia', JSON.stringify(m));
    await page.screenshot({ path: path.join(__dirname, 'transmissao-pequena.png') });

    // ---- grande só se eu pedir ----
    await page.click('#btn-see-own');
    ok(await until(page, () => document.querySelector('#stage .hide-self')), '"Ver minha transmissão" abre a prévia');
    await wait(300);
    m = await medir(page);
    ok(!m.invite && !m.botao, 'com a prévia aberta, o botão some', JSON.stringify(m));
    ok(m.videos.length === 2 && m.videos.every((v) => v.w > m.stage.w * 0.3), 'a prévia fica grande, lado a lado com a câmera', JSON.stringify(m));
    await page.screenshot({ path: path.join(__dirname, 'transmissao-grande.png') });

    // ---- e volta a ficar pequena sem parar a transmissão ----
    await page.evaluate(() => document.querySelector('#stage .hide-self').click());
    ok(await until(page, () => !document.querySelector('#stage .hide-self')), '"Parar de ver" fecha a prévia');
    await wait(300);
    m = await medir(page);
    ok(m.botao && m.invite && m.invite.h === 0, 'o botão volta para a barra de cima', JSON.stringify(m));
    await page.setViewport({ width: 700, height: 800 });
    await wait(200);
    ok(await page.evaluate(() => { const h = document.querySelector('.main-header'); return h.scrollWidth <= h.clientWidth; }), 'em janela estreita, os botões cabem na barra de cima');
    await page.setViewport({ width: 1380, height: 1000 });
    await wait(200);
    ok(await page.evaluate(() => document.getElementById('btn-share').classList.contains('on')), 'a transmissão continua no ar');

    // ---- desligando a câmera, o cartão volta a usar o espaço (nada de palco preto vazio) ----
    await page.click('#btn-camera');
    ok(await until(page, () => !document.querySelector('#stage .tile:not(.invite)')), 'a câmera desliga');
    await wait(300);
    m = await medir(page);
    ok(m.invite && m.invite.h > m.stage.h * 0.5 && !m.botao, 'sozinho de novo, o cartão volta a usar o espaço', JSON.stringify(m));

    // ---- parar de transmitir ----
    await page.click('#btn-share');
    ok(await until(page, () => !document.querySelector('#stage .tile.invite')), 'parar de transmitir tira o cartão');
    ok(!(await medir(page)).botao, 'parar de transmitir tira o botão');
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
