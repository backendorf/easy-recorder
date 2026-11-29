// Onda de áudio da revisão (wavesurfer.js + plugin de regiões), carregada do CDN quando precisa.
// Cada trecho marcado para cortar é uma região: arraste as bordas para ajustar, ou arraste na onda para criar uma.
const WS = 'https://cdn.jsdelivr.net/npm/wavesurfer.js@7/dist/wavesurfer.esm.js';
const RG = 'https://cdn.jsdelivr.net/npm/wavesurfer.js@7/dist/plugins/regions.esm.js';

const CUT = 'rgba(244, 63, 94, 0.35)'; // rose-500
let ws = null;
let regions = null;
let key = '';
let handlers = {};
let syncing = false;
let loading = null;

/** Mostra a onda (picos já calculados) e as regiões. handlers: { onChange(id, start, end), onCreate(start, end), onClick(id) } (ms). */
export async function showWave(container, peaks, durationMs, cuts, h) {
  handlers = h;
  const k = `${durationMs}|${peaks.length}`;
  if (loading) await loading; // outra chamada já está criando a onda
  if (!ws || key !== k) {
    let done;
    loading = new Promise((r) => (done = r));
    try {
    const [{ default: WaveSurfer }, { default: RegionsPlugin }] = await Promise.all([import(WS), import(RG)]);
    ws?.destroy();
    key = k;
    ws = WaveSurfer.create({
      container, height: 72, waveColor: '#52525b', progressColor: '#52525b', cursorColor: '#fafafa', cursorWidth: 1,
      barWidth: 2, barGap: 1, barRadius: 2, normalize: true, interact: true, dragToSeek: false,
      peaks: [peaks], duration: durationMs / 1000,
    });
    regions = ws.registerPlugin(RegionsPlugin.create());
    regions.enableDragSelection({ color: CUT });
    regions.on('region-updated', (r) => !syncing && handlers.onChange?.(r.id, r.start * 1000, r.end * 1000));
    regions.on('region-created', (r) => {
      if (syncing) return;
      // Região nova feita arrastando na onda: vira um corte manual (o app recria com o id certo).
      const { start, end } = r;
      r.remove();
      if (end - start > 0.05) handlers.onCreate?.(start * 1000, end * 1000);
    });
    regions.on('region-clicked', (r, e) => {
      e.stopPropagation();
      handlers.onClick?.(r.id);
    });
    ws.on('interaction', (t) => handlers.onSeek?.(t * 1000));
    } finally {
      loading = null;
      done();
    }
  }
  syncRegions(cuts);
}

// Deixa as regiões iguais à seleção: cria, move e remove pelo id.
function syncRegions(cuts) {
  if (!regions) return;
  syncing = true;
  try {
    const want = new Map(cuts.map((c) => [c.id, c]));
    for (const r of regions.getRegions()) {
      const c = want.get(r.id);
      if (!c) r.remove();
      else {
        if (Math.abs(r.start * 1000 - c.start) > 1 || Math.abs(r.end * 1000 - c.end) > 1) r.setOptions({ start: c.start / 1000, end: c.end / 1000 });
        want.delete(r.id);
      }
    }
    for (const c of want.values()) regions.addRegion({ id: c.id, start: c.start / 1000, end: c.end / 1000, color: CUT, drag: true, resize: true });
  } finally {
    syncing = false;
  }
}

export function setWaveTime(ms) {
  if (ws) ws.setTime(ms / 1000);
}

export function destroyWave() {
  ws?.destroy();
  ws = null;
  regions = null;
  key = '';
}
