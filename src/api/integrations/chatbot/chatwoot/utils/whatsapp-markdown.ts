// Converte a formatação do WhatsApp para Markdown do Chatwoot sem alterar URLs (xmacna/elysium#1814).
// Antes, `_x_` dentro de um link virava `*x*` e quebrava o endereço exibido no Portal.
// Cada URL vira um marcador neutro, as três trocas rodam uma vez no texto inteiro (igual ao
// comportamento antigo, inclusive formatação que envolve o link) e depois a URL volta intacta.
const URL_RE = /(?<![A-Za-z0-9])(?:https?:\/\/|www\.)[^\s<>"']+/gi;
const FIM_NAO_URL = '.,;:!?)]*_~';
const ABRE = '\uE000';
const FECHA = '\uE001';

function fimDaUrl(url: string): number {
  let abre = 0;
  let fecha = 0;
  for (const c of url) {
    if (c === '(') abre++;
    else if (c === ')') fecha++;
  }
  let fim = url.length;
  // laço linear (sem regex com âncora no fim, que é quadrática em sequências longas)
  while (fim > 0 && FIM_NAO_URL.includes(url[fim - 1])) {
    if (url[fim - 1] === ')') {
      if (fecha <= abre) break; // parêntese equilibrado: faz parte da URL
      fecha--;
    }
    fim--;
  }
  return fim;
}

function converter(t: string): string {
  return t
    .replace(/\*((?!\s)([^\n*]+?)(?<!\s))\*/g, '**$1**')
    .replace(/_((?!\s)([^\n_]+?)(?<!\s))_/g, '*$1*')
    .replace(/~((?!\s)([^\n~]+?)(?<!\s))~/g, '~~$1~~');
}

export function whatsappParaMarkdown<T extends string | null | undefined>(texto: T): T {
  if (!texto || texto.includes(ABRE) || texto.includes(FECHA)) return texto ? (converter(texto) as T) : texto;
  const urls: string[] = [];
  const protegido = texto.replace(URL_RE, (m) => {
    const fim = fimDaUrl(m);
    if (fim === 0) return m;
    urls.push(m.slice(0, fim));
    return `${ABRE}${urls.length - 1}${FECHA}${m.slice(fim)}`;
  });
  const convertido = converter(protegido);
  return convertido.replace(new RegExp(`${ABRE}(\\d+)${FECHA}`, 'g'), (_m, i: string) => urls[Number(i)]) as T;
}
