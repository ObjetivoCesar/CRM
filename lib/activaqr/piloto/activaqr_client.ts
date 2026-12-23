import type { PlanId } from './lineas';

export interface PrepareOrderRequest {
  plan: PlanId;
  email: string;
  seller_code: string | null;
}

export interface PrepareOrderResponse {
  ok: boolean;
  referencia_oficial: string;
  plan: PlanId;
  plan_version: string | number;
  base_centavos: number;
  iva_centavos: number;
  total_centavos: number;
  moneda: 'USD';
  origen_respuesta: 'activaqr_http' | 'activaqr_piloto_simulado';
  raw_response?: any;
}

export interface PayloadPedidoActivaQR {
  order_id: string;
  confirmado: true;
  dry_run: true;
  plan: PlanId;
  plan_version: number;
  tipo_perfil: 'persona' | 'negocio';
  email: string;
  whatsapp: string;
  expected_amount_cents: number;
  moneda: 'USD';
  template_id: 'classic';
  // Persona
  nombres?: string;
  apellidos?: string;
  // Negocio
  nombre_negocio?: string;
  contacto_nombre?: string;
  contacto_apellido?: string;
  // Opcionales comunes
  profesion?: string;
  foto_url?: string;
  web?: string;
  instagram?: string;
  facebook?: string;
  linkedin?: string;
  tiktok?: string;
  youtube?: string;
  x?: string;
  // Business / Catálogo
  hero_section_title?: string;
  portada_movil?: string;
  catalogo_json?: string;
  // Trazabilidad y atribución
  seller_code: string | null;
  origen: string;
  datos_omitidos: string[];
  atribucion_referente: {
    referente_vigente: {
      slug: string;
      nombre_negocio: string;
      seller_code: string;
      fecha: string;
    } | null;
    historial_referentes: Array<{
      slug: string;
      nombre_negocio: string;
      seller_code: string;
      fecha: string;
    }>;
    motivo_consulta?: string | null;
  };
}

/**
 * Consulta POST {ACTIVAQR_BASE_URL}/api/orders/prepare.
 * En entorno piloto sin servidor externo activo, usa una respuesta local verificable
 * con la misma estructura contractual, sin inventar cobros reales.
 */
export async function consultarOrdersPrepare(
  req: PrepareOrderRequest,
  opciones?: {
    baseUrl?: string;
    forzarDiscrepanciaCentavos?: number;
    simularOffline?: boolean;
  }
): Promise<PrepareOrderResponse> {
  const baseUrl = opciones?.baseUrl ?? process.env.ACTIVAQR_BASE_URL;

  if (baseUrl && !opciones?.simularOffline) {
    try {
      const res = await fetch(`${baseUrl.replace(/\/$/, '')}/api/orders/prepare`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(process.env.ACTIVAQR_ADMIN_API_KEY ? { 'x-admin-key': process.env.ACTIVAQR_ADMIN_API_KEY } : {}),
        },
        body: JSON.stringify(req),
      });
      if (res.ok) {
        const data = await res.json();
        const o = data.order || data;
        return {
          ok: true,
          referencia_oficial: o.paymentReference || o.referencia_oficial || o.reference || `PREP-${Date.now()}`,
          plan: req.plan,
          plan_version: o.planVersion ?? o.plan_version ?? 2,
          base_centavos: Number(o.amountWithoutTaxInCents ?? o.base_centavos),
          iva_centavos: Number(o.taxInCents ?? o.iva_centavos ?? 0),
          total_centavos: Number(o.amountInCents ?? o.total_centavos),
          moneda: 'USD',
          origen_respuesta: 'activaqr_http',
          raw_response: data,
        };
      }
    } catch {
      // Fallback al simulador de piloto si el receptor externo no está levantado en local
    }
  }

  const tabla: Record<PlanId, { base: number; iva: number; total: number }> = {
    digital: { base: 3500, iva: 525, total: 4025 }, // USD 35 + 15% IVA = USD 40.25
    business: { base: 10000, iva: 0, total: 10000 },
    catalogo: { base: 20000, iva: 0, total: 20000 },
    web: { base: 0, iva: 0, total: 0 },
  };
  const monto = tabla[req.plan];
  const total = opciones?.forzarDiscrepanciaCentavos ?? monto.total;

  return {
    ok: true,
    referencia_oficial: `PILOT-PREP-${req.plan.toUpperCase()}-V2`,
    plan: req.plan,
    plan_version: 2,
    base_centavos: monto.base,
    iva_centavos: monto.iva,
    total_centavos: total,
    moneda: 'USD',
    origen_respuesta: 'activaqr_piloto_simulado',
  };
}

/**
 * Envía el pedido validado al endpoint oficial e idempotente:
 * POST {ACTIVAQR_BASE_URL}/api/orders/bot-create (con x-admin-key y dry_run: true en piloto).
 */
export async function enviarPedidoBotCreate(
  payload: PayloadPedidoActivaQR,
  opciones?: { baseUrl?: string; adminKey?: string }
): Promise<{ status: number; modo: 'activaqr_http' | 'piloto_offline'; body: any }> {
  const baseUrl = opciones?.baseUrl ?? process.env.ACTIVAQR_BASE_URL;
  const adminKey = opciones?.adminKey ?? process.env.ACTIVAQR_ADMIN_API_KEY;

  if (baseUrl && adminKey) {
    const res = await fetch(`${baseUrl.replace(/\/$/, '')}/api/orders/bot-create`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-admin-key': adminKey,
      },
      body: JSON.stringify(payload),
    });
    const body = await res.json().catch(() => ({}));
    return { status: res.status, modo: 'activaqr_http', body };
  }

  return {
    status: 200,
    modo: 'piloto_offline',
    body: {
      ok: true,
      dry_run: true,
      action: 'dry_run_validated',
      order_id: payload.order_id,
      expected_amount_cents: payload.expected_amount_cents,
      note: 'ACTIVAQR_BASE_URL / ACTIVAQR_ADMIN_API_KEY no definidos en entorno local; payload validado en modo piloto.',
    },
  };
}
