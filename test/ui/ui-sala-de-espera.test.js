// Teste de interface (Chrome de verdade): quem é novo só vê a tela de espera, o moderador libera e o app abre sozinho.
// Servidor e banco TEMPORÁRIOS.
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const ROOT = path.join(__dirname, '../..');
const puppeteer = require('puppeteer-core');

const PORT = 39893;
const URL = `http://127.0.0.1:${PORT}/`;
const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'squadz-ui-espera-'));
const SHOTS = process.env.SHOTS_DIR; // opcional: onde salvar capturas para olhar o resultado
let falhas = 0, total = 0;
const ok = (c, nome, extra = '') => { total++; if (!c) falhas++; console.log((c ? 'OK   ' : 'FALHA'), nome, c ? '' : extra); };
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (page, fn, arg, ms = 6000) => { try { await page.waitForFunction(fn, { timeout: ms }, arg); return true; } catch { return false; } };
const shot = async (page, nome) => { if (SHOTS) await page.screenshot({ path: path.join(SHOTS, `${nome}.png`) }); };

async function cadastrar(page, nome) {
  await page.goto(URL, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('#login:not(.hidden)');
  await page.click('#login-switch');
  await page.type('#login-name', nome);
  await page.type('#login-email', `${nome}@teste.com`);
  await page.type('#login-pass', 'senha123');
  await page.click('#login-submit');
}
async function digitarConvite(page, codigo) {
  await page.$eval('#waiting-invite', (e) => { e.value = ''; });
  await page.type('#waiting-invite', codigo);
  await page.click('#waiting-invite-submit');
}
const visivel = (page, id) => page.evaluate((i) => { const e = document.getElementById(i); return !!e && !e.classList.contains('hidden') && e.getBoundingClientRect().height > 0; }, id);

async function main() {
  const env = { ...process.env, PORT: String(PORT), DATA_DIR: DATA };
  delete env.SALA_DE_ESPERA;
  const server = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', 'server.js'], { cwd: ROOT, env, stdio: 'ignore' });
  for (let i = 0; i < 50 && !(await fetch(URL).then(() => true).catch(() => false)); i++) await wait(200);
  const browser = await puppeteer.launch({
    executablePath: process.env.CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe',
    headless: true,
    args: ['--no-sandbox'],
  });
  try {
    const erros = [];
    const nova = async () => {
      const ctx = await browser.createBrowserContext(); // cada pessoa com o próprio localStorage
      const page = await ctx.newPage();
      await page.setViewport({ width: 1280, height: 800 });
      page.on('pageerror', (e) => erros.push(e.message));
      return page;
    };

    const admin = await nova();
    await cadastrar(admin, 'alice');
    ok(await until(admin, () => !document.getElementById('app').classList.contains('hidden')), 'a primeira conta entra direto');
    ok(!(await visivel(admin, 'waiting-section')), 'sem ninguém esperando, a seção não aparece');
    await admin.waitForSelector('#text-channels .channel');
    await wait(300);

    // ---- a pessoa nova só vê a tela de espera ----
    const bob = await nova();
    await cadastrar(bob, 'bob');
    ok(await until(bob, () => !document.getElementById('waiting').classList.contains('hidden')), 'a conta nova vê a tela de espera');
    ok(!(await visivel(bob, 'app')) && !(await visivel(bob, 'login')), 'o app e o login ficam escondidos');
    const dom = await bob.evaluate(() => ({
      nome: document.getElementById('waiting-name').textContent,
      canais: document.querySelectorAll('#text-channels li, #voice-channels li, .members li').length,
      texto: document.body.innerText,
    }));
    ok(dom.nome === 'bob', 'a tela mostra o nome da pessoa', JSON.stringify(dom.nome));
    ok(dom.canais === 0 && !dom.texto.includes('alice') && !dom.texto.includes('geral'), 'nada do Squadz chega na página de quem espera', dom.texto);
    await shot(bob, 'espera-usuario');

    // ---- recarregar continua na espera ----
    await bob.reload({ waitUntil: 'domcontentloaded' });
    ok(await until(bob, () => !document.getElementById('waiting').classList.contains('hidden')), 'recarregar continua na tela de espera');

    // ---- sem código, ninguém vê; com o código, aparece na fila do servidor ----
    await wait(400);
    ok(!(await visivel(admin, 'waiting-section')), 'sem digitar o código, a pessoa não aparece para o admin');
    const codigoAzilado = await admin.evaluate(() => servers.find((s) => s.main).invite);
    ok(/^[0-9A-F]{8}$/.test(codigoAzilado || ''), 'o Azilado Chat também tem convite para o admin');
    await digitarConvite(bob, codigoAzilado);
    ok(await until(bob, () => document.getElementById('waiting-text').textContent.includes('Azilado')), 'o código do Azilado é aceito');

    // ---- o admin vê e libera ----
    ok(await until(admin, () => document.querySelector('#waiting-list .waiting-row')), 'o admin vê quem está esperando');
    const titulo = await admin.$eval('#waiting-title', (e) => e.textContent);
    ok(/sala de espera \(1\)/i.test(titulo), 'o título mostra quantos esperam', titulo);
    await shot(admin, 'espera-admin');
    await admin.click('#waiting-list .approve');
    ok(await until(bob, () => !document.getElementById('app').classList.contains('hidden') && document.querySelector('#text-channels .channel')), 'liberado, o app abre sozinho');
    ok(!(await visivel(bob, 'waiting')), 'a tela de espera some');
    ok(await until(admin, () => document.getElementById('waiting-section').classList.contains('hidden')), 'a fila do admin esvazia');
    ok(await until(admin, () => [...document.querySelectorAll('.members li')].some((l) => l.textContent.includes('bob'))), 'o liberado aparece na lista de pessoas');
    ok(!(await visivel(bob, 'waiting-section')), 'membro comum não vê a seção');

    // ---- recusar: confirma, avisa e volta ao login ----
    const carol = await nova();
    await cadastrar(carol, 'carol');
    ok(await until(carol, () => !document.getElementById('waiting').classList.contains('hidden')), 'a carol espera');
    await digitarConvite(carol, codigoAzilado);
    ok(await until(admin, () => document.querySelector('#waiting-list .reject')), 'a carol aparece para o admin');
    await admin.click('#waiting-list .reject');
    ok(await until(admin, () => [...document.querySelectorAll('button')].some((b) => b.textContent.trim() === 'Recusar' && b.getBoundingClientRect().height > 0)), 'recusar pede confirmação');
    await admin.evaluate(() => [...document.querySelectorAll('button')].find((b) => b.textContent.trim() === 'Recusar' && b.getBoundingClientRect().height > 0).click());
    ok(await until(carol, () => document.body.innerText.includes('não foi aprovada')), 'a carol recebe o aviso de recusa');
    await carol.evaluate(() => [...document.querySelectorAll('button')].find((b) => b.textContent.trim() === 'OK' && b.getBoundingClientRect().height > 0)?.click());
    ok(await until(carol, () => !document.getElementById('login').classList.contains('hidden')), 'a carol volta para o login');

    // ---- sair da espera ----
    const dave = await nova();
    await cadastrar(dave, 'dave');
    await until(dave, () => !document.getElementById('waiting').classList.contains('hidden'));
    await dave.click('#waiting-logout');
    ok(await until(dave, () => !document.getElementById('login').classList.contains('hidden') && document.getElementById('waiting').classList.contains('hidden')), '"Sair" volta para o login');
    await dave.reload({ waitUntil: 'domcontentloaded' });
    ok(await until(dave, () => !document.getElementById('login').classList.contains('hidden')), 'depois de sair, a sessão não volta');

    // ---- nome do servidor ao passar o mouse no ícone ----
    await admin.hover('#server-list .server-icon');
    await wait(100);
    const tip = await admin.evaluate(() => {
      const t = document.querySelector('.server-tip'), b = t.getBoundingClientRect(), i = document.querySelector('#server-list .server-icon').getBoundingClientRect();
      return { texto: t.textContent, visivel: !t.classList.contains('hidden') && b.height > 0, aoLado: b.left >= i.right, alinhado: Math.abs((b.top + b.bottom) / 2 - (i.top + i.bottom) / 2) <= 2 };
    });
    ok(tip.visivel && tip.texto === 'Azilado Chat', 'passar o mouse no ícone mostra o nome do servidor', JSON.stringify(tip));
    ok(tip.aoLado && tip.alinhado, 'o nome aparece ao lado do ícone', JSON.stringify(tip));
    await admin.hover('#messages');
    await wait(100);
    ok(await admin.evaluate(() => document.querySelector('.server-tip').classList.contains('hidden')), 'tirar o mouse esconde o nome');

    // ---- ícone que não é quadrado não pode invadir o botão + ----
    const icone = await admin.evaluate(async () => {
      const c = Object.assign(document.createElement('canvas'), { width: 100, height: 300 });
      c.getContext('2d').fillRect(0, 0, 100, 300);
      const img = document.querySelector('#server-list .server-icon img');
      img.src = c.toDataURL();
      await img.decode();
      const b = img.getBoundingClientRect(), mais = document.getElementById('add-server').getBoundingClientRect();
      return { altura: b.height, largura: b.width, base: b.bottom, mais: mais.top };
    });
    ok(icone.altura === 48 && icone.largura === 48, 'ícone comprido fica no tamanho certo', JSON.stringify(icone));
    ok(icone.base <= icone.mais, 'o ícone não fica embaixo do botão +', JSON.stringify(icone));

    // ---- com mais de um servidor, escolhe onde liberar e a pessoa fica só nele ----
    await admin.evaluate(() => new Promise((r) => socket.emit('create-server', { name: 'SileGamer' }, r)));
    await until(admin, () => document.querySelectorAll('#server-list .server-icon').length === 2);
    const erin = await nova();
    await cadastrar(erin, 'erin');
    await until(erin, () => !document.getElementById('waiting').classList.contains('hidden'));
    const convite = await admin.evaluate(() => servers.find((s) => s.name === 'SileGamer').invite);
    await digitarConvite(erin, convite);

    // ---- a fila do SileGamer só aparece no SileGamer; nos outros fica o número no ícone ----
    const iconeSile = (page) => page.evaluate(() => document.querySelector('#server-list .server-icon[data-tip="SileGamer"] .dm-badge')?.textContent);
    ok(await until(admin, () => document.querySelector('#server-list .server-icon[data-tip="SileGamer"] .dm-badge')?.textContent === '1'), 'o ícone do SileGamer mostra quantos esperam', String(await iconeSile(admin)));
    ok(!(await visivel(admin, 'waiting-section')), 'com o Azilado aberto, a fila do SileGamer não aparece');
    await shot(admin, 'fila-so-no-icone');
    await admin.click('#dm-home');
    await wait(150);
    ok(!(await visivel(admin, 'waiting-section')), 'nas mensagens diretas também não');
    await admin.click('#server-list .server-icon[data-tip="SileGamer"]');
    ok(await until(admin, () => [...document.querySelectorAll('#waiting-list .waiting-row')].some((r) => r.textContent.includes('erin'))), 'abrindo o SileGamer, a fila aparece');
    await shot(admin, 'fila-no-servidor');

    // ---- o contrário: com outro servidor aberto, o convite do Azilado só aparece no Azilado ----
    const filaReal = await admin.evaluate(() => { const real = waitingUsers; setWaitingUsers([...real, { id: 9999, name: 'zeca', color: '#fff', at: Date.now(), serverId: servers.find((x) => x.main).id, serverName: 'Azilado Chat' }]); return real.length; });
    const linhas = () => admin.evaluate(() => [...document.querySelectorAll('#waiting-list .waiting-row')].map((r) => r.textContent));
    ok(!(await linhas()).some((l) => l.includes('zeca')), 'com o SileGamer aberto, o convite do Azilado não aparece', JSON.stringify(await linhas()));
    ok(await admin.evaluate(() => document.querySelector('#server-list .server-icon[data-tip="Azilado Chat"] .dm-badge')?.textContent === '1'), 'o ícone do Azilado mostra o número');
    await admin.click('#server-list .server-icon[data-tip="Azilado Chat"]');
    await wait(100);
    const noAzilado = await linhas();
    ok(noAzilado.some((l) => l.includes('zeca')) && !noAzilado.some((l) => l.includes('erin')), 'no Azilado aparece só o convite do Azilado', JSON.stringify(noAzilado));
    await admin.evaluate((n) => setWaitingUsers(waitingUsers.slice(0, n)), filaReal);
    await admin.click('#server-list .server-icon[data-tip="SileGamer"]');
    await wait(100);
    await admin.evaluate(() => [...document.querySelectorAll('#waiting-list .waiting-row')].find((r) => r.textContent.includes('erin')).querySelector('.approve').click());
    ok(await until(erin, () => !document.getElementById('app').classList.contains('hidden') && document.querySelector('#text-channels .channel')), 'liberada, o app abre');
    await wait(400);
    const vista = await erin.evaluate(() => ({
      icones: document.querySelectorAll('#server-list .server-icon').length,
      titulo: document.getElementById('server-name').textContent,
      pessoas: [...document.querySelectorAll('.members li')].map((l) => l.textContent),
    }));
    ok(vista.icones === 1 && vista.titulo === 'SileGamer', 'ela vê só o SileGamer', JSON.stringify(vista));
    ok(vista.pessoas.every((p) => !p.includes('bob')), 'ela não vê quem é só do Azilado Chat', JSON.stringify(vista));
    await shot(erin, 'liberada-so-no-servidor');

    // ---- convite digitado na sala de espera: avisa o moderador, mas ainda precisa liberar ----
    const dave2 = await nova();
    await dave2.goto(URL, { waitUntil: 'domcontentloaded' });
    await dave2.waitForSelector('#login:not(.hidden)');
    await dave2.type('#login-name', 'dave');
    await dave2.type('#login-pass', 'senha123');
    await dave2.click('#login-submit');
    ok(await until(dave2, () => !document.getElementById('waiting').classList.contains('hidden')), 'dave está na sala de espera');
    await digitarConvite(dave2, 'ERRADO12');
    ok(await until(dave2, () => document.getElementById('waiting-invite-status').textContent.includes('inválido')), 'código errado avisa');
    ok(await visivel(dave2, 'waiting-invite-form'), 'com código errado, o campo continua para tentar de novo');
    await digitarConvite(dave2, convite.toLowerCase());
    ok(await until(dave2, () => /SileGamer.*Aguardando a aprovação/.test(document.getElementById('waiting-text').textContent)), 'código certo avisa que falta a aprovação do moderador');
    ok(!(await visivel(dave2, 'waiting-invite-form')), 'depois do código certo, o campo some');
    ok(!(await visivel(dave2, 'waiting-invite-status')), 'e o aviso de erro também');
    await wait(400);
    ok(await visivel(dave2, 'waiting') && !(await visivel(dave2, 'app')), 'o convite sozinho NÃO libera');
    await shot(dave2, 'espera-com-convite');
    await dave2.reload({ waitUntil: 'domcontentloaded' });
    ok(await until(dave2, () => document.getElementById('waiting-text').textContent.includes('SileGamer')), 'recarregar lembra do convite');
    ok(!(await visivel(dave2, 'waiting-invite-form')), 'e o campo continua escondido');
    ok(await until(admin, () => [...document.querySelectorAll('#waiting-list .waiting-row')].some((r) => r.textContent.includes('dave') && r.textContent.includes('SileGamer'))), 'o moderador vê de qual servidor é o convite');
    await shot(admin, 'fila-com-convite');
    await admin.evaluate(() => [...document.querySelectorAll('#waiting-list .waiting-row')].find((r) => r.textContent.includes('dave')).querySelector('.approve').click());
    ok(await until(dave2, () => !document.getElementById('app').classList.contains('hidden') && document.getElementById('server-name').textContent === 'SileGamer'), 'liberado, entra direto no servidor do convite, sem perguntar');
    ok(await dave2.evaluate(() => document.querySelectorAll('#server-list .server-icon').length === 1), 'e fica só nele');

    ok(erros.length === 0, 'nenhum erro de JavaScript nas páginas', erros.join(' | '));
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
