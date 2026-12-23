import * as dotenv from 'dotenv';
dotenv.config({ path: '.env.local' });
import { feriaVotingService } from '../lib/feria/FeriaVotingService';

async function testVote() {
    const res = await feriaVotingService.registrarVoto({
        negocioId: 4,
        negocioNombre: 'asdasd',
        telefono: '593963410409',
        nombreVotante: 'César Reyes',
        mensajeOriginal: '🗳️ Voto Feria 197 por: asdasd [ID: 4] ⭐',
        messageId: 'test_msg_id_' + Date.now(),
        timestamp: new Date()
    });
    console.log('Resultado del Voto con ID 4:', res);
}

testVote();
