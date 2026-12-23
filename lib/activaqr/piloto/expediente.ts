import { ETIQUETAS_CAMPOS, CAMPOS_OPCIONALES, PLANES } from './lineas';
import { camposPendientes, type CasoPiloto } from './motor';

export function crearPrivacidad() {
  const valores: string[] = [];
  function ocultar(texto: string): string {
    return texto.replace(
      /https?:\/\/[^\s|]+|[\w.+-]+@[\w.-]+\.[a-z]{2,}|(?<!\d)(?:\+?593|0)?9(?:[ -]?\d){8}(?!\d)/gi,
      (v) => {
        if (!valores.includes(v)) valores.push(v);
        const tipo = v.includes('@') && !v.startsWith('http') ? 'correo' : /^http/i.test(v) ? 'url' : 'telefono';
        return `[${tipo}_${valores.indexOf(v) + 1}]`;
      }
    );
  }
  function restaurar(texto: string): string {
    return texto.replace(/\[(?:correo|url|telefono)_(\d+)\]/g, (m, n) => valores[Number(n) - 1] ?? m);
  }
  return { ocultar, restaurar };
}

export function construirExpediente(caso: CasoPiloto) {
  return {
    estado_oportunidad: caso.estado_oportunidad,
    plan_activo: caso.plan.id,
    origen: caso.origen,
    motivo_consulta: caso.motivo_consulta,
    referente_vigente: caso.referente_vigente?.nombre_negocio ?? null,
    historial_referentes: caso.historial_referentes.map((r) => `${r.nombre_negocio} (${r.slug})`),
    datos_guardados: caso.datos,
    datos_omitidos: caso.datos_omitidos,
    pendientes: camposPendientes(caso),
    resumen_mostrado: caso.resumen_mostrado,
    confirmado: caso.confirmado,
    ultimo_estado_verificable: caso.ultimo_estado_verificable,
  };
}

export function consultarBiblioteca(temas: string[], planId: string) {
  const catalogoPlanes = PLANES.map((p) => ({
    id: p.id,
    nombre: p.nombre,
    precio: p.oferta.precioTexto,
    beneficio: p.beneficio,
  }));

  const reglas = [
    {
      tema: 'precio_contacto_digital',
      dato: 'Contacto Digital cuesta USD 35 al año más IVA. Preguntar el precio no implica aceptación ni inicio de ficha.',
    },
    {
      tema: 'edicion',
      dato: 'Luego puedes editar o agregar tu foto, logo y datos usando tu código de edición en la web de ActivaQR. Nunca pidas el código de edición por chat.',
    },
    {
      tema: 'soporte_pago',
      dato: 'Si el cliente dice que ya pagó y no le llegó, derivar a soporte con el order_id y último estado verificable. Nunca hacer segunda venta ni nuevo cobro.',
    },
    {
      tema: 'reventa',
      dato: 'Si quiere vender o distribuir ActivaQR, derivar al responsable comercial sin ofrecer porcentajes automáticos.',
    },
    {
      tema: 'saldo_informe',
      dato: 'Para consultas de saldo o informes, orientar a la web (Mi saldo / Mi informe). Nunca crear comandos /saldo o /informe por WhatsApp ni pedir PIN.',
    },
  ];

  return {
    planes: catalogoPlanes,
    reglas: reglas.filter((r) => temas.includes(r.tema) || r.tema === 'precio_contacto_digital'),
    etiquetas: ETIQUETAS_CAMPOS,
    opcionales: CAMPOS_OPCIONALES,
    plan_actual: planId,
  };
}
