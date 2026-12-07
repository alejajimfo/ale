// Recogida programada (alquiler) y opiniones con estrellas moderadas por el equipo.
// No modifica util.mjs: usa sus utilidades y crea sus propias tablas/columnas.
//
// GET  /api/extras                        -> opiniones APROBADAS (público)
// POST /api/extras {accion} + Bearer admin   : recogidas | recogida_guardar | opiniones_listar | opinion_estado | opinion_eliminar
//                                             codigos_listar | codigo_crear | codigo_editar | codigo_eliminar
// POST /api/extras {accion} + Bearer cliente : mio | opinar
// POST /api/extras {accion} sin token        : codigo_validar
import { ensureSchema, fallo, json, q, tokenDe, verificar } from '../lib/util.mjs';

const PASO_MIN_OPINION = 5; // alquiler: desde «Evento» en adelante el cliente puede opinar

let _listo;
function esquemaExtra() {
  if (_listo) return _listo;
  _listo = (async () => {
      await ensureSchema();
      await q(`ALTER TABLE pedidos ADD COLUMN IF NOT EXISTS recogida text`);
      await q(`CREATE TABLE IF NOT EXISTS opiniones (
        id serial PRIMARY KEY,
        pedido_id int NOT NULL UNIQUE REFERENCES pedidos(id) ON DELETE CASCADE,
        nombre text NOT NULL,
        evento text,
        estrellas int NOT NULL,
        texto text NOT NULL,
        estado text NOT NULL DEFAULT 'pendiente',
        creado timestamptz NOT NULL DEFAULT now(),
        actualizado timestamptz NOT NULL DEFAULT now()
      )`);
      // Precios de descuento privados del equipo (nunca se envían a clientes ni al público)
      await q(`CREATE TABLE IF NOT EXISTS precios_desc (nombre text PRIMARY KEY, precio int NOT NULL)`);
      // Códigos de descuento: el descuento se calcula por ítems habilitados (precio catálogo - mi precio)
      await q(`CREATE TABLE IF NOT EXISTS codigos_descuento (
        id serial PRIMARY KEY,
        codigo text NOT NULL UNIQUE,
        activo boolean NOT NULL DEFAULT true,
        descripcion text,
        creado timestamptz NOT NULL DEFAULT now()
      )`);
      // Ítems habilitados para descuento por código (relación código ↔ nombre de ítem)
      await q(`CREATE TABLE IF NOT EXISTS codigo_items (
        codigo_id int NOT NULL REFERENCES codigos_descuento(id) ON DELETE CASCADE,
        nombre text NOT NULL,
        PRIMARY KEY (codigo_id, nombre)
      )`);
      // Migración: si existe columna valor la dejamos (puede haber datos viejos)
      await q(`ALTER TABLE codigos_descuento ADD COLUMN IF NOT EXISTS valor int`);
      // Migración: quitar NOT NULL de valor si existe (tabla vieja tenía valor NOT NULL)
      await q(`ALTER TABLE codigos_descuento ALTER COLUMN valor DROP NOT NULL`);
      // Migración: agregar tabla codigo_items si no existe
      await q(`CREATE TABLE IF NOT EXISTS codigo_items (
        codigo_id int NOT NULL REFERENCES codigos_descuento(id) ON DELETE CASCADE,
        nombre text NOT NULL,
        PRIMARY KEY (codigo_id, nombre)
      )`);
      // La tabla opiniones ya la crea util.mjs (sin «evento» ni «actualizado»): se completan sus columnas.
      // (No usar CREATE TABLE IF NOT EXISTS aquí: si la tabla ya existe, no agrega columnas.)
      await q(`ALTER TABLE opiniones ADD COLUMN IF NOT EXISTS evento text`);
      await q(`ALTER TABLE opiniones ADD COLUMN IF NOT EXISTS actualizado timestamptz NOT NULL DEFAULT now()`);
      await q(`ALTER TABLE opiniones ADD COLUMN IF NOT EXISTS estado text NOT NULL DEFAULT 'pendiente'`);
      await q(`CREATE TABLE IF NOT EXISTS contactos (
  id serial PRIMARY KEY,
  nombre text,
  telefono text,
  etiqueta text,
  notas text,
  creado timestamptz NOT NULL DEFAULT now(),
  actualizado timestamptz NOT NULL DEFAULT now()
)`);
      // Catálogo de artículos gestionado desde el admin
      await q(`CREATE TABLE IF NOT EXISTS catalogo (
        id serial PRIMARY KEY,
        slug text NOT NULL UNIQUE,
        nombre text NOT NULL,
        precio int NOT NULL DEFAULT 0,
        precio_oferta int,
        categoria int NOT NULL DEFAULT 1,
        descripcion text,
        etiqueta text,
        visible boolean NOT NULL DEFAULT true,
        orden int NOT NULL DEFAULT 0,
        slug_relacionado text
      )`);
    })().catch((e) => { _listo = null; throw e; });
  return _listo;
}

const texto = (v, max) => { const s = String(v ?? '').trim().slice(0, max); return s || null; };
const ids = (a) => (Array.isArray(a) ? a : []).map((x) => parseInt(x, 10)).filter(Number.isInteger).join(',');
// "María Fernanda Pérez Gómez" -> "María P."
function nombrePublico(n) {
  const p = String(n || '').trim().split(/\s+/).filter(Boolean);
  if (!p.length) return 'Cliente';
  return p.length > 2 ? `${p[0]} ${p[p.length - 2][0].toUpperCase()}.` : p.length === 2 ? `${p[0]} ${p[1][0].toUpperCase()}.` : p[0];
}

async function publicas() {
  const r = await q(`SELECT nombre, evento, estrellas, texto FROM opiniones WHERE estado='aprobada' ORDER BY actualizado DESC LIMIT 60`);
  return json({ opiniones: r.map((o) => ({ n: o.nombre, e: o.evento, s: o.estrellas, t: o.texto })) }, 200, { 'cache-control': 'public, max-age=60' });
}

async function admin(b) {
  switch (b.accion) {
    case 'recogidas': {
      const r = await q(`SELECT id, recogida FROM pedidos WHERE recogida IS NOT NULL`);
      return json({ recogidas: Object.fromEntries(r.map((x) => [x.id, x.recogida])) });
    }
    case 'recogida_guardar': {
      const id = parseInt(b.id, 10);
      if (!Number.isInteger(id)) return json({ error: 'Pedido no válido.' }, 400);
      await q(`UPDATE pedidos SET recogida = $2, actualizado = now() WHERE id = $1::int`, [id, texto(b.texto, 300)]);
      return json({ ok: true });
    }
    case 'precios_listar': {
      const r = await q(`SELECT nombre, precio FROM precios_desc`);
      return json({ precios: Object.fromEntries(r.map((x) => [x.nombre, x.precio])) });
    }
    case 'precios_guardar': {
      const src = b.precios && typeof b.precios === 'object' ? b.precios : {};
      const lista = Object.entries(src).slice(0, 400)
        .map(([n, p]) => ({ nombre: String(n).trim().slice(0, 120), precio: Math.max(0, Math.min(2000000000, parseInt(p, 10) || 0)) }))
        .filter((x) => x.nombre && x.precio > 0);
      const js = JSON.stringify(lista);
      await q(`INSERT INTO precios_desc (nombre, precio) SELECT nombre, precio FROM jsonb_to_recordset($1::jsonb) AS x(nombre text, precio int)
               ON CONFLICT (nombre) DO UPDATE SET precio = EXCLUDED.precio`, [js]);
      await q(`DELETE FROM precios_desc WHERE nombre NOT IN (SELECT nombre FROM jsonb_to_recordset($1::jsonb) AS x(nombre text))`, [js]);
      return json({ ok: true, total: lista.length });
    }
    case 'opiniones_listar': {
      const r = await q(`SELECT o.id, o.pedido_id, o.nombre, o.evento, o.estrellas, o.texto, o.estado,
        to_char(o.actualizado AT TIME ZONE 'America/Bogota', 'YYYY-MM-DD HH24:MI') AS fecha, COALESCE(p.nombre, o.nombre) AS cliente
        FROM opiniones o LEFT JOIN pedidos p ON p.id = o.pedido_id ORDER BY (o.estado='pendiente') DESC, o.actualizado DESC`);
      return json({ opiniones: r.map(o=>({...o, aprobada: o.estado==='aprobada'})) });
    }
    case 'opinion_estado': {
      await q(`UPDATE opiniones SET estado = $2 WHERE id = $1::int`, [parseInt(b.id, 10), b.aprobada ? 'aprobada' : 'rechazada']);
      return json({ ok: true });
    }
    case 'opinion_eliminar': {
      await q(`DELETE FROM opiniones WHERE id = $1::int`, [parseInt(b.id, 10)]);
      return json({ ok: true });
    }
    // ---- Códigos de descuento ----
    case 'codigos_listar': {
      const r = await q(`SELECT id, codigo, activo, descripcion,
        to_char(creado AT TIME ZONE 'America/Bogota', 'YYYY-MM-DD HH24:MI') AS creado
        FROM codigos_descuento ORDER BY creado DESC`);
      // Cargar ítems de cada código
      const items = await q(`SELECT codigo_id, nombre FROM codigo_items`);
      const precios = await q(`SELECT nombre, precio FROM precios_desc`);
      const preciosMap = Object.fromEntries(precios.map(x => [x.nombre, x.precio]));
      return json({ codigos: r.map(c => ({
        ...c,
        items: items.filter(i => i.codigo_id === c.id).map(i => i.nombre),
        precios: preciosMap,
      }))});
    }
    case 'codigo_crear': {
      const cod = texto(b.codigo, 40);
      if (!cod) return json({ error: 'El código no puede estar vacío.' }, 400);
      const codUp = cod.toUpperCase().replace(/\s+/g, '');
      const itemsLista = Array.isArray(b.items) ? b.items.slice(0, 200) : [];
      if (!itemsLista.length) return json({ error: 'Selecciona al menos un ítem con descuento.' }, 400);
      const r = await q(`INSERT INTO codigos_descuento (codigo, activo, descripcion)
               VALUES ($1, $2::boolean, $3) RETURNING id`,
        [codUp, b.activo !== false, texto(b.descripcion, 200) || null]);
      const cid = r[0].id;
      for (const nombre of itemsLista) {
        await q(`INSERT INTO codigo_items (codigo_id, nombre) VALUES ($1, $2) ON CONFLICT DO NOTHING`, [cid, String(nombre).trim().slice(0, 120)]);
      }
      return json({ ok: true });
    }
    case 'codigo_editar': {
      const id = parseInt(b.id, 10);
      if (!Number.isInteger(id)) return json({ error: 'ID no válido.' }, 400);
      await q(`UPDATE codigos_descuento SET activo = $2::boolean, descripcion = $3 WHERE id = $1::int`,
        [id, b.activo !== false, texto(b.descripcion, 200) || null]);
      return json({ ok: true });
    }
    case 'codigo_eliminar': {
      await q(`DELETE FROM codigos_descuento WHERE id = $1::int`, [parseInt(b.id, 10)]);
      return json({ ok: true });
    }
    // ---- Contactos ----
    case 'contactos_listar': {
      const r = await q(`SELECT id, nombre, telefono, etiqueta, notas,
        to_char(creado AT TIME ZONE 'America/Bogota', 'YYYY-MM-DD') AS creado
        FROM contactos ORDER BY actualizado DESC`);
      return json({ contactos: r });
    }
    case 'contacto_guardar': {
      const nom = texto(b.nombre, 120);
      const tel = texto(b.telefono, 30);
      const etq = texto(b.etiqueta, 120);
      const not = texto(b.notas, 500);
      if (b.id) {
        const id = parseInt(b.id, 10);
        if (!Number.isInteger(id)) return json({ error: 'ID no válido.' }, 400);
        await q(`UPDATE contactos SET nombre=$2, telefono=$3, etiqueta=$4, notas=$5, actualizado=now() WHERE id=$1::int`,
          [id, nom, tel, etq, not]);
      } else {
        await q(`INSERT INTO contactos (nombre, telefono, etiqueta, notas) VALUES ($1,$2,$3,$4)`,
          [nom, tel, etq, not]);
      }
      return json({ ok: true });
    }
    case 'contacto_eliminar': {
      await q(`DELETE FROM contactos WHERE id=$1::int`, [parseInt(b.id, 10)]);
      return json({ ok: true });
    }
    case 'contactos_importar': {
      // Importa array de {nombre, telefono, etiqueta} ignorando duplicados por teléfono
      const lista = Array.isArray(b.lista) ? b.lista.slice(0, 500) : [];
      let importados = 0;
      for (const c of lista) {
        const nom = texto(c.nombre, 120);
        const tel = texto(c.telefono, 30);
        const etq = texto(c.etiqueta, 120);
        if (!tel && !nom) continue;
        await q(`INSERT INTO contactos (nombre, telefono, etiqueta)
                 VALUES ($1,$2,$3)
                 ON CONFLICT DO NOTHING`, [nom, tel, etq]);
        importados++;
      }
      return json({ ok: true, importados });
    }
    // ---- Catálogo (gestión admin) ----
    case 'catalogo_admin_listar': {
      const r = await q(`SELECT id, slug, nombre, precio, precio_oferta, categoria, descripcion, etiqueta, visible, orden FROM catalogo ORDER BY orden, id`);
      return json({ catalogo: r });
    }
    case 'catalogo_guardar': {
      const { id, nombre, precio, precio_oferta, descripcion, etiqueta, visible, orden } = b;
      if (!id) return json({ error: 'id requerido.' }, 400);
      await q(`UPDATE catalogo SET nombre=$2, precio=$3, precio_oferta=$4, descripcion=$5, etiqueta=$6, visible=$7, orden=$8 WHERE id=$1::int`,
        [parseInt(id,10), String(nombre||'').trim().slice(0,120)||'Sin nombre', Math.max(0,parseInt(precio,10)||0), precio_oferta?Math.max(0,parseInt(precio_oferta,10)||0):null, texto(descripcion,300)||null, texto(etiqueta,60)||null, visible!==false, Math.max(0,parseInt(orden,10)||0)]);
      return json({ ok: true });
    }
    case 'catalogo_item_nuevo': {
      const slug = String(b.slug||'').trim().toLowerCase().replace(/[^a-z0-9-]/g,'').slice(0,60);
      const nombre = String(b.nombre||'').trim().slice(0,120);
      const precio = Math.max(0,parseInt(b.precio,10)||0);
      const categoria = Math.max(1,Math.min(9,parseInt(b.categoria,10)||1));
      if (!slug||!nombre||!precio) return json({ error: 'slug, nombre y precio son requeridos.' }, 400);
      try {
        const r = await q(`INSERT INTO catalogo (slug,nombre,precio,categoria,descripcion,etiqueta,visible,orden) VALUES ($1,$2,$3,$4,$5,$6,true,(SELECT COALESCE(MAX(orden),0)+10 FROM catalogo WHERE categoria=$4::int)) RETURNING id`,
          [slug, nombre, precio, categoria, texto(descripcion,300)||null, texto(etiqueta,60)||null]);
        return json({ ok: true, id: r[0].id });
      } catch(e) {
        if (e.code==='23505') return json({ error: 'Ya existe un ítem con ese slug.' }, 400);
        throw e;
      }
    }
    case 'catalogo_item_eliminar': {
      const id = parseInt(b.id,10);
      if (!Number.isInteger(id)) return json({ error: 'id no válido.' }, 400);
      await q(`DELETE FROM catalogo WHERE id=$1::int`, [id]);
      return json({ ok: true });
    }
    case 'catalogo_inicializar': {
      const count = await q(`SELECT COUNT(*)::int AS n FROM catalogo`);
      if (count[0].n > 0) return json({ ok: true, msg: 'El catálogo ya tiene ítems.', total: count[0].n });
      const items = [
        ['arco-ovalado','Arco ovalado (c/u)',20000,1,'Tamaños 2,00 · 1,80 · 1,00 m',10],
        ['arco-ovalado3','Arcos ovalados (las tres)',50000,1,'Los 3 tamaños juntos',20],
        ['circular','Estructura circular',50000,1,'2,00 m',30],
        ['corazon','Estructura corazón',50000,1,'2,00 m',40],
        ['cuadrada','Estructura cuadrada',50000,1,'2,00 m',50],
        ['mesas','Mesa redonda (c/u)',20000,1,'Tamaños 1 m · 80 cm · 60 cm',60],
        ['mesas3','Mesas redondas (las tres)',50000,1,'Los 3 tamaños juntos',70],
        ['silla-trono','Silla trono',150000,2,'1,80 m de altura, acabado dorado',10],
        ['bandeja','Bandeja de exhibición',15000,3,'Tres niveles, blanca con detalle dorado',10],
        ['torteros-dorados','Torteros dorados (c/u)',15000,3,'Set de 3 por $30.000',20],
        ['torteros-dorados3','Torteros dorados (set x3)',30000,3,'Los 3 tamaños',30],
        ['soporte-encaje','Soporte de postres encaje',15000,3,'Dos bandejas caladas',40],
        ['soporte-carruaje','Soporte de postres carruaje',20000,3,'Estructura dorada de tres niveles',50],
        ['torteros-cristal','Torteros de cristal (c/u)',20000,3,'Set de 3 por $50.000',60],
        ['torteros-cristal3','Torteros de cristal (set x3)',50000,3,'Los 3 tamaños',70],
        ['velas-led','12 velas LED',25000,4,'Luz cálida y romántica',10],
        ['portavelas','Portavelas x3',20000,4,'Cristal y dorado',20],
        ['flor-nube','Flor nube',10000,4,'Ramo de gypsophila',30],
        ['tela-nino','Tela niño o niña',15000,5,'Fondo temático "Boy or Girl"',10],
        ['tela-rosa','Tela rosa',15000,5,'Fondo liso rosado',20],
        ['tela-azul','Tela azul',15000,5,'Fondo liso azul',30],
        ['tela-blanca','Tela blanca',15000,5,'Fondo liso blanco',40],
        ['neon-quince','Neón "Mis Quince Años"',50000,6,'Letrero LED luz cálida',10],
        ['neon-bautizo','Neón "Mi Bautizo"',50000,6,'Letrero LED luz cálida',20],
        ['neon-cumple','Neón "Feliz Cumpleaños"',50000,6,'Letrero LED luz cálida',30],
        ['neon-grad','Neón "Congrats Grad"',50000,6,'Letrero LED luz cálida',40],
        ['neon-siempre','Neón "Siempre fuiste tú"',50000,6,'Letrero LED luz cálida',50],
        ['neon-mejor','Neón "Mejor juntos"',50000,6,'Letrero LED luz cálida',60],
        ['neon-happy','Neón "Feliz cumpleaños" (inglés)',50000,6,'Letrero LED luz cálida',70],
        ['neon-juntos','Neón "Juntos para siempre"',50000,6,'Letrero LED luz cálida',80],
        ['neon-ohbebe','Neón "Oh bebé"',50000,6,'Letrero LED luz blanca',90],
        ['neon-casarte','Neón "¿Quieres casarte conmigo?"',50000,6,'Letrero LED luz cálida',100],
        ['num-0','Número gigante 0',50000,7,'1 m con luces tipo marquesina',10],
        ['num-1','Número gigante 1',50000,7,'1 m con luces tipo marquesina',20],
        ['num-2','Número gigante 2',50000,7,'1 m con luces tipo marquesina',30],
        ['num-3','Número gigante 3',50000,7,'1 m con luces tipo marquesina',40],
        ['num-4','Número gigante 4',50000,7,'1 m con luces tipo marquesina',50],
        ['num-5','Número gigante 5',50000,7,'1 m con luces tipo marquesina',60],
        ['num-6','Número gigante 6',50000,7,'1 m con luces tipo marquesina',70],
        ['num-7','Número gigante 7',50000,7,'1 m con luces tipo marquesina',80],
        ['num-8','Número gigante 8',50000,7,'1 m con luces tipo marquesina',90],
        ['num-9','Número gigante 9',50000,7,'1 m con luces tipo marquesina',100],
        ['alfombra-cafe','Alfombra café/beige',40000,8,'1,00 m x 1,50 m',10],
        ['alfombra-gris','Alfombra gris claro',40000,8,'1,00 m x 1,50 m',20],
        ['pj-woody','Woody',50000,9,'Personaje de 1 m de altura',10],
        ['pj-tiro-al-blanco','Tiro al Blanco',50000,9,'Personaje de 1 m de altura',20],
        ['pj-jessie','Jessie',50000,9,'Personaje de 1 m de altura',30],
        ['pj-guerreras-kpop','Guerreras KPop',50000,9,'Personaje de 1 m de altura',40],
        ['pj-winnie-poh','Winnie Poh',50000,9,'Personaje de 1 m de altura',50],
        ['pj-igor','Igor',50000,9,'Personaje de 1 m de altura',60],
        ['pj-buzz','Buzz',50000,9,'Personaje de 1 m de altura',70],
        ['pj-stitch','Stitch',50000,9,'Personaje de 1 m de altura',80],
        ['pj-sailor-moon','Sailor Moon',50000,9,'Personaje de 1 m de altura',90],
        ['pj-mickey-mouse','Mickey Mouse',65000,9,'Personaje de 1 m de altura',100],
        ['pj-bluey','Bluey Heeler',50000,9,'Personaje de 1 m de altura',110],
        ['pj-bingo','Bingo Heeler',50000,9,'Personaje de 1 m de altura',120],
        ['pj-jefe-panales','Jefe en pañales',50000,9,'Personaje de 1 m de altura',130],
        ['pj-goku-bebe','Goku bebé',50000,9,'Personaje de 1 m de altura',140],
        ['pj-nina-graduada','Niña graduada',50000,9,'Personaje de 1 m de altura',150],
        ['pj-snoopy','Snoopy',50000,9,'Personaje de 1 m de altura',160],
        ['pj-jirafa','Jirafa',50000,9,'Personaje de 1 m de altura',170],
        ['pj-leon','León',65000,9,'Personaje de 1 m de altura',180],
        ['pj-oveja','Oveja',50000,9,'Personaje de 1 m de altura',190],
        ['pj-angel','Ángel',50000,9,'Personaje de 1 m de altura',200],
        ['pj-vaquita','Vaquita',50000,9,'Personaje de 1 m de altura',210],
        ['pj-cebra','Cebra',50000,9,'Personaje de 1 m de altura',220],
        ['pj-conejo','Conejo',50000,9,'Personaje de 1 m de altura',230],
        ['pj-burro-shrek','Bebé burro Shrek',50000,9,'Personaje de 1 m de altura',240],
        ['pj-elefante','Elefante',50000,9,'Personaje de 1 m de altura',250],
        ['pj-bebes-shrek','Bebés Shrek',50000,9,'Personaje de 1 m de altura',260],
        ['pj-hada-luna','Hada luna',50000,9,'Personaje de 1 m de altura',270],
        ['pj-hada-hoja','Hada hoja',50000,9,'Personaje de 1 m de altura',280],
        ['pj-conejo-mariposa','Conejo mariposa',50000,9,'Personaje de 1 m de altura',290],
        ['pj-conejo-bailarina','Conejo bailarina',50000,9,'Personaje de 1 m de altura',300],
      ];
      for (const [slug,nombre,precio,cat,desc,orden] of items) {
        await q(`INSERT INTO catalogo (slug,nombre,precio,categoria,descripcion,visible,orden) VALUES ($1,$2,$3,$4,$5,true,$6) ON CONFLICT (slug) DO NOTHING`,
          [slug,nombre,precio,cat,desc,orden]);
      }
      const total = (await q(`SELECT COUNT(*)::int AS n FROM catalogo`))[0].n;
      return json({ ok: true, total });
    }
    // Buscar cliente por teléfono para autocompletar en nuevo pedido
    case 'buscar_contacto': {      const tel = texto(b.telefono, 30);
      if (!tel) return json({ encontrado: false });
      // Busca primero en pedidos existentes
      const enPedido = await q(`SELECT nombre, cedula, telefono FROM pedidos WHERE telefono=$1 LIMIT 1`, [tel]);
      if (enPedido.length) return json({ encontrado: true, fuente: 'pedido', nombre: enPedido[0].nombre, cedula: enPedido[0].cedula, telefono: enPedido[0].telefono });
      // Luego en contactos
      const enContacto = await q(`SELECT nombre, telefono, etiqueta FROM contactos WHERE telefono=$1 LIMIT 1`, [tel]);
      if (enContacto.length) return json({ encontrado: true, fuente: 'contacto', nombre: enContacto[0].nombre, telefono: enContacto[0].telefono, etiqueta: enContacto[0].etiqueta });
      return json({ encontrado: false });
    }
    case 'items_con_descuento': {
      const r = await q(`SELECT nombre FROM precios_desc`);
      return json({ items: r.map(x => x.nombre) });
    }
    default: return json({ error: 'Acción no reconocida.' }, 400);
  }
}

async function cliente(t, b) {
  const lista = ids(t.ids);
  if (!lista) return json({ error: 'Tu acceso venció. Ingresa de nuevo.' }, 401);
  if (b.accion === 'mio') {
    const rec = await q(`SELECT id, recogida FROM pedidos WHERE visible AND recogida IS NOT NULL AND id = ANY(string_to_array($1, ',')::int[])`, [lista]);
    const op = await q(`SELECT pedido_id, estrellas, texto, estado FROM opiniones WHERE pedido_id = ANY(string_to_array($1, ',')::int[])`, [lista]);
    return json({
      recogidas: Object.fromEntries(rec.map((x) => [x.id, x.recogida])),
      opiniones: Object.fromEntries(op.map((o) => [o.pedido_id, { s: o.estrellas, t: o.texto, aprobada: o.estado==='aprobada' }])),
    });
  }
  if (b.accion === 'opinar') {
    const id = parseInt(b.pedido_id, 10);
    const s = parseInt(b.estrellas, 10);
    const t2 = texto(b.texto, 600);
    if (!Number.isInteger(id) || !String(lista).split(',').includes(String(id))) return json({ error: 'Pedido no válido.' }, 400);
    if (!(s >= 1 && s <= 5)) return json({ error: 'Elige de 1 a 5 estrellas.' }, 400);
    if (!t2 || t2.length < 10) return json({ error: 'Cuéntanos un poco más (mínimo 10 letras).' }, 400);
    const p = (await q(`SELECT nombre, tipo_evento, modalidad, paso FROM pedidos WHERE id = $1::int AND visible`, [id]))[0];
    if (!p || p.modalidad !== 'alquiler') return json({ error: 'Pedido no válido.' }, 400);
    if (p.paso < PASO_MIN_OPINION) return json({ error: 'Podrás opinar cuando tu evento ya esté en marcha o terminado.' }, 400);
    // Al crear o editar, vuelve a quedar pendiente de aprobación.
    await q(`INSERT INTO opiniones (pedido_id, nombre, evento, estrellas, texto, estado)
             VALUES ($1::int, $2, $3, $4::int, $5, 'pendiente')
             ON CONFLICT (pedido_id) WHERE pedido_id IS NOT NULL DO UPDATE SET estrellas = EXCLUDED.estrellas, texto = EXCLUDED.texto,
               nombre = EXCLUDED.nombre, evento = EXCLUDED.evento, estado = 'pendiente', actualizado = now()`,
      [id, nombrePublico(p.nombre), texto(p.tipo_evento, 120), s, t2]);
    return json({ ok: true });
  }
  return json({ error: 'Acción no reconocida.' }, 400);
}

export default async (req) => {
  let esAdmin = false;
  try {
    esAdmin = (verificar(tokenDe(req)) || {}).rol === 'admin';
    await esquemaExtra();
    if (req.method === 'GET') return await publicas();
    if (req.method !== 'POST') return json({ error: 'Método no permitido' }, 405);
    // Validar código de descuento: acción pública, sin token
    const b = await req.json().catch(() => ({}));
    // ── CATÁLOGO PÚBLICO ─────────────────────────────────────────────
    if (b.accion === 'catalogo_listar') {
      const r = await q(`SELECT id, slug, nombre, precio, precio_oferta, categoria, descripcion, etiqueta FROM catalogo WHERE visible=true ORDER BY orden, id`);
      // Si la tabla está vacía, devolver vacío y el frontend usa el hardcoded
      return json({ catalogo: r }, 200);
    }
    if (b.accion === 'codigo_validar') {
      const cod = String(b.codigo || '').trim().toUpperCase().replace(/\s+/g, '');
      if (!cod) return json({ error: 'Escribe un código.' }, 400);
      const r = await q(`SELECT id FROM codigos_descuento WHERE codigo = $1 AND activo`, [cod]);
      if (!r.length) return json({ error: 'Código no válido o inactivo.' }, 400);
      // Devolver ítems habilitados y sus precios de descuento para calcular ahorro en el cliente
      const items = await q(`SELECT ci.nombre, pd.precio AS precio_desc
        FROM codigo_items ci
        JOIN precios_desc pd ON pd.nombre = ci.nombre
        WHERE ci.codigo_id = $1`, [r[0].id]);
      return json({ ok: true, items: items.map(x => ({ nombre: x.nombre, precio_desc: x.precio_desc })) });
    }
    const t = verificar(tokenDe(req));
    if (!t) return json({ error: 'Sesión vencida. Vuelve a ingresar.' }, 401);
    if (t.rol === 'admin') return await admin(b);
    if (t.rol === 'cliente') return await cliente(t, b);
    return json({ error: 'No autorizado.' }, 401);
  } catch (e) {
    console.error('[extras]', e);
    // Al equipo se le muestra el motivo real; al público no.
    if (esAdmin) return json({ error: `Error del servidor: ${String((e && e.message) || e).slice(0, 300)}` }, 500);
    return fallo(e);
  }
};

export const config = { path: '/api/extras' };
