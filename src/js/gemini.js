// Gemini, chamado direto do navegador com a chave do próprio usuário (sem servidor):
// transcrição (envia o áudio, em blocos) e título/descrição (envia só o texto).

/** Lista os modelos que a sua chave pode usar para gerar texto. */
export async function listModels(key) {
  const out = [];
  let page = '';
  for (let k = 0; k < 5; k++) {
    const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models?pageSize=200${page ? `&pageToken=${page}` : ''}`, {
      headers: { 'x-goog-api-key': key },
    });
    const data = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(data?.error?.message || `erro ${r.status}`);
    for (const m of data.models || []) {
      if (!(m.supportedGenerationMethods || []).includes('generateContent')) continue;
      const id = m.name.replace(/^models\//, '');
      if (!/gemini/i.test(id) || /embedding|image|tts|audio|live|vision/i.test(id)) continue;
      out.push({ id, label: m.displayName && m.displayName !== id ? `${m.displayName} (${id})` : id });
    }
    page = data.nextPageToken;
    if (!page) break;
  }
  return out;
}

export async function suggestTitle(key, transcript, chosen = '') {
  const prompt = `Você escreve para YouTube em português do Brasil. A partir da transcrição abaixo, sugira:
- "title": um título chamativo e fiel ao conteúdo, com no máximo 70 caracteres, sem clickbait enganoso;
- "description": uma descrição de 2 a 3 parágrafos curtos, que resuma o vídeo e convide a assistir, seguida de 3 a 5 hashtags relevantes.
Responda só com JSON no formato {"title": "...", "description": "..."}.

Transcrição:
"""${transcript.slice(0, 30000)}"""`;
  const out = await generateJson(key, chosen, [{ text: prompt }], { temperature: 0.7 });
  return { title: String(out.title || '').trim(), description: String(out.description || '').trim() };
}

// Modelos do "Automático": vêm da lista real da sua chave (models.list), nunca de nomes fixos.
// Ordem: Flash → Flash-Lite → o resto; versões mais novas primeiro; sem "preview"/"exp" antes dos estáveis.
const RETRY = [2000, 5000, 10000, 20000];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const usedModel = { last: '' };
let autoCache = { key: '', models: null };

const modelVersion = (id) => Number((id.match(/gemini-(\d+(?:\.\d+)?)/) || [])[1] || 0);
export function rankModels(ids) {
  const ver = modelVersion;
  const tier = (id) => (/flash-lite/.test(id) ? 1 : /flash/.test(id) ? 0 : 2); // Flash primeiro (texto melhor), Lite de reserva
  const unstable = (id) => (/preview|exp/.test(id) ? 1 : 0);
  return [...ids].sort((x, y) => tier(x) - tier(y) || unstable(x) - unstable(y) || ver(y) - ver(x) || x.localeCompare(y));
}

async function autoModels(key) {
  if (autoCache.key !== key || !autoCache.models) {
    let ids = [];
    try {
      ids = (await listModels(key)).map((m) => m.id).filter((id) => !/pro|thinking|nano|gemma/i.test(id));
    } catch (e) {
      console.warn('Não consegui listar os modelos; usando os nomes padrão.', e);
    }
    autoCache = { key, models: ids.length ? rankModels(ids).slice(0, 4) : ['gemini-flash-latest', 'gemini-3.5-flash-lite', 'gemini-flash-lite-latest'] };
  }
  return autoCache.models;
}

// O que cada modelo aceitou da última vez (fica no navegador): evita repetir o mesmo erro em todo bloco.
const CFG_KEY = 'easy-recorder:gemini-cfg';
function loadCfg(model) {
  try {
    return JSON.parse(localStorage.getItem(CFG_KEY) || '{}')[model] || null;
  } catch {
    return null;
  }
}
function saveCfg(model, cfg) {
  try {
    const all = JSON.parse(localStorage.getItem(CFG_KEY) || '{}');
    if (JSON.stringify(all[model]) === JSON.stringify(cfg)) return;
    all[model] = cfg;
    localStorage.setItem(CFG_KEY, JSON.stringify(all));
  } catch {
    /* sem armazenamento: só não lembra */
  }
}

// Espera o Gemini responder; só aborta se passar de 5 min (aí sim conta como falha). Nunca reenvia com pedido pendente.
const TIMEOUT = 300000;

// Chama generateContent. Sobrecarga (429/5xx/sem resposta): novas tentativas com espera crescente.
// 400 (argumento inválido): tira uma opção por vez (pensar → tipo de resposta → temperatura) e manda de novo;
// se nem o pedido mínimo passar, vai para o próximo modelo. Cada tentativa aparece no console.
async function generateJson(key, chosen, parts, generationConfig, onEvent = () => {}, signal, { json = true } = {}) {
  const models = chosen ? [chosen, ...(await autoModels(key)).filter((m) => m !== chosen)] : await autoModels(key);
  let last;
  for (const [mi, model] of models.entries()) {
    if (mi > 0) onEvent({ type: 'fallback', model });
    // Opções que podem ser tiradas se o modelo recusar (400).
    // "Pensar" desligado/mínimo deixa bem mais rápido. Cada modelo aceita uma coisa: a 2.x usa thinkingBudget 0,
    // a 3.x usa thinkingLevel ("minimal" em alguns, só "low" em outros). Tenta em ordem e lembra o que funcionou.
    const levels = !/flash/i.test(model) ? [] : modelVersion(model) >= 3 ? ['minimal', 'low'] : ['budget0'];
    const saved = loadCfg(model);
    const opts = {
      thinkingIdx: saved ? levels.indexOf(saved.thinking) : 0, // -1 = sem thinkingConfig
      mime: saved ? saved.mime : true,
      temperature: saved ? saved.temperature && 'temperature' in generationConfig : 'temperature' in generationConfig,
    };
    if (opts.thinkingIdx >= levels.length) opts.thinkingIdx = -1;
    for (let attempt = 0; ; ) {
      if (signal?.aborted) throw new Error('cancelado');
      const config = { ...generationConfig };
      if (!opts.temperature) delete config.temperature;
      if (opts.mime) config.responseMimeType = json ? 'application/json' : 'text/plain';
      const level = levels[opts.thinkingIdx];
      if (level) config.thinkingConfig = level === 'budget0' ? { thinkingBudget: 0 } : { thinkingLevel: level };
      const ctrl = new AbortController();
      const onAbort = () => ctrl.abort();
      signal?.addEventListener('abort', onAbort);
      const timer = setTimeout(() => ctrl.abort(), TIMEOUT);
      let r;
      console.info(`Gemini → ${model}`, { generationConfig: config });
      try {
        r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-goog-api-key': key },
          body: JSON.stringify({ contents: [{ role: 'user', parts }], ...(Object.keys(config).length ? { generationConfig: config } : {}) }),
          signal: ctrl.signal,
        });
      } catch (e) {
        if (signal?.aborted) throw new Error('cancelado');
        const msg = ctrl.signal.aborted ? `sem resposta em ${TIMEOUT / 60000} min` : 'sem conexão com o Gemini';
        r = { ok: false, status: 0, headers: new Headers(), json: async () => ({ error: { message: msg } }) };
      } finally {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
      }
      const data = await r.json().catch(() => ({}));
      const msg = data?.error?.message || `erro ${r.status}`;
      if (r.ok) {
        const text = data?.candidates?.[0]?.content?.parts?.map((p) => p.text).join('') || '';
        usedModel.last = model;
        saveCfg(model, { thinking: level || 'none', mime: opts.mime, temperature: opts.temperature });
        if (!json) return text;
        try {
          return JSON.parse(text.replace(/^```(?:json)?|```$/g, '').trim());
        } catch {
          throw new Error('o Gemini respondeu num formato inesperado');
        }
      }
      console.warn(`Gemini ✗ ${model} ${r.status}: ${msg}`);
      last = new Error(`${msg} (modelo ${model})`);
      if (r.status === 404 || r.status === 403) break; // modelo indisponível para a chave: próximo
      if (r.status === 400) {
        // Erro de "pensar": tenta o próximo nível (minimal → low → sem). Outro 400: tira opções uma a uma.
        if (opts.thinkingIdx >= 0) {
          opts.thinkingIdx = opts.thinkingIdx + 1 < levels.length && /think/i.test(msg) ? opts.thinkingIdx + 1 : -1;
          console.info(`Gemini: tentando ${model} com pensar = ${levels[opts.thinkingIdx] || 'padrão'}`);
          continue;
        }
        const drop = ['mime', 'temperature'].find((k) => opts[k]);
        if (drop) {
          opts[drop] = false;
          console.info(`Gemini: tentando ${model} sem "${drop}"`);
          continue;
        }
        break; // nem o pedido mínimo passou: próximo modelo
      }
      if ([0, 429, 500, 502, 503, 504].includes(r.status)) {
        if (attempt >= RETRY.length) break;
        const ra = Number(r.headers.get('retry-after'));
        const wait = Number.isFinite(ra) && ra > 0 ? Math.min(60000, ra * 1000) : RETRY[attempt];
        attempt++;
        onEvent({ type: 'retry', model, wait, attempt });
        await sleep(wait);
        continue;
      }
      throw last;
    }
  }
  throw new Error(`não consegui usar o Gemini: ${last?.message || 'sem resposta'}. Os trechos já transcritos ficam guardados.`);
}

/** Transcreve um bloco de áudio (WAV em base64). Tempos em segundos, relativos ao bloco. */
export async function transcribeChunk(key, chosen, wavBase64, seconds, fillers, onEvent, signal) {
  // Resposta compacta (uma linha por palavra) em vez de JSON: bem menos texto para o modelo gerar.
  const prompt = `Transcreva este áudio em português do Brasil, palavra por palavra, de forma LITERAL.
Não limpe a fala: escreva todas as hesitações e vícios exatamente como soam, por exemplo "éé", "éee", "hmm", "ahn", "aaa", "ooo", "né", "tipo".
Vícios que o autor quer encontrar: ${fillers}.
Formato da resposta: só linhas, uma por palavra ou hesitação, assim:
palavra|início|fim|v
- início e fim em segundos com 2 casas, contados do começo deste áudio (duração: ${seconds.toFixed(1)} s);
- a última coluna é "v" se for vício de linguagem ou hesitação, ou vazia se não for.
Exemplo:
Olá|0.12|0.48|
éee|0.60|1.35|v
pessoal|1.40|1.92|
Sem nenhum outro texto. Se não houver fala, responda vazio.`;
  const text = await generateJson(key, chosen, [{ inlineData: { mimeType: 'audio/wav', data: wavBase64 } }, { text: prompt }], {
    temperature: 0,
  }, onEvent, signal, { json: false });
  return parseWords(text);
}

/** Lê as linhas "palavra|início|fim|v" (tolerante a espaços, vírgula decimal, "s" e linhas estranhas). */
export function parseWords(text) {
  const out = [];
  for (const raw of String(text || '').replace(/```[a-z]*/gi, '').split(/\r?\n/)) {
    const cols = raw.split('|').map((c) => c.trim());
    if (cols.length < 3 || !cols[0]) continue;
    const num = (c) => Number(String(c).replace(',', '.').replace(/[^\d.]/g, ''));
    const start = num(cols[1]);
    const end = num(cols[2]);
    if (!Number.isFinite(start) || !Number.isFinite(end) || cols[1] === '') continue;
    out.push({ text: cols[0], start, end: Math.max(start, end), filler: /^v/i.test(cols[3] || '') });
  }
  return out;
}
