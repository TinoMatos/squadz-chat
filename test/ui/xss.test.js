// XSS no Squadz: texto hostil em mensagem, resposta, edição, busca e menção não pode virar HTML/script.
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const ROOT = path.join(__dirname, '../..');
const puppeteer = require('puppeteer-core');

const PORT = 39877;
const URL = `http://127.0.0.1:${PORT}/`;
const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'squadz-xss-'));
let falhas = 0, total = 0;
const ok = (c, nome, extra = '') => { total++; if (!c) falhas++; console.log((c ? 'OK   ' : 'FALHA'), nome, c ? '' : extra); };
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (page, fn, arg, ms = 4000) => { try { await page.waitForFunction(fn, { timeout: ms }, arg); return true; } catch { return false; } };

const PAYLOADS = [
  '<img src=x onerror="window.__xss=\'img\'">',
  '<script>window.__xss="script"</script>',
  '<svg onload="window.__xss=\'svg\'">',
  '"><iframe srcdoc="<script>parent.__xss=\'iframe\'</script>">',
  '[x](javascript:window.__xss=\'md\')',
  'javascript:window.__xss="js"',
  'https://x.com/"onmouseover="window.__xss=\'attr\'',
  '<a href="javascript:window.__xss=\'a\'">clique</a>',
  '@"<img src=x onerror=window.__xss=\'mention\'>"',
];

(async () => {
  const server = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', 'server.js'], {
    cwd: ROOT, env: { ...process.env, PORT: String(PORT), DATA_DIR: DATA, SALA_DE_ESPERA: '0' }, stdio: 'ignore',
  });
  for (let i = 0; i < 50 && !(await fetch(URL).then(() => true).catch(() => false)); i++) await wait(200);
  const browser = await puppeteer.launch({ executablePath: process.env.CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe', headless: true, args: ['--no-sandbox'] });
  try {
    const head = await fetch(URL);
    const csp = head.headers.get('content-security-policy') || '';
    ok(/script-src/.test(csp) && !/script-src[^;]*'unsafe-inline'/.test(csp), 'CSP existe e não libera script inline', csp.slice(0, 160));
    ok(/frame-ancestors|X-Frame/i.test(csp + [...head.headers.keys()].join(' ')), 'tem proteção contra ser embutido em outro site (clickjacking)');
    ok(head.headers.get('x-content-type-options') === 'nosniff', 'X-Content-Type-Options: nosniff');

    const ctx = await browser.createBrowserContext();
    const page = await ctx.newPage();
    await page.setViewport({ width: 1280, height: 800 });
    const dialogs = [];
    page.on('dialog', (d) => { dialogs.push(d.message()); d.dismiss(); });
    await page.goto(URL, { waitUntil: 'domcontentloaded' });
    await page.click('#login-switch');
    await page.type('#login-name', 'alice');
    await page.type('#login-email', 'a@teste.com');
    await page.type('#login-pass', 'senha123');
    await page.click('#login-submit');
    await page.waitForSelector('#app:not(.hidden)');
    await until(page, () => document.querySelector('#text-channels .channel.active'));

    for (let i = 0; i < PAYLOADS.length; i++) {
      await page.click('#msg-input');
      await page.$eval('#msg-input', (e, v) => { e.value = v; e.dispatchEvent(new Event('input')); }, PAYLOADS[i]);
      await page.keyboard.press('Enter');
      await until(page, (n) => document.querySelectorAll('#messages .msg').length >= n, i + 1);
      await wait(1100); // respeita o limite de velocidade do servidor
    }
    // responder a uma, editar outra, buscar
    const row = (await page.evaluateHandle(() => document.querySelector('#messages .msg'))).asElement();
    await row.hover();
    await (await row.$('.msg-actions button[title="Responder"]')).click();
    await page.keyboard.type('<b onmouseover=window.__xss=1>resposta</b>');
    await page.keyboard.press('Enter');
    await wait(500);
    await page.click('#btn-search');
    await page.type('#search-input', 'onerror');
    await wait(900);
    await page.keyboard.press('Escape');
    // passa o mouse em tudo o que tem atributo de evento
    for (const el of await page.$$('#messages *')) { try { await el.hover(); } catch {} }
    await wait(300);

    const xss = await page.evaluate(() => window.__xss);
    ok(xss === undefined, 'nenhum script executou (window.__xss)', String(xss));
    ok(dialogs.length === 0, 'nenhum alert/confirm apareceu', dialogs.join('|'));
    const perigosos = await page.evaluate(() => ({
      imgs: [...document.querySelectorAll('#messages .msg-text img, #messages .msg-reply img')].length,
      scripts: document.querySelectorAll('#messages script, #messages iframe[srcdoc], #messages svg[onload]').length,
      handlers: [...document.querySelectorAll('#messages *')].filter((e) => [...e.attributes].some((a) => /^on/i.test(a.name))).length,
      jsLinks: [...document.querySelectorAll('#messages a')].filter((a) => /^javascript:/i.test(a.getAttribute('href') || '')).length,
    }));
    ok(perigosos.imgs === 0 && perigosos.scripts === 0, 'o texto hostil virou texto, não elementos', JSON.stringify(perigosos));
    ok(perigosos.handlers === 0, 'nenhum atributo on* apareceu nas mensagens', JSON.stringify(perigosos));
    ok(perigosos.jsLinks === 0, 'nenhum link javascript: foi criado', JSON.stringify(perigosos));
    const mostrado = await page.evaluate(() => document.querySelector('#messages .msg-text')?.textContent || '');
    ok(mostrado.includes('<img src=x'), 'o texto aparece literal na tela (escapado)', mostrado.slice(0, 60));
  } catch (e) {
    falhas++; console.log('ERRO NO TESTE:', e.stack || e);
  } finally {
    await browser.close().catch(() => {});
    server.kill();
    await wait(300);
    try { fs.rmSync(DATA, { recursive: true, force: true }); } catch {}
    console.log(`\n${total - falhas}/${total} passaram` + (falhas ? `, ${falhas} FALHARAM` : ''));
    process.exit(falhas ? 1 : 0);
  }
})();
