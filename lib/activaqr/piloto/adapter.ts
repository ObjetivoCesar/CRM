import type { FichaCliente, ResultadoActivaQR } from '../brain';
import { enviarPedidoBotCreate } from './activaqr_client';
import { abrirCasoPiloto, registrarSolicitudFicha, type CasoPiloto } from './motor';
import { procesarTurnoPiloto } from './razonador';

const DEFAULT_PILOT_PHONES = ['593967491847'];

/**
 * Feature flag por número piloto.
 * Si ACTIVAQR_PILOT_ENABLED === 'false' se desactiva por completo.
 * Solo los números listados en ACTIVAQR_PILOT_PHONES (o 593967491847 por defecto)
 * entran al nuevo flujo Horminor; el resto conserva intacto el flujo actual.
 */
export function esNumeroPilotoActivaQR(phone: string): boolean {
  if (process.env.ACTIVAQR_PILOT_ENABLED === 'false') return false;
  const clean = phone.replace(/\D/g, '');
  if (!clean) return false;
  const last9 = clean.slice(-9);

  const rawList = process.env.ACTIVAQR_PILOT_PHONES;
  const allowed = rawList
    ? rawList.split(',').map((p) => p.replace(/\D/g, '')).filter(Boolean)
    : DEFAULT_PILOT_PHONES;

  return allowed.some((p) => p === clean || p.slice(-9) === last9);
}

function hidratarCaso(ficha: FichaCliente, phone: string): CasoPiloto {
  const existente = (ficha as any).piloto_caso as CasoPiloto | undefined;
  if (existente && existente.order_id && existente.datos) {
    return existente;
  }
  return abrirCasoPiloto(phone);
}

/**
 * Registra la solicitud de ficha (`Contacto:<slug>`) en el estado JSON de la ficha
 * manteniendo a Alejandra en silencio y actualizando el historial A/B de referentes.
 */
export function registrarReferenteEnFicha(
  ficha: FichaCliente,
  phone: string,
  params: { slug: string; nombre_negocio: string; seller_code: string }
): FichaCliente {
  const caso = hidratarCaso(ficha, phone);
  registrarSolicitudFicha(caso, params);
  return {
    ...ficha,
    numero: phone,
    piloto_caso: caso,
  };
}

/**
 * Ejecuta el motor piloto de Alejandra dentro de message_worker.ts
 * exclusivamente para números piloto, manteniendo `dry_run: true` en `/api/orders/bot-create`.
 */
export async function ejecutarPilotoEnWorker(
  texto: string,
  ficha: FichaCliente
): Promise<ResultadoActivaQR> {
  const phone = ficha.numero || 'piloto';
  const caso = hidratarCaso(ficha, phone);

  const { respuesta } = await procesarTurnoPiloto(caso, texto);

  let respuestaFinal = respuesta;
  if (caso.confirmado && caso.payload_activaqr && !(caso as any).bot_create_enviado) {
    try {
      const resBot = await enviarPedidoBotCreate(caso.payload_activaqr);
      (caso as any).bot_create_enviado = true;
      (caso as any).bot_create_respuesta = resBot;
      console.log(`🧪 [PILOTO ACTIVAQR] /api/orders/bot-create (dry_run=true) status=${resBot.status}`, resBot.body);
      if (resBot.status === 200 && resBot.body?.preview_urls?.card_url) {
        respuestaFinal =
          `${respuesta || ''}\n\n` +
          `🧪 [Modo Piloto dry_run] Validado en ActivaQR (${resBot.body.slug || caso.order_id}). ` +
          `Vista previa simulada: ${resBot.body.preview_urls.card_url}`;
      }
    } catch (err: any) {
      console.error('❌ [PILOTO ACTIVAQR] Error llamando /api/orders/bot-create:', err.message);
    }
  }

  const nombreDetectado =
    caso.datos.tipo === 'persona'
      ? [caso.datos.nombres, caso.datos.apellidos].filter(Boolean).join(' ')
      : caso.datos.contacto_nombre || caso.datos.negocio || ficha.nombre;

  const nuevaFicha: FichaCliente = {
    ...ficha,
    numero: phone,
    nombre: nombreDetectado || ficha.nombre,
    rubro: caso.datos.profesion || ficha.rubro,
    producto_interes: caso.plan.id,
    producto_detectado: caso.plan.id,
    piloto_caso: caso,
  };

  return {
    respuesta: respuestaFinal,
    nuevaFicha,
    transferir: false,
  };
}
