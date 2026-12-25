// Mantiene sitemap.xml y llms.txt al día con charlas/charlas.json.
// Entra toda charla con editorialStatus "public"; si vuelve a borrador, sale.
// En llms.txt respeta la línea ya escrita a mano; solo redacta las nuevas (primera oración del resumen).
import { readFileSync, writeFileSync, existsSync } from 'node:fs';

const BASE = 'https://gaufgang.com/charlas/';
const hoy = new Date().toLocaleDateString('en-CA', { timeZone: 'America/Argentina/Buenos_Aires' });
const leer = f => readFileSync(f, 'utf8').replace(/\r\n/g, '\n');
const guardar = (f, antes, despues) => {
  if (antes !== despues) writeFileSync(f, despues);
  console.log(f + ': ' + (antes === despues ? 'sin cambios' : 'actualizado'));
};

const todas = JSON.parse(leer('charlas/charlas.json')).filter(c => /^[a-z0-9-]+$/.test(c.slug || ''));
const publicas = todas.filter(c => c.editorialStatus === 'public');
// Tiene página propia si existe su carpeta y su presentación está marcada como pública
const conPagina = c => existsSync('charlas/' + c.slug + '/index.html') &&
  (c.resources || []).some(r => r && r.public !== false && String(r.url || '').includes(c.slug + '/'));

// ── sitemap.xml ──
const mapa = leer('sitemap.xml');
let bloques = mapa.match(/  <url>[\s\S]*?<\/url>\n/g) || [];
const loc = b => (b.match(/<loc>(.*?)<\/loc>/) || [])[1];
const bloque = u => `  <url>\n    <loc>${u}</loc>\n    <lastmod>${hoy}</lastmod>\n  </url>\n`;
const deben = publicas.filter(conPagina).map(c => BASE + c.slug + '/');
const conocidas = todas.map(c => BASE + c.slug + '/');
bloques = bloques.filter(b => !conocidas.includes(loc(b)) || deben.includes(loc(b)));
const nuevas = deben.filter(u => !bloques.some(b => loc(b) === u)).map(bloque);
const i = bloques.findIndex(b => loc(b) === BASE);
if (i < 0) throw new Error('No encontré /charlas/ en sitemap.xml');
bloques.splice(i, 1, bloque(BASE), ...nuevas);
const inicio = mapa.indexOf('  <url>');
guardar('sitemap.xml', mapa, mapa.slice(0, inicio) + bloques.join('') + '</urlset>\n');

// ── llms.txt ──
const llms = leer('llms.txt');
const seccion = llms.match(/(## Charlas\n\n)([\s\S]*?)(\n## |$)/);
if (!seccion) throw new Error('No encontré la sección "## Charlas" en llms.txt');
const lineas = seccion[2].split('\n').filter(l => l.startsWith('- '));
const limpio = t => String(t || '').replace(/\s+/g, ' ').trim();
const nuevasLineas = publicas.map(c => {
  const titulo = limpio(c.title).replace(/[[\]]/g, '');
  const url = BASE + (conPagina(c) ? c.slug + '/' : '');
  const previa = lineas.find(l => l.includes('](' + BASE + c.slug + '/)') || l.startsWith('- [' + titulo + ']'));
  const texto = previa ? previa.replace(/^- \[.*?\]\(.*?\)(: )?/, '')
    : (limpio(c.summary).match(/^.*?[.!?](?=\s|$)/) || [limpio(c.summary || c.idea)])[0];
  return `- [${titulo}](${url})` + (texto ? ': ' + texto : '');
});
guardar('llms.txt', llms, llms.replace(seccion[0], () => seccion[1] + nuevasLineas.join('\n') + '\n' + seccion[3]));
