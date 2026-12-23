export type PlanId = 'digital' | 'business' | 'catalogo' | 'web';
export type TipoPerfil = 'persona' | 'negocio';

export interface PlanDefinicion {
  id: PlanId;
  empresa: 'ActivaQR';
  nombre: string;
  linea: string;
  version: number;
  beneficio: string;
  oferta: {
    id: string;
    baseCentavos: number;
    ivaPorcentaje: number;
    totalCentavos: number;
    moneda: 'USD';
    precioTexto: string;
  };
  campos: {
    persona: string[];
    negocio: string[];
  };
}

const CAMPOS_COMUNES = ['whatsapp', 'correo', 'profesion', 'foto_url', 'enlaces'];

function crearPlan(
  id: PlanId,
  nombre: string,
  baseDolares: number,
  ivaPorcentaje: number,
  precioTexto: string,
  beneficio: string,
  extra: string[]
): PlanDefinicion {
  const baseCentavos = Math.round(baseDolares * 100);
  const totalCentavos = Math.round(baseCentavos * (1 + ivaPorcentaje / 100));
  return {
    id,
    empresa: 'ActivaQR',
    nombre,
    linea: `activaqr/${id}`,
    version: 2,
    beneficio,
    oferta: {
      id: `${id}-${baseDolares ? 'anual' : 'cotizacion'}-v2`,
      baseCentavos,
      ivaPorcentaje,
      totalCentavos,
      moneda: 'USD',
      precioTexto,
    },
    campos: {
      persona: ['nombres', 'apellidos', ...CAMPOS_COMUNES, ...extra],
      negocio: ['negocio', 'contacto_nombre', 'contacto_apellido', ...CAMPOS_COMUNES, ...extra],
    },
  };
}

export const PLANES: PlanDefinicion[] = [
  crearPlan(
    'digital',
    'Contacto Digital',
    35,
    15,
    'USD 35 al año más IVA',
    'Tus clientes escanean el QR y guardan tu contacto en su agenda para volver a escribirte.',
    []
  ),
  crearPlan(
    'business',
    'Contacto Business',
    100,
    0,
    'USD 100 al año',
    'Además de guardar tu contacto, tus clientes pueden ver tu promoción y portada publicitaria.',
    ['promocion', 'portada_movil']
  ),
  crearPlan(
    'catalogo',
    'Business + Catálogo',
    200,
    0,
    'USD 200 al año',
    'Tus clientes ven hasta 20 productos con categoría y precio y te envían el pedido organizado por WhatsApp.',
    ['productos']
  ),
  crearPlan(
    'web',
    'E-commerce',
    0,
    0,
    'Cotización personalizada',
    'Preparamos una cotización de tienda en línea según dominio, productos, cobro, envíos y funciones.',
    ['dominio', 'cantidad', 'cobro', 'envios', 'alcance']
  ),
];

export const ETIQUETAS_CAMPOS: Record<string, string> = {
  tipo: 'Tipo de perfil (persona o negocio)',
  nombres: 'Nombres',
  apellidos: 'Apellidos',
  negocio: 'Nombre comercial',
  contacto_nombre: 'Nombre de la persona de contacto',
  contacto_apellido: 'Apellido de la persona de contacto',
  whatsapp: 'WhatsApp público',
  correo: 'Correo de entrega',
  profesion: 'Actividad, profesión o cargo',
  foto_url: 'Foto o logo (opcional)',
  enlaces: 'Enlaces públicos (opcional)',
  promocion: 'Promoción (opcional)',
  portada_movil: 'Imagen de portada (opcional)',
  productos: 'Productos del catálogo (hasta 20)',
  dominio: 'Dominio deseado',
  cantidad: 'Cantidad de productos',
  cobro: 'Forma de cobro',
  envios: 'Zonas y método de entrega',
  alcance: 'Páginas o funciones necesarias',
};

export const CAMPOS_OPCIONALES = ['foto_url', 'enlaces', 'promocion', 'portada_movil'];

export function obtenerPlan(planId?: string | null): PlanDefinicion | undefined {
  return PLANES.find((p) => p.id === planId);
}

export function esHttpsValido(s: string): boolean {
  try {
    const u = new URL(s.trim());
    return u.protocol === 'https:' && !u.username && !u.password && !/\s/.test(s.trim());
  } catch {
    return false;
  }
}

export function parsearCatalogo(raw: string) {
  const filas = raw
    .trim()
    .split('\n')
    .map((f) => f.trim())
    .filter(Boolean);
  if (filas.length === 0) throw new Error('Debes enviar al menos un producto');
  if (filas.length > 20) throw new Error('Máximo 20 artículos en el catálogo');

  const products = filas.map((fila, idx) => {
    const partes = fila.split('|').map((v) => v.trim());
    const [categoria, nombre, valor, image = '', descripcion = '', ...resto] = partes;
    if (!categoria || !nombre || !valor || !/^\d{1,7}([.,]\d{1,2})?$/.test(valor) || (image && !esHttpsValido(image)) || resto.length) {
      throw new Error(`Formato inválido en el producto ${idx + 1}. Usa: categoría | nombre | precio USD | foto opcional | descripción opcional`);
    }
    const precio = Number(valor.replace(',', '.')).toFixed(2);
    return {
      id: `prod_${idx + 1}`,
      categoria,
      nombre,
      precio_usd: precio,
      ...(image ? { foto_url: image } : {}),
      ...(descripcion ? { descripcion } : {}),
    };
  });

  return {
    total: products.length,
    categories: [...new Set(products.map((p) => p.categoria))],
    products,
  };
}

export function camposRequeridos(plan: PlanDefinicion, tipo?: string): string[] {
  if (tipo === 'persona' || tipo === 'negocio') {
    return ['tipo', ...plan.campos[tipo]];
  }
  return ['tipo'];
}
