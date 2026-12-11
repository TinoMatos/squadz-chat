// Teste de interface (Chrome de verdade): a opção de iniciar com o Windows, com um app falso.
// Não toca no registro do Windows. Servidor e banco TEMPORÁRIOS.
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const ROOT = path.join(__dirname, '../..');
const puppeteer = require('puppeteer-core');

const PORT = 39901;
const URL = `http://127.0.0.1:${PORT}/`;
const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'squadz-ui-iniciar-'));
let falhas = 0, total = 0;
const ok = (c, nome, extra = '') => { total++; if (!c) falhas++; console.log((c ? 'OK   ' : 'FALHA'), nome, c ? '' : extra); };
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

async function abrir(browser, desktopFalso) {
  const ctx = await browser.createBrowserContext();
  const page = await ctx.newPage();
  page.on('pageerror', (e) => ok(false, 'nenhum erro de JavaScript', e.message));
  if (desktopFalso) {
    await page.evaluateOnNewDocument(desktopFalso);
  }
  await page.goto(URL, { waitUntil: 'domcontentloaded' });
  await wait(300);
  return page;
}
const visivel = (page, id) => page.evaluate((i) => { const e = document.getElementById(i); return !e.classList.contains('hidden') && !e.closest('#autostart-section.hidden'); }, id);

async function main() {
  const server = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', 'server.js'], {
    cwd: ROOT, env: { ...process.env, PORT: String(PORT), DATA_DIR: DATA, SALA_DE_ESPERA: '0' }, stdio: 'ignore',
  });
  for (let i = 0; i < 50 && !(await fetch(URL).then(() => true).catch(() => false)); i++) await wait(200);
  const browser = await puppeteer.launch({
    executablePath: process.env.CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe',
    headless: true,
    args: ['--no-sandbox'],
  });
  try {
    // ---- no navegador, e em app antigo, a opção não existe ----
    const nav = await abrir(browser);
    ok(!(await visivel(nav, 'autostart-section')), 'no navegador a opção não aparece');
    const velho = await abrir(browser, () => { window.aziladoDesktop = { canPopout: true, detectGame: async () => null }; });
    ok(!(await visivel(velho, 'autostart-section')), 'em app antigo a opção não aparece');

    // ---- instalador: chave liga e desliga ----
    const inst = await abrir(browser, () => {
      window.chamadas = [];
      window.aziladoDesktop = {
        canPopout: true, detectGame: async () => null,
        autoStart: {
          get: async () => ({ store: false, enabled: false }),
          set: async (v) => { window.chamadas.push(v); return window.falhar ? null : { store: false, enabled: v }; },
          openSettings: async () => { window.abriu = true; },
        },
      };
    });
    ok(await visivel(inst, 'autostart-switch') && !(await visivel(inst, 'autostart-store')), 'no instalador aparece a chave');
    ok(!(await inst.$eval('#opt-autostart', (e) => e.checked)), 'começa desligada');
    const clicar = () => inst.evaluate(() => document.getElementById('opt-autostart').click());
    await clicar();
    await wait(100);
    ok((await inst.evaluate(() => window.chamadas.join())) === 'true' && await inst.$eval('#opt-autostart', (e) => e.checked), 'ligar avisa o app');
    await clicar();
    await wait(100);
    ok((await inst.evaluate(() => window.chamadas.join())) === 'true,false' && !(await inst.$eval('#opt-autostart', (e) => e.checked)), 'desligar avisa o app');
    await inst.evaluate(() => { window.falhar = true; });
    await clicar();
    await wait(100);
    ok(!(await inst.$eval('#opt-autostart', (e) => e.checked)), 'se o app recusar, a chave volta como estava');

    // ---- já ligada ao abrir ----
    const ligada = await abrir(browser, () => {
      window.aziladoDesktop = { canPopout: true, detectGame: async () => null, autoStart: { get: async () => ({ store: false, enabled: true }), set: async () => null, openSettings: async () => {} } };
    });
    ok(await ligada.$eval('#opt-autostart', (e) => e.checked), 'mostra ligada quando já está ligada');

    // ---- Microsoft Store: botão para as configurações do Windows ----
    const store = await abrir(browser, () => {
      window.aziladoDesktop = {
        canPopout: true, detectGame: async () => null,
        autoStart: { get: async () => ({ store: true }), set: async () => { window.setou = true; return null; }, openSettings: async () => { window.abriu = true; } },
      };
    });
    ok(await visivel(store, 'autostart-store') && !(await visivel(store, 'autostart-switch')), 'na Store aparece o botão, não a chave');
    await store.evaluate(() => document.getElementById('autostart-open').click());
    await wait(100);
    ok(await store.evaluate(() => window.abriu === true && window.setou !== true), 'o botão abre as configurações do Windows');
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
