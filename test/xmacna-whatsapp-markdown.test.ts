import assert from 'node:assert/strict';
import { test } from 'node:test';

import { whatsappParaMarkdown } from '../src/api/integrations/chatbot/chatwoot/utils/whatsapp-markdown';

// xmacna/elysium#1814 (MV, conversa 711): link do book com dois sublinhados virou asteriscos no Portal.
test('preserva sublinhados dentro de URL', () => {
  const url = 'https://exemplo.com/books/catalogo_atacado_2026_v2.pdf';
  assert.equal(whatsappParaMarkdown(`Segue o book: ${url}`), `Segue o book: ${url}`);
});

test('preserva asterisco e til dentro de URL', () => {
  const t = 'veja https://x.com/a*b*c e https://y.com/~user/~x~';
  assert.equal(whatsappParaMarkdown(t), t);
});

test('URL entre formatações e no fim de frase', () => {
  assert.equal(
    whatsappParaMarkdown('_atenção_ link: https://a.com/x_y_z. *fim*'),
    '*atenção* link: https://a.com/x_y_z. **fim**',
  );
});

test('formatação normal continua convertida', () => {
  assert.equal(whatsappParaMarkdown('*negrito* _itálico_ ~riscado~'), '**negrito** *itálico* ~~riscado~~');
});

test('não converte marcadores com espaço nas pontas nem atravessa linha', () => {
  assert.equal(whatsappParaMarkdown('a _ b _ c'), 'a _ b _ c');
  assert.equal(whatsappParaMarkdown('_a\nb_'), '_a\nb_');
});

test('texto vazio ou nulo passa direto', () => {
  assert.equal(whatsappParaMarkdown(''), '');
  assert.equal(whatsappParaMarkdown(undefined), undefined);
});

// Revisão independente (#25): formatação que envolve o link continua convertida como antes.
test('formatação colada ou em volta da URL', () => {
  assert.equal(whatsappParaMarkdown('*https://a.com*'), '**https://a.com**');
  assert.equal(whatsappParaMarkdown('_veja https://a.com/x_y_'), '*veja https://a.com/x_y*');
  assert.equal(whatsappParaMarkdown('*veja https://a.com/a_b_c agora*'), '**veja https://a.com/a_b_c agora**');
  assert.equal(whatsappParaMarkdown('~riscado https://a.com/t~'), '~~riscado https://a.com/t~~');
});

test('parêntese que faz parte da URL fica nela', () => {
  assert.equal(whatsappParaMarkdown('ver https://pt.wikipedia.org/wiki/Foo_(bar) ok'), 'ver https://pt.wikipedia.org/wiki/Foo_(bar) ok');
  assert.equal(whatsappParaMarkdown('(https://a.com/x_y_z)'), '(https://a.com/x_y_z)');
});

test('sequência longa depois da URL roda em tempo linear', () => {
  const t = 'https://a.com/x' + '.'.repeat(60000);
  const ini = Date.now();
  whatsappParaMarkdown(t);
  whatsappParaMarkdown('https://a.com/x' + ')'.repeat(60000));
  assert.ok(Date.now() - ini < 500, `levou ${Date.now() - ini} ms`);
});
