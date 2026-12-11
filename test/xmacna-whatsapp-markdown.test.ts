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
