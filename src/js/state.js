// Estado único do app + máquina de estados (spec, seção 7).
const listeners = new Set();

export const state = {
  status: 'configurando',
  layout: 'bubble',
  bubbleCorner: 'br',
  bubbleSize: 'md',
  camShape: 'circle',
  camBorder: 'thin',
  splitRatio: 0.7,
  camZoom: false,
  zoomAmount: 0.15,
  zoomSpeed: 'normal',
  bgMode: 'color',
  bgColor: '#6d5dfc',
  bgFileName: '',
  tabAudio: false,
  micOn: true,
  camId: '',
  micId: '',
  cams: [],
  mics: [],
  hasScreen: false,
  hasCam: false,
  blobUrl: null,
  fileName: '',
  vertical: true,
  pipOpen: false,
  autoCam: false, // true = gravando nesta aba com "Trocar sozinho": vídeo só com a câmera
  autoSwap: false, // "Trocar sozinho": inverte a ordem de tela e câmera; alterna a cada volta para só a câmera
  autoSwitch: true, // câmera nesta aba, tela fora dela
  blobUrlV: null,
  fileNameV: '',
  hlPre: 3, // segundos antes de cada pico
  hlPost: 4, // segundos depois
  hlSens: 'medium',
  hlFormat: 'desktop', // desktop | mobile // sensibilidade: low | medium | high
  hlStatus: 'idle', // idle | working | ready | none
  hlProgress: 0,
  tr: { status: 'idle', phase: '', progress: 0, source: '', words: [], duration: 0 }, // transcrição (idle | working | done)
  clean: null, // { url, name } do vídeo sem vícios
  cleanStatus: 'idle', // idle | working
  cleanProgress: 0,
  cleanPhase: '', // load (baixando o ffmpeg) | cut
  fillers: 'né, tipo, tipo assim, hum, hm, hmm, hã, ãh, ahn, ah, eh, uh, uhm, aham, então né', // lista de vícios (editável)
  launched: false, // já escolheu Gravar ou Estúdio na tela de abertura
  studioStep: 1, // etapa do Estúdio: 1 Mídia, 2 Vícios, 3 Juntar e formatos, 4 Publicar
  aiKey: '',
  aiModel: '', // '' = automático (gemini-flash-latest)
  aiModels: [], // modelos que a chave pode usar
  aiModelsStatus: 'idle', // idle | loading | ok | error // chave da API do Gemini (só neste navegador)
  ai: { status: 'idle', title: '', description: '' }, // idle | working | done
  imports: [], // vídeos importados no Estúdio: { key, label, url, name }
  mergeOrder: [], // chaves das saídas marcadas para juntar, na ordem do clique
  merged: null, // { url, name } do vídeo juntado
  mergeStatus: 'idle', // idle | working
  mergeProgress: 0,
  hl: { desktop: null, mobile: null }, // { url, name } de cada highlight gerado
  preview: 'main', // main | vertical | hl-desktop | hl-mobile
};

const transitions = {
  configurando: ['contagem', 'finalizado'], // finalizado direto = abrir o Estúdio sem gravar
  contagem: ['gravando', 'configurando'],
  gravando: ['pausado', 'finalizado'],
  pausado: ['gravando', 'finalizado'],
  finalizado: ['configurando'],
};

export function setStatus(next) {
  if (!transitions[state.status].includes(next)) return false;
  state.status = next;
  emit();
  return true;
}

export function update(patch) {
  Object.assign(state, patch);
  emit();
}

export function subscribe(fn) {
  listeners.add(fn);
  fn(state);
  return () => listeners.delete(fn);
}

function emit() {
  for (const fn of listeners) fn(state);
}
