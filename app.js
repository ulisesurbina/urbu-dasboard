/* ============================================================
   Cartera UUM · Dashboard
   Lógica de la aplicación
============================================================ */

// Respaldo si el CDN principal de Chart.js no responde
window.addEventListener('DOMContentLoaded', function(){
  if (typeof Chart === 'undefined'){
    var s = document.createElement('script');
    s.src = 'https://cdnjs.cloudflare.com/ajax/libs/Chart.js/4.4.4/chart.umd.min.js';
    document.head.appendChild(s);
  }
});

/* ============================================================
   ESTADO
============================================================ */
const state = {
  url: '',
  token: '',
  clients: [],
  filtered: [],
  sort: { key: 'fecha', dir: 'desc' },
  expanded: new Set(),
  amortOpen: new Set(), // idx de clientes con la tabla de amortización desplegada (persiste entre refrescos)
  refreshSeconds: 60,
  remaining: 60,
  paused: false,
  timerId: null,
  tickId: null,
  charts: {}
};

const RING_CIRC = 2 * Math.PI * 16; // ~100.53

/* ============================================================
   HELPERS
============================================================ */
const $ = (sel) => document.querySelector(sel);
const $$ = (sel) => Array.from(document.querySelectorAll(sel));

function stripAccents(s){
  return String(s||'').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g,'').replace(/[^a-z0-9]/g,'');
}

function fmtMoney(n){
  if (n === null || n === undefined || isNaN(n)) return '—';
  return new Intl.NumberFormat('es-MX', { style:'currency', currency:'MXN', maximumFractionDigits:0 }).format(n);
}

function fmtDate(d){
  if (!d) return '—';
  const date = (d instanceof Date) ? d : new Date(d);
  if (isNaN(date.getTime())) return String(d);
  return date.toLocaleDateString('es-MX', { day:'2-digit', month:'short', year:'numeric' });
}

function monthKey(d){
  if (!d) return null;
  const date = (d instanceof Date) ? d : new Date(d);
  if (isNaN(date.getTime())) return null;
  return `${date.getFullYear()}-${String(date.getMonth()+1).padStart(2,'0')}`;
}

function monthLabel(key){
  const [y,m] = key.split('-');
  const d = new Date(Number(y), Number(m)-1, 1);
  return d.toLocaleDateString('es-MX', { month:'short', year:'2-digit' });
}

function showToast(msg, isError){
  const t = $('#toast');
  t.textContent = msg;
  t.classList.toggle('error', !!isError);
  t.classList.add('show');
  clearTimeout(t._timer);
  t._timer = setTimeout(()=> t.classList.remove('show'), 3600);
}

/* ============================================================
   NORMALIZACIÓN DE DATOS
   Acepta varios formatos de respuesta del Apps Script:
   - Array de objetos con llaves tipo "Clientes","Teléfono",...
   - { data:[...] } / { rows:[...] } / { clientes:[...] } / { values:[...] }
   - Array de arrays (encabezado + filas crudas de la hoja)
============================================================ */
const FIELD_ALIASES = {
  cliente:        ['clientes','cliente','nombre','nombrecliente'],
  telefono:       ['telefono','tel','celular','whatsapp'],
  compra:         ['comprarealizada','compra','producto','productos','articulo'],
  fecha:          ['fecha','fechacompra','fechaventa'],
  fechaNacimiento:['fechanacimiento','fechadenacimiento','cumpleanos','fechacumpleanos','nacimiento'],
  precioTotal:    ['preciototal','total','preciolista'],
  precioVenta:    ['precioventa','venta','preciofinal','montoventa'],
  observaciones:  ['observaciones','notas','seguimiento','comentarios'],
  comisiones:     ['comisiones','comision','comisionvendedor'],
  tipoCompra:     ['tipodecompra','tipocompra','formadepago','tipo'],
  pagos:          ['pagos','estatuspagos','estatuspago','statuspagos'],
  mantenimiento:  ['mantenimientos','mantenimiento','mtto'],
  capitalInicial: ['capitalinicial','montofinanciado','capital'],
  anticipo:       ['anticipo','enganche'],
  tasa:           ['tasa','tasamensual','interes','tasainteres'],
  mensualidad:    ['mensualidad','cuota','pagomensual'],
  totalPagado:    ['totalpagado','pagadototal'],
  detallePagos:   ['detallepagos','detalledepagos','pagosdetalle','historialpagos','historialdepagos'],
  capitalPagado:  ['capitalpagado'],
  interesPagado:  ['interespagados','interesespagados','interespagado','interesespagado'],
  saldoActual:    ['saldoactual','saldopendiente','saldo'],
  proximoPago:    ['proximopago','siguientepago'],
  ultimoPago:     ['ultimopago']
};

function canonicalKey(rawKey){
  const norm = stripAccents(rawKey);
  for (const [canon, aliases] of Object.entries(FIELD_ALIASES)){
    if (aliases.includes(norm)) return canon;
  }
  return null;
}

function normalizeObjectRow(obj){
  const out = {};
  for (const [k,v] of Object.entries(obj)){
    const canon = canonicalKey(k);
    if (canon) out[canon] = (v === '' ? null : v);
  }
  return out;
}

function extractRawList(json){
  if (Array.isArray(json)) return json;
  const candidates = ['data','rows','clientes','records','values','result','items'];
  for (const c of candidates){
    if (json && Array.isArray(json[c])) return json[c];
  }
  throw new Error('Formato de respuesta no reconocido. Revisa que el Web App devuelva un arreglo JSON.');
}

function rowsFromArrayOfArrays(rows){
  let headerIdx = -1, headers = [];
  for (let i=0; i<rows.length; i++){
    const r = rows[i];
    if (!Array.isArray(r)) continue;
    const norm = r.map(c => canonicalKey(c));
    if (norm.includes('cliente')){ headerIdx = i; headers = norm; break; }
  }
  if (headerIdx === -1) throw new Error('No se encontró una fila de encabezados reconocible (Clientes, Teléfono, etc).');
  const out = [];
  for (let i = headerIdx+1; i<rows.length; i++){
    const r = rows[i];
    if (!Array.isArray(r)) continue;
    const obj = {};
    headers.forEach((h, idx) => { if (h) obj[h] = (r[idx] === '' ? null : r[idx]); });
    out.push(obj);
  }
  return out;
}

function normalizeRows(json){
  const raw = extractRawList(json);
  if (!raw.length) return [];
  if (Array.isArray(raw[0])) return rowsFromArrayOfArrays(raw);
  return raw.map(normalizeObjectRow);
}

function groupIntoClients(rows){
  const clients = [];
  let current = null;
  for (const row of rows){
    const hasClientName = row.cliente && String(row.cliente).trim() !== '';
    const hasAnyValue = Object.values(row).some(v => v !== null && v !== undefined && String(v).trim() !== '');
    if (!hasAnyValue) continue;

    if (hasClientName){
      current = {
        cliente: String(row.cliente).trim(),
        telefono: row.telefono || null,
        fecha: row.fecha || null,
        fechaNacimiento: parseFechaLocal(row.fechaNacimiento),
        precioTotal: parseNum(row.precioTotal),
        precioVenta: parseNum(row.precioVenta),
        observaciones: row.observaciones || null,
        comisiones: parseNum(row.comisiones),
        tipoCompra: row.tipoCompra || null,
        pagos: row.pagos || null,
        mantenimiento: row.mantenimiento || null,
        productos: row.compra ? [String(row.compra).trim()] : [],
        raw: {
          capitalInicial: parseNum(row.capitalInicial),
          anticipo: parseNum(row.anticipo),
          mensualidad: parseNum(row.mensualidad),
          totalPagado: parseNum(row.totalPagado),
          detallePagos: row.detallePagos || null,
          capitalPagado: parseNum(row.capitalPagado),
          interesPagado: parseNum(row.interesPagado),
          saldoActual: parseNum(row.saldoActual),
          proximoPago: row.proximoPago || null,
          ultimoPago: row.ultimoPago || null
        }
      };
      current.financiamiento = computeFinancing(current);
      clients.push(current);
    } else if (current && row.compra){
      current.productos.push(String(row.compra).trim());
    }
  }
  return clients;
}

/* ============================================================
   MOTOR DE FINANCIAMIENTO (mecánica oficial Hy Cite, verificada
   al centavo contra estados de cuenta reales):
   - Tasa ANUAL de 35, dividida entre 365 = tasa DIARIA (0.09589%).
   - El interés de cada periodo = tasa diaria x balance diario x días
     del periodo de cobro.
   - El día de CORTE es específico de cada cuenta: el primer corte
     cae 12 días después de la fecha de compra (verificado en dos
     estados de cuenta: compra 03/dic -> corte 15/dic; compra
     12/abr -> corte 24/abr), y de ahí corta cada mes en ese mismo
     día del mes.
   - La fecha límite de pago cae ~6 días antes del siguiente corte:
     cada mensualidad liquida primero el interés del corte anterior,
     luego su IVA (16% sobre el interés) y el resto abona a capital.
     Así, el saldo alto "trabaja" la mayor parte de cada ciclo y el
     reducido solo los últimos ~6 días — tal como factura Hy Cite.
   - Todo pago extra sobre la mensualidad abona directo a capital.
     Sin penalización por pago anticipado.
   - El Capital pagado / Interés pagado / Saldo actual SIEMPRE se
     derivan de esta misma simulación, nunca se toman tal cual de
     columnas de la hoja.
   - Limitación: la hoja solo guarda el Total Pagado y el número de
     pagos, no la fecha/monto de cada depósito individual; clientes
     con pagos irregulares se aproximan con su pago promedio.
============================================================ */
const TASA_ANUAL = 35;                        // tal como aparece en la carátula del estado de cuenta
const TASA_DIARIA = (TASA_ANUAL / 100) / 365; // tasa de interés diaria oficial
const IVA_TASA = 0.16;                        // IVA sobre el interés de cada periodo
const DIAS_PRIMER_CICLO = 12;                 // el primer corte cae 12 días después de la compra
const DIAS_SALDO_NUEVO = 6;                   // días de cada ciclo que corren ya con el saldo reducido
const DIAS_CICLO_PROMEDIO = 365 / 12;         // respaldo cuando no hay fecha de venta capturada

// Ciclos de corte del crédito: el primer corte cae 12 días después de la
// compra y de ahí cada mes en ese mismo día del mes. Devuelve los días del
// primer ciclo y una función con los días reales de calendario de cada ciclo
// posterior (28/30/31 según el mes).
function ciclosDeCorte(fecha){
  let d = null;
  if (fecha){
    // Las fechas de Google Sheets llegan como ISO UTC ("2025-12-03T06:00:00.000Z");
    // se toma la parte de fecha del texto para evitar que la zona horaria
    // recorra el día al interpretarla localmente.
    const m = (typeof fecha === 'string') ? fecha.match(/^(\d{4})-(\d{2})-(\d{2})/) : null;
    if (m) d = new Date(parseInt(m[1],10), parseInt(m[2],10) - 1, parseInt(m[3],10));
    else d = (fecha instanceof Date) ? fecha : new Date(fecha);
  }
  if (!d || isNaN(d.getTime())){
    // Sin fecha capturada: primer ciclo de 12 días y ciclos promedio.
    return { dias1: DIAS_PRIMER_CICLO, diasCiclo: () => DIAS_CICLO_PROMEDIO };
  }
  const MS_DIA = 86400000;
  // Primer corte: fecha de compra + 12 días. Los cortes siguientes caen cada
  // mes en ese mismo día del mes.
  const primerCorte = new Date(d.getFullYear(), d.getMonth(), d.getDate() + DIAS_PRIMER_CICLO);
  const corteY = primerCorte.getFullYear(), corteM = primerCorte.getMonth(), corteD = primerCorte.getDate();
  return {
    dias1: DIAS_PRIMER_CICLO,
    // Días de calendario entre el corte k y el corte k+1 (k = 1, 2, ...)
    diasCiclo: (k) => {
      const a = new Date(corteY, corteM + (k - 1), corteD);
      const b = new Date(corteY, corteM + k, corteD);
      return Math.round((b - a) / MS_DIA);
    }
  };
}

// Convierte una fecha de la hoja (Date, ISO, o dd/mm/aaaa) a Date local sin
// desfases de zona horaria.
function parseFechaLocal(v){
  if (!v) return null;
  if (v instanceof Date) return isNaN(v.getTime()) ? null : v;
  const s = String(v).trim();
  let m = s.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (m) return new Date(parseInt(m[1],10), parseInt(m[2],10)-1, parseInt(m[3],10));
  m = s.match(/^(\d{1,2})[\/\-](\d{1,2})[\/\-](\d{2,4})/);
  if (m){
    let anio = parseInt(m[3],10);
    if (anio < 100) anio += 2000;
    return new Date(anio, parseInt(m[2],10)-1, parseInt(m[1],10)); // dd/mm/aaaa
  }
  const d = new Date(s);
  return isNaN(d.getTime()) ? null : d;
}

// Parser de la columna "Detalle Pagos": lista de depósitos reales con fecha
// y monto, separados por ";" o saltos de línea. Formatos aceptados por
// entrada: "07/05/2026: 2000", "07/05/2026 - $2,000", "07/05/26 2000".
// Devuelve un arreglo de { fecha: Date, monto: Number } ordenado por fecha,
// o null si no hay ninguna entrada válida.
function parseDetallePagos(text){
  if (!text) return null;
  const entradas = String(text).split(/[;\n]+/).map(s => s.trim()).filter(Boolean);
  const pagos = [];
  for (const e of entradas){
    const mf = e.match(/(\d{1,2}[\/\-]\d{1,2}[\/\-]\d{2,4}|\d{4}-\d{2}-\d{2})/);
    if (!mf) continue;
    const fecha = parseFechaLocal(mf[1]);
    if (!fecha) continue;
    const resto = e.replace(mf[1], '');
    const mm = resto.match(/-?[\d,]+(?:\.\d+)?/);
    if (!mm) continue;
    const monto = parseFloat(mm[0].replace(/,/g,''));
    if (isNaN(monto) || monto <= 0) continue;
    pagos.push({ fecha, monto });
  }
  if (!pagos.length) return null;
  pagos.sort((a,b) => a.fecha - b.fecha);
  return pagos;
}

// Simulación EXACTA con el historial real de depósitos (columna "Detalle
// Pagos"): replica la facturación de Hy Cite día por día — el interés se
// devenga diario sobre el saldo vigente, se carga (junto con su IVA) en cada
// corte, y cada depósito liquida primero los cargos pendientes y el resto
// abona a capital en su fecha real. Después del último depósito, la
// proyección continúa con la mensualidad pactada (pagando ~6 días antes de
// cada corte). Devuelve null si no hay fecha de compra válida (sin ella no
// se puede anclar el calendario de cortes), para caer al modelo estándar.
function buildScheduleConDetalle(saldoAFinanciar, mensualidad, plazoMeses, detalle, fecha){
  const fCompra = parseFechaLocal(fecha);
  if (!fCompra || !detalle || !detalle.length || saldoAFinanciar === null || !plazoMeses) return null;
  const MS = 86400000;
  const primerCorte = new Date(fCompra.getFullYear(), fCompra.getMonth(), fCompra.getDate() + DIAS_PRIMER_CICLO);
  const corte = (k) => new Date(primerCorte.getFullYear(), primerCorte.getMonth() + k, primerCorte.getDate()); // k=0 -> primer corte
  const TOLERANCIA_REDONDEO = Math.max(50, (mensualidad || 0) * 0.20);

  const rows = [];
  let saldo = saldoAFinanciar;
  let devengado = 0;       // interés acumulado desde el último corte (aún sin cargar)
  let cargoPendiente = 0;  // interés + IVA ya cargado en cortes, aún no pagado
  let ultimaFecha = fCompra;
  let k = 0;               // índice del próximo corte

  const devengar = (hasta) => {
    const dias = Math.max(Math.round((hasta - ultimaFecha) / MS), 0);
    devengado += saldo * TASA_DIARIA * dias;
    ultimaFecha = hasta;
  };

  // --- Parte realizada: cada depósito real en su fecha exacta ---
  for (const p of detalle){
    // Cargar todos los cortes que ocurrieron antes (o el mismo día) del depósito.
    while (corte(k) <= p.fecha){
      devengar(corte(k));
      cargoPendiente += devengado * (1 + IVA_TASA);
      devengado = 0;
      k++;
    }
    devengar(p.fecha);
    // Orden de aplicación oficial: interés cargado + su IVA primero, resto a capital.
    const interesPagado = Math.min(p.monto, cargoPendiente);
    cargoPendiente -= interesPagado;
    let capital = p.monto - interesPagado;
    if (capital > saldo) capital = saldo;
    saldo = Math.max(saldo - capital, 0);
    rows.push({ mes: rows.length + 1, pago: p.monto, interes: interesPagado, capital, saldo });
  }

  const pagosDetalle = rows.length;
  let nuncaSeLiquida = false;

  // --- Proyección futura con la mensualidad pactada ---
  if (saldo > 0.5 && mensualidad !== null){
    // Cargar lo devengado hasta el próximo corte para arrancar la proyección.
    devengar(corte(k));
    cargoPendiente += devengado * (1 + IVA_TASA);
    devengado = 0;
    k++;
    let mes = pagosDetalle;
    const TOPE = pagosDetalle + plazoMeses + 120;
    while (saldo > 0.5 && mes < TOPE){
      mes++;
      const interes = cargoPendiente;
      let capital = mensualidad - interes;
      let pago = mensualidad;
      if (capital <= 0){
        nuncaSeLiquida = true;
        rows.push({ mes, pago, interes, capital: 0, saldo });
        break;
      }
      if (capital >= saldo){ capital = saldo; pago = capital + interes; }
      const saldoNuevo = Math.max(saldo - capital, 0);
      const D = Math.round((corte(k) - corte(k - 1)) / MS);
      cargoPendiente = TASA_DIARIA * (saldo * (D - DIAS_SALDO_NUEVO) + saldoNuevo * DIAS_SALDO_NUEVO) * (1 + IVA_TASA);
      k++;
      saldo = saldoNuevo;
      if (mes === plazoMeses && saldo > 0.5 && saldo <= TOLERANCIA_REDONDEO){
        capital += saldo; pago += saldo; saldo = 0;
      }
      rows.push({ mes, pago, interes, capital, saldo });
    }
  }

  const duracionMeses = nuncaSeLiquida ? null : rows.length;
  for (let m = rows.length + 1; m <= plazoMeses && !nuncaSeLiquida; m++){
    rows.push({ mes: m, pago: 0, interes: 0, capital: 0, saldo: 0 });
  }

  return { rows, duracionMeses, nuncaSeLiquida, pagosDetalle };
}

function buildAmortizationSchedule(saldoAFinanciar, mensualidad, plazoMeses, pagosRealizados, pagoPromedioReal, fecha){
  if (saldoAFinanciar === null || mensualidad === null || !plazoMeses) return { rows: [], duracionMeses: null, nuncaSeLiquida: false };
  const rows = [];
  let saldo = saldoAFinanciar;
  let mes = 0;
  let nuncaSeLiquida = false;
  // Tope de seguridad generoso (10 años extra) para no entrar en un ciclo
  // infinito si la mensualidad pactada ni siquiera cubre el interés del ciclo.
  const TOPE_MESES = plazoMeses + 120;
  // Tolerancia de redondeo: la mensualidad capturada en la hoja casi siempre
  // está redondeada a pesos enteros, mientras que la mensualidad exacta que
  // cierra el crédito en $0 puede tener centavos. Esa diferencia, acumulada
  // mes a mes, puede dejar un remanente pequeño justo en el mes del plazo
  // pactado. Si ese remanente es chico (≤20% de la mensualidad, con un
  // mínimo de $50), se absorbe en el pago de ese mismo mes — NO se considera
  // un mes extra real. Si el remanente es grande, sí se trata como un
  // desajuste real entre mensualidad/plazo y se extiende el plazo.
  const TOLERANCIA_REDONDEO = Math.max(50, mensualidad * 0.20);

  const { dias1, diasCiclo } = ciclosDeCorte(fecha);
  // Cargo del primer corte: interés de los días entre la compra y el corte.
  let cargoPendiente = saldo * TASA_DIARIA * dias1;
  let ivaPendiente = cargoPendiente * IVA_TASA;

  while (saldo > 0.5 && mes < TOPE_MESES){
    mes++;
    // Meses ya pagados: se usa el pago real promedio (si existe Total Pagado en
    // la hoja y difiere de la mensualidad) para que la tabla coincida con el
    // Saldo actual real. Meses futuros (o sin dato real): se usa la
    // mensualidad de la hoja.
    const esPagado = mes <= pagosRealizados;
    const montoBase = (esPagado && pagoPromedioReal !== null) ? pagoPromedioReal : mensualidad;
    // Cada pago liquida el interés cargado en el corte ANTERIOR + su IVA;
    // el resto abona a capital (orden de aplicación oficial de Hy Cite).
    const interes = cargoPendiente + ivaPendiente;
    let capital = montoBase - interes;
    let pago = montoBase;
    if (capital <= 0){
      // El pago no alcanza ni para cubrir el interés del ciclo: con esta
      // mensualidad el crédito nunca se terminaría de liquidar.
      capital = 0;
      nuncaSeLiquida = true;
      rows.push({ mes, pago, interes, capital, saldo });
      break;
    }
    // El crédito se liquida en el mes en que el abono a capital alcanza (o
    // supera) el saldo restante: ese pago se ajusta para dejar el saldo en
    // exactamente $0, sin necesidad de forzar el último mes del plazo.
    if (capital >= saldo){ capital = saldo; pago = capital + interes; }
    const saldoNuevo = Math.max(saldo - capital, 0);
    // Interés del siguiente corte: el pago cae el día 9 y el corte el 15,
    // así que el saldo anterior corre (días del ciclo - 6) días y el saldo
    // ya reducido solo los últimos 6 días — igual que en el estado de cuenta.
    const D = diasCiclo(mes);
    cargoPendiente = TASA_DIARIA * (saldo * (D - DIAS_SALDO_NUEVO) + saldoNuevo * DIAS_SALDO_NUEVO);
    ivaPendiente = cargoPendiente * IVA_TASA;
    saldo = saldoNuevo;
    // Si justo se cumplió el plazo pactado y queda un remanente chico (puro
    // redondeo de la mensualidad a pesos enteros), se absorbe aquí mismo en
    // vez de abrir un mes 19, 25, etc. extra.
    if (mes === plazoMeses && saldo > 0.5 && saldo <= TOLERANCIA_REDONDEO){
      capital += saldo;
      pago += saldo;
      saldo = 0;
    }
    rows.push({ mes, pago, interes, capital, saldo });
  }

  const duracionMeses = nuncaSeLiquida ? null : mes;

  // Si terminó de pagarse antes del plazo pactado, se rellenan los meses
  // restantes en $0 (ya liquidado) para que la tabla siempre muestre, como
  // mínimo, el plazo completo originalmente pactado.
  for (let m = mes + 1; m <= plazoMeses && !nuncaSeLiquida; m++){
    rows.push({ mes: m, pago: 0, interes: 0, capital: 0, saldo: 0 });
  }

  return { rows, duracionMeses, nuncaSeLiquida };
}

function parsePagosRealizados(pagosText){
  if (!pagosText) return { count: 0, completo: false };
  const s = String(pagosText);
  const m = s.match(/(\d+)\s*pagos?/i);
  const count = m ? parseInt(m[1], 10) : 0;
  const completo = /complet/i.test(s);
  return { count, completo };
}

function parsePlazoMeses(tipoCompraText){
  if (!tipoCompraText) return null;
  const m = String(tipoCompraText).match(/(\d+)\s*mes/i);
  return m ? parseInt(m[1], 10) : null;
}

function computeFinancing(c){
  const esFinanciado = /financiado/i.test(c.tipoCompra || '');
  if (!esFinanciado) return { esFinanciado: false };

  const { count: pagosParsed, completo } = parsePagosRealizados(c.pagos);
  const plazoMeses = parsePlazoMeses(c.tipoCompra);
  // Mensualidad: únicamente el valor capturado en la columna "Mensualidad" de
  // la hoja, sin ningún cálculo o estimación de respaldo. Es la base de todos
  // los cálculos de este crédito (ya tiene el interés incorporado).
  const mensualidad = c.raw.mensualidad ?? null;

  // Anticipo: si no viene en la hoja, se asume 0 (crédito financiado al 100%).
  const anticipo = c.raw.anticipo ?? 0;

  // Saldo a financiar = Precio total (o Precio venta si no hay precio total) - Anticipo.
  const precioBase = c.precioTotal ?? c.precioVenta ?? null;
  const saldoAFinanciar = precioBase !== null ? Math.max(precioBase - anticipo, 0) : null;

  // Detalle de pagos reales (columna "Detalle Pagos"): si existe, se usa la
  // simulación EXACTA depósito por depósito (fechas y montos reales). Si no,
  // se usa el modelo estándar con el pago promedio.
  const detallePagos = parseDetallePagos(c.raw.detallePagos);
  let schedule = detallePagos
    ? buildScheduleConDetalle(saldoAFinanciar, mensualidad, plazoMeses, detallePagos, c.fecha)
    : null;
  const usaDetalle = !!schedule;

  // Con detalle: el número de pagos y el total pagado salen del propio
  // detalle (fuente más confiable que los campos agregados).
  const pagosRealizados = usaDetalle ? schedule.pagosDetalle : pagosParsed;
  const totalPagadoReal = usaDetalle
    ? detallePagos.reduce((s,p) => s + p.monto, 0)
    : c.raw.totalPagado;

  // Pago real promedio: si la hoja trae "Total Pagado" (la suma real de lo que el
  // cliente ha entregado, que puede variar mes a mes), se usa eso repartido entre
  // los pagos realizados. Si coincide con la mensualidad (±$1, por redondeo) se
  // deja la mensualidad; si no coincide, se recalcula con el Total Pagado
  // repartido entre los pagos.
  const pagoPromedioReal = (totalPagadoReal !== null && pagosRealizados > 0)
    ? totalPagadoReal / pagosRealizados
    : null;
  const difierePagoReal = pagoPromedioReal !== null && mensualidad !== null
    && Math.abs(pagoPromedioReal - mensualidad) > 1;
  const pagoCoincideConMensualidad = pagoPromedioReal !== null && !difierePagoReal;
  const usaPagoReal = difierePagoReal;
  const pagaDeMas = difierePagoReal && pagoPromedioReal > mensualidad;

  // Tabla de amortización: simula ciclo a ciclo con la mecánica oficial de
  // Hy Cite (tasa diaria, corte 12 días después de la compra y de ahí cada
  // mes, pago ~6 días antes de cada corte) usando la
  // mensualidad de la hoja, hasta que el saldo llega naturalmente a $0 — sin
  // forzar ni inflar ningún pago. Si el cliente pagó de más en meses ya
  // transcurridos, eso acelera el cierre del crédito; si la mensualidad
  // pactada resultara insuficiente, la tabla se extiende los meses
  // adicionales que realmente se necesiten.
  if (!schedule){
    schedule = buildAmortizationSchedule(
      saldoAFinanciar, mensualidad, plazoMeses, pagosRealizados, difierePagoReal ? pagoPromedioReal : null, c.fecha
    );
  }
  const { rows: tabla, duracionMeses, nuncaSeLiquida } = schedule;
  const totalAPagar = tabla.length ? Math.max(tabla.reduce((sum, r) => sum + r.pago, 0), 0) : null;
  const interesTotalCredito = tabla.length ? Math.max(tabla.reduce((sum, r) => sum + r.interes, 0), 0) : null;

  let capitalPagado = null;
  let interesPagado = null;
  let saldoActual = null;

  // El saldo actual, capital pagado e intereses pagados se derivan de la
  // MISMA tabla de amortización (única fuente de verdad): son la suma de los
  // primeros N pagos realizados. Nunca se toman tal cual de columnas de la hoja.
  if (tabla.length){
    if (pagosRealizados <= 0){
      capitalPagado = 0;
      interesPagado = 0;
      saldoActual = saldoAFinanciar;
    } else {
      const n = Math.min(pagosRealizados, tabla.length);
      let capAcum = 0, intAcum = 0;
      for (let k = 0; k < n; k++){
        capAcum += tabla[k].capital;
        intAcum += tabla[k].interes;
      }
      capitalPagado = capAcum;
      interesPagado = intAcum;
      saldoActual = tabla[n - 1].saldo;
    }
  }

  if (completo){
    saldoActual = 0;
    if (capitalPagado === null && saldoAFinanciar !== null) capitalPagado = saldoAFinanciar;
  }

  // Comparación entre cuántos meses tomaría REALMENTE liquidar el crédito
  // (pagando la mensualidad pactada de aquí en adelante) y el plazo
  // originalmente pactado: si pagó de más, el crédito se adelanta; si la
  // mensualidad pactada resulta insuficiente, se necesitarían meses extra.
  let mesesAhorrados = null;
  let mesesExtra = null;
  if (plazoMeses !== null && duracionMeses !== null){
    if (duracionMeses < plazoMeses) mesesAhorrados = plazoMeses - duracionMeses;
    else if (duracionMeses > plazoMeses) mesesExtra = duracionMeses - plazoMeses;
  }

  return {
    esFinanciado: true,
    anticipo, saldoAFinanciar, totalAPagar, interesTotalCredito,
    mensualidad, plazoMeses, pagosRealizados, completo,
    totalPagadoReal, pagoPromedioReal, usaPagoReal, pagoCoincideConMensualidad, pagaDeMas, usaDetalle,
    duracionMeses, mesesAhorrados, mesesExtra, nuncaSeLiquida,
    capitalPagado, interesPagado, saldoActual,
    tabla,
    incompleto: saldoAFinanciar === null || mensualidad === null
  };
}

function parseNum(v){
  if (v === null || v === undefined || v === '') return null;
  if (typeof v === 'number') return v;
  const n = parseFloat(String(v).replace(/[^0-9.\-]/g,''));
  return isNaN(n) ? null : n;
}

/* ---- derivar estado de pago y bucket de tipo de compra ---- */
function paymentStatus(c){
  // Si es un financiamiento y ya no debe capital, se considera Finalizado
  // sin importar lo que diga el texto de la columna "Pagos".
  if (c && c.financiamiento && c.financiamiento.esFinanciado && !c.financiamiento.incompleto && c.financiamiento.saldoActual <= 0){
    return 'completo';
  }
  const pagos = c ? c.pagos : null;
  if (!pagos) return 'sin_dato';
  const s = String(pagos).trim().toLowerCase();
  if (s === 'n/a' || s === 'na') return 'na';
  if (s.startsWith('completo')) return 'completo';
  return 'pendiente';
}
function paymentLabel(status){
  return { completo:'Finalizado', pendiente:'En curso', na:'N/A', sin_dato:'Sin dato' }[status] || 'Sin dato';
}
function paymentPillClass(status){
  return { completo:'pill-teal', pendiente:'pill-amber', na:'pill-slate', sin_dato:'pill-slate' }[status] || 'pill-slate';
}

function tipoBucket(tipo){
  if (!tipo) return 'Sin definir';
  const s = stripAccents(tipo);
  if (s.startsWith('contado')) return 'Contado';
  if (s.startsWith('financiado')) return 'Financiado';
  return 'Sin definir';
}
function tipoPillClass(bucket){
  return { Contado:'pill-teal', Financiado:'pill-copper', 'Sin definir':'pill-slate' }[bucket] || 'pill-slate';
}

function isDevolucion(c){
  const obs = stripAccents(c.observaciones || '');
  return obs.includes('devolucion');
}

/* ============================================================
   FETCH
============================================================ */
async function fetchData(isManual){
  setStatus('loading', isManual ? 'Actualizando…' : 'Sincronizando…');
  try{
    const u = new URL(state.url);
    u.searchParams.set('token', state.token);

    const res = await fetch(u.toString(), { method:'GET' });
    if (!res.ok) throw new Error(`El servidor respondió con estado ${res.status}.`);
    const json = await res.json();

    if (json && json.error) throw new Error(String(json.error));
    if (json && json.ok === false) throw new Error(json.message || 'El Web App devolvió un error.');

    const rows = normalizeRows(json);
    const clients = groupIntoClients(rows);
    if (!clients.length) throw new Error('La respuesta no contiene clientes reconocibles.');

    state.clients = clients;
    setStatus('live', 'En vivo');
    $('#lastUpdated').textContent = `Actualizado a las ${new Date().toLocaleTimeString('es-MX')}`;
    buildFilterOptions();
    applyFilters();
    if (isManual) showToast('Datos actualizados');
    return true;
  } catch(err){
    console.error(err);
    setStatus('error', 'Error de conexión');
    showToast(err.message || 'No se pudo conectar con el Web App.', true);
    return false;
  }
}

function setStatus(kind, text){
  $('#statusDot').className = 'dot' + (kind === 'live' ? ' live' : kind === 'error' ? ' error' : '');
  $('#statusText').textContent = text;
}

/* ============================================================
   FILTROS
============================================================ */
function buildFilterOptions(){
  const tipos = new Set(), meses = new Map();
  state.clients.forEach(c => {
    tipos.add(tipoBucket(c.tipoCompra));
    const mk = monthKey(c.fecha);
    if (mk) meses.set(mk, monthLabel(mk));
  });

  fillSelect('#fTipo', 'Tipo de compra: Todos', [...tipos].sort());
  fillSelect('#fPago', 'Estado del financiamiento: Todos', ['completo','pendiente','na','sin_dato'], paymentLabel);
  fillSelect('#fMes', 'Mes: Todos', [...meses.keys()].sort(), k => meses.get(k));
}

function fillSelect(sel, placeholder, values, labelFn){
  const el = $(sel);
  const current = el.value;
  el.innerHTML = `<option value="">${placeholder}</option>` +
    values.map(v => `<option value="${v}">${labelFn ? labelFn(v) : v}</option>`).join('');
  if (values.includes(current)) el.value = current;
}

function applyFilters(){
  const q = stripAccents($('#fSearch').value);
  const tipo = $('#fTipo').value;
  const pago = $('#fPago').value;
  const mes = $('#fMes').value;

  state.filtered = state.clients.filter(c => {
    if (q){
      const hay = stripAccents(c.cliente) + stripAccents(c.telefono || '');
      if (!hay.includes(q)) return false;
    }
    if (tipo && tipoBucket(c.tipoCompra) !== tipo) return false;
    if (pago && paymentStatus(c) !== pago) return false;
    if (mes && monthKey(c.fecha) !== mes) return false;
    return true;
  });

  sortFiltered();
  renderKpis();
  renderFinancingKpis();
  renderCharts();
  renderTopProducts();
  renderTopClientes();
  renderCumpleanos();
  renderTable();
  $('#filterCount').textContent = `${countUniqueClients(state.filtered)} de ${countUniqueClients(state.clients)} clientes`;
}

function sortFiltered(){
  const { key, dir } = state.sort;
  state.filtered.sort((a,b) => {
    let va = a[key], vb = b[key];
    if (key === 'fecha'){ va = va ? new Date(va).getTime() : 0; vb = vb ? new Date(vb).getTime() : 0; }
    if (key === 'cliente'){ va = stripAccents(va); vb = stripAccents(vb); }
    va = va ?? -Infinity; vb = vb ?? -Infinity;
    if (va < vb) return dir === 'asc' ? -1 : 1;
    if (va > vb) return dir === 'asc' ? 1 : -1;
    return 0;
  });
}

/* ============================================================
   KPIs
============================================================ */
function kpiIcon(svgPath, bg, color){
  return `<div class="kpi-icon" style="background:${bg};color:${color}">
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">${svgPath}</svg>
  </div>`;
}

function renderKpis(){
  const list = state.filtered;
  // Clientes reales únicos: un mismo cliente puede tener varias filas (varias
  // compras distintas) y NO debe contarse doble. Se agrupa por nombre
  // normalizado (sin acentos ni mayúsculas) para obtener el total real de
  // clientes y, de esos, cuántos tienen al menos una compra financiada.
  const porCliente = new Map();
  list.forEach(c => {
    const key = normalizeClientName(c.cliente);
    if (!key) return;
    if (!porCliente.has(key)) porCliente.set(key, { financiado: false });
    if (tipoBucket(c.tipoCompra) === 'Financiado') porCliente.get(key).financiado = true;
  });
  const totalClientes = porCliente.size;
  const clientesFinanciados = [...porCliente.values()].filter(x => x.financiado).length;
  const ventaTotal = sumBy(list, c => c.precioVenta || 0);
  const comisionTotal = sumBy(list, c => c.comisiones || 0);
  const conVenta = list.filter(c => (c.precioVenta||0) > 0);
  const ticketProm = conVenta.length ? ventaTotal / conVenta.length : 0;
  const pendientes = list.filter(c => paymentStatus(c) === 'pendiente').length;
  const devoluciones = list.filter(isDevolucion).length;

  const cards = [
    { label:'Clientes', value: totalClientes, sub: `${clientesFinanciados} con financiamiento`,
      icon: kpiIcon('<circle cx="12" cy="8" r="3.5"/><path d="M5 21c0-4 3-6 7-6s7 2 7 6"/>', 'var(--teal-soft)', 'var(--teal)') },
    { label:'Ventas totales', value: fmtMoney(ventaTotal), sub:'Suma de precio de venta',
      icon: kpiIcon('<path d="M3 17l5-5 4 4 8-9"/>', 'var(--teal-soft)', 'var(--teal)') },
    { label:'Comisiones', value: fmtMoney(comisionTotal), sub:'Total acumulado',
      icon: kpiIcon('<circle cx="12" cy="12" r="9"/><path d="M9 12.5l2 2 4-4.5"/>', 'var(--copper-soft)', 'var(--copper)') },
    { label:'Ticket promedio', value: fmtMoney(ticketProm), sub:`Sobre ${conVenta.length} ventas`,
      icon: kpiIcon('<rect x="3" y="6" width="18" height="13" rx="2"/><path d="M3 10h18"/>', 'var(--slate-soft)', 'var(--ink-soft)') },
    { label:'Pagos en curso', value: pendientes, sub:'Financiamientos activos',
      icon: kpiIcon('<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 3"/>', 'var(--amber-soft)', 'var(--amber)') },
    { label:'Devoluciones', value: devoluciones, sub:'Marcadas en observaciones',
      icon: kpiIcon('<path d="M3 12a9 9 0 1015-6.7M3 12V5m0 7h7"/>', 'var(--red-soft)', 'var(--red)') }
  ];

  $('#kpiGrid').innerHTML = cards.map(c => `
    <div class="kpi-card">
      <div class="kpi-top">${c.icon}</div>
      <div class="kpi-label">${c.label}</div>
      <div class="kpi-value">${c.value}</div>
      <div class="kpi-sub">${c.sub}</div>
    </div>
  `).join('');
}

function renderFinancingKpis(){
  const financiados = state.filtered.filter(c => c.financiamiento && c.financiamiento.esFinanciado);
  const f = financiados.map(c => c.financiamiento);

  const capitalPagado   = sumBy(f, x => x.capitalPagado);
  const interesPagado   = sumBy(f, x => x.interesPagado);
  const saldoActual     = sumBy(f, x => x.saldoActual);
  const saldoAFinanciarTotal = sumBy(f, x => x.saldoAFinanciar);
  // % recuperado: el capital pagado abona contra el saldo a financiar (capital
  // puro), que es la base sobre la que corre el interés en este método.
  const pctRecuperado = saldoAFinanciarTotal ? (capitalPagado / saldoAFinanciarTotal * 100) : 0;
  const conDatosIncompletos = f.filter(x => x.incompleto).length;

  const cards = [
    { label:'Capital pagado', value: fmtMoney(capitalPagado), sub:`${pctRecuperado.toFixed(0)}% del capital financiado`,
      icon: kpiIcon('<path d="M3 17l5-5 4 4 8-9"/>', 'var(--teal-soft)', 'var(--teal)') },
    { label:'Intereses pagados', value: fmtMoney(interesPagado), sub:'Tasa anual del 35% aplicada por día sobre saldo insoluto',
      icon: kpiIcon('<circle cx="12" cy="12" r="9"/><path d="M9 12.5l2 2 4-4.5"/>', 'var(--copper-soft)', 'var(--copper)') },
    { label:'Saldo actual', value: fmtMoney(saldoActual), sub:`${financiados.length} clientes financiados`,
      icon: kpiIcon('<rect x="3" y="6" width="18" height="13" rx="2"/><path d="M3 10h18"/>', 'var(--amber-soft)', 'var(--amber)') }
  ];

  $('#kpiGridFin').innerHTML = cards.map(c => `
    <div class="kpi-card">
      <div class="kpi-top">${c.icon}</div>
      <div class="kpi-label">${c.label}</div>
      <div class="kpi-value">${c.value}</div>
      <div class="kpi-sub">${c.sub}</div>
    </div>
  `).join('') + (conDatosIncompletos ? `<div class="help-row" style="grid-column:1/-1; margin-top:2px;">${conDatosIncompletos} cliente(s) financiado(s) sin Precio Total/Anticipo o Mensualidad suficientes para calcular su detalle.</div>` : '');
}

function sumBy(arr, fn){ return arr.reduce((s,x) => s + (fn(x) || 0), 0); }

// Normaliza el nombre de un cliente para poder agruparlo aunque tenga varias
// compras/filas distintas: quita acentos, colapsa espacios y pasa a
// minúsculas. Así "María Laura Espinosa Xolalpa" y "Maria Laura Espinosa
// Xolalpa " cuentan como el mismo cliente real, sin contarlo doble.
function normalizeClientName(nombre){
  if (!nombre) return '';
  return String(nombre)
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '') // quita acentos
    .trim().replace(/\s+/g, ' ')
    .toLowerCase();
}

// Cuenta cuántos clientes REALES distintos hay en una lista de filas (una
// misma persona puede tener varias filas/compras y no debe contarse doble).
function countUniqueClients(list){
  const keys = new Set();
  list.forEach(c => {
    const key = normalizeClientName(c.cliente);
    if (key) keys.add(key);
  });
  return keys.size;
}

/* ============================================================
   GRÁFICOS
============================================================ */
function renderCharts(){
  if (typeof Chart === 'undefined'){
    ['chartVentas','chartTipo','chartPagos'].forEach(id => {
      const c = $('#'+id);
      if (c && c.parentElement) c.parentElement.innerHTML = '<div class="empty-state">No se pudo cargar la librería de gráficos (Chart.js). Revisa tu conexión o bloqueador de scripts y recarga la página.</div>';
    });
    return;
  }
  const rootStyles = getComputedStyle(document.documentElement);
  Chart.defaults.color = rootStyles.getPropertyValue('--chart-ink').trim() || '#9AA3B2';
  Chart.defaults.borderColor = rootStyles.getPropertyValue('--chart-grid').trim() || '#262C38';
  const list = state.filtered;
  renderVentasMes(list);
  renderTipoCompra(list);
  renderEstadoPagos(list);
}

function destroyChart(key){
  if (state.charts[key]){ state.charts[key].destroy(); delete state.charts[key]; }
}

function renderVentasMes(list){
  const map = new Map();
  let totalVendido = 0;
  list.forEach(c => {
    const mk = monthKey(c.fecha);
    if (!mk) return;
    const monto = c.precioVenta || 0;
    map.set(mk, (map.get(mk) || 0) + monto);
    totalVendido += monto;
  });
  const metaEl = $('#ventasMesMeta');
  if (metaEl) metaEl.textContent = 'Precio de venta acumulado · Total: ' + fmtMoney(totalVendido);
  const keys = [...map.keys()].sort();
  destroyChart('ventas');
  state.charts.ventas = new Chart($('#chartVentas'), {
    type:'bar',
    data:{ labels: keys.map(monthLabel), datasets:[{ data: keys.map(k => map.get(k)), backgroundColor:'#2BBFA0', borderRadius:6, maxBarThickness:38 }] },
    options:{
      plugins:{ legend:{display:false}, tooltip:{ callbacks:{ label: ctx => fmtMoney(ctx.parsed.y) } } },
      scales:{ y:{ ticks:{ callback:v => fmtMoney(v) }, grid:{ color: Chart.defaults.borderColor } }, x:{ grid:{ display:false } } },
      maintainAspectRatio:false
    }
  });
}

function renderTipoCompra(list){
  const map = new Map();
  list.forEach(c => { const b = tipoBucket(c.tipoCompra); map.set(b, (map.get(b)||0)+1); });
  destroyChart('tipo');
  state.charts.tipo = new Chart($('#chartTipo'), {
    type:'doughnut',
    data:{ labels:[...map.keys()], datasets:[{ data:[...map.values()], backgroundColor:['#2BBFA0','#E2935E','#3A4250'], borderWidth:0 }] },
    options:{ plugins:{ legend:{ position:'bottom', labels:{ boxWidth:10, font:{ size:11.5 } } } }, cutout:'62%', maintainAspectRatio:false }
  });
}

function renderEstadoPagos(list){
  const order = ['completo','pendiente','na','sin_dato'];
  const map = new Map(order.map(o => [o,0]));
  list.forEach(c => { const s = paymentStatus(c); map.set(s, (map.get(s)||0)+1); });
  destroyChart('pagos');
  state.charts.pagos = new Chart($('#chartPagos'), {
    type:'doughnut',
    data:{ labels: order.map(paymentLabel), datasets:[{ data: order.map(o=>map.get(o)), backgroundColor:['#2BBFA0','#E0B341','#3A4250','#262C38'], borderWidth:0 }] },
    options:{ plugins:{ legend:{ position:'bottom', labels:{ boxWidth:10, font:{ size:11.5 } } } }, cutout:'62%', maintainAspectRatio:false }
  });
}

function renderTopProducts(){
  const counts = new Map();
  state.filtered.forEach(c => c.productos.forEach(p => counts.set(p, (counts.get(p)||0)+1)));
  const sorted = [...counts.entries()].sort((a,b) => b[1]-a[1]).slice(0,8);
  const max = sorted.length ? sorted[0][1] : 1;
  $('#topProdMeta').textContent = `${counts.size} productos distintos`;
  $('#topProducts').innerHTML = sorted.length ? sorted.map(([name,count]) => `
    <div class="tp-row">
      <div class="tp-name">${escapeHtml(name)}</div>
      <div class="tp-bar-track"><div class="tp-bar-fill" style="width:${(count/max*100).toFixed(0)}%"></div></div>
      <div class="tp-count">${count}</div>
    </div>
  `).join('') : `<div class="empty-state">Sin productos para mostrar.</div>`;
}

// Top 5 clientes que más han comprado (suma total de Precio de venta). Un
// mismo cliente puede tener varias filas/compras distintas (incluso no
// consecutivas en la hoja): se agrupa por nombre normalizado para sumar su
// gasto total real, igual que en el KPI de "Clientes" únicos.
function renderTopClientes(){
  const porCliente = new Map(); // key normalizado -> { nombre, total, compras }
  state.filtered.forEach(c => {
    const key = normalizeClientName(c.cliente);
    if (!key) return;
    if (!porCliente.has(key)) porCliente.set(key, { nombre: c.cliente, total: 0, compras: 0 });
    const entry = porCliente.get(key);
    entry.total += (c.precioVenta || 0);
    entry.compras += 1;
  });
  const top = [...porCliente.values()].sort((a,b) => b.total - a.total).slice(0,5);
  const max = top.length ? top[0].total : 1;
  $('#topClientesMeta').textContent = `${porCliente.size} cliente(s) con compras`;
  $('#topClientes').innerHTML = top.length ? top.map((x,i) => `
    <div class="tp-row tp-row-rank">
      <div class="tp-rank">${i+1}</div>
      <div class="tp-name">
        ${escapeHtml(x.nombre)}
        <div class="tp-sub">${x.compras} compra${x.compras===1?'':'s'}</div>
      </div>
      <div class="tp-bar-track"><div class="tp-bar-fill" style="width:${(x.total/max*100).toFixed(0)}%"></div></div>
      <div class="tp-count" style="width:auto; font-weight:600; color:var(--ink);">${fmtMoney(x.total)}</div>
    </div>
  `).join('') : `<div class="empty-state">Sin ventas para mostrar.</div>`;
}

const NOMBRES_MESES = ['Enero','Febrero','Marzo','Abril','Mayo','Junio','Julio','Agosto','Septiembre','Octubre','Noviembre','Diciembre'];

// Llena el selector de mes de cumpleaños (1 vez) con el mes actual
// seleccionado por defecto.
function initCumpleMesSelect(){
  const sel = $('#fCumpleMes');
  if (!sel || sel.dataset.ready) return;
  const hoy = new Date();
  sel.innerHTML = NOMBRES_MESES.map((nombre, i) => `<option value="${i}">${nombre}</option>`).join('');
  sel.value = String(hoy.getMonth());
  sel.dataset.ready = '1';
  sel.addEventListener('change', renderCumpleanos);
}

// Cumpleaños del mes: agrupa por cliente único (por si tiene varias filas) y
// lista a quienes cumplen años en el mes seleccionado, ordenados por día.
// Marca con una insignia "🎂 Hoy" a quien cumpla justo en la fecha de hoy.
function renderCumpleanos(){
  initCumpleMesSelect();
  const mesSel = Number($('#fCumpleMes').value);
  const hoy = new Date();

  const porCliente = new Map();
  state.filtered.forEach(c => {
    if (!c.fechaNacimiento) return;
    const key = normalizeClientName(c.cliente);
    if (!key || porCliente.has(key)) return;
    porCliente.set(key, { nombre: c.cliente, fecha: c.fechaNacimiento, telefono: c.telefono });
  });

  const delMes = [...porCliente.values()]
    .filter(x => x.fecha.getMonth() === mesSel)
    .sort((a,b) => a.fecha.getDate() - b.fecha.getDate());

  const cont = $('#cumpleanosList');
  if (!delMes.length){
    cont.innerHTML = `<div class="empty-state">Sin cumpleaños registrados en ${NOMBRES_MESES[mesSel].toLowerCase()}. Verifica que la columna "Fecha de Nacimiento" esté capturada en la hoja.</div>`;
    return;
  }
  cont.innerHTML = delMes.map(x => {
    const esHoy = x.fecha.getDate() === hoy.getDate() && x.fecha.getMonth() === hoy.getMonth();
    return `
    <div class="tp-row">
      <div class="tp-birthday-day">${String(x.fecha.getDate()).padStart(2,'0')}</div>
      <div class="tp-name">
        ${escapeHtml(x.nombre)}${esHoy ? '<span class="tp-birthday-badge">🎂 Hoy</span>' : ''}
        <div class="tp-sub">${escapeHtml(x.telefono || 'Sin teléfono')}</div>
      </div>
    </div>`;
  }).join('');
}

/* ============================================================
   TABLA
============================================================ */
function renderTable(){
  const body = $('#tableBody');
  const list = state.filtered;
  $('#emptyState').classList.toggle('hidden', list.length > 0);
  $('#tableMeta').textContent = `${list.length} registros`;

  // Ancho real visible del contenedor con scroll horizontal, para que el
  // detalle expandido no herede el ancho completo de la tabla (que es mayor
  // al viewport en pantallas chicas) y así no aparezca scroll horizontal
  // extra solo por abrir una tarjeta de cliente.
  const scrollWrap = document.getElementById('tableScrollWrap');
  const detailWidthStyle = scrollWrap
    ? `width:${Math.max(scrollWrap.clientWidth - 68, 240)}px;`
    : '';

  body.innerHTML = list.map((c, idx) => {
    const id = `row-${idx}`;
    const tipoB = tipoBucket(c.tipoCompra);
    const payS = paymentStatus(c);
    const expanded = state.expanded.has(idx);
    return `
    <tr class="row-main ${expanded?'expanded':''}" data-idx="${idx}">
      <td style="padding-left:20px;"><span class="chevron">▸</span></td>
      <td class="cliente-cell">${escapeHtml(c.cliente)}<div class="tel">${escapeHtml(c.telefono || 'Sin teléfono')}</div></td>
      <td>${fmtDate(c.fecha)}</td>
      <td>${escapeHtml(c.productos[0] || '—')}${c.productos.length>1 ? `<span class="prod-badge">+${c.productos.length-1}</span>`:''}</td>
      <td class="num">${fmtMoney(c.precioVenta)}</td>
      <td class="num">${fmtMoney(c.comisiones)}</td>
      <td><span class="pill ${tipoPillClass(tipoB)}">${tipoB}</span></td>
      <td><span class="pill ${paymentPillClass(payS)}">${paymentLabel(payS)}</span></td>
      <td>${c.mantenimiento ? `<span class="pill pill-slate">${escapeHtml(c.mantenimiento)}</span>` : '—'}</td>
    </tr>
    <tr class="row-detail ${expanded?'open':''}" id="detail-${idx}">
      <td colspan="9">
        <div class="detail-grid" style="${detailWidthStyle}">
          <div class="detail-block">
            <h4>Productos (${c.productos.length})</h4>
            <ul>${c.productos.map(p=>`<li>${escapeHtml(p)}</li>`).join('') || '<li>Sin productos registrados</li>'}</ul>
          </div>
          <div class="detail-block">
            <h4>Observaciones</h4>
            <p>${escapeHtml(c.observaciones || 'Sin observaciones registradas.')}</p>
          </div>
          <div class="detail-block">
            <h4>Detalle financiero</h4>
            <ul>
              <li>Precio total: ${fmtMoney(c.precioTotal)}</li>
              <li>Precio de venta: ${fmtMoney(c.precioVenta)}</li>
              <li>Comisión: ${fmtMoney(c.comisiones)}</li>
              <li>Pagos: ${escapeHtml(c.pagos || 'N/A')}</li>
            </ul>
          </div>
          ${renderFinancingDetailBlock(c.financiamiento, idx)}
        </div>
      </td>
    </tr>`;
  }).join('');

  $$('.row-main').forEach(row => {
    row.addEventListener('click', () => {
      const idx = Number(row.dataset.idx);
      if (state.expanded.has(idx)) state.expanded.delete(idx); else state.expanded.add(idx);
      row.classList.toggle('expanded');
      $(`#detail-${idx}`).classList.toggle('open');
    });
  });

  $$('.btn-amort-toggle').forEach(btn => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const idx = Number(btn.dataset.amort);
      const wrap = $(`#amort-${idx}`);
      const opening = wrap.classList.contains('hidden');
      wrap.classList.toggle('hidden');
      btn.classList.toggle('open', opening);
      btn.querySelector('.amort-toggle-label').textContent = opening ? 'Ocultar tabla de amortización' : 'Ver tabla de amortización completa';
      if (opening) state.amortOpen.add(idx); else state.amortOpen.delete(idx);
    });
  });
}

function renderFinancingDetailBlock(fin, idx){
  if (!fin || !fin.esFinanciado) return '';
  if (fin.incompleto){
    return `<div class="detail-block detail-block-full">
      <h4>Financiamiento</h4>
      <p>Faltan datos (Precio Total/Anticipo o Mensualidad) en la hoja para calcular el detalle de este crédito.</p>
    </div>`;
  }
  const tablaRows = (fin.tabla || []).map(r => {
    const pagado = r.mes <= fin.pagosRealizados;
    return `<tr class="${pagado ? 'amort-pagado' : ''}">
      <td data-label="Mes">${r.mes}${pagado ? ' <span class="amort-check">✓</span>' : ''}</td>
      <td class="num" data-label="Pago">${fmtMoney(r.pago)}</td>
      <td class="num" data-label="Interés">${fmtMoney(r.interes)}</td>
      <td class="num" data-label="Capital">${fmtMoney(r.capital)}</td>
      <td class="num" data-label="Saldo">${fmtMoney(r.saldo)}</td>
    </tr>`;
  }).join('');

  const stat = (label, value) => `<div class="fin-stat"><span class="fin-stat-label">${label}</span><span class="fin-stat-value">${value}</span></div>`;

  return `<div class="detail-block detail-block-full">
    <h4>Financiamiento</h4>
    <div class="fin-stat-grid">
      ${stat('Anticipo', fmtMoney(fin.anticipo))}
      ${stat('Saldo a financiar', fmtMoney(fin.saldoAFinanciar))}
      ${stat('Mensualidad', fmtMoney(fin.mensualidad))}
      ${stat('Plazo pactado', fin.plazoMeses ? fin.plazoMeses + ' meses' : '—')}
      ${stat('Pagos realizados', fin.pagosRealizados)}
      ${stat('Total a pagar (liquidación completa)', fmtMoney(fin.totalAPagar))}
      ${stat('Interés total del crédito', fmtMoney(fin.interesTotalCredito))}
      ${stat('Capital pagado', fmtMoney(fin.capitalPagado))}
      ${stat('Intereses pagados', fmtMoney(fin.interesPagado))}
      ${stat('Saldo actual (capital pendiente)', fmtMoney(fin.saldoActual))}
      ${fin.mesesAhorrados !== null ? stat('Meses que se adelanta', fin.mesesAhorrados + (fin.mesesAhorrados === 1 ? ' mes' : ' meses')) : ''}
      ${fin.mesesExtra !== null ? stat('Meses extra necesarios', fin.mesesExtra + (fin.mesesExtra === 1 ? ' mes' : ' meses')) : ''}
    </div>
    <div class="fin-notes">
      ${fin.usaDetalle ? `
      <p class="fin-note">
        ✓ Cálculo exacto con el historial real de depósitos capturado en la hoja (${fin.pagosRealizados} depósito(s) con fecha y monto,
        Total Pagado ${fmtMoney(fin.totalPagadoReal)}): el interés se devengó día por día y cada depósito se aplicó en su fecha real,
        igual que en el estado de cuenta de la financiera.
      </p>` : fin.usaPagoReal ? `
      <p class="fin-note">
        ✓ El saldo actual se calculó con sus pagos reales: Total Pagado ${fmtMoney(fin.totalPagadoReal)} ÷ ${fin.pagosRealizados} pago(s)
        = ${fmtMoney(fin.pagoPromedioReal)} promedio por pago (en vez de la mensualidad de ${fmtMoney(fin.mensualidad)}).
      </p>` : fin.pagoCoincideConMensualidad ? `
      <p class="fin-note fin-note-muted">
        Sus pagos coinciden con la mensualidad (${fmtMoney(fin.mensualidad)} c/u), así que el saldo actual es exacto.
      </p>` : `
      <p class="fin-note fin-note-muted">
        Este cliente no tiene "Total Pagado" capturado, así que el saldo actual se estimó asumiendo que pagó justo la mensualidad cada mes.
      </p>`}
      ${fin.nuncaSeLiquida ? `
      <p class="fin-note fin-note-alert">
        ⚠ Con la mensualidad pactada (${fmtMoney(fin.mensualidad)}), el pago no cubre ni el interés mensual del saldo restante: este crédito
        nunca terminaría de liquidarse a este ritmo. Conviene revisar la mensualidad o el saldo capturados en la hoja para este cliente.
      </p>` : fin.mesesAhorrados !== null ? `
      <p class="fin-note">
        ⚡ A este ritmo (mensualidad de la hoja, considerando los pagos reales registrados hasta ahora), este crédito se liquidaría por completo en el mes ${fin.duracionMeses}
        en vez del mes ${fin.plazoMeses}: se adelantaría ${fin.mesesAhorrados} mes(es) respecto al plazo original de ${fin.plazoMeses} meses.
      </p>` : fin.mesesExtra !== null ? `
      <p class="fin-note fin-note-muted">
        Pagando exactamente la mensualidad pactada de aquí en adelante, este crédito tomaría ${fin.duracionMeses} meses en liquidarse por
        completo en vez de los ${fin.plazoMeses} pactados: se necesitarían ${fin.mesesExtra} mes(es) más de los originalmente acordados.
      </p>` : ''}
    </div>
    ${tablaRows ? `
    <button type="button" class="btn-amort-toggle ${state.amortOpen.has(idx) ? 'open' : ''}" data-amort="${idx}">
      <span class="amort-toggle-label">${state.amortOpen.has(idx) ? 'Ocultar tabla de amortización' : 'Ver tabla de amortización completa'}</span>
      <span class="amort-toggle-arrow">▾</span>
    </button>
    <div class="amort-table-wrap ${state.amortOpen.has(idx) ? '' : 'hidden'}" id="amort-${idx}">
      <table class="amort-table">
        <thead><tr><th>Mes</th><th>Pago</th><th>Interés</th><th>Capital</th><th>Saldo</th></tr></thead>
        <tbody>${tablaRows}</tbody>
      </table>
    </div>` : ''}
  </div>`;
}

function escapeHtml(s){
  return String(s ?? '').replace(/[&<>"']/g, m => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[m]));
}

/* sorting headers */
$$('thead th[data-sort]').forEach(th => {
  th.addEventListener('click', () => {
    const key = th.dataset.sort;
    if (state.sort.key === key) state.sort.dir = state.sort.dir === 'asc' ? 'desc' : 'asc';
    else { state.sort.key = key; state.sort.dir = 'asc'; }
    $$('thead th[data-sort] .arrow').forEach(a => a.textContent='');
    th.querySelector('.arrow').textContent = state.sort.dir === 'asc' ? '▲' : '▼';
    sortFiltered();
    renderTable();
  });
});

/* filtros listeners */
['#fSearch','#fTipo','#fPago','#fMes'].forEach(sel => {
  $(sel).addEventListener('input', applyFilters);
  $(sel).addEventListener('change', applyFilters);
});
$('#clearFilters').addEventListener('click', () => {
  $('#fSearch').value=''; $('#fTipo').value=''; $('#fPago').value=''; $('#fMes').value='';
  applyFilters();
});

/* Recalcular el ancho del detalle expandido si cambia el tamaño de la
   ventana (ej. rotar el celular), para que nunca quede más ancho que
   lo visible. */
let resizeTimer = null;
window.addEventListener('resize', () => {
  clearTimeout(resizeTimer);
  resizeTimer = setTimeout(() => { if (state.clients.length) renderTable(); }, 200);
});

/* ============================================================
   AUTO-REFRESH (60s) con anillo de progreso
============================================================ */
function startCycle(){
  stopCycle();
  state.remaining = state.refreshSeconds;
  state.tickId = setInterval(() => {
    if (state.paused) return;
    state.remaining -= 1;
    updateRing();
    if (state.remaining <= 0){
      state.remaining = state.refreshSeconds;
      fetchData(false);
    }
  }, 1000);
}
function stopCycle(){ if (state.tickId) clearInterval(state.tickId); }

function updateRing(){
  const pct = state.remaining / state.refreshSeconds;
  const offset = RING_CIRC * (1 - pct);
  $('#ringFg').style.strokeDashoffset = offset.toFixed(1);
}

$('#refreshBtn').addEventListener('click', () => {
  state.remaining = state.refreshSeconds;
  updateRing();
  fetchData(true);
});

$('#pauseBtn').addEventListener('click', () => {
  state.paused = !state.paused;
  $('#pauseBtn').textContent = state.paused ? 'Reanudar' : 'Pausar';
  showToast(state.paused ? 'Autoactualización pausada' : 'Autoactualización reanudada');
});

$('#exportPdfBtn').addEventListener('click', () => {
  showToast('Se abrirá el diálogo de impresión: elige "Guardar como PDF" como destino.');
  // Pequeño retraso para que el toast alcance a mostrarse antes de que el
  // navegador abra el diálogo de impresión (que congela la UI mientras está abierto).
  setTimeout(() => window.print(), 300);
});

/* ============================================================
   CONFIGURACIÓN
============================================================ */
$('#inputUrl').value = 'https://script.google.com/macros/s/AKfycby06gCMQak2YNezWooqUqVFob1FcVQ_esUG-FYzvTfQ4ZGSeTKT47n_6DrQ_UOWxuL8/exec';

$('#pwToggle').addEventListener('click', () => {
  const inp = $('#inputToken');
  const show = inp.type === 'password';
  inp.type = show ? 'text' : 'password';
  $('#pwToggle').textContent = show ? 'OCULTAR' : 'MOSTRAR';
});

function hideBootLoading(){
  const bl = document.getElementById('bootLoading');
  if (bl){ bl.style.display = 'none'; bl.classList.add('hidden'); }
}

/* ---- Persistencia de sesión (sobrevive a recargar la página, no a cerrar sesión) ---- */
const SESSION_KEY = 'uum_cartera_session';

function saveSession(){
  try{ sessionStorage.setItem(SESSION_KEY, JSON.stringify({ url: state.url, token: state.token })); }
  catch(e){ /* almacenamiento no disponible, la sesión simplemente no persistirá al recargar */ }
}
function loadSession(){
  try{
    const raw = sessionStorage.getItem(SESSION_KEY);
    return raw ? JSON.parse(raw) : null;
  } catch(e){ return null; }
}
function clearSession(){
  try{ sessionStorage.removeItem(SESSION_KEY); } catch(e){ /* no-op */ }
}

function logout(){
  stopCycle();
  state.paused = false;
  $('#pauseBtn').textContent = 'Pausar';
  state.url = ''; state.token = ''; state.clients = []; state.filtered = []; state.expanded.clear(); state.amortOpen.clear();
  clearSession();

  $('#topbar').classList.add('hidden');
  $('#dashboard').classList.add('hidden');
  hideBootLoading();

  $('#inputToken').value = '';
  $('#configError').classList.remove('show');
  $('#overlay').classList.remove('hidden');
  $('#overlay').style.display = 'flex';

  setStatus('', 'Desconectado');
  $('#lastUpdated').textContent = 'Sin datos aún';
  showToast('Sesión cerrada');
}

$('#logoutBtn').addEventListener('click', () => {
  if (confirm('Si cierras sesión, deberás ingresar nuevamente la URL y la contraseña para restablecer la conexión.')) logout();
});

async function connect(url, token, isManual){
  state.url = url; state.token = token;
  const ok = await fetchData(isManual);
  if (ok){
    saveSession();
    $('#overlay').style.display = 'none';
    hideBootLoading();
    $('#topbar').classList.remove('hidden');
    $('#dashboard').classList.remove('hidden');
    startCycle();
  }
  return ok;
}

$('#btnConnect').addEventListener('click', async () => {
  const url = $('#inputUrl').value.trim();
  const token = $('#inputToken').value.trim();
  const errBox = $('#configError');

  if (!url){ errBox.textContent = 'Ingresa la URL de tu Web App.'; errBox.classList.add('show'); return; }
  if (!token){ errBox.textContent = 'Ingresa el token de acceso definido en tu script.'; errBox.classList.add('show'); return; }

  errBox.classList.remove('show');
  $('#btnConnect').textContent = 'Conectando…';
  const ok = await connect(url, token, true);
  $('#btnConnect').innerHTML = `<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2"><path d="M5 12h14M13 5l7 7-7 7"/></svg> Conectar`;

  if (!ok){
    errBox.textContent = 'No se pudo cargar la información. Verifica la URL, la contraseña y que el deploy esté publicado para "Cualquier usuario".';
    errBox.classList.add('show');
  }
});

/* permitir conectar con Enter */
$('#inputToken').addEventListener('keydown', e => { if (e.key === 'Enter') $('#btnConnect').click(); });

/* ---- Reconexión automática si ya había una sesión activa antes de recargar ---- */
(async function restoreSession(){
  const saved = loadSession();
  if (!saved || !saved.url || !saved.token) return;
  $('#inputUrl').value = saved.url;
  $('#inputToken').value = saved.token;
  setStatus('loading', 'Reconectando…');
  const ok = await connect(saved.url, saved.token, false);
  if (!ok){
    clearSession();
    hideBootLoading();
    $('#overlay').classList.remove('hidden');
    $('#overlay').style.display = 'flex';
    $('#configError').textContent = 'Se perdió la conexión guardada. Vuelve a ingresar la URL y el token.';
    $('#configError').classList.add('show');
  }
})();

/* ============================================================
   MODO CLARO / OSCURO
============================================================ */
const THEME_KEY = 'uum_dashboard_theme';

function applyTheme(theme){
  document.documentElement.setAttribute('data-theme', theme);
  try{ localStorage.setItem(THEME_KEY, theme); }catch(e){ /* almacenamiento no disponible */ }
  if (typeof Chart !== 'undefined' && state.filtered && state.filtered.length && !$('#dashboard').classList.contains('hidden')){
    renderCharts();
  }
}

function initTheme(){
  let saved = null;
  try{ saved = localStorage.getItem(THEME_KEY); }catch(e){ /* almacenamiento no disponible */ }
  if (!saved){
    saved = (window.matchMedia && window.matchMedia('(prefers-color-scheme: light)').matches) ? 'light' : 'dark';
  }
  applyTheme(saved);
}

$('#themeToggleBtn').addEventListener('click', () => {
  const current = document.documentElement.getAttribute('data-theme') === 'light' ? 'light' : 'dark';
  applyTheme(current === 'light' ? 'dark' : 'light');
});

initTheme();
