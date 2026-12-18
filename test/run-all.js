// Executor dos testes do Squadz: roda cada arquivo, um por vez (cada um sobe o próprio servidor com banco
// temporário — nada toca a produção) e resume o resultado.
//
//   npm test            testes do servidor (sem navegador). Os "extras" levam alguns minutos: têm esperas reais
//                       por causa dos limites de velocidade e do backup.
//   npm run test:ui     testes de interface em Chrome de verdade. Precisa de:  npm i --no-save puppeteer-core
//                       e do Chrome instalado (ou CHROME_PATH apontando pro executável).
const { spawnSync } = require('child_process');
const path = require('path');

const GRUPOS = {
  servidor: ['null-payload.test.js', 'fuzz.test.js', 'server-social.test.js', 'server-extras.test.js', 'musica.test.js', 'sala-de-espera.test.js', 'sala-por-servidor.test.js', 'sala-convite.test.js', 'pedido-azilado.test.js', 'seguranca.test.js', 'sessao-hash.test.js', 'voz-duplicada.test.js', 'separados.test.js'],
  ui: ['ui/ui-basico.test.js', 'ui/ui-novidades.test.js', 'ui/xss.test.js', 'ui/ui-transmissao.test.js', 'ui/ui-assistir.test.js', 'ui/ui-musica.test.js', 'ui/ui-monitor-em-pe.test.js', 'ui/ui-sala-de-espera.test.js', 'ui/ui-foto-video.test.js', 'ui/ui-recarga.test.js', 'ui/ui-iniciar-windows.test.js', 'ui/ui-voz-longa.test.js', 'ui/ui-duas-telas.test.js', 'ui/ui-ptt.test.js'],
};
const grupo = process.argv[2] || 'servidor';
if (!GRUPOS[grupo]) {
  console.error('grupo desconhecido: ' + grupo + ' (use: ' + Object.keys(GRUPOS).join(' | ') + ')');
  process.exit(2);
}

let falhou = 0;
for (const arquivo of GRUPOS[grupo]) {
  console.log(`\n=== ${arquivo}`);
  const inicio = Date.now();
  const r = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', path.join(__dirname, arquivo)], { stdio: 'inherit' });
  const ok = r.status === 0;
  if (!ok) falhou++;
  console.log(`--- ${ok ? 'PASSOU' : 'FALHOU'} (${Math.round((Date.now() - inicio) / 1000)} s)`);
}
console.log(falhou ? `\n${falhou} arquivo(s) falharam` : '\nTudo passou');
process.exit(falhou ? 1 : 0);
