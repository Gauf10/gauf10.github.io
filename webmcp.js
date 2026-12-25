// WebMCP: le cuenta a un asistente de IA dentro del navegador qué puede consultar en este sitio.
// Solo lee información pública: no envía formularios, no agenda y no guarda nada.
// Es experimental. Si el navegador no lo soporta, este archivo no hace nada.
(function () {
  var mc = document.modelContext;
  if (!mc || typeof mc.registerTool !== 'function') return;

  function registrar(tool) {
    tool.inputSchema = { type: 'object', properties: {} };
    tool.annotations = { readOnlyHint: true };
    try { Promise.resolve(mc.registerTool(tool)).catch(function () {}); } catch (e) {}
  }

  registrar({
    name: 'ver_mentoria_y_contacto',
    description: 'Describe la mentoría de Gabriel Aufgang, sus formatos, y devuelve el link para agendar una primera charla de 15 minutos sin costo y el email de contacto.',
    execute: async function () {
      var card = document.querySelector('.servicio-card');
      var texto = function (s) { var e = card && card.querySelector(s); return e ? e.innerText.trim() : ''; };
      var agenda = document.querySelector('#hero .btn-primary');
      return {
        servicio: texto('.servicio-title'),
        descripcion: texto('.servicio-body'),
        formatos: texto('.servicio-sub'),
        primera_charla: '15 minutos, sin costo',
        agendar: agenda ? agenda.href : 'https://gaufgang.com/#contacto',
        email: 'hablemos@gaufgang.com'
      };
    }
  });

  registrar({
    name: 'ver_charlas',
    description: 'Lista las charlas de Gabriel Aufgang para empresas, universidades y comunidades, con tema, duración en minutos y link.',
    execute: async function () {
      var r = await fetch('/charlas/charlas.json');
      if (!r.ok) throw new Error('No se pudo leer la lista de charlas');
      return (await r.json())
        .filter(function (c) { return c.editorialStatus === 'public' && c.status === 'activa'; })
        .map(function (c) {
          var p = (c.resources || []).filter(function (x) { return x.public; })[0];
          return { titulo: c.title, resumen: c.summary, temas: c.themes, minutos: c.duration, link: 'https://gaufgang.com/charlas/' + (p ? c.slug + '/' : '') };
        });
    }
  });
})();
