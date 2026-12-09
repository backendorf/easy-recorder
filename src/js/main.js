// Liga estado, mídia, compositor e gravador à interface.
import { state, update, setStatus, subscribe } from './state.js';
import * as media from './media.js';
import { LAYOUTS, computeVerticalLayout } from './layouts.js';
import { Compositor } from './compositor.js';
import { Background } from './background.js';
import { Recorder, fileName, formatTime, supportsMp4 } from './recorder.js';
import * as ui from './ui.js';
import { openPip, updatePip, closePip, pipWindow } from './pip.js';
import { findHighlights, renderHighlights, ticker, mergeVideos } from './highlights.js';
import { transcribe, isSuggested, keepClips, norm, parseFillers, DEFAULT_FILLERS } from './transcribe.js';
import { suggestTitle, listModels } from './gemini.js';
import { cutExact } from './cutter.js';
import { showWave, destroyWave } from './wave.js';
import { loadSettings, saveSettings, saveBackgroundFile, loadBackgroundFile } from './settings.js';

const { $ } = ui;
const canvas = $('preview');
const vScreen = $('v-screen');
const vCam = $('v-cam');
const background = new Background();

const streams = { screen: null, cam: null, mic: null };
let meter = null;
let recorder = null;
let recorderV = null; // versão vertical para celular
let levelSamples = []; // nível do microfone ao longo da gravação (highlights)
let stopSampler = null;
let lastBlob = null;
let lastBlobV = null; // versão celular, se gravada
let compositorV = null;
let audioMix = null;
let timerId = null;
let cancelCountdown = null;
let downloaded = false;

const sceneFor = () => ({
  // "Trocar sozinho": nesta aba grava só a câmera; fora dela, o layout escolhido.
  layout: state.autoCam ? 'cam' : state.layout,
  swap: state.autoSwitch && state.autoSwap, // alterna a ordem de tela e câmera a cada volta
  corner: state.bubbleCorner,
  size: state.bubbleSize,
  shape: state.camShape,
  border: state.camBorder,
  splitRatio: state.splitRatio,
  camZoom: state.camZoom,
  zoomAmount: state.zoomAmount,
  zoomSpeed: state.zoomSpeed,
  screenVideo: vScreen,
  camVideo: vCam,
  background,
});
const compositor = new Compositor(canvas, sceneFor);

// Canvas 9:16 (1080×1920) desenhado em paralelo só durante a gravação.
const canvasV = Object.assign(document.createElement('canvas'), { width: 1080, height: 1920 });

// ---------- Resolução (RNF04: sempre a máxima) ----------
const MAX_W = 3840;
const MAX_H = 2160;

function fitCanvasToSource() {
  if (recorder) return; // não muda de tamanho no meio da gravação
  const v = LAYOUTS[state.layout].screen ? vScreen : vCam;
  let w = v.videoWidth || 1920;
  let h = v.videoHeight || 1080;
  const scale = Math.min(1, MAX_W / w, MAX_H / h);
  w = Math.round((w * scale) / 2) * 2;
  h = Math.round((h * scale) / 2) * 2;
  if (canvas.width !== w || canvas.height !== h) {
    canvas.width = w;
    canvas.height = h;
  }
  // O quadro do preview segue a proporção do vídeo, sem faixas nas laterais.
  canvas.parentElement.style.aspectRatio = `${w} / ${h}`;
}
for (const v of [vScreen, vCam]) {
  v.addEventListener('loadedmetadata', fitCanvasToSource);
  v.addEventListener('resize', fitCanvasToSource);
}

// ---------- Fontes ----------
function attach(video, stream) {
  video.srcObject = stream;
  if (stream) video.play().catch(() => {});
}

async function shareScreen() {
  let s;
  try {
    s = await media.getScreen({ audio: state.tabAudio });
  } catch (e) {
    if (e.kind !== 'cancelled') ui.toast('Não foi possível compartilhar a tela.');
    return false;
  }
  media.stopStream(streams.screen);
  streams.screen = s;
  attach(vScreen, s);
  s.getVideoTracks()[0].addEventListener('ended', () => onScreenEnded(s));
  update({ hasScreen: true });
  fitCanvasToSource();
  if (recorder) {
    audioMix?.add(s); // áudio da aba, se houver, entra na mesma trilha
    if (screenReturnLayout) selectLayout(screenReturnLayout); // volta ao layout de antes
    screenReturnLayout = null;
  }
  return true;
}

// Parar o compartilhamento pelo app (track.stop() não dispara 'ended').
function stopSharing() {
  const s = streams.screen;
  media.stopStream(s);
  onScreenEnded(s);
}

let screenReturnLayout = null;

function onScreenEnded(s) {
  if (!s || streams.screen !== s) return;
  if (state.status === 'contagem') cancelCountdown?.();
  streams.screen = null;
  attach(vScreen, null);
  update({ hasScreen: false });
  // Gravando: a gravação continua e o layout desliza para "Só câmera".
  if (recorder && LAYOUTS[state.layout].screen) {
    screenReturnLayout = state.layout;
    selectLayout('cam');
  }
}

async function enableCamera() {
  let s;
  try {
    s = await media.getCamera(state.camId);
  } catch (e) {
    const why = {
      denied: 'A câmera foi bloqueada. Libere no ícone ao lado do endereço e recarregue.',
      notfound: 'Nenhuma câmera encontrada.',
    }[e.kind] || 'Não conseguimos acessar a câmera. Feche outros apps que estejam usando ela.';
    ui.toast(why, {
      action: { label: 'Usar só tela', onClick: () => selectLayout('screen') },
    });
    return false;
  }
  media.stopStream(streams.cam);
  streams.cam = s;
  attach(vCam, s);
  update({ hasCam: true });
  refreshDevices();
  return true;
}

function disableCamera() {
  media.stopStream(streams.cam);
  streams.cam = null;
  attach(vCam, null);
  update({ hasCam: false });
}

async function enableMic({ quiet = false } = {}) {
  let s;
  try {
    s = await media.getMic(state.micId);
  } catch {
    if (!quiet) ui.toast('Microfone indisponível. A gravação seguirá sem ele.');
    update({ micOn: false });
    return false;
  }
  disableMic();
  streams.mic = s;
  meter = media.createLevelMeter(s);
  refreshDevices();
  return true;
}

// Pede câmera e microfone juntos (um único aviso de permissão).
async function acquireCamAndMic() {
  const cam = LAYOUTS[state.layout].cam && !streams.cam;
  const mic = state.micOn && !streams.mic;
  if (!cam && !mic) return;
  let s;
  try {
    s = await media.getCamAndMic({ camId: state.camId, micId: state.micId, cam, mic });
  } catch {
    // Se o pedido conjunto falhar, tenta cada um para mostrar o motivo certo.
    if (cam) await enableCamera();
    if (mic) await enableMic();
    return;
  }
  if (cam) {
    streams.cam = new MediaStream(s.getVideoTracks());
    attach(vCam, streams.cam);
    update({ hasCam: true });
  }
  if (mic) {
    streams.mic = new MediaStream(s.getAudioTracks());
    meter = media.createLevelMeter(streams.mic);
  }
  refreshDevices();
  fitCanvasToSource();
}

function disableMic() {
  meter?.close();
  meter = null;
  media.stopStream(streams.mic);
  streams.mic = null;
}

// Solta câmera e microfone (a luz da câmera apaga). A tela compartilhada fica ativa para a
// próxima gravação: só é solta quando você para pelo botão do dock ou pela barra do navegador.
function releaseCamAndMic() {
  disableCamera();
  disableMic();
}

async function refreshDevices() {
  const { cams, mics } = await media.listDevices();
  const camId = streams.cam?.getVideoTracks()[0]?.getSettings().deviceId || state.camId;
  const micId = streams.mic?.getAudioTracks()[0]?.getSettings().deviceId || state.micId;
  update({ cams, mics, camId, micId });
}

// Medidor de nível (RF04c)
(function meterLoop() {
  const level = meter && state.micOn && state.status !== 'pausado' ? meter.read() : 0;
  ui.setMeter(level);
  requestAnimationFrame(meterLoop);
})();

// ---------- Layout ----------
function selectLayout(id) {
  const live = state.status === 'gravando' || state.status === 'pausado';
  if (state.status !== 'configurando' && !live) return;
  if (live && LAYOUTS[id].screen && !streams.screen) return; // não dá para abrir o seletor de tela gravando
  update({ layout: id });
  const L = LAYOUTS[id];
  // A câmera continua ligada ao trocar de layout, para não pedir permissão de novo.
  if (L.cam && !streams.cam) enableCamera();
  fitCanvasToSource();
}

// ---------- Modo automático (RF21) ----------
// Gravando com o modo ligado: nesta aba → só câmera; fora dela (outra aba, janela ou app) → o layout
// que você escolheu nos botões. O layout escolhido não muda; só o que entra no vídeo.
let autoTimer = null;
function applyAutoSwitch() {
  clearTimeout(autoTimer);
  // Pequena espera para ignorar trocas rápidas de foco (ex.: clicar na barra do navegador).
  autoTimer = setTimeout(() => {
    const live = ['contagem', 'gravando', 'pausado'].includes(state.status);
    if (!live || !state.autoSwitch) {
      if (state.autoCam || state.autoSwap) update({ autoCam: false, autoSwap: false });
      return;
    }
    // Clicar na minibar flutuante não conta como sair da aba.
    const pipFocused = !!pipWindow()?.document.hasFocus();
    const away = document.hidden || (!pageFocused && !pipFocused);
    const autoCam = !away;
    if (autoCam && !streams.cam) enableCamera();
    // Cada vez que entra em "só câmera", a próxima saída para os dois containers vem com a ordem
    // invertida em relação à anterior. A troca acontece enquanto só a câmera aparece, então não se vê.
    if (state.autoCam !== autoCam) update(autoCam ? { autoCam, autoSwap: !state.autoSwap } : { autoCam });
  }, 250);
}
// Foco da página: só conta como "saiu" depois de um blur de verdade. Ao fechar o seletor de tela
// o Chrome às vezes não devolve o foco, e aí document.hasFocus() dizia "fora" mesmo nesta aba.
let pageFocused = true;
document.addEventListener('visibilitychange', () => { if (!document.hidden) pageFocused = true; applyAutoSwitch(); });
window.addEventListener('blur', () => { pageFocused = false; applyAutoSwitch(); });
window.addEventListener('focus', () => { pageFocused = true; applyAutoSwitch(); });
document.addEventListener('pointerdown', () => { if (!pageFocused) { pageFocused = true; applyAutoSwitch(); } });

// ---------- Minibar flutuante (RF22) ----------
function openMiniBar() {
  return openPip({ onPause: pause, onResume: resume, onStop: stopRecording, onChange: (open) => update({ pipOpen: open }) });
}

// ---------- Gravação ----------
async function onRecord() {
  // A minibar flutuante e o seletor de tela precisam do clique; se a tela já está
  // compartilhada, abre a minibar já; senão tenta logo depois de escolher a tela.
  const needsShare = LAYOUTS[state.layout].screen && !streams.screen;
  if (!needsShare) await openMiniBar();
  const L = LAYOUTS[state.layout];
  // Tela primeiro: getDisplayMedia precisa do clique "fresco".
  if (L.screen && !streams.screen && !(await shareScreen())) return closePip();
  if (needsShare) await openMiniBar(); // pode não abrir se demorou no seletor: aí tem o botão no dock
  if (L.cam && !streams.cam && !(await enableCamera())) return closePip();
  if (state.micOn && !streams.mic) await enableMic();
  fitCanvasToSource();

  // "Trocar sozinho": já na contagem fica só a câmera, para o vídeo começar sem a tela.
  pageFocused = true; // você acabou de clicar em Gravar aqui
  update({ autoSwap: false }); // a primeira saída sempre na ordem normal
  if (state.autoSwitch && !document.hidden) update({ autoCam: true });
  setStatus('contagem');
  if (!(await countdown())) return closePip();
  startRecording();
  applyAutoSwitch(); // começa em "Só câmera" se você estiver nesta aba
}

function countdown() {
  return new Promise((resolve) => {
    let n = 3;
    ui.showCountdown(n);
    const id = setInterval(() => {
      n -= 1;
      if (n > 0) return ui.showCountdown(n);
      clearInterval(id);
      ui.showCountdown(null);
      cancelCountdown = null;
      resolve(true);
    }, 1000);
    cancelCountdown = () => {
      clearInterval(id);
      ui.showCountdown(null);
      cancelCountdown = null;
      setStatus('configurando');
      update({ autoCam: false });
      resolve(false);
    };
  });
}

function startRecording() {
  const L = LAYOUTS[state.layout];
  const out = canvas.captureStream(30);
  // A câmera continua ligada durante a gravação para poder voltar a um layout com câmera.
  audioMix = media.mixAudio([streams.mic, streams.screen]);
  out.addTrack(audioMix.track);

  recorder = new Recorder(out, { width: canvas.width, height: canvas.height });

  if (state.vertical) {
    compositorV = new Compositor(canvasV, sceneFor, { layoutFn: computeVerticalLayout });
    compositorV.start();
    const outV = canvasV.captureStream(30);
    outV.addTrack(audioMix.track.clone());
    recorderV = new Recorder(outV, { width: canvasV.width, height: canvasV.height });
    recorderV.start();
  }
  recorder.start();
  levelSamples = [];
  stopSampler = ticker(10, () => {
    if (!recorder || state.status !== 'gravando') return;
    levelSamples.push({ t: recorder.elapsed, v: meter && state.micOn ? meter.read() : 0 });
  });
  downloaded = false;
  setStatus('gravando');
  ui.setTimer('00:00');
  timerId = setInterval(() => {
    const t = formatTime(recorder.elapsed);
    ui.setTimer(t);
    updatePip({ status: state.status, time: t });
  }, 250);
}

function pause() {
  recorder?.pause();
  recorderV?.pause();
  setStatus('pausado');
}

function resume() {
  recorder?.resume();
  recorderV?.resume();
  setStatus('gravando');
}

async function stopRecording() {
  if (!recorder) return;
  const r = recorder;
  clearInterval(timerId);
  const rv = recorderV;
  recorderV = null;
  stopSampler?.();
  stopSampler = null;
  const [blob, blobV] = await Promise.all([r.stop(), rv ? rv.stop() : null]);
  recorder = null;
  compositorV?.stop();
  compositorV = null;
  ui.setTimer(formatTime(r.elapsed));
  r.stream.getTracks().forEach((t) => t.stop());
  rv?.stream.getTracks().forEach((t) => t.stop());
  audioMix?.close();
  audioMix = null;
  screenReturnLayout = null;
  update({ autoCam: false });
  closePip();
  releaseCamAndMic(); // RNF05: luz da câmera apaga; a tela continua compartilhada
  const name = fileName(r.extension);
  lastBlob = blob;
  lastBlobV = blobV;
  update({
    blobUrl: URL.createObjectURL(blob),
    fileName: name,
    blobUrlV: blobV ? URL.createObjectURL(blobV) : null,
    fileNameV: blobV ? name.replace('.mp4', '-celular.mp4') : '',
  });
  setStatus('finalizado');
}

function newRecording() {
  if (!downloaded && !confirm('O vídeo ainda não foi baixado. Descartar mesmo assim?')) return;
  if (state.blobUrl) URL.revokeObjectURL(state.blobUrl);
  if (state.blobUrlV) URL.revokeObjectURL(state.blobUrlV);
  revokeHighlights();
  revokeMerged();
  revokeImports();
  if (state.clean) URL.revokeObjectURL(state.clean.url);
  trBlob = null;
  trPeaks = null;
  destroyWave();
  lastBlob = null;
  lastBlobV = null;
  update({ blobUrl: null, fileName: '', blobUrlV: null, fileNameV: '', hlStatus: 'idle', hlProgress: 0, preview: 'main', mergeOrder: [], merged: null, mergeStatus: 'idle', imports: [], clean: null, cleanStatus: 'idle', tr: { status: 'idle', phase: '', progress: 0, source: '', words: [], duration: 0 }, studioStep: 1, ai: { status: 'idle', title: '', description: '' } });
  ui.setTimer('00:00');
  setStatus('configurando');
  acquireCamAndMic();
  fitCanvasToSource();
}

// ---------- Highlights (RF19) ----------
async function makeHighlights() {
  if (!lastBlob || state.hlStatus === 'working') return;
  const mobile = state.hlFormat === 'mobile' && lastBlobV;
  const source = mobile ? lastBlobV : lastBlob;
  const clips = findHighlights(levelSamples, { pre: state.hlPre * 1000, post: state.hlPost * 1000, sensitivity: state.hlSens });
  if (!clips.length) {
    update({ hlStatus: 'none' });
    ui.toast(levelSamples.length ? 'Não ouvi voz nesta gravação (microfone desligado?).' : 'Sem dados de áudio desta gravação.');
    return;
  }
  ui.toast(clips.length === 1 ? '1 destaque encontrado.' : `${clips.length} destaques encontrados.`);
  update({ hlStatus: 'working', hlProgress: 0 });
  try {
    const blob = await renderHighlights(source, clips, (p) => update({ hlProgress: p }));
    const suffix = mobile ? '-celular-highlights.mp4' : '-highlights.mp4';
    const key = mobile ? 'mobile' : 'desktop';
    if (state.hl[key]) URL.revokeObjectURL(state.hl[key].url);
    const hl = { ...state.hl, [key]: { url: URL.createObjectURL(blob), name: state.fileName.replace('.mp4', suffix) } };
    update({ hlStatus: 'idle', hl, preview: `hl-${key}` }); // já mostra o resultado no player
  } catch (e) {
    console.error(e);
    update({ hlStatus: 'idle' });
    ui.toast('Não foi possível gerar os highlights.');
  }
}

// ---------- Juntar vídeos ----------
// Marca as saídas na ordem e gera um MP4 só, tocando uma depois da outra.
function revokeMerged() {
  if (state.merged) URL.revokeObjectURL(state.merged.url);
}
async function mergeOutputs() {
  if (state.mergeStatus === 'working') return;
  const urls = {
    main: state.blobUrl, vertical: state.blobUrlV, 'hl-desktop': state.hl.desktop?.url, 'hl-mobile': state.hl.mobile?.url,
    clean: state.clean?.url,
    ...Object.fromEntries(state.imports.map((v) => [v.key, v.url])),
  };
  const list = state.mergeOrder.map((k) => urls[k]).filter(Boolean);
  if (list.length < 2) return;
  update({ mergeStatus: 'working', mergeProgress: 0 });
  try {
    const blob = await mergeVideos(list, (p) => update({ mergeProgress: p }));
    revokeMerged();
    const merged = { url: URL.createObjectURL(blob), name: state.fileName.replace('.mp4', '-juntado.mp4') };
    update({ mergeStatus: 'idle', merged, preview: 'merged' });
  } catch (e) {
    console.error(e);
    update({ mergeStatus: 'idle' });
    ui.toast('Não foi possível juntar os vídeos.');
  }
}
$('btn-merge').addEventListener('click', mergeOutputs);

// Importar vídeos do computador para o Estúdio (ficam só na memória desta aba).
let importCount = 0;
$('import-file').addEventListener('change', (e) => {
  const files = [...e.target.files].filter((f) => f.type.startsWith('video/'));
  e.target.value = '';
  if (!files.length) return;
  const added = files.map((f) => {
    const base = f.name.replace(/\.[^.]+$/, '');
    return { key: `imp-${++importCount}`, label: base.length > 18 ? `${base.slice(0, 17)}…` : base, url: URL.createObjectURL(f), name: f.name };
  });
  update({ imports: [...state.imports, ...added], preview: added[0].key });
});
// ---------- Transcrição e corte de vícios (Estúdio) ----------
// Transcreve o vídeo que está no player; marca os vícios; "Cortar vícios" gera um MP4 sem eles.
let trBlob = null;
let trPeaks = null; // picos do áudio para a onda
let manualId = 0;
function currentOutput() {
  const urls = {
    main: [state.blobUrl, state.fileName], vertical: [state.blobUrlV, state.fileNameV],
    'hl-desktop': [state.hl.desktop?.url, state.hl.desktop?.name], 'hl-mobile': [state.hl.mobile?.url, state.hl.mobile?.name],
    clean: [state.clean?.url, state.clean?.name], merged: [state.merged?.url, state.merged?.name],
    ...Object.fromEntries(state.imports.map((v) => [v.key, [v.url, v.name]])),
  };
  const key = urls[state.preview]?.[0] ? state.preview : 'main';
  return { key, url: urls[key][0], name: urls[key][1] || state.fileName };
}
async function onTranscribe() {
  if (state.tr.status === 'working') return;
  if (!state.aiKey) {
    // A transcrição usa o Gemini: sem chave, leva até o campo da chave (topo do Estúdio).
    ui.toast('Cole sua chave do Gemini no topo do Estúdio para transcrever.');
    $('ai-key').focus();
    return;
  }
  const out = currentOutput();
  if (!out.url) return;
  update({ tr: { ...state.tr, status: 'working', phase: 'audio', progress: 0, source: out.key, note: null, startedAt: Date.now() } });
  try {
    trBlob = await (await fetch(out.url)).blob();
    const videoMs = await videoDuration(out.url);
    trAbort = new AbortController();
    const r = await transcribe(trBlob, ({ phase, progress, note, done, total }) =>
      update({ tr: { ...state.tr, phase, progress, done, total, note: note === undefined ? state.tr.note : note } }), {
      key: state.aiKey, model: state.aiModel, fillers: state.fillers, signal: trAbort.signal,
    });
    // Vícios só ficam sugeridos (destacados); nada é cortado até você selecionar.
    const words = suggest(r.words.map((w) => ({ ...w, cut: false })));
    trPeaks = r.peaks;
    // A duração do corte é a do vídeo (não a do áudio lido), para o corte nunca encurtar o resto.
    update({ tr: { ...state.tr, status: 'done', words, duration: Math.max(videoMs, r.duration), sourceName: out.name, model: r.model, note: null } });
    if (r.model && state.aiModel && r.model !== state.aiModel) ui.toast(`O ${state.aiModel} estava sobrecarregado; a transcrição usou o ${r.model}.`, { timeout: 10000 });
  } catch (e) {
    console.error(e);
    update({ tr: { ...state.tr, status: 'idle' } });
    if (trAbort?.signal.aborted) return ui.toast('Transcrição cancelada. Os trechos já prontos ficam guardados.');
    // Mostra o erro de verdade (ajuda a descobrir o que houve).
    const msg = String(e?.message || e || 'erro desconhecido').slice(0, 160);
    ui.toast(`Não foi possível transcrever: ${msg}`, { timeout: 15000 });
  }
}
$('btn-transcribe').addEventListener('click', onTranscribe);
let trAbort = null;
$('btn-tr-cancel').addEventListener('click', () => trAbort?.abort());
// Cronômetro da transcrição (atualiza o texto do botão a cada segundo).
setInterval(() => {
  if (state.tr.status === 'working') update({ tr: { ...state.tr } });
}, 1000);
$('btn-retranscribe').addEventListener('click', onTranscribe);
// Duração real do vídeo (MP4 do navegador às vezes diz "infinito" até buscar o fim).
async function videoDuration(url) {
  const v = Object.assign(document.createElement('video'), { src: url, preload: 'metadata', muted: true });
  const once = (ev) => new Promise((r) => v.addEventListener(ev, r, { once: true }));
  await once('loadedmetadata');
  if (!Number.isFinite(v.duration)) {
    v.currentTime = 1e9;
    await once('seeked');
  }
  const ms = Number.isFinite(v.duration) ? Math.round(v.duration * 1000) : 0;
  v.removeAttribute('src');
  v.load();
  return ms;
}
// Marca as sugestões com a sua lista: palavras soltas e expressões ("tipo assim") inteiras.
function suggest(words) {
  const list = parseFillers(state.fillers);
  const multi = list.filter((f) => f.includes(' ')).map((f) => f.split(/\s+/));
  const out = words.map((w) => ({ ...w, sug: !!w.fil || isSuggested(w, list) }));
  for (const seq of multi) {
    for (let i = 0; i + seq.length <= out.length; i++) {
      if (seq.every((x, j) => norm(out[i + j].text) === x)) for (let j = 0; j < seq.length; j++) out[i + j].sug = true;
    }
  }
  return out;
}
$('tr-fillers').addEventListener('change', (e) => {
  update({ fillers: e.target.value.trim() || DEFAULT_FILLERS });
  if (state.tr.status === 'done') update({ tr: { ...state.tr, words: suggest(state.tr.words) } });
});
$('tr-text').addEventListener('click', (e) => {
  const b = e.target.closest('[data-word]');
  if (!b || state.cleanStatus === 'working') return;
  const i = Number(b.dataset.word);
  // Corte manual (feito na onda) desmarcado some; palavra normal só alterna.
  const words = state.tr.words.flatMap((w, k) => (k !== i ? [w] : w.man ? [] : [{ ...w, cut: !w.cut }]));
  if (state.tr.words[i].man) return update({ tr: { ...state.tr, words } });
  update({ tr: { ...state.tr, words } });
  // Ao marcar, toca só aquele trecho (com um respiro antes e depois) para você conferir.
  if (words[i].cut) previewSpan(words[i]);
});
// ---------- Onda de áudio (revisão) ----------
// Regiões = palavras marcadas para cortar (id w-<índice>). Mover borda muda o tempo da palavra;
// arrastar na onda cria um corte manual "[corte]"; clicar numa região toca o trecho.
const wordId = (i) => `w-${i}`;
function syncWave(s) {
  const on = s.status === 'finalizado' && s.studioStep === 2 && s.tr.status === 'done' && trPeaks;
  if (!on) return;
  const cuts = s.tr.words.map((w, i) => w.cut && { id: wordId(i), start: w.start, end: w.end }).filter(Boolean);
  showWave($('tr-wave'), trPeaks, s.tr.duration, cuts, {
    onChange: (id, start, end) => {
      const i = Number(id.slice(2));
      const words = state.tr.words.map((w, k) => (k === i ? { ...w, start: Math.round(start), end: Math.round(end) } : w));
      update({ tr: { ...state.tr, words } });
    },
    onCreate: (start, end) => {
      const w = { text: '[corte]', start: Math.round(start), end: Math.round(end), cut: true, man: true, id: ++manualId };
      const words = [...state.tr.words, w].sort((a, b) => a.start - b.start);
      update({ tr: { ...state.tr, words } });
    },
    onClick: (id) => {
      const w = state.tr.words[Number(id.slice(2))];
      if (w) previewSpan(w);
    },
    onSeek: (ms) => {
      if (state.preview !== state.tr.source) update({ preview: state.tr.source });
      $('result').currentTime = ms / 1000;
    },
  }).catch((e) => {
    console.warn('Onda indisponível.', e);
    $('tr-wave').textContent = 'Não consegui carregar a onda de áudio.';
  });
}
subscribe(syncWave);

let previewStop = null;
function previewSpan(w) {
  if (state.preview !== state.tr.source) update({ preview: state.tr.source });
  const v = $('result');
  v.removeEventListener('timeupdate', previewStop);
  const stopAt = (w.end + 400) / 1000;
  previewStop = () => {
    if (v.currentTime >= stopAt) {
      v.pause();
      v.removeEventListener('timeupdate', previewStop);
    }
  };
  const go = () => {
    v.currentTime = Math.max(0, (w.start - 400) / 1000);
    v.addEventListener('timeupdate', previewStop);
    v.play().catch(() => {});
  };
  if (v.readyState >= 1) go();
  else v.addEventListener('loadedmetadata', go, { once: true });
}
$('tr-chips').addEventListener('click', (e) => {
  const b = e.target.closest('[data-chip]');
  if (!b || state.cleanStatus === 'working') return;
  const c = b.dataset.chip;
  let words = state.tr.words;
  if (c === '*all') words = words.map((w) => ({ ...w, cut: w.cut || w.sug }));
  else if (c === '*none') words = words.map((w) => ({ ...w, cut: false }));
  else {
    const group = words.filter((w) => w.sug && norm(w.text) === c);
    const on = !group.every((w) => w.cut);
    words = words.map((w) => (w.sug && norm(w.text) === c ? { ...w, cut: on } : w));
  }
  update({ tr: { ...state.tr, words } });
});
$('btn-clean').addEventListener('click', () => cutFillers());
async function cutFillers(force = false) {
  if (state.cleanStatus === 'working' || !trBlob) return;
  const clips = keepClips(state.tr.words, state.tr.duration);
  if (!clips.length) return ui.toast('Não sobrou nada para manter.');
  const kept = clips.reduce((a, c) => a + c.end - c.start, 0);
  if (!force && kept < state.tr.duration * 0.5) {
    return ui.toast('Isso cortaria mais da metade do vídeo. Confira a seleção.', { action: { label: 'Cortar mesmo assim', onClick: () => cutFillers(true) } });
  }
  update({ cleanStatus: 'working', cleanProgress: 0, cleanPhase: 'load' });
  try {
    let blob;
    try {
      // Corte exato pelo ffmpeg (no navegador). Se ele não carregar, usa o modo antigo (toca e grava).
      blob = await cutExact(trBlob, clips, ({ phase, progress }) => update({ cleanPhase: phase, cleanProgress: progress ?? 0 }));
    } catch (e) {
      console.warn('ffmpeg indisponível, cortando em tempo real.', e);
      ui.toast(`Corte exato indisponível (${String(e.message || e).slice(0, 80)}). Cortando no modo em tempo real.`, { timeout: 10000 });
      update({ cleanPhase: 'cut', cleanProgress: 0 });
      blob = await renderHighlights(trBlob, clips, (p) => update({ cleanProgress: p }), { fade: 0 });
    }
    if (state.clean) URL.revokeObjectURL(state.clean.url);
    const name = (state.tr.sourceName || state.fileName).replace(/\.[^.]+$/, '') + '-sem-vicios.mp4';
    update({ cleanStatus: 'idle', clean: { url: URL.createObjectURL(blob), name }, preview: 'clean' });
  } catch (e) {
    console.error(e);
    update({ cleanStatus: 'idle' });
    ui.toast('Não foi possível cortar os vícios.');
  }
}

function revokeImports() {
  for (const v of state.imports) URL.revokeObjectURL(v.url);
}

// ---------- Estúdio em etapas ----------
const goStep = (n) => update({ studioStep: Math.min(4, Math.max(1, n)) });
document.querySelectorAll('[data-step]').forEach((b) => b.addEventListener('click', () => goStep(Number(b.dataset.step))));
$('step-prev').addEventListener('click', () => goStep(state.studioStep - 1));
$('step-next').addEventListener('click', () => goStep(state.studioStep + 1));

// ---------- Etapa 4: título e descrição (Gemini) ----------
$('ai-key').addEventListener('change', (e) => {
  update({ aiKey: e.target.value.trim(), aiModels: [], aiModelsStatus: 'idle' });
  loadAiModels();
});
$('ai-model').addEventListener('change', (e) => update({ aiModel: e.target.value }));
// Busca a lista de modelos quando o Estúdio abre (uma vez por chave).
subscribe((s) => {
  if (s.status === 'finalizado' && s.aiKey && s.aiModelsStatus === 'idle') loadAiModels();
});
async function loadAiModels() {
  if (!state.aiKey || state.aiModelsStatus === 'loading') return;
  update({ aiModelsStatus: 'loading' });
  try {
    const models = (await listModels(state.aiKey)).sort((a, b) => a.label.localeCompare(b.label));
    update({ aiModels: models, aiModelsStatus: 'ok' });
  } catch (e) {
    console.error(e);
    update({ aiModelsStatus: 'error' });
  }
}
$('btn-ai').addEventListener('click', async () => {
  if (state.ai.status === 'working') return;
  if (!state.aiKey) {
    $('ai-key').focus();
    return;
  }
  const text = state.tr.words.filter((w) => !w.hes && !w.cut).map((w) => w.text).join(' ');
  update({ ai: { ...state.ai, status: 'working' } });
  try {
    const r = await suggestTitle(state.aiKey, text, state.aiModel);
    update({ ai: { status: 'done', ...r } });
  } catch (e) {
    console.error(e);
    update({ ai: { ...state.ai, status: state.ai.title ? 'done' : 'idle' } });
    ui.toast(`Não foi possível gerar: ${String(e.message || e).slice(0, 160)}`, { timeout: 12000 });
  }
});
document.querySelectorAll('[data-copy]').forEach((b) =>
  b.addEventListener('click', async (e) => {
    e.preventDefault();
    await navigator.clipboard.writeText($(b.dataset.copy).value).catch(() => {});
    ui.toast('Copiado.');
  }),
);

// RF14: aviso antes de fechar com vídeo não baixado (ou gravação em andamento).
window.addEventListener('beforeunload', (e) => {
  const unsaved = (state.status === 'finalizado' && !downloaded) || state.status === 'gravando' || state.status === 'pausado';
  if (unsaved) {
    e.preventDefault();
    e.returnValue = '';
  }
});

// ---------- Eventos da interface ----------
document.querySelectorAll('[data-layout]').forEach((b) => b.addEventListener('click', () => selectLayout(b.dataset.layout)));
$('btn-share').addEventListener('click', shareScreen);
$('btn-screen').addEventListener('click', () => (streams.screen ? stopSharing() : shareScreen()));
$('btn-reshare').addEventListener('click', shareScreen);
$('btn-record').addEventListener('click', onRecord);
$('btn-cancel').addEventListener('click', () => cancelCountdown?.());
$('btn-pause').addEventListener('click', pause);
$('btn-resume').addEventListener('click', resume);
$('btn-stop').addEventListener('click', stopRecording);
// Saídas: ▶ mostra no player, ↓ baixa.
$('outputs').addEventListener('click', (e) => {
  const play = e.target.closest('[data-preview]');
  if (play) update({ preview: play.dataset.preview });
  const pick = e.target.closest('[data-pick]');
  if (pick && state.mergeStatus !== 'working') {
    const k = pick.dataset.pick;
    const order = state.mergeOrder.includes(k) ? state.mergeOrder.filter((x) => x !== k) : [...state.mergeOrder, k];
    update({ mergeOrder: order });
  }
  if (e.target.closest('[data-download]')) downloaded = true;
});
$('vertical').addEventListener('change', (e) => update({ vertical: e.target.checked }));
$('auto-switch').addEventListener('change', (e) => {
  update({ autoSwitch: e.target.checked });
  applyAutoSwitch();
});
$('btn-new').addEventListener('click', newRecording);
// Abrir o Estúdio sem gravar: desliga câmera e microfone (a tela, se compartilhada, fica) e vai para a etapa Mídia.
function openStudio() {
  if (state.status !== 'configurando') return;
  releaseCamAndMic();
  downloaded = true; // nada gravado para perder
  update({ launched: true, fileName: fileName('mp4'), studioStep: 1, preview: '' });
  setStatus('finalizado');
}
$('btn-studio').addEventListener('click', openStudio);
// Tela de abertura: Gravar pede câmera e microfone; Estúdio não pede nada.
$('launch-studio').addEventListener('click', openStudio);
$('launch-record').addEventListener('click', async () => {
  update({ launched: true });
  if (media.support.user) await acquireCamAndMic();
  refreshDevices();
});
$('btn-pip').addEventListener('click', openMiniBar);
$('btn-highlights').addEventListener('click', makeHighlights);
// Mudar qualquer opção depois de gerar volta o botão para "Gerar" (o arquivo anterior é descartado).
// Formato só escolhe qual gerar; antes/depois/sensibilidade mudam o resultado, então descartam os gerados.
function revokeHighlights() {
  for (const h of Object.values(state.hl)) if (h) URL.revokeObjectURL(h.url);
}
function setHlOption(patch) {
  if (state.hlStatus === 'working') return;
  if ('hlFormat' in patch) return update(patch);
  revokeHighlights();
  const preview = state.preview.startsWith('hl-') ? 'main' : state.preview;
  update({ ...patch, hlStatus: 'idle', hl: { desktop: null, mobile: null }, preview, mergeOrder: state.mergeOrder.filter((k) => !k.startsWith('hl-')) });
}
document.querySelectorAll('[data-hl-sens]').forEach((b) => b.addEventListener('click', () => setHlOption({ hlSens: b.dataset.hlSens })));
document.querySelectorAll('[data-hl-format]').forEach((b) => b.addEventListener('click', () => setHlOption({ hlFormat: b.dataset.hlFormat })));
for (const [id, key] of [['hl-pre', 'hlPre'], ['hl-post', 'hlPost']]) {
  $(id).addEventListener('change', (e) => {
    const n = Math.min(10, Math.max(1, Math.round(Number(e.target.value) || state[key])));
    setHlOption({ [key]: n });
  });
}

$('btn-mic').addEventListener('click', async () => {
  const on = !state.micOn;
  update({ micOn: on });
  // Só silencia a trilha: desligar e ligar de novo faria o navegador pedir permissão outra vez.
  if (streams.mic) streams.mic.getAudioTracks().forEach((t) => (t.enabled = on));
  else if (on) await enableMic();
});

$('settings').addEventListener('toggle', (e) => e.newState === 'open' && ui.positionSettings());
window.addEventListener('resize', () => $('settings').matches(':popover-open') && ui.positionSettings());

document.querySelectorAll('[data-corner]').forEach((b) => b.addEventListener('click', () => update({ bubbleCorner: b.dataset.corner })));
document.querySelectorAll('[data-size]').forEach((b) => b.addEventListener('click', () => update({ bubbleSize: b.dataset.size })));
document.querySelectorAll('[data-shape]').forEach((b) => b.addEventListener('click', () => update({ camShape: b.dataset.shape })));
$('cam-zoom').addEventListener('change', (e) => update({ camZoom: e.target.checked }));
$('zoom-amount').addEventListener('input', (e) => update({ zoomAmount: Number(e.target.value) / 100 }));
document.querySelectorAll('[data-zoom-speed]').forEach((b) => b.addEventListener('click', () => update({ zoomSpeed: b.dataset.zoomSpeed })));
$('split-ratio').addEventListener('input', (e) => update({ splitRatio: Number(e.target.value) / 100 }));
document.querySelectorAll('[data-border]').forEach((b) => b.addEventListener('click', () => update({ camBorder: b.dataset.border })));

document.querySelector('[data-bg=none]').addEventListener('click', () => {
  background.mode = 'none';
  update({ bgMode: 'none' });
});
function setColor(c) {
  background.mode = 'color';
  background.color = c;
  update({ bgMode: 'color', bgColor: c });
}
document.querySelectorAll('[data-color]').forEach((b) => b.addEventListener('click', () => setColor(b.dataset.color)));
$('bg-color').addEventListener('input', (e) => setColor(e.target.value));
$('bg-file').addEventListener('change', async (e) => {
  const file = e.target.files[0];
  e.target.value = '';
  if (!file) return;
  try {
    await background.setFile(file);
    background.mode = 'file';
    update({ bgMode: 'file', bgFileName: file.name });
    saveBackgroundFile(file);
  } catch (err) {
    ui.toast(err.message); // CA14: mantém o fundo anterior
  }
});

$('cam-select').addEventListener('change', (e) => {
  update({ camId: e.target.value });
  if (streams.cam) enableCamera();
});
$('mic-select').addEventListener('change', (e) => {
  update({ micId: e.target.value });
  if (streams.mic) enableMic();
});
$('tab-audio').addEventListener('change', (e) => {
  update({ tabAudio: e.target.checked });
  if (streams.screen) ui.toast('Vale a partir do próximo compartilhamento de tela.', { action: { label: 'Compartilhar de novo', onClick: shareScreen } });
});

// ---------- Preferências salvas ----------
function restoreSettings() {
  const saved = loadSettings();
  // Layout salvo que este navegador não suporta (ex.: sem captura de tela) é ignorado.
  if (saved.layout && !LAYOUTS[saved.layout]) delete saved.layout;
  if (!media.support.display && saved.layout && LAYOUTS[saved.layout].screen) delete saved.layout;
  Object.assign(state, saved);
  background.color = state.bgColor;
  background.mode = state.bgMode === 'file' ? 'none' : state.bgMode;
  if (state.bgMode === 'file') restoreBackgroundFile(); // em paralelo: não segura a abertura do app
}

async function restoreBackgroundFile() {
  {
    const blob = await loadBackgroundFile();
    if (blob) {
      try {
        await background.setFile(new File([blob], state.bgFileName || 'fundo', { type: blob.type }));
        background.mode = 'file';
      } catch {
        background.mode = 'color';
        update({ bgMode: 'color' });
      }
    } else {
      background.mode = 'color';
      update({ bgMode: 'color' });
    }
  }
}

// ---------- Início ----------
async function init() {
  if (!media.support.secure) {
    ui.banner('Abra esta página por http://localhost ou HTTPS para liberar câmera e tela.');
  }
  if (!media.support.display) {
    // CA11: sem captura de tela (ex.: celular)
    document.querySelectorAll('[data-layout]').forEach((b) => (b.disabled = LAYOUTS[b.dataset.layout].screen) && (b.dataset.unsupported = '1'));
    update({ layout: 'cam' });
    ui.banner('Este navegador não grava a tela. Dá para usar o layout "Só câmera".');
  }
  if (!media.support.user) {
    ui.banner('Este navegador bloqueou câmera e microfone nesta página. Abra no Chrome, ou por http://localhost.');
  }
  if (media.support.recorder && !supportsMp4()) {
    $('btn-record').disabled = true;
    ui.banner('Este navegador não grava em MP4. Use o Chrome, o Edge ou o Safari atualizados.');
  }
  if (!media.support.recorder || !media.support.user) {
    $('btn-record').disabled = true;
    ui.banner('Este navegador não suporta gravação. Use a versão atual do Chrome, Edge ou Firefox.');
  }

  restoreSettings();
  subscribe(ui.render);
  subscribe(saveSettings);
  subscribe((s) => updatePip({ status: s.status }));
  try {
    compositor.start();
  } catch (e) {
    console.error(e);
  }

  // Câmera e microfone só depois de escolher "Gravar" na tela de abertura.
}

init();
