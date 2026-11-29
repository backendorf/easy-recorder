// Corte exato com ffmpeg.wasm (núcleo de uma thread: não precisa de COOP/COEP), num worker próprio.
// Corta pelos tempos e junta os trechos mantidos, recodificando: o corte cai no ponto pedido, sem tocar o vídeo.
const CORE = 'https://cdn.jsdelivr.net/npm/@ffmpeg/core@0.12.6/dist/umd';

async function fetchOk(url) {
  const r = await fetch(url);
  if (!r.ok) throw new Error(`não consegui baixar ${url.split('/').pop()} (${r.status})`);
  return r;
}

// Worker próprio, criado de um blob com o código do núcleo do ffmpeg + o nosso protocolo. Sem script de outro
// domínio nem blob dentro de blob: funciona no Cloudflare e abrindo o arquivo direto (file://). Não trava a página.
const WORKER = `
let core;
const reply = (id, result, transfer) => self.postMessage({ id, result }, transfer || []);
self.onmessage = async ({ data: { id, type, args } }) => {
  try {
    if (type === 'load') {
      // O código do núcleo já vem colado no começo deste worker, e o wasm chega como bytes:
      // nada de importScripts/fetch de blob (em file:// a origem é "null" e o Chrome bloqueia).
      core = await self.createFFmpegCore({ wasmBinary: args.wasm });
      core.setLogger(() => {});
      core.setProgress((p) => self.postMessage({ type: 'progress', progress: p.progress, time: p.time }));
      return reply(id, true);
    }
    if (type === 'write') { core.FS.writeFile(args.path, args.data); return reply(id, true); }
    if (type === 'exec') { core.exec(...args.args); const ret = core.ret; core.reset(); return reply(id, ret); }
    if (type === 'read') { const d = core.FS.readFile(args.path); return reply(id, d, [d.buffer]); }
    if (type === 'delete') { try { core.FS.unlink(args.path); } catch (e) {} return reply(id, true); }
  } catch (e) {
    self.postMessage({ id, error: String((e && e.message) || e) });
  }
};`;

class FFmpegWorker {
  constructor(coreCode) {
    this.w = new Worker(URL.createObjectURL(new Blob([coreCode, '\n', WORKER], { type: 'text/javascript' })));
    this.n = 0;
    this.wait = new Map();
    this.onProgress = null;
    this.w.onmessage = ({ data }) => {
      if (data.type === 'progress') return this.onProgress?.(data);
      const p = this.wait.get(data.id);
      if (!p) return;
      this.wait.delete(data.id);
      if (data.error) p.reject(new Error(data.error));
      else p.resolve(data.result);
    };
    this.w.onerror = (e) => {
      for (const p of this.wait.values()) p.reject(new Error(e.message || 'o ffmpeg parou'));
      this.wait.clear();
    };
  }
  call(type, args, transfer) {
    return new Promise((resolve, reject) => {
      const id = ++this.n;
      this.wait.set(id, { resolve, reject });
      this.w.postMessage({ id, type, args }, transfer || []);
    });
  }
  writeFile(path, data) { return this.call('write', { path, data }, [data.buffer]); }
  exec(args) { return this.call('exec', { args }); }
  readFile(path) { return this.call('read', { path }); }
  deleteFile(path) { return this.call('delete', { path }); }
}

let ffPromise = null;
async function getFFmpeg(onStatus) {
  ffPromise ??= (async () => {
    onStatus({ phase: 'load' });
    const [code, wasm] = await Promise.all([fetchOk(`${CORE}/ffmpeg-core.js`).then((r) => r.text()), fetchOk(`${CORE}/ffmpeg-core.wasm`).then((r) => r.arrayBuffer())]);
    const ff = new FFmpegWorker(code);
    await ff.call('load', { wasm }, [wasm]);
    return ff;
  })().catch((e) => {
    ffPromise = null;
    throw e;
  });
  return ffPromise;
}

const sec = (ms) => (ms / 1000).toFixed(3);

/** Mantém só os trechos `clips` ([{ start, end }] em ms) do vídeo. onStatus recebe { phase, progress }. */
export async function cutExact(blob, clips, onStatus = () => {}) {
  const ff = await getFFmpeg(onStatus);
  const total = clips.reduce((a, c) => a + c.end - c.start, 0) / 1000;
  ff.onProgress = ({ progress, time }) => onStatus({ phase: 'cut', progress: Math.min(1, Math.max(0, time > 0 ? time / 1e6 / total : progress || 0)) });
  onStatus({ phase: 'cut', progress: 0 });
  try {
    await ff.writeFile('in.mp4', new Uint8Array(await blob.arrayBuffer()));
    const parts = clips.map(
      (c, i) =>
        `[0:v]trim=start=${sec(c.start)}:end=${sec(c.end)},setpts=PTS-STARTPTS[v${i}];` +
        `[0:a]atrim=start=${sec(c.start)}:end=${sec(c.end)},asetpts=PTS-STARTPTS[a${i}];`,
    );
    const filter = `${parts.join('')}${clips.map((_, i) => `[v${i}][a${i}]`).join('')}concat=n=${clips.length}:v=1:a=1[v][a]`;
    const code = await ff.exec([
      '-i', 'in.mp4', '-filter_complex', filter, '-map', '[v]', '-map', '[a]',
      '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '20', '-pix_fmt', 'yuv420p',
      '-c:a', 'aac', '-b:a', '192k', '-movflags', '+faststart', 'out.mp4',
    ]);
    if (code !== 0) throw new Error(`o ffmpeg falhou (código ${code})`);
    const data = await ff.readFile('out.mp4');
    return new Blob([data.buffer], { type: 'video/mp4' });
  } finally {
    ff.onProgress = null;
    await ff.deleteFile('in.mp4').catch(() => {});
    await ff.deleteFile('out.mp4').catch(() => {});
  }
}

/** Áudio do vídeo em mono 16 kHz (Float32Array), lido do arquivo pelo ffmpeg: segundos, não a duração do vídeo. */
export async function extractAudio(blob, onStatus = () => {}) {
  const ff = await getFFmpeg(onStatus);
  try {
    await ff.writeFile('a.in', new Uint8Array(await blob.arrayBuffer()));
    const code = await ff.exec(['-i', 'a.in', '-vn', '-ac', '1', '-ar', '16000', '-f', 'f32le', 'a.raw']);
    if (code !== 0) throw new Error(`o ffmpeg falhou ao ler o áudio (código ${code})`);
    const data = await ff.readFile('a.raw');
    const audio = new Float32Array(data.buffer, data.byteOffset, Math.floor(data.byteLength / 4));
    return { audio: new Float32Array(audio), duration: audio.length / 16000 };
  } finally {
    await ff.deleteFile('a.in').catch(() => {});
    await ff.deleteFile('a.raw').catch(() => {});
  }
}
