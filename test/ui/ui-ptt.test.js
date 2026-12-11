// Teste de interface (Chrome de verdade): apertar para falar abre o microfone NA HORA em que a tecla desce
// (antes esperava o laço de medição), segura um instante ao soltar, e conversa com o app do Windows 1.7+,
// que avisa a tecla mesmo com o jogo em primeiro plano (aqui o app é simulado).
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const ROOT = path.join(__dirname, '../..');
const puppeteer = require('puppeteer-core');

const PORT = 39904;
const URL = `http://127.0.0.1:${PORT}/`;
const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'squadz-ui-ptt-'));
let falhas = 0, total = 0;
const ok = (c, nome, extra = '') => { total++; if (!c) falhas++; console.log((c ? 'OK   ' : 'FALHA'), nome, c ? '' : extra); };
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (page, fn, arg, ms = 10000) => { try { await page.waitForFunction(fn, { timeout: ms }, arg); return true; } catch { return false; } };

async function entrar(browser, nome, desktop) {
  const ctx = await browser.createBrowserContext();
  const page = await ctx.newPage();
  page.erros = [];
  page.on('pageerror', (e) => page.erros.push(e.message));
  await page.evaluateOnNewDocument((comApp) => {
    localStorage.setItem('azilado-voz', JSON.stringify({ ptt: true, pttKey: 'KeyV', pttLabel: 'V', sounds: false }));
    if (!comApp) return;
    // app do Windows simulado: guarda o que a página pede e deixa o teste "apertar" de fora da janela
    window.pttLog = [];
    let cb = null;
    window.aziladoDesktop = { detectGame: async () => null, ptt: { watch: (c) => pttLog.push('watch ' + c), stop: () => pttLog.push('stop'), onChange: (f) => { cb = f; } } };
    window.apertarFora = (down) => cb(down);
  }, desktop);
  await page.goto(URL, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('#login:not(.hidden)');
  await page.click('#login-switch');
  await page.type('#login-name', nome);
  await page.type('#login-email', `${nome}@teste.com`);
  await page.type('#login-pass', 'senha123');
  await page.click('#login-submit');
  await page.waitForSelector('#app:not(.hidden)', { timeout: 8000 });
  await until(page, () => channels.voice.some((c) => !c.afk));
  await page.evaluate(() => joinVoice(channels.voice.find((c) => !c.afk).id));
  await until(page, () => currentVoice && gateGain);
  return page;
}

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
    // ---- navegador (sem o app do Windows) ----
    const A = await entrar(browser, 'alice', false);
    ok(!(await A.evaluate(() => isTransmitting)), 'sem apertar, o microfone fica fechado');
    // o "na hora": no mesmo instante da tecla, sem dar tempo para o laço de medição rodar
    const naHora = await A.evaluate(() => {
      document.dispatchEvent(new KeyboardEvent('keydown', { code: 'KeyV', key: 'v' }));
      return isTransmitting;
    });
    ok(naHora, 'apertou: o microfone abre no mesmo instante');
    await wait(60);
    ok((await A.evaluate(() => gateGain.gain.value)) > 0.9, 'em 60 ms o volume já está cheio', String(await A.evaluate(() => gateGain.gain.value)));
    await A.evaluate(() => document.dispatchEvent(new KeyboardEvent('keyup', { code: 'KeyV', key: 'v' })));
    await wait(60);
    ok(await A.evaluate(() => isTransmitting), 'soltou: segura aberto um instante, sem cortar o fim da palavra');
    await wait(250);
    ok(!(await A.evaluate(() => isTransmitting)), 'logo depois fecha');
    // apertar de novo durante a segurada não pode fechar no meio
    await A.evaluate(() => document.dispatchEvent(new KeyboardEvent('keydown', { code: 'KeyV', key: 'v' })));
    await A.evaluate(() => document.dispatchEvent(new KeyboardEvent('keyup', { code: 'KeyV', key: 'v' })));
    await wait(50);
    await A.evaluate(() => document.dispatchEvent(new KeyboardEvent('keydown', { code: 'KeyV', key: 'v' })));
    await wait(250);
    ok(await A.evaluate(() => isTransmitting), 'soltar e apertar rápido: continua aberto');
    await A.evaluate(() => window.dispatchEvent(new Event('blur')));
    await wait(250);
    ok(!(await A.evaluate(() => isTransmitting)), 'no navegador, sair da janela solta a tecla');
    ok(!(await A.evaluate(() => { document.dispatchEvent(new KeyboardEvent('keydown', { code: 'KeyB', key: 'b' })); return isTransmitting; })), 'outra tecla não abre');
    await A.evaluate(() => document.dispatchEvent(new KeyboardEvent('keyup', { code: 'KeyB', key: 'b' })));

    // ---- app do Windows (simulado) ----
    const B = await entrar(browser, 'bob', true);
    ok((await B.evaluate(() => pttLog)).includes('watch KeyV'), 'entrando na sala, pede ao app para vigiar a tecla', JSON.stringify(await B.evaluate(() => pttLog)));
    ok(await B.evaluate(() => { apertarFora(true); return isTransmitting; }), 'apertou com o jogo em foco: abre na hora');
    await B.evaluate(() => window.dispatchEvent(new Event('blur')));
    await wait(250);
    ok(await B.evaluate(() => isTransmitting), 'com o app, sair da janela não solta a tecla');
    await B.evaluate(() => apertarFora(false));
    await wait(250);
    ok(!(await B.evaluate(() => isTransmitting)), 'soltou com o jogo em foco: fecha');
    await B.evaluate(() => { pttLog.length = 0; settings.ptt = false; renderVoiceSettings(); });
    ok((await B.evaluate(() => pttLog)).includes('stop'), 'desligando o apertar para falar, o app para de vigiar');
    await B.evaluate(() => { pttLog.length = 0; settings.ptt = true; renderVoiceSettings(); });
    await B.evaluate(() => { pttLog.length = 0; leaveVoice(); });
    ok((await B.evaluate(() => pttLog)).includes('stop'), 'saindo da sala, o app para de vigiar');

    // ---- rodapé das configurações: versão do app ----
    const rodape = async (page, versao) => page.evaluate(async (v) => {
      if (window.aziladoDesktop) window.aziladoDesktop.version = v === undefined ? undefined : async () => v;
      await showAppVersion();
      const el = document.getElementById('app-version-line');
      return { texto: el.textContent, link: el.querySelector('a')?.getAttribute('href') || null };
    }, versao);
    const ultima = await A.evaluate(async () => (await (await fetch('/download/version')).json()).version);
    let r = await rodape(A);
    ok(/navegador/.test(r.texto) && !r.link, 'no navegador, o rodapé diz que está sempre atualizado', JSON.stringify(r));
    r = await rodape(B, undefined);
    ok(/1.7.0 ou anterior/.test(r.texto) && r.link === '/download', 'app antigo (sem versão): mostra e oferece baixar a nova', JSON.stringify(r));
    r = await rodape(B, { version: ultima, store: false });
    ok(r.texto.includes(ultima) && !/disponível/.test(r.texto), 'app em dia: só mostra a versão', JSON.stringify(r));
    r = await rodape(B, { version: '1.0.0', store: true });
    ok(/Microsoft Store/.test(r.texto) && !r.link, 'app da Store desatualizado: manda atualizar pela Store', JSON.stringify(r));
    r = await rodape(B, { version: '1.0.0', store: false });
    ok(r.texto.includes('1.0.0') && r.link === '/download', 'app do instalador desatualizado: link para baixar', JSON.stringify(r));

    for (const [n, p] of [['alice', A], ['bob', B]]) ok(p.erros.length === 0, `nenhum erro de JavaScript (${n})`, p.erros.join(' | '));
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
