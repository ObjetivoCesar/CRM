import assert from 'node:assert/strict';
import { enviarPedidoBotCreate } from '../lib/activaqr/piloto/activaqr_client';
import {
  abrirCasoPiloto,
  camposPendientes,
  prepararResumenYValidarPrecio,
  registrarSolicitudFicha,
} from '../lib/activaqr/piloto/motor';
import { procesarTurnoPiloto } from '../lib/activaqr/piloto/razonador';

async function run() {
  console.log('==============================================================');
  console.log('PILOTO AISLADO: ALEJANDRA VENDE ACTIVAQR (CRM V2)');
  console.log('==============================================================\n');

  // ------------------------------------------------------------------
  // ESCENARIO 1: Joyería A (Lunes) -> Copiadora B (Martes) -> Estado + "quiero el mío" (Viernes)
  // ------------------------------------------------------------------
  const caso = abrirCasoPiloto('593991122334');

  // 1. Lunes: Pide ficha de Joyería A
  const r1 = registrarSolicitudFicha(caso, {
    slug: 'joyeria-a',
    nombre_negocio: 'Joyería A',
    seller_code: 'JOYERIA_A',
    fecha: '2026-12-21T10:00:00-05:00',
  });
  assert.equal(r1.silencio, true);
  assert.equal(r1.respuesta, null);
  assert.equal(caso.referente_vigente?.slug, 'joyeria-a');

  // 2. Martes: Pide ficha de Copiadora B -> B vigente, A en historial
  const r2 = registrarSolicitudFicha(caso, {
    slug: 'copiadora-b',
    nombre_negocio: 'Copiadora B',
    seller_code: 'COPIADORA_B',
    fecha: '2026-12-22T15:30:00-05:00',
  });
  assert.equal(r2.silencio, true);
  assert.equal(r2.respuesta, null);
  assert.equal(caso.referente_vigente?.slug, 'copiadora-b');
  assert.equal(caso.historial_referentes.length, 2);
  assert.equal(caso.historial_referentes[0].slug, 'joyeria-a');

  // 3. Viernes: Pregunta solo el precio primero (no debe asumir compra)
  const rPrecio = await procesarTurnoPiloto(caso, 'Solo el precio');
  console.log('👤 [Solo precio] -> 🤖', rPrecio.respuesta);
  assert.match(rPrecio.respuesta || '', /35/);
  assert.equal(caso.confirmado, false);
  assert.notEqual(caso.estado_oportunidad, 'armando_ficha');

  // 4. Viernes: Responde a un Estado y dice "quiero el mío"
  const rEstado = await procesarTurnoPiloto(caso, 'Vi tu estado en WhatsApp, quiero el mío');
  console.log('👤 [Estado + quiero el mío] -> 🤖', rEstado.respuesta);
  assert.equal(caso.motivo_consulta, 'estado_whatsapp');
  assert.equal(caso.referente_vigente?.slug, 'copiadora-b'); // B conserva la atribución
  assert.equal(caso.estado_oportunidad, 'armando_ficha');

  // 5. Envía datos de negocio
  const rDatos = await procesarTurnoPiloto(
    caso,
    'Es para negocio: Estudio Contable Loja. El contacto es Diego Mendoza. Mi WhatsApp público es 0991122334, mi correo contacto@estudioloja.ec y mi actividad es Servicios contables y tributarios.'
  );
  console.log('👤 [Datos negocio] -> 🤖', rDatos.respuesta);
  assert.equal(caso.datos.tipo, 'negocio');
  assert.equal(caso.datos.negocio, 'Estudio Contable Loja');
  assert.equal(caso.datos.contacto_nombre, 'Diego');
  assert.equal(caso.datos.contacto_apellido, 'Mendoza');
  assert.equal(caso.datos.whatsapp, '0991122334');
  assert.equal(caso.datos.correo, 'contacto@estudioloja.ec');

  // 6. "Omitir, ¿luego puedo editar?"
  const rOmitir = await procesarTurnoPiloto(caso, 'Omitir, ¿luego puedo editar?');
  console.log('👤 [Omitir + editar] -> 🤖', rOmitir.respuesta);
  assert.ok(caso.datos_omitidos.includes('foto_url'));
  assert.match((rOmitir.respuesta || '').toLowerCase(), /código de edición|editar/);
  assert.doesNotMatch((rOmitir.respuesta || '').toLowerCase(), /envíame tu código|pásame tu código|dame tu código/);

  // 7. Omite enlaces para completar ficha -> dispara /api/orders/prepare y resumen
  const rOmitirEnlaces = await procesarTurnoPiloto(caso, 'Omitir enlaces por ahora');
  console.log('👤 [Omitir enlaces] -> 🤖\n' + rOmitirEnlaces.respuesta);
  assert.equal(camposPendientes(caso).length, 0);
  assert.equal(caso.resumen_mostrado, true);
  assert.ok(caso.prepare_oficial);
  assert.equal(caso.prepare_oficial?.total_centavos, 4025);

  // 8. Confirma el resumen
  const rConfirmar = await procesarTurnoPiloto(caso, 'Sí, confirmo todo correcto');
  console.log('👤 [Confirmar] -> 🤖', rConfirmar.respuesta);
  assert.equal(caso.confirmado, true);
  assert.ok(caso.payload_activaqr);

  console.log('\n--- TRAZABILIDAD DEL CHAT ---');
  for (const ev of caso.traza) {
    console.log(`[T${ev.turno}] (${ev.autor}) [${ev.accion}]: ${ev.mensaje.replace(/\n/g, ' | ')}`);
  }

  console.log('\n--- FICHA ARMADA ---');
  console.log(JSON.stringify({
    order_id: caso.order_id,
    estado_oportunidad: caso.estado_oportunidad,
    plan: caso.plan.id,
    origen: caso.origen,
    motivo_consulta: caso.motivo_consulta,
    referente_vigente: caso.referente_vigente,
    historial_referentes: caso.historial_referentes,
    datos: caso.datos,
    datos_omitidos: caso.datos_omitidos,
  }, null, 2));

  console.log('\n--- RESPUESTA /api/orders/prepare ---');
  console.log(JSON.stringify(caso.prepare_oficial, null, 2));

  console.log('\n--- JSON EXACTO QUE SE ENVIARÍA A ACTIVAQR (/api/orders/bot-create) ---');
  console.log(JSON.stringify(caso.payload_activaqr, null, 2));

  const resBotCreate = await enviarPedidoBotCreate(caso.payload_activaqr!);
  console.log('\n--- RESPUESTA /api/orders/bot-create (dry_run: true) ---');
  console.log(JSON.stringify(resBotCreate, null, 2));

  // Prueba de discrepancia de monto (expected_amount_cents alterado: 3500 en vez de 4025)
  const payloadAlterado = { ...caso.payload_activaqr!, expected_amount_cents: 3500 };
  const resMismatch = await enviarPedidoBotCreate(payloadAlterado);
  console.log('\n--- RESPUESTA /api/orders/bot-create (expected_amount_cents=3500, esperado 409) ---');
  console.log(JSON.stringify(resMismatch, null, 2));
  if (resMismatch.modo === 'activaqr_http') {
    assert.equal(resMismatch.status, 409);
  }

  // ------------------------------------------------------------------
  // ESCENARIO 2: Casos especiales y discrepancia de precio
  // ------------------------------------------------------------------
  console.log('\n==============================================================');
  console.log('ESCENARIO 2: CASOS ESPECIALES Y VALIDACIONES');
  console.log('==============================================================');

  const casoDuda = abrirCasoPiloto('593988001122');
  const rDuda = await procesarTurnoPiloto(casoDuda, 'Sí, pero explícame cómo funciona primero');
  console.log('• Duda ("Sí, pero explícame") -> estado:', casoDuda.estado_oportunidad, '| resp:', rDuda.respuesta);
  assert.notEqual(casoDuda.estado_oportunidad, 'armando_ficha');

  const casoSoporte = abrirCasoPiloto('593988001133');
  casoSoporte.ultimo_estado_verificable = 'pago_reportado_pendiente_verificacion';
  const rSop = await procesarTurnoPiloto(casoSoporte, 'Ya pagué y no me llegó mi contacto');
  console.log('• Ya pagué -> estado:', casoSoporte.estado_oportunidad, '| resp:', rSop.respuesta);
  assert.equal(casoSoporte.estado_oportunidad, 'derivado_soporte');

  const casoReventa = abrirCasoPiloto('593988001144');
  const rRev = await procesarTurnoPiloto(casoReventa, 'Quiero venderlos en mi ciudad, qué comisión dan?');
  console.log('• Quiero venderlos -> estado:', casoReventa.estado_oportunidad, '| resp:', rRev.respuesta);
  assert.equal(casoReventa.estado_oportunidad, 'derivado_comercial');

  const casoSaldo = abrirCasoPiloto('593988001155');
  const rSal = await procesarTurnoPiloto(casoSaldo, 'Quiero ver mi saldo y mi informe');
  console.log('• Saldo/informe -> resp:', rSal.respuesta);
  assert.match(rSal.respuesta || '', /Mi saldo/i);

  // Discrepancia de precio en /api/orders/prepare
  const casoDisc = abrirCasoPiloto('593988001166');
  casoDisc.datos = {
    tipo: 'persona',
    nombres: 'Ana',
    apellidos: 'Pérez',
    whatsapp: '0988001166',
    correo: 'ana@ejemplo.ec',
    profesion: 'Abogada',
  };
  casoDisc.datos_omitidos = ['foto_url', 'enlaces'];
  const prepDisc = await prepararResumenYValidarPrecio(casoDisc, { simularOffline: true, forzarDiscrepanciaCentavos: 4500 });
  console.log('• Discrepancia /api/orders/prepare -> ok:', prepDisc.ok, '| estado:', casoDisc.estado_oportunidad);
  assert.equal(prepDisc.ok, false);
  assert.equal(casoDisc.estado_oportunidad, 'revision_precio');

  console.log('\n✅ TODAS LAS PRUEBAS DEL PILOTO AISLADO PASARON EXITOSAMENTE.');
}

run().catch((err) => {
  console.error('❌ Error en prueba:', err);
  process.exit(1);
});
