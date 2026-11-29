// Testes das funções puras do corte de vícios. Rodar: node tests/transcribe.test.mjs
import assert from 'node:assert/strict';
import { keepClips, isFiller, isSuggested, hesitations, parseFillers, DEFAULT_FILLERS } from '../src/js/transcribe.js';

// keepClips: mantém tudo, menos as palavras selecionadas.
const W = (start, end, cut) => ({ text: 'x', start, end, cut });
assert.deepEqual(keepClips([W(0, 500, false), W(500, 900, false)], 2000), [{ start: 0, end: 2000 }], 'nada selecionado = vídeo inteiro');
assert.deepEqual(keepClips([W(1000, 1300, true)], 5000), [{ start: 0, end: 1000 }, { start: 1300, end: 5000 }], 'corta só o selecionado');
assert.deepEqual(keepClips([W(1000, 1300, true), W(1300, 1500, true)], 5000), [{ start: 0, end: 1000 }, { start: 1500, end: 5000 }], 'cortes vizinhos se juntam');
assert.deepEqual(keepClips([W(0, 400, true), W(4900, 5000, true)], 5000), [{ start: 400, end: 4900 }], 'cortes nas pontas');
assert.deepEqual(keepClips([W(2000, 2500, true), W(1000, 1200, true)], 3000), [{ start: 0, end: 1000 }, { start: 1200, end: 2000 }, { start: 2500, end: 3000 }], 'fora de ordem');
// O que fica é sempre o complemento: soma mantida + soma cortada = duração.
const ws = [W(200, 400, true), W(800, 1100, true), W(1100, 1150, false), W(2000, 2600, true)];
const kept = keepClips(ws, 3000).reduce((a, c) => a + c.end - c.start, 0);
assert.equal(kept, 3000 - 200 - 300 - 600, 'mantido = duração - cortado');

// Vícios
const list = parseFillers(DEFAULT_FILLERS);
for (const w of ['né', 'Tipo,', 'éee', 'hmmmm', 'aaaaaa', 'oooooo', 'ããã', 'uhum']) assert.ok(isFiller(w, list), w);
for (const w of ['é', 'um', 'casa', 'eu', 'oi', 'então']) assert.ok(!isFiller(w, list), w);

// Hesitações: voz numa lacuna curta entre palavras vira [hesitação]; silêncio não.
const SR = 16000;
const audio = new Float32Array(SR * 4).map(() => (Math.random() - 0.5) * 0.002); // ruído baixo
for (let i = SR * 1.2; i < SR * 1.8; i++) audio[i] = Math.sin(i / 10) * 0.3; // "éee" de 1,2 a 1,8 s
const fala = (i) => Math.sin(i / 10) * 0.3 * (0.15 + 0.85 * Math.abs(Math.sin((Math.PI * 5 * i) / SR)));
for (let i = 0; i < SR * 1; i++) audio[i] = fala(i); // palavra de 0 a 1 s
for (let i = SR * 2.2; i < SR * 4; i++) audio[i] = fala(i); // palavra de 2,2 a 4 s
const words = [{ text: 'oi', start: 0, end: 1000 }, { text: 'gente', start: 2200, end: 4000 }];
const h = hesitations(audio, words, 4000);
assert.equal(h.length, 1, 'uma hesitação');
assert.ok(h[0].start >= 1100 && h[0].start <= 1250 && h[0].end >= 1750 && h[0].end <= 1900, JSON.stringify(h));
assert.equal(hesitations(audio.map((x, i) => (i > SR * 1.05 && i < SR * 2.15 ? 0.0005 : x)), words, 4000).length, 0, 'silêncio não é hesitação');

console.log('ok: todos os testes passaram');

// Som arrastado dentro de uma "palavra" (o Whisper esticou a palavra por cima): fala modulada vs vogal estável.
{
  const SR = 16000;
  const a = new Float32Array(SR * 5).map(() => (Math.random() - 0.5) * 0.002);
  const speech = (i) => Math.sin(i / 10) * 0.3 * (0.15 + 0.85 * Math.abs(Math.sin((Math.PI * 5 * i) / SR))); // sílabas ~5/s
  for (let i = 0; i < SR * 2; i++) a[i] = speech(i);
  for (let i = SR * 2; i < SR * 3; i++) a[i] = Math.sin(i / 10) * 0.25; // "éeeee" de 2 a 3 s
  for (let i = SR * 3; i < SR * 5; i++) a[i] = speech(i);
  const ws = [{ text: 'este', start: 0, end: 3000 }, { text: 'vídeo', start: 3000, end: 5000 }];
  const hs = hesitations(a, ws, 5000);
  assert.equal(hs.length, 1, 'acha a vogal arrastada: ' + JSON.stringify(hs));
  assert.ok(hs[0].start >= 1800 && hs[0].start <= 2200 && hs[0].end >= 2800 && hs[0].end <= 3200, JSON.stringify(hs));
  const only = new Float32Array(SR * 5).map((_, i) => speech(i));
  assert.equal(hesitations(only, [{ text: 'fala', start: 0, end: 5000 }], 5000).length, 0, 'fala normal não vira hesitação');
}
console.log('ok: hesitação arrastada');

// snapEdges: a borda vai para o ponto mais silencioso perto do tempo do Whisper.
{
  const { snapEdges, energyDb } = await import('../src/js/transcribe.js');
  const SR = 16000;
  const a = new Float32Array(SR * 3);
  for (let i = 0; i < SR * 3; i++) a[i] = i > SR * 1.0 && i < SR * 2.0 ? Math.sin(i / 10) * 0.3 : (Math.random() - 0.5) * 0.001; // som de 1,0 a 2,0 s
  const db = energyDb(a);
  const r = snapEdges(1150, 1850, db); // Whisper "atrasou" o começo e "adiantou" o fim
  assert.ok(r.start <= 1010 && r.start >= 950 && r.end >= 1990 && r.end <= 2060, JSON.stringify(r));
}
console.log('ok: bordas ajustadas');

// splitPoints: divide a cada ~2 min, no ponto mais silencioso perto da marca.
{
  const { splitPoints } = await import('../src/js/transcribe.js');
  const db = new Float32Array(30000).fill(-20); // 300 s de "fala"
  db[12200] = -60; // silêncio em 122 s
  const p = splitPoints(db, 300000);
  assert.deepEqual(p.slice(0, 2), [0, 122000], JSON.stringify(p));
  assert.equal(p[p.length - 1], 300000);
  assert.equal(p.length, 4); // 0, ~120, ~240, 300
}
console.log('ok: blocos');

// parseWords: lê "palavra|início|fim|v", tolerante.
{
  const { parseWords } = await import('../src/js/gemini.js');
  const w = parseWords('```\nOlá|0.12|0.48|\néee | 0,60 | 1.35s | v\nlixo sem barras\npessoal|1.40|1.92\n|1|2|\n```');
  assert.deepEqual(w, [
    { text: 'Olá', start: 0.12, end: 0.48, filler: false },
    { text: 'éee', start: 0.6, end: 1.35, filler: true },
    { text: 'pessoal', start: 1.4, end: 1.92, filler: false },
  ]);
}
console.log('ok: formato compacto');

// Alinhamento: tempos do Gemini errados (até ±0,4 s, com deriva) voltam para a fala real.
{
  const { alignWords, energyDb, voiceThreshold, sanitizeTimes } = await import('../src/js/transcribe.js');
  const SR = 16000;
  // Fala real: "oi" 0,50–0,80 · pausa · "né" 1,40–1,65 · pausa · "pessoal" 2,30–3,00 · pausa · "tipo" 3,60–3,90
  const truth = [['oi', 500, 800], ['né', 1400, 1650], ['pessoal', 2300, 3000], ['tipo', 3600, 3900]];
  const a = new Float32Array(SR * 4.5).map(() => (Math.random() - 0.5) * 0.002);
  for (const [, s, e] of truth) for (let i = (s * SR) / 1000; i < (e * SR) / 1000; i++) a[i] = Math.sin(i / 9) * 0.3;
  const db = energyDb(a);
  const gem = [
    { text: 'oi', start: 0.2, end: 0.55 }, { text: 'né', start: 1.0, end: 1.3, filler: true },
    { text: 'pessoal', start: 2.6, end: 3.3 }, { text: 'tipo', start: 4.0, end: 4.4 },
  ];
  const ws = alignWords(sanitizeTimes(gem, 4500), db, 0, 4500, voiceThreshold(db));
  ws.forEach((w, i) => {
    const [, s, e] = truth[i];
    assert.ok(Math.abs(w.start - s) <= 40 && Math.abs(w.end - e) <= 40, `${w.text}: ${w.start}-${w.end} (real ${s}-${e})`);
  });
  // sanitizeTimes: tempos além do bloco são encolhidos; fora de ordem viram crescentes.
  const sz = sanitizeTimes([{ text: 'a', start: 5, end: 10 }, { text: 'b', start: 20, end: 30 }], 15000);
  assert.ok(sz[1].end <= 15000 && sz[0].start < sz[1].start, JSON.stringify(sz));
}
console.log('ok: alinhamento com o áudio');
