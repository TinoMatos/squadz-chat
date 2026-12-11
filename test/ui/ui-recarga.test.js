// Teste de interface (Chrome de verdade): depois de um deploy o app recarrega sozinho, volta para a sala de voz e
// não apaga o que a pessoa está digitando. O deploy é um reinício de verdade do servidor, com outra versão.
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const ROOT = path.join(__dirname, '../..');
const puppeteer = require('puppeteer-core');

const PORT = 39900;
const URL = `http://127.0.0.1:${PORT}/`;
const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'squadz-ui-recarga-'));
let falhas = 0, total = 0;
const ok = (c, nome, extra = '') => { total++; if (!c) falhas++; console.log((c ? 'OK   ' : 'FALHA'), nome, c ? '' : extra); };
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (page, fn, arg, ms = 20000) => { try { await page.waitForFunction(fn, { timeout: ms }, arg); return true; } catch { return false; } };

let server;
async function subir(versao) {
  server = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', 'server.js'], {
    cwd: ROOT, env: { ...process.env, PORT: String(PORT), DATA_DIR: DATA, SALA_DE_ESPERA: '0', APP_VERSION: versao }, stdio: 'ignore',
  });
  for (let i = 0; i < 50 && !(await fetch(URL).then(() => true).catch(() => false)); i++) await wait(200);
}
async function deploy(versao) {
  server.kill();
  for (let i = 0; i < 25 && (await fetch(URL).then(() => true).catch(() => false)); i++) await wait(200);
  await wait(300);
  await subir(versao);
}
const marcar = (page) => page.evaluate(() => { window.marca = true; });
const marcado = (page) => page.evaluate(() => window.marca === true);
const conectado = (page) => until(page, () => socket.connected && !document.getElementById('app').classList.contains('hidden'));

async function main() {
  await subir('versao-1');
  const browser = await puppeteer.launch({
    executablePath: process.env.CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe',
    headless: true,
    args: ['--no-sandbox', '--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream'],
  });
  try {
    const page = await browser.newPage();
    await page.setViewport({ width: 1280, height: 800 });
    const erros = [];
    page.on('pageerror', (e) => erros.push(e.message));
    await page.goto(URL, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#login:not(.hidden)');
    await page.click('#login-switch');
    await page.type('#login-name', 'alice');
    await page.type('#login-email', 'alice@teste.com');
    await page.type('#login-pass', 'senha123');
    await page.click('#login-submit');
    await page.waitForSelector('#app:not(.hidden)', { timeout: 8000 });
    await until(page, () => document.querySelector('#voice-channels .channel'));
    await wait(300);

    // ---- reiniciar com a mesma versão não recarrega ----
    await marcar(page);
    await deploy('versao-1');
    ok(await conectado(page), 'reconecta depois de reiniciar');
    await wait(1500);
    ok(await marcado(page), 'mesma versão: não recarrega');

    // ---- versão nova: recarrega sozinho e continua logado ----
    await deploy('versao-2');
    ok(await until(page, () => window.marca !== true), 'versão nova: recarrega sozinho');
    ok(await conectado(page), 'depois de recarregar, continua logado');
    await wait(1500);
    await marcar(page);
    await wait(1500);
    ok(await marcado(page), 'não entra em loop de recarga');

    // ---- estava em sala de voz: volta para a mesma sala ----
    await page.evaluate(() => document.querySelectorAll('#voice-channels .channel')[1].click());
    ok(await until(page, () => currentVoice === channels.voice[1].id), 'entra na sala de voz');
    const sala = await page.evaluate(() => currentVoice);
    await deploy('versao-3');
    ok(await until(page, () => window.marca !== true), 'em sala de voz: recarrega também');
    ok(await until(page, (s) => currentVoice === s, sala), 'volta sozinho para a mesma sala', String(await page.evaluate(() => currentVoice)));
    ok(await until(page, () => !document.getElementById('voice-panel').classList.contains('hidden')), 'o painel de voz aparece');
    await page.evaluate(() => document.getElementById('btn-disconnect')?.click());
    await page.evaluate(() => { if (currentVoice) leaveVoice(); });
    await wait(300);

    // ---- digitando: espera, não apaga o texto ----
    await marcar(page);
    await page.type('#msg-input', 'texto importante');
    await deploy('versao-4');
    ok(await conectado(page), 'reconecta com o texto digitado');
    await wait(7000);
    ok(await marcado(page), 'digitando: não recarrega');
    ok((await page.$eval('#msg-input', (e) => e.value)) === 'texto importante', 'o texto continua lá');
    await page.$eval('#msg-input', (e) => { e.value = ''; });
    ok(await until(page, () => window.marca !== true), 'apagando o texto, recarrega');
    ok(await conectado(page), 'e continua logado');
    await wait(500);

    // ---- com uma janela aberta: espera fechar ----
    await marcar(page);
    await page.evaluate(() => document.getElementById('modlog').classList.remove('hidden'));
    await deploy('versao-5');
    ok(await conectado(page), 'reconecta com a janela aberta');
    await wait(7000);
    ok(await marcado(page), 'com janela aberta: não recarrega');
    await page.evaluate(() => document.getElementById('modlog').classList.add('hidden'));
    ok(await until(page, () => window.marca !== true), 'fechando a janela, recarrega');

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
