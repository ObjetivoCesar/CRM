import { randomUUID } from 'node:crypto';
import {
  CAMPOS_OPCIONALES,
  PLANES,
  camposRequeridos,
  esHttpsValido,
  obtenerPlan,
  parsearCatalogo,
  type PlanDefinicion,
  type PlanId,
  type TipoPerfil,
} from './lineas';
import {
  consultarOrdersPrepare,
  type PayloadPedidoActivaQR,
  type PrepareOrderResponse,
} from './activaqr_client';

export interface RegistroReferente {
  slug: string;
  nombre_negocio: string;
  seller_code: string;
  fecha: string;
}

export interface EventoTraza {
  turno: number;
  autor: 'visitante' | 'alejandra' | 'sistema';
  mensaje: string;
  accion: string;
  detalle?: Record<string, unknown>;
}

export interface CasoPiloto {
  order_id: string;
  telefono: string;
  estado_oportunidad: 'solo_visitante' | 'explorando' | 'armando_ficha' | 'resumen_pendiente_confirmacion' | 'listo_para_activaqr' | 'derivado_soporte' | 'derivado_comercial' | 'revision_precio';
  plan: PlanDefinicion;
  linea_elegida: PlanId | null;
  origen: 'qr_vcard' | 'estado_whatsapp' | 'whatsapp_directo';
  motivo_consulta: string | null;
  referente_vigente: RegistroReferente | null;
  historial_referentes: RegistroReferente[];
  datos: Record<string, string>;
  datos_omitidos: string[];
  resumen_mostrado: boolean;
  confirmado: boolean;
  prepare_oficial: PrepareOrderResponse | null;
  payload_activaqr: PayloadPedidoActivaQR | null;
  ultimo_estado_verificable: string;
  turno: number;
  traza: EventoTraza[];
}

export function abrirCasoPiloto(telefono: string): CasoPiloto {
  return {
    order_id: randomUUID(),
    telefono,
    estado_oportunidad: 'solo_visitante',
    plan: PLANES[0],
    linea_elegida: null,
    origen: 'whatsapp_directo',
    motivo_consulta: null,
    referente_vigente: null,
    historial_referentes: [],
    datos: {},
    datos_omitidos: [],
    resumen_mostrado: false,
    confirmado: false,
    prepare_oficial: null,
    payload_activaqr: null,
    ultimo_estado_verificable: 'sin_pedido_previo',
    turno: 0,
    traza: [],
  };
}

/**
 * Registra una solicitud de ficha (`Contacto:<slug>` o `#ACTIVA-VCF`).
 * Conserva la entrega intacta, actualiza el historial A/B de referentes
 * y mantiene a Alejandra en SILENCIO (no abre venta ni duplica entrega).
 */
export function registrarSolicitudFicha(
  caso: CasoPiloto,
  params: { slug: string; nombre_negocio: string; seller_code: string; fecha?: string }
): { silencio: true; respuesta: null } {
  caso.turno += 1;
  const fecha = params.fecha || new Date().toISOString();
  const nuevo: RegistroReferente = {
    slug: params.slug,
    nombre_negocio: params.nombre_negocio,
    seller_code: params.seller_code,
    fecha,
  };

  caso.historial_referentes.push(nuevo);
  caso.referente_vigente = nuevo;
  if (caso.estado_oportunidad === 'solo_visitante') {
    caso.origen = 'qr_vcard';
  }

  caso.traza.push({
    turno: caso.turno,
    autor: 'sistema',
    mensaje: `Contacto:${params.slug}`,
    accion: 'entrega_vcard_silencio_alejandra',
    detalle: {
      referente_vigente: caso.referente_vigente,
      total_historial: caso.historial_referentes.length,
      alejandra_silencio: true,
    },
  });

  return { silencio: true, respuesta: null };
}

export function camposPendientes(caso: CasoPiloto): string[] {
  const reqs = camposRequeridos(caso.plan, caso.datos.tipo);
  return reqs.filter((campo) => !caso.datos[campo] && !caso.datos_omitidos.includes(campo));
}

export function construirPayloadActivaQR(caso: CasoPiloto): PayloadPedidoActivaQR | null {
  if (!caso.confirmado || !caso.prepare_oficial || camposPendientes(caso).length > 0) {
    return null;
  }

  const d = caso.datos;
  const tipo_perfil = d.tipo as TipoPerfil;
  const redes: Partial<Pick<PayloadPedidoActivaQR, 'web' | 'instagram' | 'facebook' | 'linkedin' | 'tiktok' | 'youtube' | 'x'>> = {};

  if (d.enlaces) {
    for (const raw of d.enlaces.split(/[\s,]+/).filter(Boolean)) {
      try {
        const host = new URL(raw).hostname.replace(/^www\./, '');
        if (host.includes('instagram.com')) redes.instagram = raw;
        else if (host.includes('facebook.com')) redes.facebook = raw;
        else if (host.includes('linkedin.com')) redes.linkedin = raw;
        else if (host.includes('tiktok.com')) redes.tiktok = raw;
        else if (host.includes('youtube.com')) redes.youtube = raw;
        else if (host === 'x.com' || host.includes('twitter.com')) redes.x = raw;
        else redes.web = raw;
      } catch {
        // Ignorar enlace inválido
      }
    }
  }

  return {
    order_id: caso.order_id,
    confirmado: true,
    dry_run: true,
    plan: caso.plan.id,
    plan_version: caso.plan.version,
    tipo_perfil,
    ...(tipo_perfil === 'persona'
      ? { nombres: d.nombres, apellidos: d.apellidos }
      : {
          nombre_negocio: d.negocio,
          contacto_nombre: d.contacto_nombre,
          contacto_apellido: d.contacto_apellido,
        }),
    profesion: d.profesion,
    email: d.correo,
    whatsapp: d.whatsapp,
    template_id: 'classic',
    ...(d.foto_url ? { foto_url: d.foto_url } : {}),
    ...redes,
    ...(d.promocion ? { hero_section_title: d.promocion } : {}),
    ...(d.portada_movil ? { portada_movil: d.portada_movil } : {}),
    ...(d.productos ? { catalogo_json: JSON.stringify(parsearCatalogo(d.productos)) } : {}),
    expected_amount_cents: caso.prepare_oficial.total_centavos,
    moneda: 'USD',
    seller_code: caso.referente_vigente?.seller_code ?? null,
    origen: caso.origen,
    datos_omitidos: [...caso.datos_omitidos],
    atribucion_referente: {
      referente_vigente: caso.referente_vigente,
      historial_referentes: [...caso.historial_referentes],
      motivo_consulta: caso.motivo_consulta,
    },
  };
}

export async function prepararResumenYValidarPrecio(
  caso: CasoPiloto,
  opcionesPrepare?: Parameters<typeof consultarOrdersPrepare>[1]
): Promise<{ ok: boolean; mensaje: string }> {
  const plan = caso.plan;
  if (plan.id === 'web') {
    caso.resumen_mostrado = true;
    caso.estado_oportunidad = 'resumen_pendiente_confirmacion';
    return {
      ok: true,
      mensaje:
        `Aquí tienes el resumen de tu solicitud de cotización E-commerce:\n` +
        `- Dominio: ${caso.datos.dominio}\n` +
        `- Productos iniciales: ${caso.datos.cantidad}\n` +
        `- Cobro: ${caso.datos.cobro}\n` +
        `- Entregas: ${caso.datos.envios}\n` +
        `- Alcance: ${caso.datos.alcance}\n` +
        `- Correo: ${caso.datos.correo} | WhatsApp: ${caso.datos.whatsapp}\n\n` +
        `¿Confirmas estos datos para enviar tu solicitud de cotización (sin cobro automático)?`,
    };
  }

  const prepare = await consultarOrdersPrepare(
    {
      plan: plan.id,
      email: caso.datos.correo,
      seller_code: caso.referente_vigente?.seller_code ?? null,
    },
    opcionesPrepare
  );

  if (prepare.total_centavos !== plan.oferta.totalCentavos) {
    caso.estado_oportunidad = 'revision_precio';
    caso.prepare_oficial = prepare;
    return {
      ok: false,
      mensaje:
        `Detecté una diferencia entre el precio de la oferta (USD ${(plan.oferta.totalCentavos / 100).toFixed(2)}) ` +
        `y el cálculo oficial de ActivaQR (USD ${(prepare.total_centavos / 100).toFixed(2)}). ` +
        `Detengo la confirmación para revisarlo antes de avanzar.`,
    };
  }

  caso.prepare_oficial = prepare;
  caso.resumen_mostrado = true;
  caso.estado_oportunidad = 'resumen_pendiente_confirmacion';

  const d = caso.datos;
  const nombreVisible = d.tipo === 'persona' ? `${d.nombres} ${d.apellidos}` : d.negocio;
  const omitidosTxt = caso.datos_omitidos.length ? caso.datos_omitidos.join(', ') : 'ninguno';
  const baseUsd = (prepare.base_centavos / 100).toFixed(2);
  const ivaUsd = (prepare.iva_centavos / 100).toFixed(2);
  const totalUsd = (prepare.total_centavos / 100).toFixed(2);

  return {
    ok: true,
    mensaje:
      `Revisa el resumen de tu ${plan.nombre} antes de confirmar:\n` +
      `- Perfil (${d.tipo}): ${nombreVisible}\n` +
      `- Actividad: ${d.profesion}\n` +
      `- WhatsApp público: ${d.whatsapp}\n` +
      `- Correo de entrega: ${d.correo}\n` +
      `- Omitidos por ahora: ${omitidosTxt}\n` +
      `- Valor oficial (${prepare.referencia_oficial}): Base USD ${baseUsd} + IVA USD ${ivaUsd} = Total USD ${totalUsd}\n\n` +
      `¿Confirmas que todo está correcto? (En este piloto no se realiza cobro real).`,
  };
}

export function validarYGuardarCampo(
  caso: CasoPiloto,
  campo: string,
  accion: 'declarar' | 'corregir' | 'omitir' | 'retirar',
  valor: string
): { ok: boolean; error?: string } {
  if (accion === 'retirar') {
    delete caso.datos[campo];
    caso.datos_omitidos = caso.datos_omitidos.filter((c) => c !== campo);
    caso.resumen_mostrado = false;
    return { ok: true };
  }

  if (accion === 'omitir') {
    if (!CAMPOS_OPCIONALES.includes(campo)) {
      return { ok: false, error: `El campo ${campo} es obligatorio y no se puede omitir.` };
    }
    delete caso.datos[campo];
    if (!caso.datos_omitidos.includes(campo)) {
      caso.datos_omitidos.push(campo);
    }
    caso.resumen_mostrado = false;
    return { ok: true };
  }

  const limpio = valor.trim();
  if (!limpio) return { ok: false, error: `Valor vacío para ${campo}` };

  if (campo === 'tipo') {
    const t = limpio.toLowerCase();
    if (t !== 'persona' && t !== 'negocio') {
      return { ok: false, error: 'El tipo de perfil debe ser persona o negocio.' };
    }
    caso.datos.tipo = t;
    caso.resumen_mostrado = false;
    return { ok: true };
  }

  if ((campo === 'foto_url' || campo === 'portada_movil') && !esHttpsValido(limpio)) {
    return { ok: false, error: 'La imagen debe ser un enlace HTTPS válido (o puedes decir "omitir").' };
  }

  if (campo === 'enlaces') {
    const urls = limpio.split(/[\s,]+/).filter(Boolean);
    if (urls.some((u) => !esHttpsValido(u))) {
      return { ok: false, error: 'Cada enlace debe comenzar con https:// (o puedes decir "omitir").' };
    }
  }

  if (campo === 'productos') {
    try {
      parsearCatalogo(limpio);
    } catch (e: any) {
      return { ok: false, error: e.message };
    }
  }

  caso.datos[campo] = limpio;
  caso.datos_omitidos = caso.datos_omitidos.filter((c) => c !== campo);
  caso.resumen_mostrado = false;
  return { ok: true };
}

export function asignarPlan(caso: CasoPiloto, planId: PlanId) {
  const encontrado = obtenerPlan(planId);
  if (!encontrado) return;
  caso.plan = encontrado;
  caso.linea_elegida = encontrado.id;
  caso.resumen_mostrado = false;
}
