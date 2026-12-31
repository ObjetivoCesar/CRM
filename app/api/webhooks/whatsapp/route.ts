import { NextResponse } from 'next/server';
import { db } from '@/lib/db';
import { interactions, contacts, discoveryLeads, whatsappLogs, contactChannels, donnaChatMessages, referralLeads } from '@/lib/db/schema';
import { sql, eq, and, or, gt, gte, isNull } from 'drizzle-orm';
import { cortexRouter } from '@/lib/donna/services/CortexRouterService';
import { whatsappService, WhatsAppCarouselCard } from '@/lib/whatsapp/WhatsAppService';
import { esNumeroPilotoActivaQR, registrarReferenteEnFicha } from '@/lib/activaqr/piloto/adapter';
import { getGoogleContactsService } from '@/lib/google/ContactsService';
import { waitUntil } from '@vercel/functions';

export const dynamic = 'force-dynamic';
// La función debe permanecer viva ~120s para el seguimiento con carrusel (waitUntil).
export const maxDuration = 300;

export async function GET(req: Request) {
    const { searchParams } = new URL(req.url);
    const mode = searchParams.get('hub.mode');
    const token = searchParams.get('hub.verify_token');
    const challenge = searchParams.get('hub.challenge');

    const VERIFY_TOKEN = process.env.META_WA_VERIFY_TOKEN;

    if (mode && token) {
        if (mode === 'subscribe' && token === VERIFY_TOKEN) {
            console.log('✅ WEBHOOK_VERIFIED (Active Route)');
            return new NextResponse(challenge, { status: 200 });
        } else {
            console.warn('❌ WEBHOOK_VERIFICATION_FAILED: Token Mismatch');
            return new NextResponse('Forbidden', { status: 403 });
        }
    }
    return new NextResponse('Bad Request', { status: 400 });
}

// INCOMING MESSAGES (POST)
export async function POST(req: Request) {
    try {
        const body = await req.json();
        console.log('🏁 WEBHOOK ENTRY POINT - Raw Body:', JSON.stringify(body).slice(0, 200));

        // 0. CAPTURA TÉCNICA INICIAL
        try {
            await db.insert(whatsappLogs).values({
                trigger: 'webhook_raw_receive',
                content: `Event: ${body.object || body.field || 'unknown'}`,
                status: 'processing',
                metadata: { raw: body }
            });
        } catch (e) {
            console.error('Raw Log Error:', e);
        }

        // 1. Extraer Valores
        const entry = body.entry?.[0];
        const change = entry?.changes?.[0] || (body.field === 'messages' ? body : null);
        const value = change?.value;

        if (value?.statuses) {
            return NextResponse.json({ status: 'ignored_status_update' });
        }

        const message = value?.messages?.[0];

        if (message) {
            const fromRaw = message.from;
            const from = fromRaw.replace(/\D/g, ''); // Ensure digits only for chatId consistency
            let content = '';
            let mediaData = null;

            if (message.type === 'text') {
                content = message.text?.body || '';
            } else if (['image', 'video', 'audio', 'voice', 'document'].includes(message.type)) {
                mediaData = message[message.type];
                const caption = mediaData.caption ? `: ${mediaData.caption}` : '';
                content = `[Multimedia: ${message.type}${caption}]`;
            } else if (message.type === 'interactive') {
                // Meta Interactive Messages: reply buttons (button_reply) or list picks (list_reply)
                const interactive = message.interactive;
                if (interactive?.type === 'button_reply') {
                    const button = interactive.button_reply;
                    content = button?.title || `[Interactive button]`;
                    // Persist button id/title on the message object for downstream routing
                    (message as any).buttonId = button?.id;
                    (message as any).buttonTitle = button?.title;
                } else if (interactive?.type === 'list_reply') {
                    const listItem = interactive.list_reply;
                    content = listItem?.title || `[Interactive list]`;
                    (message as any).buttonId = listItem?.id;
                    (message as any).buttonTitle = listItem?.title;
                } else {
                    content = `[Interactive: ${interactive?.type}]`;
                }
            } else {
                content = `[Mensaje de tipo ${message.type}]`;
            }

            // Capture Facebook Ads Context
            let isFbAd = !!message.referral;
            let adMetadata: { campaign?: string; adName?: string } = {};

            if (message.referral) {
                const adHeadline = message.referral.headline || 'Anuncio';
                const adBody = message.referral.body ? ` - ${message.referral.body}` : '';
                content = `[🔔 El cliente viene de Facebook Ads: "${adHeadline}"${adBody}]\n${content}`;
                console.log(`🎯 Facebook Ad Referral Detected: ${adHeadline}`);
                adMetadata.campaign = adHeadline;
                adMetadata.adName = message.referral.body || '';
            } else if (content.includes('source=fbads')) {
                isFbAd = true;
                const campaignMatch = content.match(/campaign=([^&\s]+)/);
                const adMatch = content.match(/ad_name=([^&\s]+)/);
                adMetadata.campaign = campaignMatch ? decodeURIComponent(campaignMatch[1]) : 'fbads';
                adMetadata.adName = adMatch ? decodeURIComponent(adMatch[1]) : '';
                console.log(`🎯 Facebook Ad Link Param Detected. Campaign: ${adMetadata.campaign}, Ad: ${adMetadata.adName}`);
            }

            console.log(`📩 [WEBHOOK_PARSE] From ${from}: ${content}`);

            // 2. Identify Sender (Omnichannel Identity Resolution)
            try {
                let contactId = null;
                let discoveryLeadId = null;

                // A. Try Exact Match in Contact Channels (The "Phone Book")
                // This is the fastest and most accurate method
                const [channelMatch] = await db.select()
                    .from(contactChannels)
                    .where(
                        and(
                            eq(contactChannels.platform, 'whatsapp'),
                            eq(contactChannels.identifier, from)
                        )
                    )
                    .limit(1);

                if (channelMatch) {
                    contactId = channelMatch.contactId;
                    console.log(`✅ ID Resolved via Channels: ${contactId}`);
                } else {
                    // B. Fallback: Legacy Partial Match (Auto-Healing)
                    // If not in channels, check contacts table and MIGRATE IT if found
                    const cleanFrom = from.replace(/\D/g, '');
                    const last9 = cleanFrom.slice(-9);

                    const [legacyContact] = await db.select().from(contacts)
                        .where(sql`${contacts.phone} LIKE ${'%' + last9}`)
                        .limit(1);

                    if (legacyContact) {
                        contactId = legacyContact.id;
                        console.log(`⚠️ Legacy Match Found. Auto-Healing Identity...`);

                        // AUTO-HEAL: Create the channel entry so next time it hits step A
                        try {
                            await db.insert(contactChannels).values({
                                contactId: legacyContact.id,
                                platform: 'whatsapp',
                                identifier: from,
                                isPrimary: true,
                                verified: true
                            });
                        } catch (migErr) {
                            // Ignore unique constraint errors if race condition
                        }
                    } else {
                        // C. Check Discovery Leads (Pre-Contact)
                        // ─────────────────────────────────────────────────────────────────
                        // Importante: Si la tabla discovery_leads está desactualizada en
                        // producción (ej. faltan columnas acquisition_*), el SELECT
                        // EXPLOTA con "column does not exist (42703)" y rompe TODO el
                        // flujo del webhook. Por eso envolvemos en try/catch local:
                        // si falla, seguimos como si no hubiera match (el usuario
                        // seguirá recibiendo atención vía channels/contacts path).
                        // ─────────────────────────────────────────────────────────────────
                        let foundLead: { id: string } | undefined;
                        try {
                            const [lead] = await db.select({ id: discoveryLeads.id })
                                .from(discoveryLeads)
                                .where(sql`${discoveryLeads.telefonoPrincipal} LIKE ${'%' + last9}`)
                                .limit(1);
                            foundLead = lead;
                        } catch (discoveryErr: any) {
                            // Logueamos la causa REAL de PostgreSQL (ej. 42703 column
                            // does not exist) para facilitar el diagnóstico.
                            const pgCode = discoveryErr?.cause?.code || discoveryErr?.code;
                            const pgDetail = discoveryErr?.cause?.detail || discoveryErr?.detail;
                            const pgMessage = discoveryErr?.cause?.message || discoveryErr?.message;
                            console.error('⚠️ [discovery_leads] lookup failed (non-fatal, continuing):', {
                                pgCode,
                                pgDetail,
                                pgMessage,
                                hint: 'Run migrations/028_discovery_leads_acquisition_columns.sql if columns are missing'
                            });
                            // No re-throw: continuar como si no hubiera match
                        }

                        if (foundLead) {
                            discoveryLeadId = foundLead.id;
                        } else {
                            console.log(`👤 Webhook: unknown number ${from} - Creating Temporary Visitor`);

                            // D. CREATE TEMPORARY VISITOR (So it shows in Ops Board)
                            // We need a contact record to attach messages to, otherwise the UI won't show the chat.
                            // The UI will detect this name/phone pattern and show the "Unknown" badge + "Create Contact" button.
                            try {
                                const [newGhost] = await db.insert(contacts).values({
                                    businessName: `WhatsApp ${from.slice(-4)}`,
                                    contactName: 'Nuevo Contacto (WhatsApp)',
                                    phone: from,
                                    status: 'sin_contacto', // Kanban initial stage
                                    source: isFbAd ? 'fbads' : 'whatsapp_inbound',
                                    entityType: 'lead',
                                    createdAt: new Date(),
                                    updatedAt: new Date(),
                                    lastActivityAt: new Date()
                                } as any).returning();

                                contactId = newGhost.id;

                                // Also add to channels for future stability
                                await db.insert(contactChannels).values({
                                    contactId: newGhost.id,
                                    platform: 'whatsapp',
                                    identifier: from,
                                    isPrimary: true,
                                    verified: false
                                });
                            } catch (createErr) {
                                console.error('Error creating ghost contact:', createErr);
                            }
                        }
                    }
                }

                // 2.5 UPDATE ACTIVITY & UNREAD STATUS
                // This ensures the contact moves to the top and shows a badge
                if (contactId) {
                    const updateData: any = {
                        lastActivityAt: new Date(),
                        unreadCount: sql`${contacts.unreadCount} + 1`,
                        updatedAt: new Date()
                    };
                    if (isFbAd) {
                        updateData.source = 'fbads';
                    }
                    await db.update(contacts)
                        .set(updateData)
                        .where(eq(contacts.id, contactId));
                }

                // 3.1. INTERCEPT REFERRAL LEADS (BarberosPlus)
                // ─────────────────────────────────────────────────────────────────
                // Regex mejorada: requiere separador [-:\s]+ obligatorio y mínimo 3 caracteres de código
                // Evita falsos positivos como "soy REFerente de ventas"
                const refMatch = content.match(/\bREF[-:\s]+([a-z0-9_-]{3,})\b/i)
                    || content.match(/\[REF[-:\s]+([a-z0-9_-]{3,})\]/i)
                    || content.match(/vengo de parte de\s+([a-z0-9_]{3,})/i)
                    || content.match(/de parte de\s+([a-z0-9_]{3,})/i);
                const referralCode = refMatch ? refMatch[1].toUpperCase() : null;

                const now = new Date();
                const fortyFiveDaysAgo = new Date(Date.now() - 45 * 24 * 60 * 60 * 1000);

                // Buscar si existe un lead de referral activo (< 45 días y no convertido)
                // Usamos únicamente capturedAt para compatibilidad inmediata con la BD en producción
                const [existingReferralLead] = await db.select()
                    .from(referralLeads)
                    .where(
                        and(
                            eq(referralLeads.phone, from),
                            eq(referralLeads.converted, false),
                            gte(referralLeads.capturedAt, fortyFiveDaysAgo)
                        )
                    )
                    .orderBy(sql`${referralLeads.capturedAt} DESC`)
                    .limit(1);

                // CASO A: El usuario intenta escanear un código DISTINTO teniendo ya una atribución activa
                if (referralCode && existingReferralLead && referralCode !== existingReferralLead.referralCode) {
                    console.log(`[Referral Bot] Conflicto de código: ${from} escaneó ${referralCode} pero ya tiene asignado ${existingReferralLead.referralCode}`);
                    
                    const conflictMsgId = `ref_conflict_${message.id}`;
                    const { webhookEventsProcessed } = await import('@/lib/db/schema');
                    const [alreadyProcessed] = await db.select()
                        .from(webhookEventsProcessed)
                        .where(and(
                            eq(webhookEventsProcessed.provider, 'whatsapp'),
                            eq(webhookEventsProcessed.externalId, conflictMsgId)
                        ))
                        .limit(1);

                    if (!alreadyProcessed) {
                        try {
                            await db.insert(webhookEventsProcessed).values({
                                provider: 'whatsapp',
                                externalId: conflictMsgId,
                            });
                        } catch (e) {}

                        waitUntil((async () => {
                            await whatsappService.sendMessage(from, `¡Hola! Ya estabas registrado previamente con el código de referido *${existingReferralLead.referralCode}*. Tu atribución inicial se mantiene activa. 🙌`);
                        })());
                    }

                    return NextResponse.json({ status: 'referral_code_conflict_notified' });
                }

                // CASO B: NUEVO LEAD CAPTURADO (Escaneó un código y no tiene lead activo previo o su lead anterior expiró)
                if (referralCode && !existingReferralLead) {
                    console.log(`[Referral Bot] Capturando nuevo lead: código ${referralCode} desde ${from}`);
                    
                    const captureMsgId = `ref_capture_${message.id}`;
                    const { webhookEventsProcessed } = await import('@/lib/db/schema');
                    const [alreadyProcessed] = await db.select()
                        .from(webhookEventsProcessed)
                        .where(and(
                            eq(webhookEventsProcessed.provider, 'whatsapp'),
                            eq(webhookEventsProcessed.externalId, captureMsgId)
                        ))
                        .limit(1);

                    if (alreadyProcessed) {
                        console.log(`⚠️ [Referral Bot] Duplicate capture event detected (${captureMsgId}). Skipping.`);
                        return NextResponse.json({ status: 'referral_lead_duplicate_ignored' });
                    }

                    try {
                        await db.insert(webhookEventsProcessed).values({
                            provider: 'whatsapp',
                            externalId: captureMsgId,
                        });
                    } catch (idempotencyErr) {
                        return NextResponse.json({ status: 'referral_lead_race_condition_ignored' });
                    }

                    await db.insert(referralLeads).values({
                        phone: from,
                        referralCode,
                        clientName: value?.contacts?.[0]?.profile?.name || `WhatsApp ${from.slice(-4)}`,
                        sessionState: 'ACTIVE',
                    });

                    // DISPARO ÚNICO DE SECUENCIA AUTOMATIZADA (Single-shot, non-blocking)
                    waitUntil((async () => {
                        try {
                            // T+0s: Video inicial
                            await whatsappService.sendMessage(from, 'Es duro decirlo pero debes saberlo 👇', {}, {
                                type: 'video',
                                url: 'https://activaqr-archivos.b-cdn.net/barberos/Barberos-bot.mp4',
                                filename: 'Barberos-bot.mp4'
                            }).catch(e => console.error('[Referral Bot] Error video:', e));

                            // T+10s: Mensaje de reflexión retórica
                            await new Promise(resolve => setTimeout(resolve, 10000));
                            await whatsappService.sendMessage(from, '¿Tienes idea de cuántos clientes reales tienes ahorita mismo? 🤔').catch(e => console.error('[Referral Bot] Error pregunta:', e));

                            // T+25s: Explicación (simula pausa de lectura)
                            await new Promise(resolve => setTimeout(resolve, 15000));
                            await whatsappService.sendMessage(from, 'No estar seguro es normal.').catch(() => {});
                            await new Promise(resolve => setTimeout(resolve, 3500));
                            await whatsappService.sendMessage(from, 'Pero cuando hay arriendo, sueldos, luz, agua por pagar cada mes...\n\nsaber:\n- cuántos clientes tienes\n- cuáles van a volver\n- quién de tu equipo te trae más clientes\n\nEso es lo único que te deja manejar tu negocio con tranquilidad.').catch(() => {});

                            // T+55s: Cierre con link directo de registro + vCard de César para atención personal
                            await new Promise(resolve => setTimeout(resolve, 25000));
                            await whatsappService.sendMessage(from, '¡Genial! 🙌 Empieza tus 15 días gratis aquí:\n\n👉 https://www.barberosplus.com/crear-cuenta\n\nSi necesitas algo o tienes dudas, te paso el contacto de César para atención personal. ¡Éxitos! 💈').catch(() => {});

                            await new Promise(resolve => setTimeout(resolve, 1500));
                            await whatsappService.sendMessage(from, '', {}, {
                                type: 'contacts',
                                contacts: [{
                                    name: { formatted_name: 'César Reyes Jaramillo', first_name: 'César', last_name: 'Reyes' },
                                    phones: [{ phone: '+593963410409', type: 'WORK', wa_id: '593963410409' }]
                                }]
                            }).catch(() => {});
                        } catch (seqError) {
                            console.error('[Referral Bot] Exception in automated sequence execution:', seqError);
                        }
                    })());

                    return NextResponse.json({ status: 'referral_lead_captured' });
                }

                // NOTA: Se eliminó el bloque interceptor "if (existingReferralLead)".
                // Los mensajes posteriores del usuario NUNCA se bloquean y fluyen a otros triggers
                // (contacto:slug, #activa-vcf, o la cola de mensajes de Ale/Donna).

                // 3.4. INTERCEPT DYNAMIC QR CODES (Contacto:slug)
                // ─────────────────────────────────────────────────────────────────
                // ARQUITECTURA DE RESILIENCIA:
                // 1. IDEMPOTENCIA: Usamos message.id para marcar eventos ya procesados.
                //    Si Meta reintenta el mismo webhook, lo ignoramos sin duplicar el envío.
                // 2. waitUntil: Respondemos 200 a Meta en <100ms. Todo el trabajo pesado
                //    (API call, DB, envío WA) ocurre en background. Esto evita que Meta
                //    active sus reintentos automáticos por timeout (5s).
                // 3. ERROR AMIGABLE: Si el slug no existe (404) o hay error, el usuario
                //    recibe un mensaje explicativo en lugar de silencio.
                // ─────────────────────────────────────────────────────────────────
                if (content.trim().toLowerCase().startsWith('contacto:')) {
                    const slug = content.split(':')[1]?.trim();
                    const messageId = message.id; // ID único de Meta por mensaje
                    console.log(`📇 [QR_VCARD_DYNAMIC] Slug: ${slug} | MsgID: ${messageId} | From: ${from}`);

                    if (slug && messageId) {
                        // IDEMPOTENCIA: ¿Ya procesamos este mensaje exacto?
                        // Esto protege contra los reintentos de Meta (el mismo webhook puede llegar 3-5 veces)
                        const { webhookEventsProcessed } = await import('@/lib/db/schema');
                        const [alreadyProcessed] = await db.select()
                            .from(webhookEventsProcessed)
                            .where(and(
                                eq(webhookEventsProcessed.provider, 'whatsapp'),
                                eq(webhookEventsProcessed.externalId, messageId)
                            ))
                            .limit(1);

                        if (alreadyProcessed) {
                            console.log(`⚠️ [QR_VCARD_DYNAMIC] Duplicate detected (Meta retry). Skipping. MsgID: ${messageId}`);
                            return NextResponse.json({ status: 'dynamic_vcard_duplicate_ignored' });
                        }

                        // Marcar como procesado AHORA (antes de hacer el trabajo)
                        // Esto previene race conditions si dos reintentos llegan al mismo tiempo
                        try {
                            await db.insert(webhookEventsProcessed).values({
                                provider: 'whatsapp',
                                externalId: messageId,
                            });
                        } catch (idempotencyErr) {
                            // Si falla el insert por constraint UNIQUE, otro proceso ya lo tomó
                            console.log(`⚠️ [QR_VCARD_DYNAMIC] Race condition caught. Another instance is handling MsgID: ${messageId}`);
                            return NextResponse.json({ status: 'dynamic_vcard_race_condition_ignored' });
                        }

                        // Capturamos los valores que necesitamos en el closure ANTES de waitUntil
                        const capturedFrom = from;
                        const capturedSlug = slug;
                        const capturedContactId = contactId;
                        const capturedDiscoveryLeadId = discoveryLeadId;
                        const capturedProfileName = value?.contacts?.[0]?.profile?.name || `WhatsApp ${from.slice(-4)}`;

                        // waitUntil: Vercel mantiene la función viva después de responder a Meta.
                        // El usuario recibe el vCard aunque Meta ya cerró la conexión.
                        //
                        // ── AUDIT TRAIL GARANTIZADO ──────────────────────────────────────────
                        // Usamos try/finally para que el registro en `interactions` se ejecute
                        // SIEMPRE, sin importar si ActivaQR devuelve 404, si el envío falla,
                        // o si hay un error de red inesperado. Esto es la base del sistema de
                        // métricas para los clientes y el log de depuración.
                        //
                        // Campos que se registran siempre:
                        //   status        → 'success' | 'api_error_404' | 'api_error_500' |
                        //                   'send_failed' | 'invalid_response' | 'exception'
                        //   delivery_method → 'meta_api' | 'evolution_api' | 'none'
                        //   error_detail  → el error exacto si hubo falla
                        //   client        → datos del cliente de ActivaQR (si se obtuvieron)
                        // ─────────────────────────────────────────────────────────────────────
                        waitUntil((async () => {
                            // Variables de auditoría — se van llenando conforme avanza el flujo
                            let scanStatus: 'success' | 'api_error_404' | 'api_error_500' | 'send_failed' | 'invalid_response' | 'exception' = 'exception';
                            let deliveryMethod: 'meta_api' | 'evolution_api' | 'none' = 'none';
                            let errorDetail: string | null = null;
                            let clientData: any = null;
                            let vcardSent = false;

                            try {
                                // ── 1. CONSULTAR ACTIVAQR ──────────────────────────────────────
                                const response = await fetch(`https://activaqr.com/api/external/vcard?slug=${capturedSlug}`, {
                                    method: 'GET',
                                    headers: { 'x-api-key': 'activaqr-ext-m3ta-b0t-2026-s3cur3' }
                                });

                                if (!response.ok) {
                                    const httpStatus = response.status;
                                    scanStatus = httpStatus === 404 ? 'api_error_404' : 'api_error_500';
                                    errorDetail = `ActivaQR API returned HTTP ${httpStatus}`;
                                    console.error(`❌ [QR_VCARD_DYNAMIC] ${errorDetail} | slug: ${capturedSlug}`);
                                    // Feedback al usuario aunque el QR no esté disponible aún
                                    await whatsappService.sendMessage(capturedFrom,
                                        httpStatus === 404
                                            ? 'Lo sentimos, este contacto digital aún no está disponible. Por favor inténtalo en unos minutos. 🙏'
                                            : 'Hubo un problema técnico al obtener el contacto. Por favor inténtalo de nuevo. 🙏'
                                    ).catch(() => {});
                                    return; // finally sigue ejecutándose → log siempre se graba
                                }

                                const data = await response.json();
                                if (!data.success || !data.vcf_url) {
                                    scanStatus = 'invalid_response';
                                    errorDetail = 'ActivaQR response missing success=true or vcf_url';
                                    console.error(`❌ [QR_VCARD_DYNAMIC] ${errorDetail} | slug: ${capturedSlug}`);
                                    return;
                                }

                                clientData = data.client; // guardamos para el log

                                const esPiloto = esNumeroPilotoActivaQR(capturedFrom);

                                // ── 2. ENRIQUECER CONTACTO EN CRM ─────────────────────────────
                                if (capturedContactId) {
                                    try {
                                        const [existingContact] = await db.select().from(contacts).where(eq(contacts.id, capturedContactId)).limit(1);
                                        let research = (existingContact?.researchData as any) || {};
                                        if (typeof research !== 'object') research = {};
                                        research.activaqr = {
                                            slug: data.client.slug,
                                            clientName: data.client.nombre,
                                            clientEmpresa: data.client.empresa,
                                            clientWhatsapp: data.client.whatsapp,
                                            scannedAt: new Date().toISOString()
                                        };
                                        await db.update(contacts).set({
                                            botMode: (esPiloto ? 'active' : 'paused') as any,
                                            source: 'activaqr_vcard',
                                            researchData: research
                                        }).where(eq(contacts.id, capturedContactId));
                                    } catch (enrichErr: any) {
                                        // No es fatal — el envío puede continuar igual
                                        console.error('⚠️ [QR_VCARD_DYNAMIC] Error enriqueciendo contacto (no fatal):', enrichErr.message);
                                    }
                                }

                                // Pausa de IA 1h (para piloto no se pausa: el Router decide si el mensaje es para el dueño o para ActivaQR)
                                if (!esPiloto) {
                                    await db.insert(donnaChatMessages).values({
                                        chatId: capturedFrom,
                                        role: 'assistant',
                                        content: `[Sistema] IA pausada 1h — QR de ${data.client.nombre} (Networking)`,
                                        platform: 'whatsapp',
                                        messageTimestamp: new Date(),
                                        metadata: { source: 'crm_human_agent', humanPausedUntil: new Date(Date.now() + 3600000).toISOString() }
                                    }).catch(() => {});
                                }

                                // Feature flag piloto: registrar referente A/B en silencio (sin abrir venta)
                                if (esPiloto) {
                                    try {
                                        const { conversationStates } = await import('@/lib/db/schema');
                                        const [existingState] = await db.select()
                                            .from(conversationStates)
                                            .where(eq(conversationStates.key, capturedFrom))
                                            .limit(1);
                                        const parsed = existingState?.data
                                            ? (typeof existingState.data === 'string' ? JSON.parse(existingState.data as string) : existingState.data)
                                            : {};
                                        const currentFicha = parsed.ficha || parsed || {};
                                        const updatedFicha = registrarReferenteEnFicha(currentFicha, capturedFrom, {
                                            slug: data.client.slug || capturedSlug,
                                            nombre_negocio: data.client.empresa || data.client.nombre || capturedSlug,
                                            seller_code: (data.client.slug || capturedSlug).toUpperCase(),
                                        });
                                        await db.insert(conversationStates).values({
                                            key: capturedFrom,
                                            data: JSON.stringify({ ficha: updatedFicha }),
                                            updatedAt: new Date()
                                        }).onConflictDoUpdate({
                                            target: conversationStates.key,
                                            set: { data: JSON.stringify({ ficha: updatedFicha }), updatedAt: new Date() }
                                        });
                                        console.log(`🧪 [PILOTO ACTIVAQR] Referente ${capturedSlug} registrado en silencio para ${capturedFrom}`);
                                    } catch (pilotErr: any) {
                                        console.warn('⚠️ [PILOTO ACTIVAQR] Error registrando referente (no fatal):', pilotErr.message);
                                    }
                                }

                                // ── 3. ENVIAR EL .vcf ─────────────────────────────────────────
                                // El mensaje habla en nombre del cliente (comercio/profesional)
                                // no en nombre del sistema. "Soy X, aquí mi contacto digital."
                                // MODO B: Usar mensaje personalizado del cliente si existe, sino fallback
                                const qrFlowStartedAt = Date.now();
                                let vcfCaption: string;
                                console.log(`🔍 [MODO B] data.mensaje = "${data.mensaje}" | data.mensaje exists: ${data.mensaje !== undefined}`);
                                if (data.mensaje) {
                                    // DEBUG: Verificar valores de reemplazo
                                    console.log(`🔍 [MODO B] USING custom mensaje`);
                                    console.log(`🔍 [MODO B] capturedProfileName: "${capturedProfileName}"`);
                                    vcfCaption = data.mensaje.replace('{nombre}', capturedProfileName);
                                    console.log(`🔍 [MODO B] vcfCaption after replace: "${vcfCaption}"`);
                                } else {
                                    // Fallback: mensaje genérico actual
                                    console.log(`🔍 [MODO B] USING fallback (data.mensaje is empty)`);
                                    const clientIdentifier = data.client.empresa
                                        ? `${data.client.nombre} de *${data.client.empresa}*`
                                        : data.client.profesion
                                            ? `${data.client.nombre} — ${data.client.profesion}`
                                            : `*${data.client.nombre}*`;
                                    vcfCaption =
                                        `👋 ¡Hola, ${capturedProfileName}!\n\n` +
                                        `Te compartimos el contacto digital de ${clientIdentifier}.\n\n` +
                                        `📲 Toca el archivo adjunto y selecciona Guardar contacto para tener siempre a mano su número, sitio web y redes sociales.\n\n` +
                                        `🎥 En este breve video te mostramos cómo hacerlo. 👇`;
                                }

                                // Estrategia A: Meta Cloud API (primaria — URL directa)
                                try {
                                    const vcardResult = await whatsappService.sendMessage(capturedFrom, '', { source: 'qr_vcard_dynamic_auto' }, {
                                        type: 'document',
                                        url: data.vcf_url,
                                        filename: `${data.client.nombre.replace(/\s+/g, '_')}.vcf`,
                                        caption: vcfCaption
                                    });
                                    if (vcardResult?.success !== false) {
                                        vcardSent = true;
                                        deliveryMethod = 'meta_api';
                                        console.log(`✅ [QR_VCARD_DYNAMIC] vCard enviado via Meta API | ${capturedFrom}`);
                                    }
                                } catch (metaErr: any) {
                                    console.warn(`⚠️ [QR_VCARD_DYNAMIC] Meta API falló, activando Evolution fallback: ${metaErr.message}`);
                                }

                                // Estrategia B: Evolution API (fallback — Base64)
                                if (!vcardSent) {
                                    const evoUrl = process.env.WHATSAPP_API_URL;
                                    const evoKey = process.env.WHATSAPP_API_KEY;
                                    const evoInstance = process.env.WHATSAPP_INSTANCE_NAME;
                                    if (evoUrl && evoKey && evoInstance) {
                                        try {
                                            const vcfResponse = await fetch(data.vcf_url);
                                            if (vcfResponse.ok) {
                                                const vcfBase64 = Buffer.from(await vcfResponse.arrayBuffer()).toString('base64');
                                                const evoRes = await fetch(`${evoUrl}/message/sendMedia/${evoInstance}`, {
                                                    method: 'POST',
                                                    headers: { 'Content-Type': 'application/json', 'apikey': evoKey },
                                                    body: JSON.stringify({
                                                        number: capturedFrom, mediatype: 'document', mimetype: 'text/vcard',
                                                        media: vcfBase64, fileName: `${data.client.nombre.replace(/\s+/g, '_')}.vcf`, caption: vcfCaption
                                                    })
                                                });
                                                if (evoRes.ok) {
                                                    vcardSent = true;
                                                    deliveryMethod = 'evolution_api';
                                                    console.log(`✅ [QR_VCARD_DYNAMIC] vCard enviado via Evolution (fallback) | ${capturedFrom}`);
                                                } else {
                                                    const evoErrBody = await evoRes.json().catch(() => ({}));
                                                    console.error('❌ [QR_VCARD_DYNAMIC] Evolution también falló:', evoErrBody);
                                                }
                                            }
                                        } catch (evoErr: any) {
                                            console.error('❌ [QR_VCARD_DYNAMIC] Exception en Evolution fallback:', evoErr.message);
                                        }
                                    }
                                }

                                scanStatus = vcardSent ? 'success' : 'send_failed';
                                if (!vcardSent) {
                                    errorDetail = 'Both Meta API and Evolution API failed to deliver the vCard';
                                    console.error(`❌ [QR_VCARD_DYNAMIC] ${errorDetail} | ${capturedFrom}`);
                                    await whatsappService.sendMessage(capturedFrom,
                                        'No pudimos enviarte el contacto en este momento. Inténtalo de nuevo en unos minutos. 🙏'
                                    ).catch(() => {});
                                } else {
                                    // ── Video tutorial de cómo guardar el contacto ──────────────
                                    // Se envía solo si el .vcf llegó exitosamente.
                                    // Esperamos 3s para evitar que Meta entregue el video antes
                                    // que el .vcf y mantener el orden: .vcf + texto (👇) -> video.
                                    await new Promise(resolve => setTimeout(resolve, 3000));
                                    await whatsappService.sendMessage(
                                        capturedFrom,
                                        '',
                                        { source: 'qr_vcard_tutorial_video' },
                                        {
                                            type: 'video',
                                            url: 'https://crm-z2kv.vercel.app/Activaqr-Guardar-Contacto-V02.mp4'
                                        }
                                    ).catch(e => console.warn('⚠️ [QR_VCARD_DYNAMIC] Error enviando video tutorial:', e.message));
                                }

                                // Google Contacts sync (fire & forget — no bloquea el flujo)
                                const googleContacts = getGoogleContactsService();
                                if (googleContacts) {
                                    googleContacts.createContact(capturedFrom, capturedProfileName)
                                        .then(res => { if (res) console.log(`✅ [GoogleContacts] Sincronizado: ${capturedFrom}`); })
                                        .catch(e => console.error(`❌ [GoogleContacts] Error (no fatal):`, e.message));
                                }

                                // ── Seguimiento a los 2 minutos: carrusel ActivaQR con 4 CTA ──
                                // Un carrusel es un solo mensaje de servicio; cada tarjeta abre
                                // el mismo handoff para que cualquiera de los 4 botones active el flujo.
                                if (vcardSent) {
                                    const waitMs = Math.max(0, 120000 - (Date.now() - qrFlowStartedAt));
                                    if (waitMs > 0) {
                                        await new Promise(resolve => setTimeout(resolve, waitMs));
                                    }

                                    const handoffUrl = process.env.CONSTRUCTOR_BOTS_HANDOFF_URL;
                                    const handoffToken = process.env.CONSTRUCTOR_BOTS_HANDOFF_TOKEN;
                                    if (handoffUrl && handoffToken) {
                                        try {
                                            const parsedTimeout = Number(process.env.CONSTRUCTOR_BOTS_HANDOFF_TIMEOUT_MS);
                                            const timeoutMs = Number.isFinite(parsedTimeout) && parsedTimeout > 0 ? parsedTimeout : 4000;
                                            const handoffRes = await fetch(handoffUrl, {
                                                method: 'POST',
                                                headers: {
                                                    'Content-Type': 'application/json',
                                                    'Authorization': `Bearer ${handoffToken}`
                                                },
                                                body: JSON.stringify({
                                                    event_id: `whatsapp_qr:${messageId}`,
                                                    client_code: data.client?.slug || capturedSlug,
                                                    phone_e164: `+${capturedFrom}`,
                                                    product_code: 'contacto-digital',
                                                    source: 'whatsapp_qr',
                                                    display_name: capturedProfileName || null,
                                                    occurred_at: new Date().toISOString()
                                                }),
                                                signal: AbortSignal.timeout(timeoutMs)
                                            });
                                            if (handoffRes.ok) {
                                                const handoffData = await handoffRes.json().catch(() => null);
                                                const handoffLink = typeof handoffData?.handoff_url === 'string' ? handoffData.handoff_url.trim() : '';
                                                if (handoffLink) {
                                                    const baseUrl = 'https://crm-z2kv.vercel.app';
                                                    const carouselCards: WhatsAppCarouselCard[] = [
                                                        {
                                                            imageUrl: `${baseUrl}/ActivaQR-carrusel-v02/01-tu-qr.png`,
                                                            bodyText: 'Edítalo online, sin reimprimir.',
                                                            buttonText: 'Quiero mi QR',
                                                            buttonUrl: handoffLink
                                                        },
                                                        {
                                                            imageUrl: `${baseUrl}/ActivaQR-carrusel-v02/02-contacto.png`,
                                                            bodyText: 'Todo en un escaneo, sin apps.',
                                                            buttonText: 'Ver cómo funciona',
                                                            buttonUrl: handoffLink
                                                        },
                                                        {
                                                            imageUrl: `${baseUrl}/ActivaQR-carrusel-v02/03-whatsapp.png`,
                                                            bodyText: 'Gana 5% por compra con tu QR.',
                                                            buttonText: 'Ver cashback',
                                                            buttonUrl: handoffLink
                                                        },
                                                        {
                                                            imageUrl: `${baseUrl}/ActivaQR-carrusel-v02/04-precio.png`,
                                                            bodyText: '$35 + IVA/año. ¿Quieres vender?',
                                                            buttonText: 'Pedir o vender',
                                                            buttonUrl: handoffLink
                                                        }
                                                    ];
                                                    await whatsappService.sendInteractiveCarousel(
                                                        capturedFrom,
                                                        '👋 ¿Viste lo fácil que fue guardar este contacto?\n\nEn ActivaQR creamos el tuyo con su propio QR por $35 + IVA/año.',
                                                        carouselCards
                                                    );
                                                    console.log(`✅ [QR_CARRUSEL] Carrusel de 4 tarjetas enviado a ${capturedFrom}`);
                                                } else {
                                                    console.warn('⚠️ [QR_CARRUSEL] Handoff sin handoff_url; se omite el carrusel');
                                                }
                                            } else {
                                                console.warn(`⚠️ [QR_CARRUSEL] Handoff no disponible (HTTP ${handoffRes.status}); se omite el carrusel`);
                                            }
                                        } catch (err: any) {
                                            console.warn('⚠️ [QR_CARRUSEL] Handoff/carrusel omitido por fallo no fatal:', err?.message || err);
                                        }
                                    }
                                }

                            } catch (err: any) {
                                scanStatus = 'exception';
                                errorDetail = err.message || 'Unknown exception';
                                console.error('❌ [QR_VCARD_DYNAMIC] Unhandled exception in waitUntil:', errorDetail);
                                // Último recurso: avisar al usuario
                                await whatsappService.sendMessage(capturedFrom, 'Hubo un error inesperado. Por favor escanea el QR de nuevo. 🙏').catch(() => {});

                            } finally {
                                // ── AUDIT LOG PERMANENTE ──────────────────────────────────────
                                // Este bloque se ejecuta SIEMPRE: éxito, error de API, o excepción.
                                // Es la fuente de verdad para métricas de clientes y depuración.
                                // Consulta de ejemplo: SELECT * FROM interactions
                                //   WHERE metadata->>'source' = 'qr_vcard_scan'
                                //   AND metadata->>'slug' = 'tu-slug-aqui'
                                //   ORDER BY "performedAt" DESC;
                                try {
                                    await db.insert(interactions).values({
                                        contactId: capturedContactId,
                                        discoveryLeadId: capturedDiscoveryLeadId,
                                        type: 'whatsapp',
                                        content: `Contacto:${capturedSlug}`,
                                        direction: 'inbound',
                                        performedAt: new Date(),
                                        createdAt: new Date(),
                                        metadata: {
                                            source: 'qr_vcard_scan',
                                            slug: capturedSlug,
                                            status: scanStatus,          // ← éxito o tipo de falla exacto
                                            delivery_method: deliveryMethod, // ← cómo se entregó
                                            error_detail: errorDetail,   // ← por qué falló (si aplica)
                                            phone: capturedFrom,         // ← quién escaneó
                                            client: clientData,          // ← datos del dueño del QR
                                        }
                                    });
                                    console.log(`📊 [QR_VCARD_AUDIT] slug=${capturedSlug} | from=${capturedFrom} | status=${scanStatus} | via=${deliveryMethod}`);
                                } catch (logErr: any) {
                                    // Si esto falla, al menos queda en los logs de Vercel
                                    console.error('🚨 [QR_VCARD_AUDIT] CRITICAL: Failed to write audit log to DB:', logErr.message);
                                }
                            }
                        })());
                    }

                    // ✅ 200 a Meta INMEDIATAMENTE (< 100ms) — independiente de lo que haga waitUntil
                    return NextResponse.json({ status: 'dynamic_vcard_intercepted' });
                }

                // 3.5. INTERCEPT SPECIAL QR CODES (e.g. VCard)
                if (content.toLowerCase().includes('#activa-vcf')) {
                    console.log(`📇 [QR_VCARD] Intercepted VCard request from ${from}`);
                    
                    // Extraer nombre de quien escanea desde el webhook payload
                    const contactName = value?.contacts?.[0]?.profile?.name || `WhatsApp ${from.slice(-4)}`;
                    
                    try {
                        // Log the incoming message interaction in DB so it's visible in the CRM
                        await db.insert(interactions).values({
                            contactId: contactId,
                            discoveryLeadId: discoveryLeadId,
                            type: 'whatsapp',
                            content: content,
                            direction: 'inbound',
                            performedAt: new Date(),
                            createdAt: new Date(),
                            metadata: { source: 'qr_vcard_trigger' }
                        });

                        // Pausa de IA por 1 hora (Networking Humano)
                        try {
                            if (contactId) {
                                await db.update(contacts).set({ botMode: 'paused' as any }).where(eq(contacts.id, contactId));
                            }
                            
                            const pauseUntil = new Date(Date.now() + 60 * 60 * 1000); // 1 hour from now
                            await db.insert(donnaChatMessages).values({
                                chatId: from,
                                role: 'assistant',
                                content: '[Sistema] IA pausada por 1 hora por entrega de VCard (Networking)',
                                platform: 'whatsapp',
                                messageTimestamp: new Date(),
                                metadata: { 
                                    source: 'crm_human_agent', 
                                    humanPausedUntil: pauseUntil.toISOString() 
                                }
                            });
                            console.log(`⏸️ [QR_VCARD] IA pausada automáticamente por 1 hora para ${from}`);
                        } catch (pauseErr) {
                            console.error('❌ Error pausando IA para VCard:', pauseErr);
                        }

                        // Send Greeting — MODO A: mensaje personalizado con el nombre de quien escanea
                        const greetingMessage = `${contactName}, gracias por escanear mi contacto, tener uno como este permitirá que tus clientes te recuerden por tus productos, por tu foto, ubicación, nombre, etc. 👇`;
                        await whatsappService.sendMessage(from, greetingMessage);
                        
                        // ── VCard Delivery Strategy ──────────────────────────────────────
                        // Strategy 1: Meta Cloud API with proper MIME endpoint
                        // Strategy 2: Evolution API fallback with base64 (if Meta silently drops it)
                        let vcardSent = false;
                        try {
                            const vcardMedia: any = {
                                type: 'document',
                                // Static file served with text/vcard header by Vercel
                                url: 'https://crm-z2kv.vercel.app/cesar-reyes-jaramillo.vcf',
                                filename: 'Cesar_Reyes_Jaramillo.vcf'
                            };
                            const vcardResult = await whatsappService.sendMessage(from, '', { source: 'qr_vcard_auto' }, vcardMedia);
                            if (vcardResult?.success !== false) {
                                vcardSent = true;
                                console.log('✅ [VCard] Enviado via Meta API');
                            }
                        } catch (metaErr: any) {
                            console.warn('⚠️ [VCard] Meta API falló, intentando Evolution API...', metaErr.message);
                        }

                        // Evolution API fallback — sends base64 so no MIME issues
                        if (!vcardSent) {
                            try {
                                const evoUrl = process.env.WHATSAPP_API_URL;
                                const evoKey = process.env.WHATSAPP_API_KEY;
                                const evoInstance = process.env.WHATSAPP_INSTANCE_NAME;

                                if (evoUrl && evoKey && evoInstance) {
                                    const fs = await import('fs');
                                    const path = await import('path');
                                    const vcfPath = path.join(process.cwd(), 'public', 'cesar-reyes-jaramillo.vcf');
                                    const vcfBase64 = fs.readFileSync(vcfPath).toString('base64');

                                    const evoPayload = {
                                        number: from,
                                        mediatype: 'document',
                                        mimetype: 'text/vcard',
                                        media: vcfBase64,
                                        fileName: 'Cesar_Reyes_Jaramillo.vcf',
                                        caption: '📇 Contacto de César Reyes Jaramillo'
                                    };

                                    const evoRes = await fetch(`${evoUrl}/message/sendMedia/${evoInstance}`, {
                                        method: 'POST',
                                        headers: { 'Content-Type': 'application/json', 'apikey': evoKey },
                                        body: JSON.stringify(evoPayload)
                                    });

                                    if (evoRes.ok) {
                                        console.log('✅ [VCard] Enviado via Evolution API (fallback)');
                                    } else {
                                        const evoErr = await evoRes.json();
                                        console.error('❌ [VCard] Evolution API también falló:', evoErr);
                                    }
                                } else {
                                    console.warn('⚠️ [VCard] Fallback Evolution API no ejecutado: Faltan variables de entorno en Render (WHATSAPP_API_URL, WHATSAPP_API_KEY, WHATSAPP_INSTANCE_NAME)');
                                }
                            } catch (evoErr: any) {
                                console.error('❌ [VCard] Error en fallback Evolution:', evoErr.message);
                            }
                        }
                        // ────────────────────────────────────────────────────────────────
                        
                        // Enviar video tutorial de cómo guardar el contacto (5s después de la vCard)
                        try {
                            await new Promise(resolve => setTimeout(resolve, 5000));
                            await whatsappService.sendMessage(
                                from,
                                '',
                                { source: 'qr_vcard_tutorial_video' },
                                {
                                    type: 'video',
                                    url: 'https://cesarweb.b-cdn.net/activaqr/tuto-contacto%20digital.mp4',
                                    caption: '📱 ¿Cómo guardar el contacto en tu teléfono? ¡Mira este tutorial rápido! 👆'
                                }
                            );
                        } catch (instErr) {
                            console.error('❌ Error enviando video tutorial:', instErr);
                        }

                        // Background: Guardar al cliente en Google Contacts automáticamente
                        const googleContacts = getGoogleContactsService();
                        let gcContactName = value?.contacts?.[0]?.profile?.name || `WhatsApp ${from.slice(-4)}`;
                        
                        // Intentar extraer el nombre del mensaje si el usuario lo completó (ej: "Nombre: Juan Pérez" o "nombre es: Juan")
                        const nameRegex = /(?:nombre\s*es|nombre|name\s*is|name)\s*:\s*([^\n\r#]+)/i;
                        const match = content.match(nameRegex);
                        if (match && match[1].trim()) {
                            gcContactName = match[1].trim();
                        }
                        
                        console.log(`👤 [GoogleContacts] Intentando registrar contacto: ${gcContactName} (${from})`);
                        if (googleContacts) {
                            googleContacts.createContact(from, gcContactName)
                                .then(res => {
                                    if (res) console.log(`✅ [GoogleContacts] Sincronización exitosa: ${res}`);
                                    else console.warn(`⚠️ [GoogleContacts] La sincronización retornó vacío (posible error silencioso)`);
                                })
                                .catch(e => console.error(`❌ [GoogleContacts] Error asíncrono al guardar contacto:`, e));
                        } else {
                            console.warn(`⚠️ [GoogleContacts] El servicio no pudo inicializarse (verificar variables de entorno en Render)`);
                        }
                        
                        // Send Video (El Circo de Ventas) - Retraso de 20s
                        waitUntil(
                            new Promise(resolve => setTimeout(resolve, 20000)).then(async () => {
                                try {
                                    const videoCaption = 'Por esto necesitas contratar ya tu contacto digital 👆';
                                    let videoSent = false;
                                    
                                    try {
                                        const videoRes = await whatsappService.sendMessage(from, '', { source: 'qr_vcard_video' }, {
                                            type: 'video',
                                            url: 'https://cesarweb.b-cdn.net/activaqr/contacto%20digital.mp4',
                                            caption: videoCaption
                                        });
                                        if (videoRes?.success !== false) {
                                            videoSent = true;
                                        }
                                    } catch (metaErr) {
                                        console.warn('⚠️ [VCard Video] Meta falló para video, intentando Evolution API...');
                                    }

                                    if (!videoSent) {
                                        const evoUrl = process.env.WHATSAPP_API_URL;
                                        const evoKey = process.env.WHATSAPP_API_KEY;
                                        const evoInstance = process.env.WHATSAPP_INSTANCE_NAME;

                                        if (evoUrl && evoKey && evoInstance) {
                                            const evoPayload = {
                                                number: from,
                                                mediatype: 'video',
                                                mimetype: 'video/mp4',
                                                media: 'https://cesarweb.b-cdn.net/activaqr/contacto%20digital.mp4',
                                                caption: videoCaption
                                            };
                                            await fetch(`${evoUrl}/message/sendMedia/${evoInstance}`, {
                                                method: 'POST',
                                                headers: { 'Content-Type': 'application/json', 'apikey': evoKey },
                                                body: JSON.stringify(evoPayload)
                                            });
                                            console.log('✅ [VCard Video] Enviado via Evolution API');
                                        }
                                    } else {
                                        console.log('✅ [VCard Video] Enviado via Meta API');
                                    }
                                } catch (e) {
                                    console.error('❌ Error sending delayed video message:', e);
                                }
                            })
                        );
                    } catch (sendErr: any) {
                        console.error('❌ Error sending QR VCard response:', sendErr.message);
                    }
                    
                    // Return 200 OK to Meta to avoid endless retries even if sending failed internally
                    return NextResponse.json({ status: 'vcard_intercepted' });
                }

                // 3.6. INTERCEPT FERIA DE LOJA VOTES
                // Patrones soportados:
                // 1) "🗳️ Voto Feria 197 por: asdasd [ID: 4] ⭐" o "Voto Feria 197 por: ..."
                // 2) "Feria de Loja #197 - Voto por: [Nombre]" o "Feria 197 - Voto por: ..."
                // 3) Con o sin [ID: 4]
                const idMatch = content.match(/\[ID:\s*(\d+)\]/i) || content.match(/\bID:\s*(\d+)\b/i);
                const feriaVotoPattern = /(?:voto\s+feria\s*(?:de\s+loja)?\s*#?\s*197\s*por:?|feria\s*(?:de\s+loja)?\s*#?\s*197\s*[-–]\s*voto\s+por:?)\s*(.+)/i;
                const feriaMatch = content.match(feriaVotoPattern);
                
                // Patrón genérico: si menciona feria de loja o feria 197 pero no especifica negocio ni ID
                const feriaGenerico = !feriaMatch && !idMatch && (
                    /feria\s+de\s+loja/i.test(content) || 
                    /feria\s*#?\s*197/i.test(content) || 
                    /voto\s+feria/i.test(content)
                );

                if (feriaMatch || idMatch || feriaGenerico) {
                    const messageId = message.id;
                    
                    // Idempotencia para evitar reintentos de Meta
                    const { webhookEventsProcessed } = await import('@/lib/db/schema');
                    const [yaProcessado] = await db.select()
                        .from(webhookEventsProcessed)
                        .where(and(
                            eq(webhookEventsProcessed.provider, 'whatsapp'),
                            eq(webhookEventsProcessed.externalId, `feria_${messageId}`)
                        ))
                        .limit(1);

                    if (yaProcessado) {
                        return NextResponse.json({ status: 'feria_duplicate_ignored' });
                    }
                    
                    try {
                        await db.insert(webhookEventsProcessed).values({
                            provider: 'whatsapp',
                            externalId: `feria_${messageId}`,
                        });
                    } catch (e) {
                        return NextResponse.json({ status: 'feria_race_condition_ignored' });
                    }

                    if (feriaGenerico) {
                        waitUntil((async () => {
                            await whatsappService.sendMessage(from,
                                '🗳️ ¡Bienvenido a la Feria de Loja #197!\n\n' +
                                'Para registrar tu voto, escríbeme:\n' +
                                '*Feria de Loja #197 - Voto por: [Nombre del Stand]*\n\n' +
                                'Ejemplo: _Feria de Loja #197 - Voto por: Café Lojano_'
                            );
                        })());
                        return NextResponse.json({ status: 'feria_asked_for_name' });
                    }

                    // Extraer ID si viene en el mensaje (ej: [ID: 4])
                    const negocioId = idMatch ? parseInt(idMatch[1], 10) : null;

                    // Extraer nombre del negocio (limpiando el [ID: X] y posibles emojis/estrellas finales)
                    let negocioNombre = '';
                    if (feriaMatch && feriaMatch[1]) {
                        negocioNombre = feriaMatch[1]
                            .replace(/\[ID:\s*\d+\]/gi, '')
                            .replace(/⭐/g, '')
                            .replace(/🗳️/g, '')
                            .trim();
                    }

                    const telefono = from;
                    const nombreVotante = value?.contacts?.[0]?.profile?.name || null;
                    const timestamp = new Date(parseInt(message.timestamp) * 1000);

                    waitUntil((async () => {
                        const { feriaVotingService } = await import('@/lib/feria/FeriaVotingService');
                        const resultado = await feriaVotingService.registrarVoto({
                            negocioId,
                            negocioNombre,
                            telefono,
                            nombreVotante,
                            mensajeOriginal: content,
                            messageId,
                            timestamp
                        });

                        switch (resultado.status) {
                            case 'ok':
                                await whatsappService.sendMessage(from,
                                    `🎉 ¡Excelente! Tu voto por *${resultado.negocio.nombre_negocio}* ` +
                                    `en la Feria de Loja #197 ha sido registrado.\n\n` +
                                    `_Votos usados: ${resultado.votosUsados}/3_ ✅`
                                );
                                
                                // Delay aleatorio 2-8 horas para el link de reseña
                                if (resultado.negocio.google_reviews_url) {
                                    const delayMs = (2 + Math.random() * 6) * 3600 * 1000;
                                    await new Promise(r => setTimeout(r, delayMs));
                                    await whatsappService.sendMessage(from,
                                        `🌟 ¿Nos ayudarías con una reseña en Google para apoyar a ` +
                                        `*${resultado.negocio.nombre_negocio}*?\n\n` +
                                        `👉 ${resultado.negocio.google_reviews_url}\n\n` +
                                        `¡Tu opinión vale mucho para ellos! ⭐`
                                    ).catch(() => {});
                                }
                                break;

                            case 'duplicado':
                                await whatsappService.sendMessage(from,
                                    `🙌 ¡Tu voto por *${resultado.negocio.nombre_negocio}* ya estaba registrado!\n\n` +
                                    `Aún puedes votar por otros stands que te hayan gustado. ` +
                                    `_(${3 - resultado.votosUsados} voto(s) disponibles)_`
                                );
                                break;

                            case 'limite':
                                await whatsappService.sendMessage(from,
                                    `🎉 ¡Ya usaste tus 3 votos disponibles en la Feria de Loja #197!\n\n` +
                                    `Gracias por apoyar al comercio local. ¡Que disfrutes la feria! 🛍️`
                                );
                                break;

                            case 'not_found':
                                await whatsappService.sendMessage(from,
                                    `❌ No encontramos un negocio con ese nombre en la Feria de Loja #197.\n\n` +
                                    `Verifica el nombre en el stand e inténtalo de nuevo. 🔍`
                                );
                                break;
                        }
                    })());

                    return NextResponse.json({ status: 'feria_voto_intercepted' });
                }

                // 3.7. INTERCEPT DEMO CLÍNICA SAN AGUSTÍN (HCSA)
                const cleanLowerContent = content.toLowerCase().trim();
                const isSanAgustinDemo = cleanLowerContent.includes('san_agustin_demo') || 
                                         cleanLowerContent.includes('san-agustin-demo') ||
                                         cleanLowerContent.includes('san agustin demo');

                if (isSanAgustinDemo) {
                    console.log(`🏥 [DEMO_HCSA] Intercepted San Agustín Demo request from ${from}`);

                    const messageId = message.id;
                    if (messageId) {
                        const { webhookEventsProcessed } = await import('@/lib/db/schema');
                        const [alreadyProcessed] = await db.select()
                            .from(webhookEventsProcessed)
                            .where(and(
                                eq(webhookEventsProcessed.provider, 'whatsapp'),
                                eq(webhookEventsProcessed.externalId, `demo_hcsa_${messageId}`)
                            ))
                            .limit(1);

                        if (alreadyProcessed) {
                            console.log(`⚠️ [DEMO_HCSA] Duplicate detected. Skipping. MsgID: ${messageId}`);
                            return NextResponse.json({ status: 'demo_hcsa_duplicate_ignored' });
                        }

                        try {
                            await db.insert(webhookEventsProcessed).values({
                                provider: 'whatsapp',
                                externalId: `demo_hcsa_${messageId}`,
                            });
                        } catch (idempErr) {
                            console.log(`⚠️ [DEMO_HCSA] Race condition caught. Skipping duplicate.`);
                            return NextResponse.json({ status: 'demo_hcsa_race_condition_ignored' });
                        }
                    }

                    // Log interaction for CRM
                    try {
                        await db.insert(interactions).values({
                            contactId: contactId,
                            discoveryLeadId: discoveryLeadId,
                            type: 'whatsapp',
                            content: content,
                            direction: 'inbound',
                            performedAt: new Date(),
                            createdAt: new Date(),
                            metadata: { source: 'demo_san_agustin_trigger' }
                        });
                    } catch (e) {
                        console.warn('⚠️ [DEMO_HCSA] Error logging interaction:', e);
                    }

                    // Background execution with waitUntil
                    waitUntil((async () => {
                        try {
                            // 1. Pausa de IA por 1 hora
                            try {
                                if (contactId) {
                                    await db.update(contacts).set({ botMode: 'paused' as any }).where(eq(contacts.id, contactId));
                                }
                                const pauseUntil = new Date(Date.now() + 60 * 60 * 1000);
                                await db.insert(donnaChatMessages).values({
                                    chatId: from,
                                    role: 'assistant',
                                    content: '[Sistema] IA pausada por 1 hora por Demo Clínica San Agustín',
                                    platform: 'whatsapp',
                                    messageTimestamp: new Date(),
                                    metadata: { 
                                        source: 'crm_human_agent', 
                                        humanPausedUntil: pauseUntil.toISOString() 
                                    }
                                });
                            } catch (pauseErr) {
                                console.error('❌ [DEMO_HCSA] Error pausando IA:', pauseErr);
                            }

                            // 2. Definición del Carrusel de 3 Cards (2 Doctores + 1 Card ActivaQR con botón Descargar Contacto)
                            const BASE_URL = 'https://crm-z2kv.vercel.app';

                            const hcsaHeaderBody = 
`🏥 *Hospital Clínica San Agustín — Especialidad de Alergología*

Bienvenido al servicio de atención y agendamiento médico en Loja. Deslice las tarjetas hacia los lados 👉 para elegir una opción:`;

                            const hcsaThreeCards: WhatsAppCarouselCard[] = [
                                {
                                    // CARD 1: Dra. Daniela Hidalgo -> Botón abre WhatsApp para agendar
                                    imageUrl: `${BASE_URL}/Dra-Daniela-Hidalgo-HCSA.jpg`,
                                    bodyText: '👩‍⚕️ *Dra. Daniela Hidalgo*\nAlergología e Inmunología\n📍 Consultorio 514 • HCSA',
                                    buttonText: '📅 Agendar Cita',
                                    buttonUrl: 'https://wa.me/593990070606?text=Quiero%20una%20cita%20con%20Alergolog%C3%ADa%20Dra.%20Daniela%20Hidalgo'
                                },
                                {
                                    // CARD 2: Dr. Andrés Torres -> Botón abre WhatsApp para agendar
                                    imageUrl: `${BASE_URL}/dr-andres-torres-alergologo-hospital-clinica-san-agustin-loja.jpg`,
                                    bodyText: '👨‍⚕️ *Dr. Andrés Torres*\nEspecialista en Alergología\n📍 Consultorio 304 • HCSA',
                                    buttonText: '📅 Agendar Cita',
                                    buttonUrl: 'https://wa.me/593990070606?text=Quiero%20una%20cita%20con%20Alerg%C3%B3logo%20Dr.%20Andr%C3%A9s%20Torres'
                                },
                                {
                                    // CARD 3: César Reyes (ActivaQR) -> Botón descarga directamente la vCard (.vcf)
                                    imageUrl: `${BASE_URL}/cesar-reyes-jaramillo.jpg`,
                                    bodyText: '📇 *César Reyes Jaramillo*\nContacto Digital ActivaQR\nGuarde mis datos con 1 solo clic',
                                    buttonText: '📇 Guardar Contacto',
                                    buttonUrl: `${BASE_URL}/cesar-reyes-jaramillo.vcf`
                                }
                            ];

                            // 3. Disparo del Carrusel Horizontal Nativo (3 Cards)
                            try {
                                await whatsappService.sendInteractiveCarousel(from, hcsaHeaderBody, hcsaThreeCards);
                                console.log(`✅ [DEMO_HCSA] Carrusel horizontal de 3 cards enviado con éxito a ${from}`);
                            } catch (carouselErr: any) {
                                console.warn(`⚠️ [DEMO_HCSA] Carrusel rechazado (${carouselErr.message}). Ejecutando Fallback de 3 Cards con botones CTA_URL...`);

                                // Fallback automático si Meta rechaza el carrusel: envía mensaje introductorio y luego las 3 tarjetas con imagen y botón táctil (sin links azules ni .vcf suelto)
                                await whatsappService.sendMessage(from, hcsaHeaderBody);
                                await new Promise(resolve => setTimeout(resolve, 800));

                                for (const card of hcsaThreeCards) {
                                    await whatsappService.sendInteractiveCtaUrl(from, {
                                        headerImageUrl: card.imageUrl,
                                        bodyText: card.bodyText,
                                        footerText: 'Hospital Clínica San Agustín • ActivaQR',
                                        buttonText: card.buttonText,
                                        buttonUrl: card.buttonUrl
                                    });
                                    await new Promise(resolve => setTimeout(resolve, 1000));
                                }
                            }
                        } catch (err: any) {
                            console.error('❌ [DEMO_HCSA] Error ejecutando secuencia demo 3 cards:', err.message);
                        }
                    })());

                    return NextResponse.json({ status: 'san_agustin_demo_intercepted' });
                }

                // 4. QUEUE FOR ACCUMULATION (Debouncing)
                // We no longer save interactions or chat messages here.
                // The Message Worker will aggregate them every 25s and save a single entry.
                try {
                    const { pendingMessagesQueue } = await import('@/lib/db/schema');
                    await db.insert(pendingMessagesQueue).values({
                        chatId: from,
                        content: content,
                        platform: 'whatsapp',
                        metadata: {
                            ...(mediaData ? { mediaId: mediaData.id, type: message.type } : {}),
                            ...(isFbAd ? { isFbAd: true, adMetadata } : {})
                        },
                        receivedAt: new Date()
                    });

                    // 5. TRIGGER TYPING INDICATOR
                    await whatsappService.sendTypingAction(from).catch(() => { });

                    console.log(`📥 Message queued for ${from}. Accumulation in progress.`);
                } catch (queueErr) {
                    console.error('Queue Error:', queueErr);
                }
            } catch (dbError: any) {
                // Mostramos la causa REAL de PostgreSQL (no solo el query truncado)
                const pgCode = dbError?.cause?.code || dbError?.code;
                const pgDetail = dbError?.cause?.detail || dbError?.detail;
                const pgMessage = dbError?.cause?.message || dbError?.message;
                console.error('⚠️ Webhook DB Error:', {
                    pgCode,
                    pgDetail,
                    pgMessage,
                    hint: 'Check migrations/028 if error is 42703 (column does not exist)'
                });
            }
            return NextResponse.json({ status: 'processed' });
        }

        return NextResponse.json({ status: 'no_message_data', received: !!body });
    } catch (error: any) {
        console.error('❌ Webhook error:', error.message);
        return NextResponse.json({ error: error.message }, { status: 500 });
    }
}
