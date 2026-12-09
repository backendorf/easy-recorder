// Testes da ordem invertida (swap) dos layouts. Rodar: node tests/layouts.test.mjs
import assert from 'node:assert/strict';
import { computeLayout, computeVerticalLayout } from '../src/js/layouts.js';

const opts = { width: 1920, height: 1080, framed: true };

// Lado a lado: normal = tela à esquerda; swap = câmera à esquerda, mesmos tamanhos e mesmo conjunto.
const n = computeLayout('split', opts);
const s = computeLayout('split', { ...opts, swap: true });
assert.ok(n.screen.x < n.cam.x, 'normal: tela à esquerda');
assert.ok(s.cam.x < s.screen.x, 'swap: câmera à esquerda');
assert.equal(s.screen.w, n.screen.w);
assert.equal(s.cam.w, n.cam.w);
assert.equal(s.cam.x, n.screen.x, 'o conjunto continua no mesmo lugar');
assert.equal(s.screen.x + s.screen.w, n.cam.x + n.cam.w);

// Tela + câmera: a bolha vai para o canto do outro lado.
const bn = computeLayout('bubble', { ...opts, corner: 'br' });
const bs = computeLayout('bubble', { ...opts, corner: 'br', swap: true });
assert.deepEqual(bs, computeLayout('bubble', { ...opts, corner: 'bl' }), 'br vira bl');
assert.deepEqual(computeLayout('bubble', { ...opts, corner: 'tl', swap: true }), computeLayout('bubble', { ...opts, corner: 'tr' }), 'tl vira tr');
assert.deepEqual(bs.screen, bn.screen);

// Só tela / só câmera: swap não muda nada.
for (const id of ['screen', 'cam']) assert.deepEqual(computeLayout(id, { ...opts, swap: true }), computeLayout(id, opts), id);

// Vertical: normal = tela em cima; swap = câmera em cima.
const v = { width: 1080, height: 1920 };
for (const id of ['split', 'bubble']) {
  const a = computeVerticalLayout(id, v);
  const b = computeVerticalLayout(id, { ...v, swap: true });
  assert.ok(a.screen.y < a.cam.y, `${id} normal: tela em cima`);
  assert.ok(b.cam.y < b.screen.y, `${id} swap: câmera em cima`);
  assert.equal(b.cam.y, a.screen.y, `${id}: o conjunto continua no mesmo lugar`);
  assert.ok(Math.abs(b.screen.y + b.screen.h - (a.cam.y + a.cam.h)) <= 1, `${id}: mesma base`);
}

console.log('layouts: ok');
