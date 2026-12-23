import OpenAI from 'openai';
import { GoogleGenerativeAI } from '@google/generative-ai';
import { getAIClient, getModelId } from '../../ai/client';
import { ETIQUETAS_CAMPOS, CAMPOS_OPCIONALES, PLANES, type PlanId } from './lineas';
import { construirExpediente, consultarBiblioteca, crearPrivacidad } from './expediente';
import {
  asignarPlan,
  camposPendientes,
  construirPayloadActivaQR,
  prepararResumenYValidarPrecio,
  registrarSolicitudFicha,
  validarYGuardarCampo,
  type CasoPiloto,
} from './motor';

export interface PropuestaHecho {
  campo: string;
  accion: 'declarar' | 'corregir' | 'omitir' | 'retirar';
  valor: string;
  cita: string;
}

export interface DecisionTurno {
  destinatario: 'activaqr' | 'dueno_qr';
  intenciones: string[];
  preguntas: string[];
  temas: string[];
  plan: PlanId | '';
  compromiso:
    | 'ninguno'
    | 'solo_precio'
    | 'duda_explicacion'
    | 'iniciar_ficha'
    | 'confirmar_ficha'
    | 'soporte_pago'
    | 'reventa'
    | 'saldo_informe';
  viene_de_estado: boolean;
  hechos: PropuestaHecho[];
  memoria: string;
}

export type ModeloJSON = (systemPrompt: string, userPayload: string) => Promise<any>;

export async function modeloCRM(systemPrompt: string, userPayload: string): Promise<any> {
  const geminiKeys = [
    process.env.GOOGLE_AI_API_KEY,
    process.env.GOOGLE_AI_API_KEY_2,
    process.env.GOOGLE_AI_API_KEY_3,
    process.env.GOOGLE_AI_API_KEY_4,
    process.env.GOOGLE_AI_API_KEY_5,
    process.env.GOOGLE_API_KEY,
  ].filter(Boolean) as string[];

  if (geminiKeys.length > 0) {
    const models = ['gemini-2.5-flash'];
    let lastErr: any;
    for (let attempt = 0; attempt < 6; attempt++) {
      const key = geminiKeys[attempt % geminiKeys.length];
      const modelName = models[attempt % models.length];
      try {
        const genAI = new GoogleGenerativeAI(key);
        const model = genAI.getGenerativeModel({
          model: modelName,
          systemInstruction: systemPrompt,
          generationConfig: {
            temperature: 0.1,
            responseMimeType: 'application/json',
          },
        });
        const result = await model.generateContent(userPayload);
        return JSON.parse(result.response.text() || '{}');
      } catch (err: any) {
        lastErr = err;
        await new Promise((r) => setTimeout(r, 1000 * (attempt + 1)));
      }
    }
    throw lastErr;
  }
  const ai = getAIClient('STANDARD');
  const model = getModelId('STANDARD');
  const res = await ai.chat.completions.create({
    model,
    temperature: 0.1,
    response_format: { type: 'json_object' },
    messages: [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: userPayload },
    ],
  });
  const text = res.choices[0]?.message?.content || '{}';
  return JSON.parse(text);
}

const PROMPT_RAZONADOR = `Analizas un turno de WhatsApp para Alejandra, asesora de ActivaQR en Ecuador.
Responde ÚNICAMENTE JSON válido con esta estructura:
{
  "destinatario": "activaqr" | "dueno_qr",
  "intenciones": ["acciones breves"],
  "preguntas": ["dudas textuales del mensaje"],
  "temas": ["precio_contacto_digital" | "edicion" | "soporte_pago" | "reventa" | "saldo_informe"],
  "plan": "digital" | "business" | "catalogo" | "web" | "",
  "compromiso": "ninguno" | "solo_precio" | "duda_explicacion" | "iniciar_ficha" | "confirmar_ficha" | "soporte_pago" | "reventa" | "saldo_informe",
  "viene_de_estado": false,
  "hechos": [{"campo": "clave", "accion": "declarar|corregir|omitir|retirar", "valor": "literal", "cita": "fragmento exacto"}],
  "memoria": "resumen corto sin datos personales"
}

REGLAS CRÍTICAS:
0. ROUTER DE DESTINATARIO:
   - Si expediente.estado_oportunidad === "solo_visitante" y expediente.referente_vigente tiene un comercio/persona:
     - Usa destinatario = "dueno_qr" SOLO si el mensaje es claramente para el dueño del QR escaneado (ej. "hola César, ¿a qué hora atiendes?", "ya llegué", "me reservas cita", "dónde quedan") sin preguntar por el Contacto Digital, QR, precios ni estados.
     - Usa destinatario = "activaqr" si pregunta "¿cuánto vale?", "¿cómo funciona?", "quiero el mío", "vi tu estado", pide información del Contacto Digital/QR/planes, o si expediente.estado_oportunidad !== "solo_visitante".
1. "Solo el precio", "¿cuánto cuesta?", "¿cuánto vale?", "¿precio?" sin pedir ficha -> compromiso = "solo_precio". Nunca asumas aceptación por preguntar precio.
2. "Sí, pero explícame", "¿cómo funciona?" -> compromiso = "duda_explicacion". No inicies ficha todavía.
3. "Sí, comencemos", "quiero uno como este", "quiero el mío", "dale", o entrega datos para su ficha -> compromiso = "iniciar_ficha".
4. compromiso = "confirmar_ficha" ÚNICAMENTE si expediente.resumen_mostrado === true y el cliente aprueba explícitamente el resumen mostrado.
5. Si el cliente dice "Omitir, ¿luego puedo editar?" o "omitir" sobre un campo opcional pendiente -> incluye hecho con accion="omitir" sobre el primer campo opcional en expediente.pendientes (o el campo mencionado) y agrega "edicion" a temas y la duda a preguntas.
6. "Ya pagué y no me llegó" -> compromiso = "soporte_pago".
7. "Quiero venderlos" / "quiero distribuir" -> compromiso = "reventa".
8. Consulta de saldo o informe -> compromiso = "saldo_informe".
9. Si menciona "vi tu estado", "respondo a tu estado", "del estado" -> viene_de_estado = true.
10. Extrae TODOS los hechos presentes en el mensaje (tipo persona/negocio, nombres, apellidos, negocio, whatsapp, correo, profesion, foto_url, enlaces, promocion, portada_movil, productos, dominio, cantidad, cobro, envios, alcance). Respeta marcadores [correo_1], [url_1], [telefono_1] literalmente. No inventes valores ni fijes temperamento rígido.`;

const PROMPT_REDACTOR = `Eres Alejandra, asesora de ActivaQR en Ecuador. Responde al cliente en JSON {"respuesta":"texto"}.
REGLAS ESTRICTAS:
1. Responde primero TODAS las dudas del cliente usando solo la biblioteca proporcionada.
2. Si compromiso === "solo_precio", responde únicamente con el precio oficial (ej. "El Contacto Digital cuesta USD 35 al año más IVA.") sin pedir datos ni presionar compra.
3. Si compromiso === "duda_explicacion", explica brevemente sin pedir datos personales todavía; al final pregunta si desea comenzar.
4. Si el cliente omitió foto/logo y preguntó si luego puede editar: confirma que quedó omitido y explica que luego puede editarlo con su código de edición en la web de ActivaQR (NUNCA pidas el código por chat). Luego pide únicamente el siguiente campo pendiente (si existe).
5. Nunca vuelvas a pedir un dato ya guardado u omitido.
6. Nunca pidas datos bancarios, PIN, ni crees comandos /saldo o /informe.
7. Tono cercano ecuatoriano, claro y breve. Sin emojis excesivos ni etiquetas internas.`;

export async function procesarTurnoPiloto(
  caso: CasoPiloto,
  mensajeUsuario: string,
  opciones?: {
    modelo?: ModeloJSON;
    prepararOpciones?: Parameters<typeof prepararResumenYValidarPrecio>[1];
  }
): Promise<{ respuesta: string | null; decision?: DecisionTurno }> {
  const texto = mensajeUsuario.trim();

  // Protección de rutas de entrega existentes: Contacto:<slug> o #ACTIVA-VCF -> silencio de Alejandra
  const matchContacto = texto.match(/^contacto\s*:\s*(\S+)/i);
  if (matchContacto || /#activa-vcf/i.test(texto)) {
    const slug = matchContacto ? matchContacto[1] : 'activa-vcf';
    const res = registrarSolicitudFicha(caso, {
      slug,
      nombre_negocio: slug,
      seller_code: slug.toUpperCase(),
    });
    return { respuesta: res.respuesta };
  }

  caso.turno += 1;
  const modelo = opciones?.modelo ?? modeloCRM;
  const { ocultar, restaurar } = crearPrivacidad();

  const entradaRazonador = ocultar(
    JSON.stringify({
      expediente: construirExpediente(caso),
      planes: PLANES.map((p) => ({ id: p.id, nombre: p.nombre, precio: p.oferta.precioTexto })),
      etiquetas: ETIQUETAS_CAMPOS,
      opcionales: CAMPOS_OPCIONALES,
      ultimoMensaje: texto,
    })
  );

  const rawDecision = await modelo(PROMPT_RAZONADOR, entradaRazonador);
  const decision: DecisionTurno = {
    destinatario: rawDecision.destinatario === 'dueno_qr' ? 'dueno_qr' : 'activaqr',
    intenciones: Array.isArray(rawDecision.intenciones) ? rawDecision.intenciones : [],
    preguntas: Array.isArray(rawDecision.preguntas) ? rawDecision.preguntas : [],
    temas: Array.isArray(rawDecision.temas) ? rawDecision.temas : [],
    plan: rawDecision.plan || '',
    compromiso: rawDecision.compromiso || 'ninguno',
    viene_de_estado: Boolean(rawDecision.viene_de_estado),
    hechos: Array.isArray(rawDecision.hechos)
      ? rawDecision.hechos.map((h: any) => ({
          campo: String(h.campo || ''),
          accion: h.accion || 'declarar',
          valor: typeof h.valor === 'string' ? restaurar(h.valor) : '',
          cita: typeof h.cita === 'string' ? restaurar(h.cita) : '',
        }))
      : [],
    memoria: String(rawDecision.memoria || ''),
  };

  // Router: si el mensaje va dirigido al dueño del QR escaneado y no hay venta activa, Alejandra guarda silencio
  if (decision.destinatario === 'dueno_qr' && caso.estado_oportunidad === 'solo_visitante') {
    caso.traza.push({
      turno: caso.turno,
      autor: 'visitante',
      mensaje: texto,
      accion: 'router_para_dueno_qr_silencio',
      detalle: { referente: caso.referente_vigente?.slug },
    });
    return { respuesta: null, decision };
  }

  // Si viene de un Estado, se registra como motivo de consulta sin borrar al referente B
  if (decision.viene_de_estado) {
    caso.motivo_consulta = 'estado_whatsapp';
    if (caso.estado_oportunidad === 'solo_visitante') {
      caso.origen = 'estado_whatsapp';
    }
  }

  // Asignar plan si el cliente eligió uno nuevo
  if (decision.plan && decision.plan !== caso.linea_elegida) {
    asignarPlan(caso, decision.plan);
  }

  // Casos especiales deterministas de seguridad / negocio
  if (decision.compromiso === 'soporte_pago') {
    caso.estado_oportunidad = 'derivado_soporte';
    const resp =
      `Entiendo, vamos a revisar tu caso de inmediato con soporte para no generar ningún segundo cobro. ` +
      `Comparto tu referencia de pedido (${caso.order_id}) con el último estado verificable (${caso.ultimo_estado_verificable}) para que lo atiendan.`;
    caso.traza.push({
      turno: caso.turno,
      autor: 'visitante',
      mensaje: texto,
      accion: 'soporte_pago',
      detalle: { order_id: caso.order_id, ultimo_estado: caso.ultimo_estado_verificable },
    });
    caso.traza.push({ turno: caso.turno, autor: 'alejandra', mensaje: resp, accion: 'derivacion_soporte' });
    return { respuesta: resp, decision };
  }

  if (decision.compromiso === 'reventa') {
    caso.estado_oportunidad = 'derivado_comercial';
    const resp =
      `Qué excelente que quieras comercializar ActivaQR. Como se trata de distribución/reventa, ` +
      `te derivo directamente con nuestro responsable comercial para que revisen condiciones juntos.`;
    caso.traza.push({ turno: caso.turno, autor: 'visitante', mensaje: texto, accion: 'solicitud_reventa' });
    caso.traza.push({ turno: caso.turno, autor: 'alejandra', mensaje: resp, accion: 'derivacion_comercial' });
    return { respuesta: resp, decision };
  }

  if (decision.compromiso === 'saldo_informe') {
    const resp =
      `Para revisar tu saldo o tu informe debes ingresar directamente en la web de ActivaQR, ` +
      `en las secciones "Mi saldo" o "Mi informe". Por WhatsApp no manejamos comandos ni pedimos tu PIN.`;
    caso.traza.push({ turno: caso.turno, autor: 'visitante', mensaje: texto, accion: 'consulta_saldo_informe' });
    caso.traza.push({ turno: caso.turno, autor: 'alejandra', mensaje: resp, accion: 'orientacion_web' });
    return { respuesta: resp, decision };
  }

  // Solo precio -> no abre ficha ni pide datos
  if (decision.compromiso === 'solo_precio') {
    if (caso.estado_oportunidad === 'solo_visitante') {
      caso.estado_oportunidad = 'explorando';
    }
    const precioTxt = caso.plan.oferta.precioTexto;
    const resp = `El ${caso.plan.nombre} cuesta ${precioTxt}.`;
    caso.traza.push({ turno: caso.turno, autor: 'visitante', mensaje: texto, accion: 'solo_precio' });
    caso.traza.push({ turno: caso.turno, autor: 'alejandra', mensaje: resp, accion: 'respuesta_solo_precio' });
    return { respuesta: resp, decision };
  }

  // Duda / explicación -> no iniciar ficha todavía
  if (decision.compromiso === 'duda_explicacion' && caso.estado_oportunidad !== 'armando_ficha') {
    caso.estado_oportunidad = 'explorando';
  }

  // Iniciar ficha -> abre oportunidad propia conservando atribución vigente
  if (decision.compromiso === 'iniciar_ficha' || decision.hechos.length > 0) {
    if (caso.estado_oportunidad === 'solo_visitante' || caso.estado_oportunidad === 'explorando') {
      caso.estado_oportunidad = 'armando_ficha';
      if (!caso.linea_elegida) {
        asignarPlan(caso, decision.plan || 'digital');
      }
    }
  }

  // Aplicar hechos extraídos
  const erroresCampos: string[] = [];
  for (const h of decision.hechos) {
    if (!h.campo) continue;
    const res = validarYGuardarCampo(caso, h.campo, h.accion, h.valor);
    if (!res.ok && res.error) erroresCampos.push(res.error);
  }

  // Confirmar ficha -> SOLO si ya se mostró el resumen completo
  if (decision.compromiso === 'confirmar_ficha') {
    if (!caso.resumen_mostrado) {
      // No se puede confirmar sin haber mostrado el resumen primero
      decision.compromiso = 'iniciar_ficha';
    } else {
      caso.confirmado = true;
      caso.estado_oportunidad = 'listo_para_activaqr';
      caso.ultimo_estado_verificable = 'confirmado_piloto_sin_cobro';
      caso.payload_activaqr = construirPayloadActivaQR(caso);
      const resp =
        `¡Perfecto! Tu ficha quedó confirmada en el piloto (sin cobro real) y lista para enviarse a ActivaQR ` +
        `con referencia ${caso.prepare_oficial?.referencia_oficial || caso.order_id}.`;
      caso.traza.push({
        turno: caso.turno,
        autor: 'visitante',
        mensaje: texto,
        accion: 'confirmacion_cliente',
      });
      caso.traza.push({
        turno: caso.turno,
        autor: 'alejandra',
        mensaje: resp,
        accion: 'pedido_confirmado_piloto',
        detalle: { order_id: caso.order_id },
      });
      return { respuesta: resp, decision };
    }
  }

  // Si estamos armando ficha y ya no faltan campos, consultar /api/orders/prepare y mostrar resumen
  const pendientes = camposPendientes(caso);
  if (caso.estado_oportunidad === 'armando_ficha' && pendientes.length === 0 && erroresCampos.length === 0) {
    const prep = await prepararResumenYValidarPrecio(caso, opciones?.prepararOpciones);
    let respuestaResumen = prep.mensaje;

    // Si en el mismo turno que completó los datos también hizo una duda (ej. "Omitir, ¿luego puedo editar?"),
    // anteponemos la respuesta a su duda usando el redactor o regla verificada.
    if (decision.preguntas.length > 0 || decision.temas.includes('edicion')) {
      const notaEdicion = decision.temas.includes('edicion')
        ? 'Dejé la foto/logo como omitida por ahora; luego podrás agregarla o cambiarla desde la web de ActivaQR con tu código de edición (no hace falta que me lo envíes por aquí).\n\n'
        : '';
      respuestaResumen = notaEdicion + respuestaResumen;
    }

    caso.traza.push({
      turno: caso.turno,
      autor: 'visitante',
      mensaje: texto,
      accion: 'datos_completos',
      detalle: { hechos: decision.hechos },
    });
    caso.traza.push({
      turno: caso.turno,
      autor: 'alejandra',
      mensaje: respuestaResumen,
      accion: prep.ok ? 'resumen_con_prepare_oficial' : 'detenido_por_discrepancia_precio',
    });
    return { respuesta: respuestaResumen, decision };
  }

  // Redactar respuesta normal con biblioteca + expediente
  const siguienteCampo = pendientes[0] || null;
  const entradaRedactor = ocultar(
    JSON.stringify({
      biblioteca: consultarBiblioteca(decision.temas, caso.plan.id),
      expediente: construirExpediente(caso),
      ultimoMensaje: texto,
      compromiso: decision.compromiso,
      dudas: decision.preguntas,
      erroresCampos,
      siguienteCampo: siguienteCampo
        ? { clave: siguienteCampo, etiqueta: ETIQUETAS_CAMPOS[siguienteCampo], esOpcional: CAMPOS_OPCIONALES.includes(siguienteCampo) }
        : null,
    })
  );

  const rawRedaccion = await modelo(PROMPT_REDACTOR, entradaRedactor);
  const respuesta = restaurar(String(rawRedaccion.respuesta || '').trim()) || '¿En qué te puedo ayudar con tu Contacto Digital?';

  caso.traza.push({
    turno: caso.turno,
    autor: 'visitante',
    mensaje: texto,
    accion: decision.compromiso,
    detalle: { hechos: decision.hechos, pendientes_despues: pendientes },
  });
  caso.traza.push({
    turno: caso.turno,
    autor: 'alejandra',
    mensaje: respuesta,
    accion: siguienteCampo ? `pedir_${siguienteCampo}` : 'responder_duda',
  });

  return { respuesta, decision };
}
