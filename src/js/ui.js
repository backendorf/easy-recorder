// Tudo que mexe no DOM: renderização por estado, avisos, medidor, contagem.
import { LAYOUTS } from './layouts.js';
import { pipSupported } from './pip.js';
import { norm, keepClips } from './transcribe.js';

export const $ = (id) => document.getElementById(id);
const show = (el, on) => (el.hidden = !on);
const press = (el, on) => el.setAttribute('aria-pressed', String(on));

export function render(s) {
  const st = s.status;
  const setup = st === 'configurando';
  const live = st === 'gravando' || st === 'pausado';
  const layout = LAYOUTS[s.layout];

  // Dock
  // Layouts ficam disponíveis também durante a gravação; ajustes só antes de gravar.
  for (const id of ['layouts', 'sep-layouts']) show($(id), setup || live);
  for (const id of ['sep-settings', 'btn-settings']) show($(id), setup);
  // Gravando: liga e desliga a tela. Fora da gravação, aparece só para parar uma tela que ficou compartilhada.
  show($('btn-screen'), live || ((setup || st === 'finalizado') && s.hasScreen));
  show($('btn-pip'), live && pipSupported && !s.pipOpen);
  // Selo discreto quando o vídeo está só com a câmera por estar nesta aba.
  show($('auto-badge'), live && s.autoCam && s.layout !== 'cam');
  $('btn-screen').setAttribute('aria-label', s.hasScreen ? 'Parar de compartilhar a tela' : 'Compartilhar a tela');
  $('btn-screen').title = s.hasScreen ? 'Parar de compartilhar' : 'Compartilhar tela';
  $('screen-slash').classList.toggle('hidden', s.hasScreen);
  $('btn-screen').classList.toggle('text-rose-400', !s.hasScreen);
  show($('btn-record'), setup);
  show($('btn-cancel'), st === 'contagem');
  show($('timer'), live || (st === 'finalizado' && !!s.blobUrl));
  show($('btn-pause'), st === 'gravando');
  show($('btn-resume'), st === 'pausado');
  show($('btn-stop'), live);
  show($('btn-new'), st === 'finalizado');
  show($('outputs'), st === 'finalizado');
  if (st === 'finalizado') renderOutputs(s);
  const fin = st === 'finalizado';
  // Estúdio em etapas: cada painel aparece na sua etapa.
  const step = s.studioStep;
  show($('studio-steps'), fin);
  document.querySelectorAll('[data-step]').forEach((b) => {
    if (Number(b.dataset.step) === step) b.setAttribute('aria-current', 'step');
    else b.removeAttribute('aria-current');
  });
  $('step-prev').disabled = step <= 1;
  $('step-next').disabled = step >= 4;
  show($('media-panel'), fin && step === 1);
  show($('btn-studio'), setup);
  // Sem nenhum vídeo ainda (Estúdio aberto sem gravar): "Importar vídeo" vira a ação principal.
  const empty = fin && !outputsOf(s).length;
  $('btn-import').classList.toggle('!bg-white', empty);
  $('btn-import').classList.toggle('!text-zinc-900', empty);
  $('btn-import').classList.toggle('!h-9', empty);
  $('media-hint').textContent = empty
    ? 'Nenhum vídeo ainda. Importe um ou mais vídeos do computador para começar a editar.'
    : 'Seus vídeos ficam na barra acima: ▶ mostra no player, ↓ baixa. Traga outros vídeos do computador para editar junto.';
  show($('hl-panel'), fin && step === 3 && !!s.blobUrl); // highlights usam a voz gravada aqui
  const hasV = !!s.blobUrlV;
  document.querySelectorAll('[data-hl-format]').forEach((b) => {
    const isMobile = b.dataset.hlFormat === 'mobile';
    b.disabled = s.hlStatus === 'working' || (isMobile && !hasV);
    b.title = isMobile && !hasV ? 'Ligue "Gerar versão para celular" nos ajustes antes de gravar' : '';
    press(b, b.dataset.hlFormat === (isMobile || hasV ? s.hlFormat : 'desktop') && !(isMobile && !hasV));
  });
  if (!hasV) press(document.querySelector('[data-hl-format=desktop]'), true);
  for (const b of document.querySelectorAll('[data-hl-sens], #hl-pre, #hl-post')) b.disabled = s.hlStatus === 'working';
  $('btn-highlights').disabled = s.hlStatus === 'working';
  // Juntar vídeos: aparece no fim quando há mais de um vídeo.
  const outs = fin ? outputsOf(s) : [];
  const picked = s.mergeOrder.filter((k) => outs.some((o) => o.key === k));
  show($('merge-panel'), fin && step === 3);
  renderAi(s, fin && step === 4);
  show($('launch'), !s.launched);
  show($('studio-tag'), fin);
  renderTranscript(s, fin, outs);
  $('btn-merge').disabled = s.mergeStatus === 'working' || picked.length < 2;
  $('merge-label').textContent =
    s.mergeStatus === 'working' ? `Juntando ${Math.round(s.mergeProgress * 100)}%` : picked.length >= 2 ? `Juntar ${picked.length}` : 'Juntar';
  $('hl-label').textContent =
    s.hlStatus === 'working' ? `Gerando ${Math.round(s.hlProgress * 100)}%` : 'Gerar';
  $('timer').classList.toggle('text-amber-300', st === 'pausado');

  document.querySelectorAll('[data-layout]').forEach((b) => {
    press(b, b.dataset.layout === s.layout);
    // Gravando sem tela compartilhada, layouts com tela ficam indisponíveis.
    if (!b.dataset.unsupported) b.disabled = live && LAYOUTS[b.dataset.layout].screen && !s.hasScreen;
  });

  // Microfone
  $('btn-mic').classList.toggle('text-rose-400', !s.micOn);
  $('btn-mic').setAttribute('aria-label', s.micOn ? 'Desligar microfone' : 'Ligar microfone');
  $('mic-slash').classList.toggle('hidden', s.micOn);
  if (st === 'finalizado') show($('btn-mic').parentElement.querySelector('[role=meter]'), false);
  else show($('btn-mic').parentElement.querySelector('[role=meter]'), true);
  show($('btn-mic'), st !== 'finalizado');

  // Preview / resultado
  show($('empty'), setup && layout.screen && !s.hasScreen);
  show($('result'), st === 'finalizado');
  const current = st === 'finalizado' ? outputsOf(s).find((o) => o.key === s.preview) || outputsOf(s)[0] : null;
  if (current && $('result').src !== current.url) $('result').src = current.url;
  if (st !== 'finalizado' && $('result').getAttribute('src')) {
    $('result').removeAttribute('src');
    $('result').load();
  }

  // Ajustes
  show($('cam-opts'), layout.cam);
  show($('bubble-opts'), s.layout === 'bubble');
  show($('split-opts'), s.layout === 'split');
  const pct = Math.round(s.splitRatio * 100);
  if (Number($('split-ratio').value) !== pct) $('split-ratio').value = String(pct);
  $('split-label').textContent = `Tela ${pct}% · Câmera ${100 - pct}%`;
  document.querySelectorAll('[data-shape]').forEach((b) => press(b, b.dataset.shape === s.camShape));
  document.querySelectorAll('[data-border]').forEach((b) => press(b, b.dataset.border === s.camBorder));
  document.querySelectorAll('[data-corner]').forEach((b) => press(b, b.dataset.corner === s.bubbleCorner));
  document.querySelectorAll('[data-size]').forEach((b) => press(b, b.dataset.size === s.bubbleSize));
  press(document.querySelector('[data-bg=none]'), s.bgMode === 'none');
  document.querySelectorAll('[data-color]').forEach((b) =>
    press(b, s.bgMode === 'color' && b.dataset.color.toLowerCase() === s.bgColor.toLowerCase()),
  );
  show($('bg-file-name'), s.bgMode === 'file' && !!s.bgFileName);
  $('bg-file-name').textContent = s.bgFileName;
  $('screen-status').textContent = s.hasScreen ? 'Tela compartilhada' : 'Tela não compartilhada';
  show($('btn-reshare'), layout.screen);
  show($('cam-select'), layout.cam);
  $('mic-select').disabled = !s.micOn;
  fillSelect($('cam-select'), s.cams, s.camId, 'Câmera padrão');
  fillSelect($('mic-select'), s.mics, s.micId, 'Microfone padrão');
  $('tab-audio').checked = s.tabAudio;
  $('cam-zoom').checked = s.camZoom;
  $('vertical').checked = s.vertical;
  $('auto-switch').checked = s.autoSwitch;
  document.querySelectorAll('[data-hl-sens]').forEach((b) => press(b, b.dataset.hlSens === s.hlSens));
  if (document.activeElement !== $('hl-pre')) $('hl-pre').value = String(s.hlPre);
  if (document.activeElement !== $('hl-post')) $('hl-post').value = String(s.hlPost);
  show($('zoom-opts'), s.camZoom);
  const zpct = Math.round(s.zoomAmount * 100);
  if (Number($('zoom-amount').value) !== zpct) $('zoom-amount').value = String(zpct);
  $('zoom-label').textContent = `${zpct}%`;
  document.querySelectorAll('[data-zoom-speed]').forEach((b) => press(b, b.dataset.zoomSpeed === s.zoomSpeed));

  if (!setup && $('settings').matches(':popover-open')) $('settings').hidePopover();
}

// Lista de saídas do fim da gravação.
function outputsOf(s) {
  return [
    s.blobUrl && { key: 'main', label: 'Desktop', url: s.blobUrl, name: s.fileName },
    s.blobUrlV && { key: 'vertical', label: 'Celular', url: s.blobUrlV, name: s.fileNameV },
    s.hl.desktop && { key: 'hl-desktop', label: 'Highlights', url: s.hl.desktop.url, name: s.hl.desktop.name },
    s.hl.mobile && { key: 'hl-mobile', label: 'Highlights celular', url: s.hl.mobile.url, name: s.hl.mobile.name },
    ...s.imports,
    s.clean && { key: 'clean', label: 'Sem vícios', url: s.clean.url, name: s.clean.name },
    s.merged && { key: 'merged', label: 'Juntado', url: s.merged.url, name: s.merged.name },
  ].filter(Boolean);
}

const PLAY = '<svg class="size-3.5" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M7 5v14l12-7z"/></svg>';
const DOWN = '<svg class="size-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path d="M12 4v11m0 0-4-4m4 4 4-4M5 20h14"/></svg>';

function renderOutputs(s) {
  const list = outputsOf(s);
  const active = list.some((o) => o.key === s.preview) ? s.preview : list[0]?.key;
  const order = s.mergeOrder;
  const picking = list.length > 1 && s.studioStep === 3; // bolinhas de ordem só na etapa de juntar
  const key = JSON.stringify([list.map((o) => o.url), active, order, picking]);
  const box = $('outputs');
  if (box.dataset.key === key) return;
  box.dataset.key = key;
  box.replaceChildren(
    ...list.map((o) => {
      const on = o.key === active;
      const el = document.createElement('div');
      el.className = `flex h-10 items-center rounded-full transition ${on ? 'bg-white text-zinc-900' : 'bg-white/10 text-zinc-100'}`;
      const n = order.indexOf(o.key) + 1;
      // Bolinha para marcar a ordem do "Juntar" (1, 2, 3... na ordem do clique).
      const pick = picking && o.key !== 'merged'
        ? `<button data-pick="${o.key}" aria-pressed="${n > 0}" title="${n ? 'Tirar da junção' : 'Marcar para juntar'}" class="ml-1.5 grid size-6 place-items-center rounded-full text-[11px] font-semibold ring-1 ${n ? 'bg-emerald-400 text-zinc-900 ring-emerald-400' : on ? 'ring-zinc-900/30' : 'ring-white/30'} outline-none focus-visible:ring-2">${n || ''}</button>`
        : '';
      el.innerHTML = `${pick}
        <button data-preview="${o.key}" aria-pressed="${on}" title="Ver no player" class="flex h-full items-center gap-1.5 rounded-l-full pl-3.5 pr-2 text-sm font-medium outline-none focus-visible:ring-2 focus-visible:ring-white/60">${PLAY}${o.label}</button>
        <span class="h-5 w-px ${on ? 'bg-zinc-900/15' : 'bg-white/10'}"></span>
        <a data-download href="${o.url}" download="${o.name}" title="Baixar ${o.label}" aria-label="Baixar ${o.label}" class="grid h-full place-items-center rounded-r-full pl-2 pr-3 outline-none ${on ? 'hover:bg-zinc-900/5' : 'hover:bg-white/10'} focus-visible:ring-2 focus-visible:ring-white/60">${DOWN}</a>`;
      return el;
    }),
  );
}

const TR_PHASE = { audio: 'Lendo áudio', ffload: 'Carregando o leitor de áudio', transcribe: 'Transcrevendo com o Gemini' };
function renderTranscript(s, fin, outs) {
  const t = s.tr;
  show($('tr-panel'), fin && s.studioStep === 2);
  if (document.activeElement !== $('tr-fillers') && $('tr-fillers').value !== s.fillers) $('tr-fillers').value = s.fillers;
  const working = t.status === 'working';
  const done = t.status === 'done';
  const busy = working || s.cleanStatus === 'working';
  // Passo 1 aparece até ter uma transcrição; depois vira "Transcrever de novo" discreto no rodapé.
  show($('tr-step1'), !done);
  $('btn-transcribe').disabled = busy;
  $('btn-retranscribe').disabled = busy;
  // Sobrecarga do Gemini: mostra que está esperando para tentar de novo, ou que trocou de modelo.
  const n = working && t.note;
  $('tr-hint').innerHTML = !n
    ? 'Transcreve o vídeo que está no player com o Gemini (sua chave, na etapa 4) e sugere os vícios para você revisar. Nada é cortado sem você escolher.<br><span class="text-zinc-500">O áudio do vídeo é enviado ao Google para a transcrição.</span>'
    : n.type === 'retry'
      ? `<span class="text-amber-300">O Gemini (${n.model}) está sobrecarregado. Tentando de novo em ${Math.round(n.wait / 1000)} s (tentativa ${n.attempt} de 4)…</span>`
      : `<span class="text-amber-300">Trocando para o modelo ${n.model}…</span>`;
  const el = working && t.startedAt ? Math.floor((Date.now() - t.startedAt) / 1000) : 0;
  const clock = `${Math.floor(el / 60)}:${String(el % 60).padStart(2, '0')}`;
  $('tr-label').textContent = !working
    ? 'Transcrever'
    : t.phase === 'transcribe' && t.total
      ? `Transcrevendo ${t.done}/${t.total} blocos · ${clock}`
      : `${TR_PHASE[t.phase] || 'Transcrevendo'}${t.progress > 0 ? ` ${Math.round(t.progress * 100)}%` : '…'} · ${clock}`;
  show($('btn-tr-cancel'), working);
  const nCut = t.words.filter((w) => w.cut).length;
  const nSug = t.words.filter((w) => w.sug).length;
  const cutMs = t.duration ? t.duration - keepClips(t.words, t.duration).reduce((a, c) => a + c.end - c.start, 0) : 0;
  const secs = (ms) => `${(ms / 1000).toFixed(1).replace('.', ',')} s`;
  const src = outs.find((o) => o.key === t.source);
  $('tr-source').textContent = done && src ? `· ${src.label}${t.model ? ` · ${t.model}` : ''}` : '';
  show($('tr-review'), done);
  show($('tr-step3'), done);
  $('tr-summary').textContent = nCut
    ? `${nCut} trecho${nCut === 1 ? '' : 's'} · ${secs(cutMs)} vão sair de ${secs(t.duration)}`
    : nSug ? 'Nada selecionado ainda' : 'Nenhum vício encontrado';
  $('btn-clean').disabled = s.cleanStatus === 'working' || !nCut || working;
  $('clean-label').textContent = s.cleanStatus === 'working'
    ? s.cleanPhase === 'load' ? 'Carregando o cortador…' : `Cortando ${Math.round(s.cleanProgress * 100)}%`
    : nCut ? `Cortar ${nCut} trecho${nCut === 1 ? '' : 's'}` : 'Selecione o que cortar';
  // Sugestões agrupadas pela palavra: um chip por vício, com a contagem.
  const groups = new Map();
  for (const w of done ? t.words : []) {
    if (!w.sug) continue;
    const k = norm(w.text);
    const g = groups.get(k) || { n: 0, cut: 0 };
    g.n += 1;
    g.cut += w.cut ? 1 : 0;
    groups.set(k, g);
  }
  const chipKey = JSON.stringify([...groups]) + nCut;
  if ($('tr-chips').dataset.key !== chipKey) {
    $('tr-chips').dataset.key = chipKey;
    const chip = (k, label, on) =>
      `<button data-chip="${k}" aria-pressed="${on}" title="${on ? 'Manter todos' : 'Cortar todos'}" class="flex h-7 items-center gap-1 rounded-full px-2.5 font-medium ring-1 transition ${on ? 'bg-rose-500 text-white ring-rose-500' : 'bg-amber-400/10 text-amber-200 ring-amber-400/30 hover:bg-amber-400/20'}">${on ? '✓ ' : ''}${label}</button>`;
    const link = (k, label) => `<button data-chip="${k}" class="px-1 text-zinc-400 underline-offset-2 hover:text-zinc-200 hover:underline">${label}</button>`;
    $('tr-chips').innerHTML = groups.size
      ? `<span class="mr-1 font-medium text-zinc-300">Sugestões</span>${[...groups].map(([k, g]) => chip(k, `${k} <span class="opacity-70">${g.n}</span>`, g.cut === g.n)).join('')}<span class="ml-auto flex gap-1">${link('*all', 'Selecionar todas')}${nCut ? link('*none', 'Limpar') : ''}</span>`
      : `<span class="text-zinc-500">Nenhum vício sugerido. Clique nas palavras que quiser cortar.</span>${nCut ? `<span class="ml-auto">${link('*none', 'Limpar')}</span>` : ''}`;
  }
  const box = $('tr-text');
  const key = done ? JSON.stringify(t.words.map((w) => w.cut)) + t.words.length + t.source : '';
  if (box.dataset.key === key) return;
  box.dataset.key = key;
  if (!done) return box.replaceChildren();
  if (!t.words.length) return (box.textContent = 'Nenhuma fala encontrada.');
  box.replaceChildren(
    ...t.words.flatMap((w, i) => {
      const b = document.createElement('button');
      b.dataset.word = String(i);
      b.textContent = w.hes ? '[hesitação]' : w.text;
      if (w.man) b.title = 'Corte feito na onda · clique para tirar';
      b.title = w.cut ? 'Vai sair · clique para manter' : w.sug ? 'Sugerido · clique para cortar' : 'Clique para cortar';
      b.className = `rounded px-0.5 transition ${w.cut ? 'bg-rose-500/25 text-rose-300 line-through hover:bg-rose-500/35' : w.sug ? 'bg-amber-400/15 text-amber-200 hover:bg-amber-400/25' : 'hover:bg-white/10'} ${w.hes || w.man ? 'text-xs italic' : ''}`;
      return [b, document.createTextNode(' ')];
    }),
  );
}

function renderAi(s, on) {
  show($('ai-panel'), on);
  show($('gemini-bar'), s.status === 'finalizado');
  if (document.activeElement !== $('ai-key') && $('ai-key').value !== s.aiKey) $('ai-key').value = s.aiKey;
  // Seletor de modelo: "Automático" + os modelos que a chave pode usar (ou o salvo, se a lista falhou).
  const models = s.aiModels.length ? s.aiModels : s.aiModel ? [{ id: s.aiModel, label: s.aiModel }] : [];
  fillSelect($('ai-model'), [{ id: '', label: 'Automático (o Flash mais novo da sua chave)' }, ...models], s.aiModel, '');
  $('ai-model').disabled = !s.aiKey;
  $('ai-model-hint').textContent = !s.aiKey ? 'Cole a chave para ver os modelos.'
    : s.aiModelsStatus === 'loading' ? 'Buscando modelos…'
    : s.aiModelsStatus === 'error' ? 'Não consegui listar os modelos com esta chave.'
    : s.aiModels.length ? `${s.aiModels.length} modelos disponíveis.` : '';
  if (!on) return;
  const hasText = s.tr.status === 'done' && s.tr.words.some((w) => !w.hes);
  const working = s.ai.status === 'working';
  $('btn-ai').disabled = working || !hasText;
  $('ai-label').textContent = working ? 'Gerando…' : s.ai.status === 'done' ? 'Sugerir de novo' : 'Sugerir título e descrição';
  $('ai-hint').textContent = !hasText
    ? 'Transcreva o vídeo na etapa 2 (Vícios de linguagem) para gerar o título e a descrição.'
    : !s.aiKey
      ? 'Cole sua chave do Gemini no topo do Estúdio para começar.'
      : 'Usa a transcrição da etapa 2. Você pode editar o resultado antes de copiar.';
  show($('ai-result'), s.ai.status === 'done');
  if (s.ai.status === 'done' && $('ai-result').dataset.key !== s.ai.title + s.ai.description) {
    $('ai-result').dataset.key = s.ai.title + s.ai.description;
    $('ai-title').value = s.ai.title;
    $('ai-desc').value = s.ai.description;
  }
}

function fillSelect(sel, items, value, fallback) {
  const key = JSON.stringify([items, value]);
  if (sel.dataset.key === key) return;
  sel.dataset.key = key;
  sel.replaceChildren(
    ...(items.length ? items : [{ id: '', label: fallback }]).map((d) => new Option(d.label, d.id, false, d.id === value)),
  );
}

export function setTimer(text) {
  $('timer').textContent = text;
}

let meterLevel = 0;
export function setMeter(level) {
  // Sobe rápido, desce devagar: leitura mais agradável.
  meterLevel = level > meterLevel ? level : meterLevel * 0.85;
  const pct = Math.round(meterLevel * 100);
  $('meter').style.height = `${pct}%`;
  $('meter').classList.toggle('bg-amber-400', pct > 90);
  $('meter').classList.toggle('bg-emerald-400', pct <= 90);
  $('meter').parentElement.parentElement.setAttribute('aria-valuenow', String(pct));
}

export function showCountdown(n) {
  show($('countdown'), n != null);
  if (n != null) {
    const el = $('countdown-num');
    el.textContent = String(n);
    el.classList.remove('pop');
    void el.offsetWidth; // reinicia a animação a cada número
    el.classList.add('pop');
  }
}

export function banner(text) {
  show($('banner'), !!text);
  $('banner').textContent = text || '';
}

export function toast(message, { action, timeout = 6000 } = {}) {
  const el = document.createElement('div');
  el.className = 'flex items-center gap-4 rounded-full bg-zinc-800 px-4 py-2.5 text-sm text-zinc-100 shadow-xl ring-1 ring-white/10';
  el.append(Object.assign(document.createElement('span'), { textContent: message }));
  if (action) {
    const b = document.createElement('button');
    b.className = 'font-medium text-rose-300 hover:text-rose-200';
    b.textContent = action.label;
    b.onclick = () => {
      action.onClick();
      el.remove();
    };
    el.append(b);
  }
  $('toasts').append(el);
  setTimeout(() => el.remove(), timeout);
}

// Abre o menu de ajustes logo acima do dock, alinhado à direita.
export function positionSettings() {
  const p = $('settings');
  const d = $('dock').getBoundingClientRect();
  p.style.inset = 'auto';
  p.style.position = 'fixed';
  p.style.left = `${Math.max(12, d.right - p.offsetWidth)}px`;
  p.style.top = `${Math.max(12, d.top - p.offsetHeight - 12)}px`;
}
