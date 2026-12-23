import mysql from 'mysql2/promise';
import * as dotenv from 'dotenv';
dotenv.config({ path: '.env.local' });

async function check() {
    try {
        const conn = await mysql.createConnection({
            host: process.env.FERIA_MYSQL_HOST || process.env.MYSQL_HOST || 'mysql.us.stackcp.com',
            port: Number(process.env.FERIA_MYSQL_PORT || process.env.MYSQL_PORT || 42755),
            user: process.env.FERIA_MYSQL_USER || process.env.MYSQL_USER || 'Activaqrbasededatos-35303936889f',
            password: process.env.FERIA_MYSQL_PASSWORD || process.env.MYSQL_PASSWORD || 'pwye546gfr',
            database: process.env.FERIA_MYSQL_DATABASE || process.env.MYSQL_DATABASE || 'Activaqrbasededatos-35303936889f',
            connectTimeout: 10000
        });
        const [votosCols] = await conn.query('DESCRIBE feria_votos');
        console.log('Columns feria_votos:', (votosCols as any[]).map(c => c.Field));
        const [negociosCols] = await conn.query('DESCRIBE feria_negocios');
        console.log('Columns feria_negocios:', (negociosCols as any[]).map(c => c.Field));
        await conn.end();
    } catch (e: any) {
        console.error('Error:', e.message);
    }
}
check();
