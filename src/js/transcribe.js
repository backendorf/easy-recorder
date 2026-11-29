// Transcrição com o Gemini (com a sua chave) e detecção de vícios de linguagem.
// O áudio sai do navegador só aqui: vai em blocos de ~2 min para o Gemini, que devolve palavra por palavra.
import { transcribeChunk, usedModel } from './gemini.js';
import { extractAudio } from './cutter.js';

// Áudio do vídeo em mono, 16 kHz (o formato enviado ao Gemini).
async function audioOf(blob) {
  const ctx = new AudioContext({ sampleRate: 16000 });
  try {
    const buf = await ctx.decodeAudioData(await blob.arrayBuffer());
    const out = new Float32Array(buf.length);
    for (let c = 0; c < buf.numberOfChannels; c++) {
      const d = buf.getChannelData(c);
      for (let i = 0; i < d.length; i++) out[i] += d[i] / buf.numberOfChannels;
    }
    return { audio: out, duration: buf.duration };
  } finally {
    ctx.close();
  }
}

// Plano B: toca o vídeo escondido (sem som nas caixas) e grava o áudio dele a 16 kHz. Leva o tempo do vídeo.
async function captureAudio(blob, onProgress) {
  const url = URL.createObjectURL(blob);
  const v = Object.assign(document.createElement('video'), { src: url, playsInline: true, preload: 'auto' });
  document.getElementById('hidden-sources').append(v);
  const once = (ev) => new Promise((r) => v.addEventListener(ev, r, { once: true }));
  const ctx = new AudioContext({ sampleRate: 16000 });
  try {
    await once('loadedmetadata');
    if (!Number.isFinite(v.duration)) {
      v.currentTime = 1e9;
      await once('seeked');
      v.currentTime = 0;
      await once('seeked');
    }
    const src = ctx.createMediaElementSource(v);
    const proc = ctx.createScriptProcessor(4096, 1, 1);
    const mute = ctx.createGain();
    mute.gain.value = 0;
    // Cada bloco é colocado pela posição do vídeo (currentTime), não em fila: assim o áudio lido
    // fica alinhado com o vídeo, sem atraso acumulado nem deslocamento por blocos perdidos.
    const parts = [];
    proc.onaudioprocess = (e) => {
      if (!v.paused) parts.push({ at: v.currentTime, data: new Float32Array(e.inputBuffer.getChannelData(0)) });
      onProgress(Number.isFinite(v.duration) && v.duration ? Math.min(1, v.currentTime / v.duration) : 0);
    };
    src.connect(proc);
    proc.connect(mute);
    mute.connect(ctx.destination);
    await ctx.resume();
    if (ctx.state !== 'running') throw new Error('o navegador bloqueou o áudio; clique em Transcrever de novo');
    const ended = once('ended');
    await v.play();
    await ended;
    proc.disconnect();
    const len = parts.reduce((a, p) => a + p.data.length, 0);
    // Se a captura parou no meio, não segue: cortar com uma transcrição incompleta estraga o vídeo.
    if (Number.isFinite(v.duration) && len / 16000 < v.duration * 0.9) {
      throw new Error(`a leitura do áudio parou no meio (${(len / 16000).toFixed(1)} s de ${v.duration.toFixed(1)} s). Tente de novo com a aba aberta`);
    }
    const total = Math.ceil((Number.isFinite(v.duration) ? v.duration : len / 16000) * 16000);
    const audio = new Float32Array(total);
    for (const p of parts) {
      const o = Math.max(0, Math.round(p.at * 16000) - p.data.length);
      audio.set(o + p.data.length <= total ? p.data : p.data.subarray(0, Math.max(0, total - o)), o);
    }
    return { audio, duration: total / 16000 };
  } finally {
    ctx.close();
    v.remove();
    URL.revokeObjectURL(url);
  }
}

// WAV PCM 16 bits mono, em base64 (o formato que o Gemini aceita inline).
export function wavBase64(samples, SR = 16000) {
  const buf = new ArrayBuffer(44 + samples.length * 2);
  const v = new DataView(buf);
  const str = (o, t) => [...t].forEach((c, i) => v.setUint8(o + i, c.charCodeAt(0)));
  str(0, 'RIFF');
  v.setUint32(4, 36 + samples.length * 2, true);
  str(8, 'WAVEfmt ');
  v.setUint32(16, 16, true);
  v.setUint16(20, 1, true);
  v.setUint16(22, 1, true);
  v.setUint32(24, SR, true);
  v.setUint32(28, SR * 2, true);
  v.setUint16(32, 2, true);
  v.setUint16(34, 16, true);
  str(36, 'data');
  v.setUint32(40, samples.length * 2, true);
  for (let i = 0; i < samples.length; i++) v.setInt16(44 + i * 2, Math.max(-1, Math.min(1, samples[i])) * 0x7fff, true);
  const bytes = new Uint8Array(buf);
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}

// Pontos de divisão a cada ~2 min, no trecho mais silencioso a até 5 s da marca (não corta palavra no meio).
export function splitPoints(db, durationMs, every = 120000, slack = 5000) {
  const pts = [0];
  for (let t = every; t < durationMs - slack; t += every) {
    let best = Math.round(t / 10);
    for (let i = Math.round((t - slack) / 10); i <= Math.round((t + slack) / 10) && i < db.length; i++) if (db[i] < db[best]) best = i;
    pts.push(best * 10);
  }
  pts.push(durationMs);
  return pts;
}

/** Transcreve o vídeo. Devolve { words: [{ text, start, end, fil?, hes? }] (ms), duration (ms) }. */
export async function transcribe(blob, onStatus = () => {}, { key, model = '', fillers = DEFAULT_FILLERS, signal } = {}) {
  if (!key) throw new Error('cole sua chave do Gemini primeiro');
  onStatus({ phase: 'audio', progress: 0 });
  let decoded;
  try {
    decoded = await audioOf(blob);
  } catch (e) {
    // MP4 gravado pelo navegador muitas vezes não é decodificado direto. 1º o ffmpeg (segundos);
    // se ele falhar, toca o vídeo escondido e captura o áudio (leva a duração do vídeo).
    console.warn('decodeAudioData falhou, lendo o áudio com o ffmpeg.', e);
    try {
      decoded = await extractAudio(blob, ({ phase }) => onStatus({ phase: phase === 'load' ? 'ffload' : 'audio', progress: 0 }));
    } catch (e2) {
      console.warn('ffmpeg falhou, capturando o áudio tocando o vídeo.', e2);
      decoded = await captureAudio(blob, (p) => onStatus({ phase: 'audio', progress: p }));
    }
  }
  const { audio, duration } = decoded;
  let peak = 0;
  for (let i = 0; i < audio.length; i += 16) peak = Math.max(peak, Math.abs(audio[i]));
  if (peak < 1e-4) throw new Error('este vídeo não tem áudio (ou está mudo)');
  const dur = Math.round(duration * 1000);
  const db = energyDb(audio);

  // Blocos de ~40 s (≈1,3 MB de WAV cada), enviados 4 por vez; os tempos voltam relativos ao bloco.
  // Blocos já transcritos ficam guardados: se der erro no meio, "Transcrever" de novo só faz os que faltam.
  // Blocos de ~40 s: contexto suficiente para o texto sair certo (o tempo vem do alinhamento pelo áudio).
  const pts = splitPoints(db, dur, 40000, 4000);
  const blocks = pts.slice(0, -1).map((a, i) => ({ a, b: pts[i + 1] })).filter(({ a, b }) => b - a >= 300); // sem blocos vazios
  const cacheKey = `${blob.size}|${dur}|${fillers}`;
  if (cache.key !== cacheKey) Object.assign(cache, { key: cacheKey, blocks: {} });
  const results = blocks.map(({ a, b }) => cache.blocks[`${a}-${b}`] || null);
  let done = results.filter(Boolean).length;
  const status = (extra = {}) => onStatus({ phase: 'transcribe', progress: done / blocks.length, done, total: blocks.length, ...extra });
  status();
  let next = 0;
  let limit = 4; // cai para 1 por vez se o Gemini reclamar de sobrecarga
  let active = 0;
  const onEvent = (ev) => {
    limit = 1;
    status({ note: ev });
  };
  const worker = async () => {
    while (next < blocks.length) {
      if (signal?.aborted) throw new Error('cancelado');
      if (active >= limit) {
        await new Promise((r) => setTimeout(r, 300));
        continue;
      }
      const k = next++;
      if (results[k]) continue;
      const { a, b } = blocks[k];
      const samples = audio.subarray(Math.floor((a * 16000) / 1000), Math.floor((b * 16000) / 1000));
      active++;
      let got;
      try {
        got = await transcribeChunk(key, model, wavBase64(samples), (b - a) / 1000, fillers, onEvent, signal);
      } finally {
        active--;
      }
      // Tempos do Gemini são só aproximados: limpa (relativos ao bloco, em ordem, dentro do bloco)
      // e realinha cada palavra com os trechos de fala medidos no próprio áudio.
      results[k] = alignWords(sanitizeTimes(got, b - a).map((w) => ({ ...w, start: a + w.start, end: a + w.end })), db, a, b, voiceThreshold(db));
      cache.blocks[`${a}-${b}`] = results[k];
      done += 1;
      status({ note: null });
    }
  };
  await Promise.all([worker(), worker(), worker(), worker()].slice(0, blocks.length));
  // Ajuste fino: cada borda vai para o ponto mais baixo de volume a até 80 ms (entre sílabas/palavras).
  const words = results.flat().map((w) => ({ ...w, ...snapEdges(w.start, w.end, db, { before: 80, after: 80 }) }));

  // Bordas no silêncio mais próximo (palavras e hesitações), para o corte cair no tempo certo.
  const all = [...words, ...hesitations(audio, words, dur).map((w) => ({ ...w, ...snapEdges(w.start, w.end, db) }))];
  // Picos para desenhar a onda: 100 por segundo (um a cada 10 ms).
  const peaks = new Float32Array(Math.ceil(audio.length / 160));
  for (let i = 0; i < peaks.length; i++) {
    let m = 0;
    for (let j = i * 160; j < Math.min(audio.length, (i + 1) * 160); j++) m = Math.max(m, Math.abs(audio[j]));
    peaks[i] = m;
  }
  return { words: all.sort((a, b) => a.start - b.start), duration: dur, model: usedModel.last, peaks };
}
const cache = { key: '', blocks: {} };

// Trechos com voz onde a transcrição não escreveu nada (entre palavras): quase sempre "éee", "hmmm", "aaa".
// Mede o volume em blocos de 20 ms; voz = bem acima do ruído de fundo.
// Limiar de voz para os quadros de 10 ms (mesma regra das hesitações).
export function voiceThreshold(db) {
  const sorted = [...db].sort((x, y) => x - y);
  if (!sorted.length) return -50;
  const floor = sorted[Math.floor(sorted.length * 0.05)];
  return Math.max(floor + 6, Math.min(floor + 12, sorted[Math.floor(sorted.length * 0.9)] - 12));
}

/** Palavras do Gemini de um bloco (segundos, relativos) → ms, em ordem e dentro do bloco. Escala se ele "esticou" o tempo. */
export function sanitizeTimes(raw, blockMs) {
  let ws = raw
    .map((w) => ({ text: String(w.text || '').trim(), start: Math.max(0, Number(w.start) || 0) * 1000, end: Math.max(0, Number(w.end) || 0) * 1000, fil: !!w.filler }))
    .filter((w) => w.text);
  if (!ws.length) return ws;
  const maxEnd = Math.max(...ws.map((w) => Math.max(w.start, w.end)));
  const k = maxEnd > blockMs * 1.05 ? blockMs / maxEnd : 1; // tempos além do bloco: encolhe tudo na mesma proporção
  let t = 0;
  ws = ws.map((w) => {
    const start = Math.min(blockMs, Math.max(t, w.start * k));
    const end = Math.min(blockMs, Math.max(start, w.end * k));
    t = start;
    return { ...w, start: Math.round(start), end: Math.round(end) };
  });
  return ws;
}

/**
 * Realinha as palavras com a fala medida no áudio (bloco [a, b] em ms).
 * 1) acha os trechos com voz (quadros de 10 ms acima do limiar; pausas < 120 ms não separam);
 * 2) cada palavra vai para o trecho mais perto do tempo que o Gemini deu (mantendo a ordem);
 * 3) dentro de cada trecho, as palavras dividem o tempo proporcionalmente ao tamanho delas.
 * Assim um erro de tempo do Gemini não vira corte em cima de outra palavra.
 */
export function alignWords(words, db, a, b, thr) {
  if (!words.length) return words;
  const i0 = Math.max(0, Math.floor(a / 10));
  const i1 = Math.min(db.length, Math.ceil(b / 10));
  const segs = [];
  let run = null;
  let quiet = 0;
  for (let i = i0; i < i1; i++) {
    if (db[i] > thr) {
      if (run === null) run = i;
      quiet = 0;
    } else if (run !== null && ++quiet > 12) {
      segs.push([run * 10, (i - quiet + 1) * 10]);
      run = null;
      quiet = 0;
    }
  }
  if (run !== null) segs.push([run * 10, (i1 - quiet) * 10]);
  const speech = segs.filter(([s, e]) => e - s >= 60);
  if (!speech.length) return words;
  // Palavra → trecho mais perto do meio dela (nunca volta para um trecho anterior ao da palavra anterior).
  let last = 0;
  const pick = words.map((w) => {
    const mid = (w.start + w.end) / 2;
    let best = last;
    let bestD = Infinity;
    for (let j = last; j < speech.length; j++) {
      const [s, e] = speech[j];
      const d = mid < s ? s - mid : mid > e ? mid - e : 0;
      if (d < bestD) {
        bestD = d;
        best = j;
      }
      if (s > mid + 2000) break;
    }
    last = best;
    return best;
  });
  const out = words.map((w) => ({ ...w }));
  for (let j = 0; j < speech.length; j++) {
    const idx = pick.map((p, i) => (p === j ? i : -1)).filter((i) => i >= 0);
    if (!idx.length) continue;
    const [s, e] = speech[j];
    const weight = (w) => Math.max(1, norm(w.text).replace(/\s/g, '').length);
    const total = idx.reduce((acc, i) => acc + weight(out[i]), 0);
    let t = s;
    for (const i of idx) {
      const d = ((e - s) * weight(out[i])) / total;
      out[i].start = Math.round(t);
      out[i].end = Math.round(t + d);
      t += d;
    }
  }
  return out;
}

// Volume em dB a cada 10 ms (janela de 20 ms).
export function energyDb(audio, SR = 16000) {
  const F = 320;
  const H = 160;
  const n = Math.max(0, Math.floor((audio.length - F) / H) + 1);
  const db = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    let sum = 0;
    for (let j = i * H; j < i * H + F; j++) sum += audio[j] * audio[j];
    db[i] = 10 * Math.log10(sum / F + 1e-10);
  }
  return db;
}

// Ajusta as bordas de um trecho para o ponto mais baixo de volume por perto: a transcrição erra o tempo
// das palavras em até ~0,2 s, e cortar no meio de um som deixa "pedaços" de vício ou come a palavra vizinha.
export function snapEdges(start, end, db, { before = 200, after = 120 } = {}) {
  const at = (ms) => Math.min(db.length - 1, Math.max(0, Math.round(ms / 10)));
  const low = (a, b) => {
    let best = at(a);
    for (let i = at(a); i <= at(b); i++) if (db[i] < db[best]) best = i;
    return best * 10 + 10; // centro da janela de 20 ms
  };
  if (!db.length) return { start, end };
  const s = low(start - before, start + after);
  const e = low(end - after, end + before);
  return e > s ? { start: s, end: e } : { start, end };
}

export function hesitations(audio, words, duration, minMs = 250) {
  const SR = 16000;
  const F = 320; // 20 ms
  const n = Math.floor(audio.length / F);
  if (!n) return [];
  const db = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    let sum = 0;
    for (let j = i * F; j < (i + 1) * F; j++) sum += audio[j] * audio[j];
    db[i] = 10 * Math.log10(sum / F + 1e-10);
  }
  const sorted = [...db].sort((a, b) => a - b);
  // Ruído = 5% mais baixos; voz = 90º percentil. Hesitação tem que estar perto do nível da voz.
  const floor = sorted[Math.floor(n * 0.05)];
  const thr = Math.max(floor + 6, Math.min(floor + 12, sorted[Math.floor(n * 0.9)] - 12));
  const ms = (i) => Math.round((i * F * 1000) / SR);
  // Lacunas entre palavras (com uma folga de 80 ms para não pegar o fim/começo delas).
  const gaps = [];
  let t = 0;
  for (const w of words) {
    if (w.start - t > minMs && w.start - t < 3000) gaps.push([t + 80, w.start - 80]);
    t = Math.max(t, w.end);
  }

  const out = [];
  for (const [a, b] of gaps) {
    let run = null;
    const flush = (end) => {
      if (run !== null && end - run >= minMs && end - run <= 1500) out.push({ text: '[hesitação]', start: Math.max(0, run - 40), end: end + 40, hes: true });
      run = null;
    };
    for (let i = Math.floor((a * SR) / 1000 / F); i < Math.min(n, Math.ceil((b * SR) / 1000 / F)); i++) {
      if (db[i] > thr) run ??= ms(i);
      else flush(ms(i));
    }
    flush(Math.min(b, ms(n)));
  }

  // Som contínuo e estável ("éeeee", "hmmmm", "aaaa"), mesmo dentro de uma palavra: a transcrição costuma
  // esticar a palavra vizinha por cima da hesitação, então não dá pra depender só das lacunas.
  // Fala normal sobe e desce de volume várias vezes por segundo (sílabas); vogal arrastada fica plana.
  const H = 10; // meia janela: 200 ms para cada lado
  const steady = new Uint8Array(n);
  for (let i = H; i < n - H; i++) {
    let sum = 0;
    let sq = 0;
    let ok = true;
    for (let j = i - H; j <= i + H; j++) {
      if (db[j] <= thr) {
        ok = false;
        break;
      }
      sum += db[j];
      sq += db[j] * db[j];
    }
    if (!ok) continue;
    const m = sum / (2 * H + 1);
    steady[i] = Math.sqrt(Math.max(0, sq / (2 * H + 1) - m * m)) < 2.5 ? 1 : 0;
  }
  for (let i = 0; i < n; i++) {
    if (!steady[i]) continue;
    let j = i;
    while (j < n && steady[j]) j++;
    // O centro da janela andou (j - i) quadros; o som estável vai meia janela além de cada ponta.
    const a = ms(Math.max(0, i - H));
    const b = ms(Math.min(n, j + H));
    if (b - a >= 500 && b - a <= 4000) out.push({ text: '[hesitação]', start: a, end: b, hes: true });
    i = j;
  }

  // Junta hesitações que se sobrepõem.
  out.sort((x, y) => x.start - y.start);
  const merged = [];
  for (const h of out) {
    const last = merged[merged.length - 1];
    if (last && h.start <= last.end) last.end = Math.max(last.end, h.end);
    else merged.push({ ...h });
  }
  return merged;
}

// Vícios de linguagem mais comuns em português. "é" sozinho fica de fora (é verbo);
// "éé", "ééé" e variações alongadas entram.
// Lista padrão (editável no Estúdio). Pode ter expressões com mais de uma palavra, como "tipo assim".
export const DEFAULT_FILLERS = 'né, tipo, tipo assim, hum, hm, hmm, hã, ãh, ahn, ah, eh, uh, uhm, aham, então né';
export const parseFillers = (text) => [...new Set(String(text).split(/[,;\n]/).map((x) => norm(x.trim())).filter(Boolean))];
export const norm = (t) => t.toLowerCase().normalize('NFC').replace(/[.,!?;:"'“”…()\-]/g, '');
export function isFiller(text, list = parseFillers(DEFAULT_FILLERS)) {
  const w = norm(text);
  if (!w) return false;
  // Variações esticadas: "éee", "aaaa", "ooo", "ããã", "hmmm", "ahhh", "uhum"...
  return list.includes(w) || /^h*([aeiouáéíóúâêôãõ])\1+h*$/.test(w) || /^(éh+|é+e+|e+h+|a+h+|o+h+|h+m+|hu+m+|m{2,}|uh+u*m+)$/.test(w);
}

/** Sugestão de vício: palavra da lista, variação esticada ou lacuna com voz. */
export function isSuggested(w, list) {
  return !!w.hes || isFiller(w.text, list);
}

/** Trechos a manter (ms) depois de tirar as palavras marcadas. Junta cortes vizinhos. */
export function keepClips(words, duration, minLen = 120) {
  const cuts = words.filter((w) => w.cut).map((w) => [w.start, w.end]).sort((a, b) => a[0] - b[0]);
  const clips = [];
  let t = 0;
  for (const [s, e] of cuts) {
    if (s - t >= minLen) clips.push({ start: t, end: s });
    t = Math.max(t, e);
  }
  if (duration - t >= minLen) clips.push({ start: t, end: duration });
  return clips;
}
