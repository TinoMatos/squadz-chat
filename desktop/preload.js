// Recursos que só existem no app do Windows; o site usa se window.aziladoDesktop existir
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('aziladoDesktop', {
  detectGame: () => ipcRenderer.invoke('game:detect'),
  prepareShare: (id, opts) => ipcRenderer.invoke('game:prepare-share', id, opts),
  // a partir da versão 1.6 o botão do jogo pode transmitir o monitor dele, com o som só do jogo
  gameScreen: true,
  // a partir da versão 1.2 o app abre janelas separadas para as transmissões
  canPopout: true,
  // a partir da versão 1.5, ao transmitir uma janela, o som vem só daquele programa (veja main.js)
  appAudio: {
    active: () => ipcRenderer.invoke('app-audio:active'),
    stop: () => ipcRenderer.invoke('app-audio:stop'),
    onData: (cb) => {
      const listener = (_e, data) => cb(data);
      ipcRenderer.on('app-audio:data', listener);
      return () => ipcRenderer.removeListener('app-audio:data', listener);
    },
  },
  // a partir da versão 1.7.1 o app informa a versão dele (rodapé das configurações); store: instalado pela Microsoft Store
  version: () => ipcRenderer.invoke('app:version'),
  // a partir da versão 1.7 o apertar para falar funciona com o jogo em primeiro plano (veja ptt-hook.cs)
  ptt: {
    watch: (code) => ipcRenderer.send('ptt:watch', String(code || '')),
    stop: () => ipcRenderer.send('ptt:stop'),
    onChange: (cb) => {
      const listener = (_e, down) => cb(!!down);
      ipcRenderer.on('ptt:change', listener);
      return () => ipcRenderer.removeListener('ptt:change', listener);
    },
  },
  // a partir da versão 1.4 o app pode iniciar junto com o Windows
  autoStart: {
    get: () => ipcRenderer.invoke('autostart:get'),
    set: (enabled) => ipcRenderer.invoke('autostart:set', enabled),
    openSettings: () => ipcRenderer.invoke('autostart:open-settings'),
  },
});
