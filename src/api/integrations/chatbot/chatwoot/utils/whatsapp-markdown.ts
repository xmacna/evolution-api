// Converte a formatação do WhatsApp para Markdown do Chatwoot, sem tocar em URLs (xmacna/elysium#1814).
// Antes, `_x_` dentro de um link virava `*x*` e quebrava o endereço exibido no Portal.
const URL_RE = /\b(?:https?:\/\/|www\.)[^\s<>"']+/gi;

function converterTrecho(t: string): string {
  return t
    .replaceAll(/\*((?!\s)([^\n*]+?)(?<!\s))\*/g, '**$1**')
    .replaceAll(/_((?!\s)([^\n_]+?)(?<!\s))_/g, '*$1*')
    .replaceAll(/~((?!\s)([^\n~]+?)(?<!\s))~/g, '~~$1~~');
}

export function whatsappParaMarkdown<T extends string | null | undefined>(texto: T): T {
  if (!texto) return texto;
  let saida = '';
  let ultimo = 0;
  for (const m of texto.matchAll(URL_RE)) {
    let url = m[0];
    // pontuação final costuma ser da frase, não do link
    const resto = url.match(/[.,;:!?)\]]+$/)?.[0] ?? '';
    url = url.slice(0, url.length - resto.length);
    const ini = m.index ?? 0;
    saida += converterTrecho(texto.slice(ultimo, ini)) + url;
    ultimo = ini + url.length;
  }
  saida += converterTrecho(texto.slice(ultimo));
  return saida as T;
}
