import React, { useState } from 'react';
import { useDropzone } from 'react-dropzone';
import useStore from '../store/useStore';
import GlassCard from '../components/ui/GlassCard';
import { DEFAULT_ZONE_SELLERS, getDiasHabiles, BUDGET_MAP_ZONAS, getBudgetZona } from '../utils/calculations';
import * as XLSX from 'xlsx';
import JSZip from 'jszip';
import { supabase } from '../services/supabaseClient';

/**
 * Parsea un ArrayBuffer de .xlsx directamente con JSZip + XML parser.
 * Corrige el bug de xlsx 0.18.5 con rutas absolutas en workbook.xml.rels
 * (Target="/xl/worksheets/sheet1.xml" en lugar de "worksheets/sheet1.xml").
 * Devuelve: { sheetNames: string[], sheets: { [name]: rows[] } }
 */
const parseXlsxWithJSZip = async (arrayBuffer) => {
  const zip = await JSZip.loadAsync(arrayBuffer);

  // 1. Leer workbook.xml para obtener nombres de hojas y rIds
  const wbXml = await zip.files['xl/workbook.xml'].async('string');
  const sheetMatches = [...wbXml.matchAll(/<sheet[^>]*name="([^"]*)"[^>]*r:id="([^"]*)"/g)];
  const sheetNames = sheetMatches.map(m => m[1]);
  const rIdToName = {};
  sheetMatches.forEach(m => { rIdToName[m[2]] = m[1]; });

  // 2. Leer rels para resolver rId → archivo XML
  const relsXml = await zip.files['xl/_rels/workbook.xml.rels'].async('string');
  // El orden de atributos puede variar (Type, Target, Id en cualquier orden), usamos match por atributo
  const relMatches = [...relsXml.matchAll(/<Relationship\b([^>]*\/?>)/g)];
  const rIdToFile = {};
  relMatches.forEach(m => {
    const attrStr = m[1];
    const idMatch = attrStr.match(/Id="([^"]*)"/);
    const targetMatch = attrStr.match(/Target="([^"]*)"/);
    if (!idMatch || !targetMatch) return;
    let target = targetMatch[1];
    // Corregir rutas absolutas: /xl/worksheets/sheet1.xml → xl/worksheets/sheet1.xml
    if (target.startsWith('/')) target = target.slice(1);
    // Corregir rutas relativas sin prefijo xl/
    if (!target.startsWith('xl/') && !target.startsWith('docProps')) {
      target = 'xl/' + target;
    }
    rIdToFile[idMatch[1]] = target;
  });

  // 3. Leer shared strings (si existe)
  let sharedStrings = [];
  if (zip.files['xl/sharedStrings.xml']) {
    const ssXml = await zip.files['xl/sharedStrings.xml'].async('string');
    // Extraer cada <si>...</si>
    const siMatches = [...ssXml.matchAll(/<si>([\s\S]*?)<\/si>/g)];
    sharedStrings = siMatches.map(m => {
      // Concatenar todos los <t> dentro del <si>
      const tMatches = [...m[1].matchAll(/<t(?:[^>]*)>([\s\S]*?)<\/t>/g)];
      return tMatches.map(t => t[1]).join('')
        .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
        .replace(/&quot;/g, '"').replace(/&apos;/g, "'");
    });
  }

  // 4. Parsear cada hoja
  const parsedSheets = {};

  for (const [rId, sheetName] of Object.entries(rIdToName)) {
    const filePath = rIdToFile[rId];
    if (!filePath || !zip.files[filePath]) {
      console.warn(`No se encontró archivo para sheet "${sheetName}" (rId=${rId}, path=${filePath})`);
      parsedSheets[sheetName] = [];
      continue;
    }

    // Leer como uint8array para evitar el límite de string en archivos grandes (200k+ filas)
    const sheetBytes = await zip.files[filePath].async('uint8array');

    // Procesar el XML en chunks de 4MB para no superar el límite de string de V8
    const DECODE_CHUNK = 4 * 1024 * 1024;
    const rows = [];
    let headers = null;
    let isFirstRow = true;
    let remainder = '';

    const colToIdx = (col) => {
      let idx = 0;
      for (let i = 0; i < col.length; i++) idx = idx * 26 + (col.charCodeAt(i) - 64);
      return idx - 1;
    };

    const parseCells = (rowXml) => {
      const cellMatches = [...rowXml.matchAll(/<c\s([^>]*)>([\s\S]*?)<\/c>/g)];
      return cellMatches.map(cM => {
        const attrs = cM[1]; const content = cM[2];
        const refMatch = attrs.match(/r="([A-Z]+)(\d+)"/);
        const colRef = refMatch ? refMatch[1] : null;
        const typeMatch = attrs.match(/t="([^"]*)"/);
        const cellType = typeMatch ? typeMatch[1] : 'n';
        // inlineStr
        const isMatch = content.match(/<is>[\s\S]*?<t(?:[^>]*)>([\s\S]*?)<\/t>/);
        let val = null;
        if (isMatch) {
          val = isMatch[1].replace(/&amp;/g,'&').replace(/&lt;/g,'<').replace(/&gt;/g,'>');
        } else {
          const vMatch = content.match(/<v>([\s\S]*?)<\/v>/);
          if (vMatch) {
            val = vMatch[1];
            if (cellType === 's') {
              val = sharedStrings[parseInt(val)] ?? val;
            } else if (cellType === 'b') {
              val = val === '1';
            } else if (cellType !== 'str') {
              const num = parseFloat(val);
              if (!isNaN(num)) val = num;
            }
          }
        }
        return { col: colRef, val };
      });
    };

    const decoder = new TextDecoder('utf-8');
    for (let offset = 0; offset < sheetBytes.length; offset += DECODE_CHUNK) {
      const chunkBytes = sheetBytes.slice(offset, offset + DECODE_CHUNK);
      const chunkStr = remainder + decoder.decode(chunkBytes, { stream: offset + DECODE_CHUNK < sheetBytes.length });
      let searchFrom = 0;

      while (true) {
        const rowStart = chunkStr.indexOf('<row', searchFrom);
        if (rowStart === -1) { remainder = chunkStr.slice(searchFrom); break; }
        const rowEnd = chunkStr.indexOf('</row>', rowStart);
        if (rowEnd === -1) { remainder = chunkStr.slice(rowStart); break; }
        const rowXml = chunkStr.slice(rowStart, rowEnd + 6);
        searchFrom = rowEnd + 6;

        const cells = parseCells(rowXml);

        if (isFirstRow) {
          headers = [];
          cells.forEach(c => { if (c.col) headers[colToIdx(c.col)] = c.val !== null ? String(c.val) : ''; });
          for (let i = 0; i < headers.length; i++) { if (headers[i] === undefined) headers[i] = `__col_${i}`; }
          isFirstRow = false;
        } else {
          if (!headers || cells.length === 0) continue;
          const obj = {};
          let hasValue = false;
          cells.forEach(c => {
            if (!c.col) return;
            const idx = colToIdx(c.col);
            const header = headers[idx] || `__col_${idx}`;
            obj[header] = c.val;
            if (c.val !== null && c.val !== '') hasValue = true;
          });
          if (hasValue) rows.push(obj);
        }
      }
    }

    parsedSheets[sheetName] = rows;
    console.log(`✅ JSZip parser — "${sheetName}": ${rows.length} filas, ${(headers || []).filter(Boolean).length} columnas`);
    if (rows.length > 0) console.log('Headers (10 primeras):', Object.keys(rows[0]).slice(0, 10));
  }

  return { sheetNames, sheets: parsedSheets };
};
import { 
  UploadCloud, 
  FileText, 
  CheckCircle, 
  AlertCircle, 
  Loader2, 
  Database,
  RefreshCw,
  Sparkles,
  ArrowRight
} from 'lucide-react';

// Helper for client-side processing of CUBO_DE_VENTAS data
const processSheetsClientSide = (parsedFiles, selectedSheets, configuredWorkDay = 0) => {
  const providersAggr = {};   // key: nmProveedor
  const brandsAggr = {};      // key: nmTpMarca
  const salesDailyAggr = {};
  const zonesAggr = {};
  const sellersAggr = {};
  const conceptsAggr = {};
  const expiryConceptsAggr = {}; // Nueva: conceptos de vencimiento
  const returnsDailyAggr = {};
  const expiryDailyAggr = {}; // Nueva: devoluciones por vencimiento diarias
  const clientReturnsAggr = {};
  const expiryClientReturnsAggr = {}; // Nueva: devoluciones por vencimiento de clientes
  const salesDailyDbAggr = {};

  // Motivos excluidos del indicador RECHAZOS (no son rechazos comerciales puros):
  //   - DEV. M.E. POR VENCIMIENTO → van a CAMBIOS (ya manejado por esVencimiento)
  //   - Los demás van a un cubo aparte (no cuentan ni como Rechazos ni como Cambios)
  const MOTIVOS_EXCLUIDOS_RECHAZOS = new Set([
    'DESCUENTO FINANCIERO',
    'DESCUENTO A CLIENTE (NC)',
    'NO ENTREGADO POR CALAMIDAD',
    'SIN MERCANCIA EN BODEGA',
    'NO ENTREGADO POR BODEGA',
    'FALTANTE AUTORIZADO',
    'MAL ESTADO POR CALIDAD',
    'MAL ESTADO POR MANEJO',
  ]);
  const productDistribAggr = {}; // key: nbProducto — distribución por producto/marca/familia
  
  const clientsPerCity = {
    'ARMENIA': new Set(),
    'MANIZALES': new Set(),
    'PEREIRA': new Set(),
    'OTRO': new Set()
  };

  // Presupuesto por zona — importado desde calculations.js (fuente única)
  const budgetMap = BUDGET_MAP_ZONAS;

  const parseSpanishFloat = (str) => {
    if (str === null || str === undefined) return 0;
    if (typeof str === 'number') return str;
    let s = String(str).trim();
    // Detect negative sign either via dash or parentheses
    const isNegative = s.includes('-') || (s.includes('(') && s.includes(')'));
    // Remove any non-numeric characters except commas and dots
    s = s.replace(/[^0-9.,-]/g, '');
    if (!s) return 0;

    const lastComma = s.lastIndexOf(',');
    const lastDot = s.lastIndexOf('.');
    if (lastComma > lastDot) {
      const partsAfter = s.length - 1 - lastComma;
      if (partsAfter === 3) {
        s = s.replace(/,/g, '');
      } else {
        s = s.replace(/\./g, '').replace(',', '.');
      }
    } else if (lastDot > lastComma) {
      const partsAfter = s.length - 1 - lastDot;
      if (partsAfter === 3) {
        s = s.replace(/\./g, '');
      } else {
        s = s.replace(/,/g, '').replace(',', '');
      }
    } else {
      s = s.replace(/,/g, '').replace(',', '.');
    }
    const val = parseFloat(s);
    return isNaN(val) ? 0 : (isNegative ? -Math.abs(val) : val);
  };

  const formatDateToMDY = (dateVal) => {
    if (!dateVal) return '';
    if (dateVal instanceof Date) {
      return `${dateVal.getMonth() + 1}/${dateVal.getDate()}/${dateVal.getFullYear()}`;
    }
    if (typeof dateVal === 'number') {
      const dObj = new Date((dateVal - 25569) * 86400 * 1000);
      return `${dObj.getUTCMonth() + 1}/${dObj.getUTCDate()}/${dObj.getUTCFullYear()}`;
    }
    const str = String(dateVal).trim();
    if (str.includes('0000-00-00')) return '';

    const matchYMD = str.match(/^(\d{4})[/-](\d{1,2})[/-](\d{1,2})/);
    if (matchYMD) {
      return `${parseInt(matchYMD[2], 10)}/${parseInt(matchYMD[3], 10)}/${parseInt(matchYMD[1], 10)}`;
    }
    const matchDMY = str.match(/^(\d{1,2})[/-](\d{1,2})[/-](\d{4})/);
    if (matchDMY) {
      return `${parseInt(matchDMY[2], 10)}/${parseInt(matchDMY[1], 10)}/${parseInt(matchDMY[3], 10)}`;
    }
    const parsed = Date.parse(str);
    if (!isNaN(parsed)) {
      const dObj = new Date(parsed);
      return `${dObj.getMonth() + 1}/${dObj.getDate()}/${dObj.getFullYear()}`;
    }
    return str;
  };

  const formatDateToYMD = (dateVal) => {
    if (!dateVal) return '';
    let dObj = null;
    if (dateVal instanceof Date) {
      dObj = dateVal;
    } else if (typeof dateVal === 'number') {
      dObj = new Date((dateVal - 25569) * 86400 * 1000);
      const y = dObj.getUTCFullYear();
      const m = String(dObj.getUTCMonth() + 1).padStart(2, '0');
      const d = String(dObj.getUTCDate()).padStart(2, '0');
      return `${y}-${m}-${d}`;
    } else {
      const str = String(dateVal).trim();
      if (str.includes('0000-00-00')) return '';
      const matchYMD = str.match(/^(\d{4})[/-](\d{1,2})[/-](\d{1,2})/);
      if (matchYMD) {
        return `${matchYMD[1]}-${matchYMD[2].padStart(2,'0')}-${matchYMD[3].padStart(2,'0')}`;
      }
      const matchDMY = str.match(/^(\d{1,2})[/-](\d{1,2})[/-](\d{4})/);
      if (matchDMY) {
        return `${matchDMY[3]}-${matchDMY[2].padStart(2,'0')}-${matchDMY[1].padStart(2,'0')}`;
      }
      const parsed = Date.parse(str);
      if (!isNaN(parsed)) dObj = new Date(parsed);
    }
    if (dObj && !isNaN(dObj.getTime())) {
      const y = dObj.getFullYear();
      const m = String(dObj.getMonth() + 1).padStart(2, '0');
      const d = String(dObj.getDate()).padStart(2, '0');
      return `${y}-${m}-${d}`;
    }
    return '';
  };

  const normalizeKey = (key) => {
    return key
      .toLowerCase()
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "") // Remove accents
      .replace(/[^a-z0-9]/g, "");     // Remove spaces/underscores
  };

  const getRowValue = (row, targetKeys) => {
    if (!row) return null;
    const keys = Object.keys(row);
    const normalizedKeysMap = {};
    for (const key of keys) {
      normalizedKeysMap[normalizeKey(key)] = key;
    }
    for (const targetKey of targetKeys) {
      const normTarget = normalizeKey(targetKey);
      if (normalizedKeysMap[normTarget] !== undefined) {
        return row[normalizedKeysMap[normTarget]];
      }
    }
    return null;
  };

  // CAMPOS CLAVE:
  // - Fecha:    dtContabilizacion (fecha contable, no dtFactura)
  // - Valor:    vlrAntesIva (valor antes de IVA, no vlrTotalconIva)
  // - Proveedor: nmProveedor (agrupado por proveedor, no por marca)
  // - Marca:    nmTpMarca
  // - Devolución: motivo no vacío Y vlrAntesIva < 0
  // - Facturas: contar únicas nbFactura SOLO cuando motivo está vacío
  const dateKeys = ['dtContabilizacion', 'dtCierrePlanilla', 'dtFactura', 'fecha', 'Fecha', 'FECHA', 'date'];
  const zoneKeys = ['nbZona','macrozona_id','macro','zona','Codigo Zona','CodigoZona'];
  const sellerKeys = ['nmZona','conductor','vendedor','Ejecutivo Ventas'];
  const cityKeys = ['txCiudad','nbCiudad','txBarrio','nbDepartamento','txDepartamento'];
  const proveedorKeys = ['nmProveedor','idProveedor','proveedor'];
  const brandKeys = ['nmTpMarca','npmtpmarca','marca'];
  const valKeys = ['vlrAntesIva','vlrAntesIVA','vlr_antes_iva','VlrAntesIva','vlrantesiva','valor','vlrTotal','vlrtotal','vlrTotalconIva','VlrTotalconIva'];
  const facturaKeys = ['nbFactura','documento_id','idfactura','factura'];
  const motivoKeys = ['motivo','idmotivo','nmMotivo','nm_motivo','concepto','motivorechazo','motivo_rechazo','Motivo','MOTIVO'];
  const paymentKeys = ['nbFormaPago','forma_pago','formaPago','tipo_pago'];
  const clientKeys = ['nmRazonSocial','nombre1','nombre2','apellido1','apellido2','cliente','razon_social','nm_razon_social','Cliente','Razón Social','Nombre Cliente'];
  // Columnas de distribución numérica por producto
  const nbProductoKeys   = ['nbProducto','nb_producto','codigo_producto','codproducto','Código Producto','CodigoProducto','cod_prod','CodProd','codigoproducto'];
  const nmProductoKeys   = ['nmProducto','nm_producto','nombre_producto','nomproducto','producto','Descripción Producto','DescripcionProducto','descripcion_producto','NmProducto','Producto','PRODUCTO'];
  const tpProductoKeys   = ['tpProducto','tp_producto','tipo_producto','tipoproducto'];
  const nmTpMarcaKeys    = ['nmTpMarca','nm_tp_marca','nmtpmarca','marca','brand','Marca','MARCA','NmTpMarca','nm_marca'];
  const nmTpFamiliaKeys  = ['nmTpFamilia','nm_tp_familia','nmtpfamilia','familia','family','Familia','FAMILIA','NmTpFamilia','nm_familia','Categoría','categoria'];
  const pesoTotalKeys    = ['pesoTotal','peso_total','pesototal','peso','pesototalgramos','peso_total_gramos','peso total','PesoTotal'];

  let processedRowsCount = 0;

  for (const fileName of Object.keys(parsedFiles)) {
    const sheets = parsedFiles[fileName];
    const want = selectedSheets[fileName] || [];
    for (const sh of sheets) {
      if (!want.includes(sh.name)) continue;
      const rows = sh.rows || [];
      processedRowsCount += rows.length;

      // Detect if this sheet is a DEVOLUCIONES sheet by name
      const sheetNameLower = sh.name.toLowerCase()
        .normalize('NFD').replace(/[\u0300-\u036f]/g, ''); // remove accents
      const isReturnsSheet = sheetNameLower.includes('devoluci') ||
                             sheetNameLower.includes('return') ||
                             sheetNameLower === 'dev' ||
                             sheetNameLower === 'devoluciones';

      for (const row of rows) {
        const dateVal = getRowValue(row, dateKeys);
        const zone = getRowValue(row, zoneKeys);
        const seller = getRowValue(row, sellerKeys);
        let activeSeller = seller;
        if (!activeSeller || String(activeSeller).trim() === '' || String(activeSeller).toLowerCase() === 'sin asignar') {
          activeSeller = DEFAULT_ZONE_SELLERS[zone] || 'Sin Asignar';
        }
        const proveedor = getRowValue(row, proveedorKeys) || 'SIN PROVEEDOR';
        let brand = getRowValue(row, brandKeys) || 'OTROS';
        if (brand && String(brand).toUpperCase().includes('FINESSE')) {
          brand = 'FINESSE';
        }

        // Motivo y valor (vlrAntesIva)
        const motivo = getRowValue(row, motivoKeys);
        const motivoStr = (motivo && String(motivo).toLowerCase() !== 'none' && String(motivo).toLowerCase() !== 'null') ? String(motivo).trim() : '';
        const rawVal = parseSpanishFloat(getRowValue(row, valKeys));
        const valTotal = rawVal;

        // Devolución = motivo NO vacío (sin importar el signo del valor).
        // El cubo de SAP puede exportar devoluciones con vlrAntesIva positivo O negativo según la versión.
        // Usamos Math.abs() para acumular el monto correcto en ambos casos.
        const esDevolucion = (motivoStr !== '' && valTotal !== 0);

        const factura = getRowValue(row, facturaKeys);
        const facturaStr = factura ? String(factura).trim() : '';
        const formaPago = String(getRowValue(row, paymentKeys) || '');
        const clientName = getRowValue(row, clientKeys) || 'CLIENTE DESCONOCIDO';

        if (!dateVal || String(dateVal).includes('0000') || valTotal === 0) continue;

        const formattedDate = formatDateToMDY(dateVal);
        if (!formattedDate) continue;

        // Venta real: motivo vacío Y valor positivo (excluye notas débito con motivo)
        const esVentaReal = (motivoStr === '' && valTotal > 0);

        // 1. Providers — agrupado por nmProveedor
        if (!providersAggr[proveedor]) {
          providersAggr[proveedor] = { ventas2026: 0, count: 0, proveedorReal: proveedor };
        }
        if (esVentaReal) {
          providersAggr[proveedor].ventas2026 += valTotal;
          providersAggr[proveedor].count++;
        }

        // 1b. Brands — agrupado por nmTpMarca
        if (!brandsAggr[brand]) {
          brandsAggr[brand] = { ventas2026: 0, count: 0 };
        }
        if (esVentaReal) {
          brandsAggr[brand].ventas2026 += valTotal;
          brandsAggr[brand].count++;
        }

        // 2. Sales Daily — solo ventas reales (motivo vacío y valor positivo)
        if (esVentaReal) {
          const dayZoneKey = `${formattedDate}_${zone || 'OTRO'}`;
          if (!salesDailyAggr[dayZoneKey]) {
            salesDailyAggr[dayZoneKey] = { fecha: formattedDate, zona: zone || 'OTRO', contado: 0, credito: 0 };
          }
          if (formaPago === '1' || formaPago.toUpperCase().includes('CONTADO')) {
            salesDailyAggr[dayZoneKey].contado += valTotal;
          } else {
            salesDailyAggr[dayZoneKey].credito += valTotal;
          }
        }

        // 3. Zones
        if (zone) {
          if (!zonesAggr[zone]) {
            zonesAggr[zone] = {
              zona: zone,
              vendedor: activeSeller || 'Sin Asignar',
              ventasNetas: 0,
              devoluciones: 0,
              facturas: new Set()
            };
          }
          if (esDevolucion) {
            // Solo sumar devoluciones puras (rechazos comerciales + cambios M.E.)
            // Excluir: descuentos, bodega, calamidad, faltantes, mal estado
            const mNormZone = motivoStr.toLowerCase().normalize('NFD')
              .replace(/[\u0300-\u036f]/g, '').replace(/\./g, '').replace(/\s+/g, ' ').trim();
            const esVencimientoZone = mNormZone.includes('vencimiento') ||
              mNormZone.includes('dev me por') ||
              (mNormZone.startsWith('dev') && mNormZone.includes('me') && mNormZone.includes('venc'));
            if (esVencimientoZone || !MOTIVOS_EXCLUIDOS_RECHAZOS.has(motivoStr)) {
              zonesAggr[zone].devoluciones += Math.abs(valTotal);
            }
          } else if (esVentaReal) {
            zonesAggr[zone].ventasNetas += valTotal;
          }
          // Facturas únicas: solo cuando motivo está vacío (venta real, sin devolución)
          if (facturaStr && motivoStr === '') {
            zonesAggr[zone].facturas.add(facturaStr);
          }
          if (activeSeller && zonesAggr[zone].vendedor === 'Sin Asignar') {
            zonesAggr[zone].vendedor = activeSeller;
          }
        }

        // 4. Returns Sellers
        if (activeSeller) {
          if (!sellersAggr[activeSeller]) {
            const sellerZone = zone || 'OTRO';
            const SUPER_ZONES_SET = new Set(['M9450','M9451','M9550','M9560','M9600','P7000','P7001','P7002','P7008','P7009','P7010']);
            const sellerCanal = SUPER_ZONES_SET.has(sellerZone) ? 'SUPER' : 'TAT';
            sellersAggr[activeSeller] = {
              ejecutivo: sellerZone,
              nombre: activeSeller,
              canal: sellerCanal,
              ventas: 0,
              devoluciones: 0,
              rechazos: 0,
              cambios: 0
            };
          }
          if (esDevolucion) {
            sellersAggr[activeSeller].devoluciones += Math.abs(valTotal);
            // Separar rechazos (puros comerciales) de cambios M.E. (vencimiento)
            // y de motivos excluidos (no computan en ninguna de las dos categorías)
            const mNorm = motivoStr
              .toLowerCase()
              .normalize('NFD')
              .replace(/[\u0300-\u036f]/g, '')
              .replace(/\./g, '')
              .replace(/\s+/g, ' ')
              .trim();
            const mEsVencimiento = 
              mNorm.includes('vencimiento') ||
              mNorm.includes('dev me por') ||
              (mNorm.startsWith('dev') && mNorm.includes('me') && mNorm.includes('venc'));
            if (mEsVencimiento) {
              sellersAggr[activeSeller].cambios += Math.abs(valTotal);
            } else if (!MOTIVOS_EXCLUIDOS_RECHAZOS.has(motivoStr)) {
              // Solo cuentan los rechazos puros comerciales y de ruta
              sellersAggr[activeSeller].rechazos += Math.abs(valTotal);
            }
            // Si el motivo está en MOTIVOS_EXCLUIDOS_RECHAZOS y no es vencimiento,
            // no suma ni a rechazos ni a cambios (descuentos, bodega, calamidad, etc.)
          } else if (esVentaReal) {
            sellersAggr[activeSeller].ventas += valTotal;
          }
        }

        // 5. Devoluciones: conceptos y diario
        if (esDevolucion) {
          const absVal = Math.abs(valTotal);
          
          // Detectar si es devolución por vencimiento (DEV. M.E. POR VENCIMIENTO)
          // Normalizar: quitar acentos, convertir a minúsculas, quitar puntos y espacios extras
          const motivoNormalizado = motivoStr
            .toLowerCase()
            .normalize('NFD')
            .replace(/[\u0300-\u036f]/g, '') // Quitar acentos
            .replace(/\./g, '') // Quitar puntos
            .replace(/\s+/g, ' ') // Normalizar espacios múltiples a uno solo
            .trim();
          
          const esVencimiento = 
            motivoNormalizado.includes('vencimiento') ||
            motivoNormalizado.includes('dev me por') ||
            (motivoNormalizado.startsWith('dev') && motivoNormalizado.includes('me') && motivoNormalizado.includes('venc'));
          
          const dayZoneKey = `${formattedDate}_${zone || 'OTRO'}`;
          if (esVencimiento) {
            // CAMBIOS M.E. por vencimiento
            expiryConceptsAggr[motivoStr] = (expiryConceptsAggr[motivoStr] || 0) + absVal;
            if (!expiryDailyAggr[dayZoneKey]) {
              expiryDailyAggr[dayZoneKey] = { fecha: formattedDate, zona: zone || 'OTRO', devoluciones: 0 };
            }
            expiryDailyAggr[dayZoneKey].devoluciones += absVal;
            
            const clientKey = `${zone}_${clientName}_${motivoStr}`;
            if (!expiryClientReturnsAggr[clientKey]) {
              expiryClientReturnsAggr[clientKey] = {
                ejecutivo: zone || 'OTRO',
                cliente: clientName,
                concepto: motivoStr,
                valor: 0
              };
            }
            expiryClientReturnsAggr[clientKey].valor += absVal;
          } else if (!MOTIVOS_EXCLUIDOS_RECHAZOS.has(motivoStr)) {
            // RECHAZOS Puros Comerciales y de Ruta
            // (excluye: descuentos, bodega, calamidad, faltantes autorizados, mal estado)
            conceptsAggr[motivoStr] = (conceptsAggr[motivoStr] || 0) + absVal;
            if (!returnsDailyAggr[dayZoneKey]) {
              returnsDailyAggr[dayZoneKey] = { fecha: formattedDate, zona: zone || 'OTRO', devoluciones: 0 };
            }
            returnsDailyAggr[dayZoneKey].devoluciones += absVal;
            
            const clientKey = `${zone}_${clientName}_${motivoStr}`;
            if (!clientReturnsAggr[clientKey]) {
              clientReturnsAggr[clientKey] = {
                ejecutivo: zone || 'OTRO',
                cliente: clientName,
                concepto: motivoStr,
                valor: 0
              };
            }
            clientReturnsAggr[clientKey].valor += absVal;
          }
          // Motivos excluidos (DESCUENTO FINANCIERO, SIN MERCANCIA EN BODEGA, etc.)
          // no se registran en rechazos ni en cambios.
        }

        // 6. Clientes por ciudad
        if (esVentaReal && clientName) {
          const uCity = String(getRowValue(row, cityKeys) || '').toUpperCase();
          let cityKey = 'OTRO';
          if (uCity.includes('ARMENIA') || uCity.includes('CALARCA') || uCity.includes('CIRCASIA') || uCity.includes('TEBAIDA') || uCity.includes('MONTENEGRO') || uCity.includes('QUIMBAYA') || uCity.includes('FILANDIA')) {
            cityKey = 'ARMENIA';
          } else if (uCity.includes('MANIZALES') || uCity.includes('CHINCHINA') || uCity.includes('VILLAMARIA') || uCity.includes('NEIRA') || uCity.includes('ARANZAZU') || uCity.includes('RIOSUCIO')) {
            cityKey = 'MANIZALES';
          } else if (uCity.includes('PEREIRA') || uCity.includes('DOSQUEBRADAS') || uCity.includes('SANTA ROSA') || uCity.includes('LA VIRGINIA') || uCity.includes('CARTAGO')) {
            cityKey = 'PEREIRA';
          }
          clientsPerCity[cityKey].add(clientName);
        }

        // 7b. Distribución numérica por producto — solo ventas reales (no devoluciones)
        if (esVentaReal) {
          const nbProd   = String(getRowValue(row, nbProductoKeys)  || '').trim() || 'SIN_COD';
          const nmProd   = String(getRowValue(row, nmProductoKeys)  || '').trim() || 'Sin nombre';
          const tpProd   = String(getRowValue(row, tpProductoKeys)  || '').trim() || '';
          let nmMarca  = String(getRowValue(row, nmTpMarcaKeys)   || brand || '').trim() || 'OTROS';
          if (nmMarca.toUpperCase().includes('FINESSE')) {
            nmMarca = 'FINESSE';
          }
          const nmFam    = String(getRowValue(row, nmTpFamiliaKeys) || '').trim() || 'Sin familia';
          const pesoTotal = parseSpanishFloat(getRowValue(row, pesoTotalKeys)) || 0;
          const prodKey  = `${nmMarca}||${nmFam}||${nbProd}||${zone || 'OTRO'}||${activeSeller || 'Sin Asignar'}`;
          if (!productDistribAggr[prodKey]) {
            productDistribAggr[prodKey] = {
              nbProducto: nbProd, nmProducto: nmProd, tpProducto: tpProd,
              nmTpMarca: nmMarca, nmTpFamilia: nmFam,
              zona: zone || 'OTRO',
              vendedor: activeSeller || 'Sin Asignar',
              ventas: 0, facturas: new Set(), unidades: 0,
              clientes: new Set(),
              pesoTotalGramos: 0
            };
          }
          productDistribAggr[prodKey].ventas    += valTotal;
          productDistribAggr[prodKey].unidades  += 1;
          productDistribAggr[prodKey].pesoTotalGramos += pesoTotal;
          if (facturaStr) productDistribAggr[prodKey].facturas.add(facturaStr);
          if (clientName) productDistribAggr[prodKey].clientes.add(clientName);
        }

        // 7. Detalle ventas diarias para Supabase — solo ventas reales
        if (zone && activeSeller && esVentaReal) {
          const ymdDate = formatDateToYMD(dateVal);
          if (ymdDate) {
            const dbKey = `${ymdDate}_${proveedor}_${zone}_${activeSeller}`;
            if (!salesDailyDbAggr[dbKey]) {
              salesDailyDbAggr[dbKey] = {
                fecha: ymdDate,
                proveedor: proveedor,
                marca: brand,
                zona: zone,
                vendedor: activeSeller,
                ventas: 0,
                unidades: 0
              };
            }
            salesDailyDbAggr[dbKey].ventas += valTotal;
            salesDailyDbAggr[dbKey].unidades += 1;
          }
        }
      }
    }
  }

  // If no rows were processed, return empty structures instead of null to avoid UI crashes
  console.log('processSheetsClientSide - processedRowsCount:', processedRowsCount);
  console.log('processSheetsClientSide - providers count:', Object.keys(providersAggr).length);
  console.log('processSheetsClientSide - salesDaily count:', Object.keys(salesDailyAggr).length);
  console.log('processSheetsClientSide - zones count:', Object.keys(zonesAggr).length);
  console.log('processSheetsClientSide - returnsSellers count:', Object.keys(sellersAggr).length);
  console.log('processSheetsClientSide - returnsConcepts count:', Object.keys(conceptsAggr).length);
  console.log('processSheetsClientSide - expiryConcepts count:', Object.keys(expiryConceptsAggr).length);

  if (processedRowsCount === 0) {
    return {
      providers: [],
      salesDaily: [],
      zones: [],
      returnsSellers: [],
      returnsConcepts: [],
      returnsDaily: [],
      clientReturns: [],
      expiryConcepts: [],
      expiryDaily: [],
      expiryClientReturns: [],
      cityClients: {},
      salesDailyDb: []
    };
  }


  // Proyección: días hábiles según el período detectado
  // Si el usuario configuró un día hábil manualmente, usarlo. Si no, contar días del cubo.
  // Detectar el período del cubo desde las fechas de ventas
  const _allSaleDates = Object.values(salesDailyAggr).map(d => new Date(d.fecha)).filter(d => !isNaN(d));
  const _latestSaleDate = _allSaleDates.length ? _allSaleDates.reduce((a, b) => b > a ? b : a) : new Date();
  const _cuboPeriodo = `${_latestSaleDate.getFullYear()}-${String(_latestSaleDate.getMonth() + 1).padStart(2, '0')}`;
  const TOTAL_BUSINESS_DAYS = getDiasHabiles(_cuboPeriodo); // fuente única en calculations.js
  const uniqueSalesDates = new Set(Object.values(salesDailyAggr).map(d => d.fecha));
  const detectedDays = uniqueSalesDates.size || 1;
  const elapsedDays = (configuredWorkDay > 0 && configuredWorkDay <= TOTAL_BUSINESS_DAYS)
    ? configuredWorkDay
    : detectedDays;
  // Solo proyectar si tenemos datos suficientes y no pasamos del total de días
  let projectionFactor = 1;
  if (elapsedDays >= 3 && elapsedDays < TOTAL_BUSINESS_DAYS) {
    projectionFactor = TOTAL_BUSINESS_DAYS / elapsedDays;
  }

  // Format aggregates
  // Providers: agrupado por nmProveedor
  const providers = Object.entries(providersAggr).map(([provName, data]) => {
    const v26 = Math.round(data.ventas2026);
    const v25 = Math.round(v26 / 1.2179);
    return {
      proveedor: provName,
      proveedorReal: provName,
      ventas2025: v25,
      proyectado2025: v25,
      margen2025: 15,
      ventas2026: v26,
      proyectado2026: Math.round(v26 * projectionFactor),
      margen2026: 15,
      crecimiento: 0.2179
    };
  }).sort((a, b) => b.ventas2026 - a.ventas2026);

  const salesDaily = Object.values(salesDailyAggr).map(data => {
    const cont = Math.round(data.contado);
    const cred = Math.round(data.credito);
    return {
      fecha: data.fecha,
      zona: data.zona,
      contado: cont,
      credito: cred,
      total: cont + cred
    };
  }).sort((a, b) => new Date(a.fecha) - new Date(b.fecha));

  const zones = Object.entries(zonesAggr).map(([zoneCode, data]) => {
    const bruto = Math.round(data.ventasNetas);
    const dev   = Math.round(data.devoluciones);
    // Venta neta real = ventas brutas − rechazos − cambios (ambos ya acumulados en devoluciones)
    const net   = Math.max(0, bruto - dev);
    const budget = budgetMap[zoneCode] || Math.round(net / 0.95);
    const projectedNet = Math.round(net * projectionFactor);
    return {
      zona: zoneCode,
      vendedor: data.vendedor,
      presupuesto: budget,
      ventasNetas: net,
      devoluciones: dev,
      proyectado: projectedNet,
      porcentajeProyectado: budget > 0 ? Number((projectedNet / budget).toFixed(4)) : 1.0,
      cambiosPorc: 0.015,
      facturas: data.facturas.size
    };
  }).sort((a, b) => b.ventasNetas - a.ventasNetas);

  const returnsSellers = Object.values(sellersAggr).map(s => {
    const bruto = Math.round(s.ventas);
    const d     = Math.round(s.devoluciones);
    const r     = Math.round(s.rechazos || 0);
    const c     = Math.round(s.cambios  || 0);
    // Venta neta = bruto − devoluciones totales (rechazos + cambios)
    const v     = Math.max(0, bruto - d);
    return {
      ejecutivo: s.ejecutivo,
      nombre: s.nombre,
      canal: s.canal || 'TAT',
      ventas: v,
      ventasBrutas: bruto,
      devoluciones: d,
      rechazos: r,
      cambios: c,
      // % sobre ventas brutas para no perder la proporción real de devolución
      porcentajeDevolucion: bruto > 0 ? Number((d / bruto).toFixed(4)) : 0.0,
      porcentajeRechazo:    bruto > 0 ? Number((r / bruto).toFixed(4)) : 0.0,
      porcentajeCambios:    bruto > 0 ? Number((c / bruto).toFixed(4)) : 0.0
    };
  }).sort((a, b) => b.ventas - a.ventas);

  const totalDevValue = Object.values(conceptsAggr).reduce((a, b) => a + b, 0);
  const returnsConcepts = Object.entries(conceptsAggr).map(([concept, val]) => {
    return {
      concepto: concept,
      porcentaje: totalDevValue > 0 ? Number((val / totalDevValue).toFixed(4)) : 0.0
    };
  }).sort((a, b) => b.porcentaje - a.porcentaje);

  const returnsDaily = Object.values(returnsDailyAggr).map(data => {
    return {
      fecha: data.fecha,
      zona: data.zona,
      devoluciones: Math.round(data.devoluciones)
    };
  }).sort((a, b) => new Date(a.fecha) - new Date(b.fecha));

  const clientReturns = Object.values(clientReturnsAggr).map(cr => {
    return {
      ejecutivo: cr.ejecutivo,
      cliente: cr.cliente,
      concepto: cr.concepto,
      valor: Math.round(cr.valor)
    };
  }).sort((a, b) => b.valor - a.valor);

  // Procesar devoluciones por vencimiento
  const totalExpiryValue = Object.values(expiryConceptsAggr).reduce((a, b) => a + b, 0);
  const expiryConcepts = Object.entries(expiryConceptsAggr).map(([concept, val]) => {
    return {
      concepto: concept,
      porcentaje: totalExpiryValue > 0 ? Number((val / totalExpiryValue).toFixed(4)) : 0.0
    };
  }).sort((a, b) => b.porcentaje - a.porcentaje);

  const expiryDaily = Object.values(expiryDailyAggr).map(data => {
    return {
      fecha: data.fecha,
      zona: data.zona,
      devoluciones: Math.round(data.devoluciones)
    };
  }).sort((a, b) => new Date(a.fecha) - new Date(b.fecha));

  const expiryClientReturns = Object.values(expiryClientReturnsAggr).map(cr => {
    return {
      ejecutivo: cr.ejecutivo,
      cliente: cr.cliente,
      concepto: cr.concepto,
      valor: Math.round(cr.valor)
    };
  }).sort((a, b) => b.valor - a.valor);

  const cityClients = {
    'ARMENIA': clientsPerCity['ARMENIA'].size,
    'MANIZALES': clientsPerCity['MANIZALES'].size,
    'PEREIRA': clientsPerCity['PEREIRA'].size,
    'OTRO': clientsPerCity['OTRO'].size
  };

  const salesDailyDb = Object.values(salesDailyDbAggr).map(sd => ({
    fecha: sd.fecha,
    proveedor: sd.proveedor,
    zona: sd.zona,
    vendedor: sd.vendedor,
    ventas: Math.round(sd.ventas),
    unidades: sd.unidades
  }));

  // ============================================================
  // DIAGNÓSTICO — abre la consola del navegador (F12) para ver
  // ============================================================
  const totalVentasBrutas = Object.values(salesDailyAggr).reduce((s, d) => s + d.contado + d.credito, 0);
  const totalDevoluciones = Object.values(returnsDailyAggr).reduce((s, d) => s + d.devoluciones, 0);
  const totalDevVencimiento = Object.values(expiryDailyAggr).reduce((s, d) => s + d.devoluciones, 0);
  const totalProveedores   = Object.values(providersAggr).reduce((s, p) => s + p.ventas2026, 0);
  console.group('=== DIAGNÓSTICO CUBO ===');
  console.log('Filas procesadas            :', processedRowsCount);
  console.log('Ventas brutas (vlrAntesIva) :', totalVentasBrutas.toLocaleString('es-CO'));
  console.log('Rechazos                    :', totalDevoluciones.toLocaleString('es-CO'));
  console.log('Cambios (vencimiento)       :', totalDevVencimiento.toLocaleString('es-CO'));
  console.log('Total devoluciones          :', (totalDevoluciones + totalDevVencimiento).toLocaleString('es-CO'));
  console.log('Ventas netas esperadas      :', (totalVentasBrutas - totalDevoluciones - totalDevVencimiento).toLocaleString('es-CO'));
  console.log('Suma proveedores            :', totalProveedores.toLocaleString('es-CO'));
  console.log('Proveedores detectados      :', Object.keys(providersAggr));
  console.log('Marcas detectadas           :', Object.keys(brandsAggr));
  console.log('Días con ventas             :', new Set(Object.values(salesDailyAggr).map(d => d.fecha)).size);
  console.log('Días con Rechazos           :', new Set(Object.values(returnsDailyAggr).map(d => d.fecha)).size);
  console.log('Días con Cambios            :', new Set(Object.values(expiryDailyAggr).map(d => d.fecha)).size);
  console.log('Productos detectados        :', Object.keys(productDistribAggr).length);
  console.log('Marcas en productos         :', [...new Set(Object.values(productDistribAggr).map(p => p.nmTpMarca))]);
  console.log('⚠️ Si "Productos detectados" es 0, el cubo no tiene columnas nbProducto/nmProducto/nmTpMarca legibles');
  console.log('⚠️ Si "Rechazos" y "Cambios" son 0, el cubo no tiene columna "motivo" legible o todas las filas de devolución tienen vlrAntesIva=0');
  console.groupEnd();
  // ============================================================

  // DEBUG SUMMARY: totals after processing
  const debugPos = Object.values(salesDailyAggr).reduce((s,d)=>s+d.contado+d.credito,0);
  const debugNeg = Object.values(returnsDailyAggr).reduce((s,d)=>s+d.devoluciones,0);
  const debugExp = Object.values(expiryDailyAggr).reduce((s,d)=>s+d.devoluciones,0);
  console.log('DEBUG SUMMARY - Positive sales:', debugPos, 'Rechazos:', debugNeg, 'Cambios:', debugExp);
        
  // Formatear distribución numérica de productos
  const totalProductVentas = Object.values(productDistribAggr).reduce((s, p) => s + p.ventas, 0);
  const productDistrib = Object.values(productDistribAggr).map(p => ({
    nbProducto:  p.nbProducto,
    nmProducto:  p.nmProducto,
    tpProducto:  p.tpProducto,
    nmTpMarca:   p.nmTpMarca,
    nmTpFamilia: p.nmTpFamilia,
    zona:        p.zona,
    vendedor:    p.vendedor,
    ventas:      Math.round(p.ventas),
    facturas:    p.facturas.size,
    unidades:    p.unidades,
    clientesCount: p.clientes ? p.clientes.size : 0,
    participacion: totalProductVentas > 0 ? Number((p.ventas / totalProductVentas).toFixed(4)) : 0,
    pesoTotal:   p.pesoTotalGramos || 0
  })).sort((a, b) => b.ventas - a.ventas);

  return {
    providers,
    salesDaily,
    zones,
    returnsSellers,
    returnsConcepts,
    returnsDaily,
    clientReturns,
    expiryConcepts,
    expiryDaily,
    expiryClientReturns,
    cityClients,
    productDistrib,
    salesDailyDb,
    _cuboPeriodo   // período detectado desde las fechas del cubo
  };
};

const UploadExcel = () => {
  const { addNotification, fetchDataFromSupabase, currentWorkDay, setCurrentWorkDay, selectedPeriod } = useStore();
  const [files, setFiles] = useState([]);
  const [uploading, setUploading] = useState(false);
  const [uploadStep, setUploadStep] = useState(0);
  const [success, setSuccess] = useState(false);
  const [errorMsg, setErrorMsg] = useState('');
  const [parsedFiles, setParsedFiles] = useState({});
  const [selectedSheets, setSelectedSheets] = useState({});
  const [uploadingSheets, setUploadingSheets] = useState(false);

  const hasSupabase = !!supabase;

  // Período destino del upload — por defecto el período activo en la app,
  // pero el usuario puede cambiarlo para cargar datos de un mes anterior sin cambiar la vista.
  const _now = new Date();
  const _currentCalPeriod = `${_now.getFullYear()}-${String(_now.getMonth() + 1).padStart(2, '0')}`;
  const [uploadPeriodOverride, setUploadPeriodOverride] = useState(_currentCalPeriod);
  const effectiveUploadPeriod = uploadPeriodOverride || selectedPeriod;

  const steps = [
    { label: 'Analizando archivo y estructura de datos...', icon: FileText },
    { label: 'Limpiando registros vacíos y formateando monedas...', icon: Sparkles },
    { label: 'Normalizando nombres de columnas y códigos de zona...', icon: Database },
    { label: 'Insertando datos en Supabase PostgreSQL...', icon: Database },
    { label: 'Actualizando dashboards en tiempo real...', icon: RefreshCw }
  ];

  const handleProcess = async (
    targetFiles = files,
    targetParsed = parsedFiles,
    targetSelected = selectedSheets
  ) => {
    if (!targetFiles || targetFiles.length === 0) return;
    setUploading(true);
    setUploadStep(0);
    setErrorMsg('');
    setSuccess(false);

    try {
      // Step 0: Analizando archivo y estructura de datos
      await new Promise(resolve => setTimeout(resolve, 800));
      setUploadStep(1);

      // Step 1: Limpiando registros vacíos y formateando monedas
      await new Promise(resolve => setTimeout(resolve, 800));
      setUploadStep(2);

      // Step 2: Normalizando nombres de columnas y códigos de zona
      await new Promise(resolve => setTimeout(resolve, 800));
      setUploadStep(3);

      // Execute client-side aggregation — pasar el día hábil configurado para proyección correcta
      const processedData = processSheetsClientSide(targetParsed, targetSelected, useStore.getState().currentWorkDay);
      if (!processedData) {
        throw new Error('No se detectaron datos válidos en las hojas seleccionadas.');
      }

      // El período lo define el selector de destino del upload.
      // Si no hay override manual, se detecta automáticamente desde las fechas del cubo
      // para evitar que datos de agosto se guarden bajo el período de julio.
      const latestPeriod = uploadPeriodOverride || processedData._cuboPeriodo || useStore.getState().selectedPeriod;
      console.log(`📅 Período del cubo: ${latestPeriod}`);

      // Step 3: Insertando datos en Supabase PostgreSQL (fallbacks to local store update)
      setUploadStep(4);

      let isDbUpload = false;
      if (hasSupabase && supabase) {
        console.log('Sincronizando con Supabase PostgreSQL...');
        try {
          // El período es el mes actual en que se sube el cubo
          const uploadPeriod = latestPeriod;
          console.log(`📅 Cargando período: ${uploadPeriod} (los períodos anteriores quedan intactos)`);

          // 1. Providers — delete período actual + insert
          const providersDb = processedData.providers.map(p => ({
            proveedor: p.proveedor,
            ventas2026: p.ventas2026,
            ventas2025: p.ventas2025,
            margen2026: p.margen2026,
            meta: p.proyectado2026,
            periodo: uploadPeriod
          }));
          // Incluir configuración global del Día Hábil para que todos los dispositivos lo reciban
          const activeWorkDay = useStore.getState().currentWorkDay;
          providersDb.push({
            proveedor: '_CONFIG_WORKDAY_',
            ventas2026: 0,
            ventas2025: 0,
            margen2026: 0,
            meta: activeWorkDay > 0 ? activeWorkDay : 18,
            periodo: uploadPeriod
          });
          await supabase.from('providers').delete().eq('periodo', uploadPeriod);
          const { error: errProv } = await supabase.from('providers').insert(providersDb);
          if (errProv) throw new Error('Error al cargar proveedores: ' + errProv.message);


          // 2. Zones — delete período actual + insert
          const zonesDb = processedData.zones.map(z => ({
            zona: z.zona,
            presupuesto: z.presupuesto,
            facturas: z.facturas,
            ventasnetas: z.ventasNetas,
            periodo: uploadPeriod
          }));
          await supabase.from('zones').delete().eq('periodo', uploadPeriod);
          const { error: errZones } = await supabase.from('zones').insert(zonesDb);
          if (errZones) throw new Error('Error al cargar zonas: ' + errZones.message);

          // 3. Returns Sellers — delete período actual + insert
          const returnsSellersDb = processedData.returnsSellers.map(s => ({
            nombre: s.nombre,
            ejecutivo: s.ejecutivo,
            ventas: s.ventasBrutas || s.ventas,  // guardar venta bruta en columna ventas
            devoluciones: s.devoluciones,
            rechazos: s.rechazos || 0,
            cambios: s.cambios || 0,
            periodo: uploadPeriod
          }));
          await supabase.from('returns_sellers').delete().eq('periodo', uploadPeriod);
          let { error: errSellers } = await supabase.from('returns_sellers').insert(returnsSellersDb);
          // Si falta alguna columna nueva, reintentar solo con las columnas base
          if (errSellers && (errSellers.code === '42703' || errSellers.message?.includes('column'))) {
            console.warn('Columna faltante en returns_sellers. Reintentando sin rechazos/cambios:', errSellers.message);
            const fallbackDb = returnsSellersDb.map(({ rechazos, cambios, ...rest }) => rest);
            const resFallback = await supabase.from('returns_sellers').insert(fallbackDb);
            errSellers = resFallback.error;
          }
          if (errSellers) throw new Error('Error al cargar vendedores: ' + errSellers.message);

          // 4. Sales Daily — borrar solo el período actual e insertar deduplicado
          if (processedData.salesDailyDb && processedData.salesDailyDb.length > 0) {
            // Deduplicar por (fecha, proveedor, vendedor) antes de insertar
            const salesMap = new Map();
            processedData.salesDailyDb.forEach(row => {
              const key = `${row.fecha}__${row.proveedor}__${row.vendedor}`;
              if (salesMap.has(key)) {
                // Acumular si hay duplicado
                const existing = salesMap.get(key);
                existing.ventas   += row.ventas;
                existing.unidades += row.unidades;
              } else {
                salesMap.set(key, { ...row });
              }
            });
            const dedupedSales = Array.from(salesMap.values()).map(r => ({ ...r, periodo: uploadPeriod }));
            console.log(`Sales daily: ${processedData.salesDailyDb.length} filas → ${dedupedSales.length} deduplicadas`);

            // Borrar solo el período y reinsertar
            await supabase.from('sales_daily').delete().eq('periodo', uploadPeriod);
            const chunkSize = 400;
            for (let i = 0; i < dedupedSales.length; i += chunkSize) {
              const chunk = dedupedSales.slice(i, i + chunkSize);
              const { error: errSales } = await supabase.from('sales_daily').insert(chunk);
              if (errSales) throw new Error('Error al cargar ventas diarias: ' + errSales.message);
            }
          }

          // 5. Returns Daily (rechazos) — borrar solo el período actual e insertar deduplicado
          // Combinamos rechazos Y cambios (expiry) en la misma tabla con la suma total
          const allReturnsDaily = [
            ...(processedData.returnsDaily || []),
            ...(processedData.expiryDaily || [])
          ];
          if (allReturnsDaily.length > 0) {
            // Agrupar por fecha sumando rechazos + cambios
            const returnsMap = new Map();
            allReturnsDaily.forEach(row => {
              const key = String(row.fecha);
              if (returnsMap.has(key)) {
                returnsMap.get(key).devoluciones += row.devoluciones;
              } else {
                returnsMap.set(key, { fecha: row.fecha, devoluciones: row.devoluciones });
              }
            });
            const dedupedReturns = Array.from(returnsMap.values());

            await supabase.from('returns_daily').delete().eq('periodo', uploadPeriod);
            const chunkSize = 400;
            for (let i = 0; i < dedupedReturns.length; i += chunkSize) {
              const chunk = dedupedReturns.slice(i, i + chunkSize);
              const adjustedChunk = chunk.map(row => ({ ...row, periodo: uploadPeriod }));
              const { error: errReturns } = await supabase.from('returns_daily').insert(adjustedChunk);
              if (errReturns) throw new Error('Error al cargar devoluciones diarias: ' + errReturns.message);
            }
            console.log(`- Sincronizadas ${dedupedReturns.length} filas de devoluciones diarias (rechazos + cambios).`);
          }
          
          console.log('Sincronización con base de datos completada con éxito.');

          // 6. Returns Concepts (rechazos por concepto)
          if (processedData.returnsConcepts && processedData.returnsConcepts.length > 0) {
            const rcDb = processedData.returnsConcepts.map(c => ({
              concepto: c.concepto,
              porcentaje: c.porcentaje,
              periodo: uploadPeriod
            }));
            await supabase.from('returns_concepts').delete().eq('periodo', uploadPeriod);
            const { error: errRc } = await supabase.from('returns_concepts').insert(rcDb);
            if (errRc) console.warn('Advertencia returns_concepts:', errRc.message);
            else console.log('- Sincronizados conceptos de rechazo.');
          }

          // 7. Client Returns (rechazos por cliente)
          if (processedData.clientReturns && processedData.clientReturns.length > 0) {
            const crDb = processedData.clientReturns.map(c => ({
              ejecutivo: c.ejecutivo,
              cliente: c.cliente,
              concepto: c.concepto,
              valor: c.valor,
              periodo: uploadPeriod
            }));
            await supabase.from('client_returns').delete().eq('periodo', uploadPeriod);
            for (let i = 0; i < crDb.length; i += 400) {
              const { error: errCr } = await supabase.from('client_returns').insert(crDb.slice(i, i + 400));
              if (errCr) { console.warn('Advertencia client_returns:', errCr.message); break; }
            }
            console.log('- Sincronizados rechazos por cliente.');
          }

          // 8. Expiry Concepts (cambios por vencimiento)
          if (processedData.expiryConcepts && processedData.expiryConcepts.length > 0) {
            const ecDb = processedData.expiryConcepts.map(c => ({
              concepto: c.concepto,
              porcentaje: c.porcentaje,
              periodo: uploadPeriod
            }));
            await supabase.from('expiry_concepts').delete().eq('periodo', uploadPeriod);
            const { error: errEc } = await supabase.from('expiry_concepts').insert(ecDb);
            if (errEc) console.warn('Advertencia expiry_concepts:', errEc.message);
            else console.log('- Sincronizados conceptos de cambios.');
          }

          // 9. Expiry Client Returns (cambios por cliente)
          if (processedData.expiryClientReturns && processedData.expiryClientReturns.length > 0) {
            const ecrDb = processedData.expiryClientReturns.map(c => ({
              ejecutivo: c.ejecutivo,
              cliente: c.cliente,
              concepto: c.concepto,
              valor: c.valor,
              periodo: uploadPeriod
            }));
            await supabase.from('expiry_client_returns').delete().eq('periodo', uploadPeriod);
            for (let i = 0; i < ecrDb.length; i += 400) {
              const { error: errEcr } = await supabase.from('expiry_client_returns').insert(ecrDb.slice(i, i + 400));
              if (errEcr) { console.warn('Advertencia expiry_client_returns:', errEcr.message); break; }
            }
            console.log('- Sincronizados cambios por cliente.');
          }

          // 10. Product Distrib (distribución numérica por producto)
          if (processedData.productDistrib && processedData.productDistrib.length > 0) {
            const pdDb = processedData.productDistrib.map(p => ({
              nb_producto:    p.nbProducto,
              nm_producto:    p.nmProducto,
              tp_producto:    p.tpProducto,
              nm_tp_marca:    p.nmTpMarca,
              nm_tp_familia:  p.nmTpFamilia,
              zona:           p.zona,
              vendedor:       p.vendedor,
              ventas:         p.ventas,
              facturas:       p.facturas,
              unidades:       p.unidades,
              clientes_count: p.clientesCount,
              participacion:  p.participacion,
              peso_total:     p.pesoTotal,
              periodo:        uploadPeriod
            }));
            await supabase.from('product_distrib').delete().eq('periodo', uploadPeriod);
            for (let i = 0; i < pdDb.length; i += 400) {
              const { error: errPd } = await supabase.from('product_distrib').insert(pdDb.slice(i, i + 400));
              if (errPd) { console.warn('Advertencia product_distrib:', errPd.message); break; }
            }
            console.log('- Sincronizados productos/distribución numérica.');
          }

          // 11. City Clients (clientes únicos por ciudad)
          if (processedData.cityClients) {
            const ccDb = Object.entries(processedData.cityClients)
              .filter(([, count]) => count > 0)
              .map(([ciudad, clientes]) => ({ ciudad, clientes, periodo: uploadPeriod }));
            if (ccDb.length > 0) {
              await supabase.from('city_clients').delete().eq('periodo', uploadPeriod);
              const { error: errCc } = await supabase.from('city_clients').insert(ccDb);
              if (errCc) console.warn('Advertencia city_clients:', errCc.message);
              else console.log('- Sincronizados clientes por ciudad.');
            }
          }

          isDbUpload = true;

          // Persistir en localStorage con TODOS los datos procesados como caché inmediata
          try {
            const existingRaw = localStorage.getItem('zentra_alpina_dbData');
            const existing = existingRaw ? JSON.parse(existingRaw) : {};
            // Mezclar con datos existentes, priorizando los nuevos
            const merged = { ...existing, ...processedData };
            localStorage.setItem('zentra_alpina_dbData', JSON.stringify(merged));
            localStorage.setItem('zentra_alpina_period', latestPeriod);
          } catch (e) { console.warn('Error al persistir caché local:', e); }

          // Actualizar el store inmediatamente con los datos procesados
          // Esto garantiza que FocosNumerica y otras páginas vean los datos sin esperar a Supabase
          const { setDbData: setDbDataImmediate } = useStore.getState();
          setDbDataImmediate(processedData, latestPeriod);

          // Luego sincronizar desde Supabase en segundo plano para confirmar
          fetchDataFromSupabase().catch(e => console.warn('Background Supabase sync error:', e));
        } catch (dbErr) {
          console.error('Database Sync Error:', dbErr);
          throw new Error('Error al sincronizar con la base de datos: ' + dbErr.message);
        }
      } else {
        await new Promise(resolve => setTimeout(resolve, 800));
        // Fallback: persiste en localStorage usando setDbData para sobrevivir al refresh
        // Fallback: persiste en localStorage usando setDbData para sobrevivir al refresh
        const { setDbData } = useStore.getState();
        setDbData(processedData, latestPeriod);
        console.log('✅ Uploaded data stored via setDbData', { processedData, latestPeriod });

      }

      // Background ETL server ping (fails silently if offline)
      try {
        fetch('http://localhost:4000/run-etl').catch(() => {});
      } catch (e) {}

      setSuccess(true);
      setFiles([]);

      const store = useStore.getState();
      const newNotif = {
        id: Date.now(),
        type: 'success',
        title: isDbUpload ? 'Sincronización exitosa' : 'Actualización local exitosa',
        message: isDbUpload 
          ? 'Los datos comerciales se han cargado y sincronizado con éxito en Supabase PostgreSQL.'
          : 'Los datos del archivo comercial se han cargado localmente en los tableros.',
        time: 'Hace un momento',
        read: false,
      };
      useStore.setState({ notifications: [newNotif, ...store.notifications] });

    } catch (err) {
      console.error('Error procesando archivos:', err);
      setErrorMsg(err.message || 'Error al procesar el archivo Excel.');
    } finally {
      setUploading(false);
    }
  };

  const onDrop = (acceptedFiles) => {
    setErrorMsg('');
    setSuccess(false);
    
    // Check if files are excel or csv
    const validFiles = acceptedFiles.filter(f => 
      f.name.endsWith('.xlsx') || 
      f.name.endsWith('.xlsm') || 
      f.name.endsWith('.csv') || 
      f.name.endsWith('.xls')
    );

    if (validFiles.length === 0) {
      setErrorMsg('Por formato no admitido. Ingrese archivos .xlsx, .xlsm, .xls o .csv');
      return;
    }

    setFiles(validFiles);

    let filesLoaded = 0;
    const newParsedFiles = {};
    const newSelectedSheets = {};

    validFiles.forEach((file) => {
      const reader = new FileReader();
      reader.onload = async (e) => {
        try {
          const data = e.target.result; // ArrayBuffer

          let sheetNames = [];
          let sheetDataMap = {}; // { [sheetName]: rows[] }

          // --- Intento 1: Parser propio con JSZip (corrige bug de xlsx con rutas absolutas) ---
          try {
            const parsed = await parseXlsxWithJSZip(data);
            sheetNames = parsed.sheetNames;
            sheetDataMap = parsed.sheets;
            // Verificar que realmente se obtuvieron filas
            const totalRows = Object.values(sheetDataMap).reduce((s, r) => s + r.length, 0);
            if (totalRows === 0) throw new Error('JSZip parser devolvió 0 filas, intentando fallback');
          } catch (jsZipErr) {
            console.warn('JSZip parser falló, usando xlsx como fallback:', jsZipErr.message);
            // --- Fallback: xlsx con detección robusta de header ---
            const wb = XLSX.read(data, { type: 'array', raw: true, cellDates: false });
            sheetNames = wb.SheetNames;
            wb.SheetNames.forEach(name => {
              const ws = wb.Sheets[name];
              if (!ws) { sheetDataMap[name] = []; return; }
              const rawMatrix = XLSX.utils.sheet_to_json(ws, { header: 1, defval: null, raw: true });
              let headerRowIdx = 0;
              for (let i = 0; i < Math.min(20, rawMatrix.length); i++) {
                const nonEmpty = (rawMatrix[i] || []).filter(c => c !== null && c !== undefined && String(c).trim() !== '').length;
                if (nonEmpty >= 5) { headerRowIdx = i; break; }
              }
              const headers = (rawMatrix[headerRowIdx] || []).map(h => h !== null ? String(h).trim() : '');
              const rows = [];
              for (let i = headerRowIdx + 1; i < rawMatrix.length; i++) {
                const rawRow = rawMatrix[i];
                if (!rawRow) continue;
                if (!rawRow.some(c => c !== null && c !== undefined && String(c).trim() !== '')) continue;
                const obj = {};
                headers.forEach((h, idx) => { if (h) obj[h] = rawRow[idx] !== undefined ? rawRow[idx] : null; });
                rows.push(obj);
              }
              sheetDataMap[name] = rows;
            });
          }

          // Diagnóstico: nombres de hojas
          console.group('=== HOJAS DEL ARCHIVO ===');
          console.log('Hojas encontradas:', sheetNames);
          console.groupEnd();

          const sheets = sheetNames.map(name => {
            const rows = sheetDataMap[name] || [];

            if (rows.length > 0) {
              console.group(`Hoja: "${name}" → ${rows.length} filas`);
              console.log('Columnas:', Object.keys(rows[0]));
              const firstRow = rows[0];
              const valCols = ['vlrAntesIva','vlrAntesIVA','vlr_antes_iva'];
              const foundValCol = valCols.find(k => Object.keys(firstRow).some(rk => rk.toLowerCase().replace(/[^a-z0-9]/g,'') === k.toLowerCase().replace(/[^a-z0-9]/g,'')));
              console.log('Columna de valor (vlrAntesIva) detectada:', foundValCol || 'NINGUNA — revisar nombres de columnas');
              // Extra: verificar qué valor tiene la primera fila
              if (foundValCol) {
                const sampleKey = Object.keys(firstRow).find(rk => rk.toLowerCase().replace(/[^a-z0-9]/g,'') === foundValCol.toLowerCase().replace(/[^a-z0-9]/g,''));
                console.log('Valor muestra fila 1:', firstRow[sampleKey]);
              }
              console.groupEnd();
            } else {
              console.warn(`⚠️ Hoja "${name}" resultó en 0 filas.`);
            }

            return { name, rows };
          });
          
          newParsedFiles[file.name] = sheets;
          // DEBUG: log rows count per sheet
          sheets.forEach(sh => {
            console.log('🔎 Parsed sheet', sh.name, 'rows count:', (sh.rows || []).length);
          });
          newSelectedSheets[file.name] = sheets.map(sh => sh.name);
        } catch (err) {
          console.error('Error parsing file', file.name, err);
        } finally {
          filesLoaded++;
          if (filesLoaded === validFiles.length) {
            setParsedFiles(newParsedFiles);
            setSelectedSheets(newSelectedSheets);
            // AUTO-START processing immediately when cube is dragged & dropped!
            handleProcess(validFiles, newParsedFiles, newSelectedSheets);
          }
        }
      };
      reader.readAsArrayBuffer(file);
    });
  };

  const { getRootProps, getInputProps, isDragActive } = useDropzone({ 
    onDrop,
    multiple: true
  });

  const toggleSheet = (fileName, sheetName) => {
    setSelectedSheets((s) => {
      const list = new Set(s[fileName] || []);
      if (list.has(sheetName)) list.delete(sheetName);
      else list.add(sheetName);
      return { ...s, [fileName]: Array.from(list) };
    });
  };

  const uploadSelectedSheets = async () => {
    setUploadingSheets(true);
    const uploads = [];
    for (const fileName of Object.keys(parsedFiles)) {
      const sheets = parsedFiles[fileName];
      const want = new Set(selectedSheets[fileName] || []);
      for (const sh of sheets) {
        if (!want.has(sh.name)) continue;
        const json = JSON.stringify(sh.rows, null, 2);
        const blob = new Blob([json], { type: 'application/json' });
        const filename = `${fileName.replace(/\.[^.]+$/, '')}_${sh.name.replace(/[^a-z0-9]/gi,'_')}.json`;
        if (hasSupabase && supabase) {
          const path = `raw/${Date.now()}_${filename}`;
          uploads.push(
            supabase.storage.from('uploads').upload(path, blob).then(res => ({ file: filename, res }))
          );
        } else {
          const url = URL.createObjectURL(blob);
          const a = document.createElement('a');
          a.href = url;
          a.download = filename;
          document.body.appendChild(a);
          a.click();
          a.remove();
          URL.revokeObjectURL(url);
          uploads.push(Promise.resolve({ file: filename, res: null }));
        }
      }
    }
    const results = await Promise.all(uploads);
    
    // Safely check VITE_PROCESS_SERVER_URL via import.meta.env
    const processServerUrl = import.meta.env.VITE_PROCESS_SERVER_URL;
    if (processServerUrl) {
      for (const r of results) {
        try {
          const resObj = r.res;
          const path = resObj && resObj.data && resObj.data.path;
          if (path) {
            fetch(`${processServerUrl.replace(/\/$/, '')}/process`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ bucket: 'uploads', path })
            }).catch(err => console.error('Error calling process server', err));
          }
        } catch (e) {
          console.warn('No process call for result', e.message || e);
        }
      }
    }
    setUploadingSheets(false);
    
    const successCount = results.filter(r => !r.res || !r.res.error).length;
    setSuccess(true);
    setFiles([]);
    setParsedFiles({});
    setSelectedSheets({});
    const store = useStore.getState();
    const newNotif = {
      id: Date.now(),
      type: 'success',
      title: 'Hojas cargadas',
      message: `Se procesaron ${successCount} hojas seleccionadas.`,
      time: 'Hace un momento',
      read: false
    };
    useStore.setState({ notifications: [newNotif, ...store.notifications] });
  };

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl md:text-3xl font-bold tracking-tight text-slate-900">Cargar Archivos de Ventas</h1>
        <p className="text-slate-600 text-xs md:text-sm mt-1">
          Suba sus reportes Excel (Ventas, Devoluciones, Proveedores o Zonas). El pipeline ETL procesará, limpiará y normalizará los datos automáticamente en Supabase.
        </p>
        {/* Indicador del período activo */}
        {(() => {
          const parts = (selectedPeriod || '').match(/^(\d{4})-(\d{2})$/);
          const mNames = ['Enero','Febrero','Marzo','Abril','Mayo','Junio','Julio','Agosto','Septiembre','Octubre','Noviembre','Diciembre'];
          const label = parts ? `${mNames[parseInt(parts[2],10)-1]} ${parts[1]}` : selectedPeriod;
          return (
            <div className="mt-2 inline-flex items-center gap-2 px-3 py-1.5 rounded-lg bg-blue-500/10 border border-blue-500/20">
              <span className="text-[10px] text-blue-300 font-medium uppercase tracking-wider">Cargando en período:</span>
              <span className="text-xs font-bold text-blue-200">{label}</span>
              <span className="text-[10px] text-slate-600">· Cambiá el selector arriba para cargar otro mes</span>
            </div>
          );
        })()}
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-3 gap-4 md:gap-6">
        
        {/* Upload Panel */}
        <div className="lg:col-span-2 space-y-6">
          <GlassCard hoverable={false} className="p-6">

            {/* Selector de período destino */}
            <div className="mb-5 flex flex-wrap items-center gap-3 p-3 rounded-xl bg-amber-50 border border-amber-200">
              <div className="flex-1 min-w-0">
                <p className="text-xs font-bold text-amber-800 uppercase tracking-wider">Período de destino</p>
                <p className="text-[11px] text-amber-700 mt-0.5">
                  Los datos se guardarán en este período en Supabase. Cámbialo si necesitas completar días de un mes anterior.
                </p>
              </div>
              <select
                value={effectiveUploadPeriod}
                onChange={(e) => setUploadPeriodOverride(e.target.value === selectedPeriod ? '' : e.target.value)}
                className="bg-white text-slate-800 text-xs font-bold rounded-lg px-3 py-2 border border-amber-300 focus:outline-none focus:border-amber-500 shadow-sm"
              >
                {/* Generar los últimos 6 meses + el mes actual */}
                {Array.from({ length: 7 }, (_, i) => {
                  const d = new Date();
                  d.setDate(1);
                  d.setMonth(d.getMonth() - i);
                  const val = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
                  const meses = ['Enero','Febrero','Marzo','Abril','Mayo','Junio','Julio','Agosto','Septiembre','Octubre','Noviembre','Diciembre'];
                  const label = `${meses[d.getMonth()]} ${d.getFullYear()}${val === selectedPeriod ? ' (activo)' : ''}`;
                  return <option key={val} value={val}>{label}</option>;
                })}
              </select>
            </div>

            {!uploading && !success && (
              <div 
                {...getRootProps()} 
                className={`border-2 border-dashed rounded-2xl p-10 text-center cursor-pointer transition-all duration-300 ${
                  isDragActive 
                    ? 'border-blue-500 bg-blue-500/5' 
                    : 'border-slate-200 hover:border-slate-300 bg-slate-50'
                }`}
              >
                <input {...getInputProps()} />
                <div className="flex flex-col items-center gap-4">
                  <div className="p-4 rounded-full bg-slate-100 border border-slate-200 text-slate-600">
                    <UploadCloud className="h-10 w-10 text-blue-500" />
                  </div>
                  <div className="space-y-1">
                    <h3 className="text-sm font-bold text-slate-200">
                      {isDragActive ? 'Suelte los archivos aquí' : 'Arrastre y suelte sus archivos Excel o CSV'}
                    </h3>
                    <p className="text-xs text-slate-600">
                      Formatos compatibles: .xlsx, .xlsm, .xls, .csv
                    </p>
                  </div>
                  <button className="px-4 py-2 bg-blue-600 hover:bg-blue-500 text-xs font-semibold text-slate-900 rounded-xl shadow-lg shadow-blue-500/25 transition-all mt-2">
                    Seleccionar Archivos
                  </button>
                </div>
              </div>
            )}

            {/* Pipeline progress steps */}
            {uploading && (
              <div className="py-8 px-4 space-y-6">
                <div className="flex flex-col items-center justify-center gap-4 text-center">
                  <Loader2 className="h-10 w-10 text-blue-500 animate-spin" />
                  <div>
                    <h3 className="text-sm font-bold text-slate-200">Procesando Pipeline ETL</h3>
                    <p className="text-xs text-slate-600 mt-1">Limpiando e inyectando datos comerciales en tiempo real</p>
                  </div>
                </div>

                <div className="space-y-3 max-w-md mx-auto pt-4">
                  {steps.map((step, idx) => {
                    const StepIcon = step.icon;
                    const isCompleted = idx < uploadStep;
                    const isActive = idx === uploadStep;

                    return (
                      <div 
                        key={idx} 
                        className={`flex items-center gap-3 p-2.5 rounded-xl border transition-all duration-300 ${
                          isCompleted 
                            ? 'bg-emerald-500/5 border-emerald-500/10 text-emerald-400' 
                            : isActive 
                              ? 'bg-blue-500/5 border-blue-500/25 text-blue-400 scale-[1.02]' 
                              : 'bg-slate-50 border-transparent text-slate-600'
                        }`}
                      >
                        {isCompleted ? (
                          <CheckCircle className="h-4.5 w-4.5 text-emerald-500 shrink-0" />
                        ) : isActive ? (
                          <Loader2 className="h-4.5 w-4.5 text-blue-500 animate-spin shrink-0" />
                        ) : (
                          <StepIcon className="h-4.5 w-4.5 shrink-0" />
                        )}
                        <span className="text-xs font-medium">{step.label}</span>
                      </div>
                    );
                  })}
                </div>
              </div>
            )}

            {/* Success Banner */}
            {success && (
              <div className="py-8 text-center space-y-6 animate-in fade-in zoom-in-95 duration-300">
                <div className="flex flex-col items-center justify-center gap-4">
                  <div className="p-4 rounded-full bg-emerald-500/10 text-emerald-400 border border-emerald-500/20">
                    <CheckCircle className="h-10 w-10" />
                  </div>
                  <div>
                    <h3 className="text-base font-bold text-slate-900">¡Sincronización Completada!</h3>
                    <p className="text-xs text-slate-600 mt-1">
                      El pipeline ETL ha limpiado y cargado sus archivos con éxito. Los dashboards ya están actualizados.
                    </p>
                  </div>
                </div>
                
                <div className="flex justify-center gap-4">
                  <button 
                    onClick={() => setSuccess(false)}
                    className="px-4 py-2 bg-slate-200 hover:bg-slate-700 text-xs font-semibold text-slate-200 rounded-xl transition-all"
                  >
                    Cargar más archivos
                  </button>
                </div>
              </div>
            )}

            {errorMsg && (
              <div className="mt-4 p-3 rounded-xl bg-rose-500/10 border border-rose-500/20 text-rose-400 text-xs flex items-center gap-2">
                <AlertCircle className="h-4 w-4 shrink-0" />
                <span>{errorMsg}</span>
              </div>
            )}

            {/* Files selection queue */}
            {files.length > 0 && !uploading && (
              <div className="mt-6 border-t border-slate-200 pt-5 space-y-4">
                <h4 className="text-xs font-bold text-slate-600 uppercase tracking-wider">Archivos seleccionados ({files.length})</h4>
                <div className="space-y-2">
                  {files.map((file, idx) => (
                    <div key={idx} className="p-3 rounded-xl bg-slate-50 border border-slate-200 flex justify-between items-center text-xs">
                      <div className="flex items-center gap-2 min-w-0">
                        <FileText className="h-4 w-4 text-blue-500 shrink-0" />
                        <span className="text-slate-200 font-bold truncate">{file.name}</span>
                      </div>
                      <span className="text-slate-600 shrink-0">{(file.size / 1024).toFixed(1)} KB</span>
                    </div>
                  ))}
                </div>

                {/* Parsed sheets preview + selection */}
                {Object.keys(parsedFiles).length > 0 && (
                  <div className="mt-4 border-t border-slate-200 pt-4 space-y-3">
                    <h4 className="text-xs font-bold text-slate-600 uppercase tracking-wider">Hojas detectadas</h4>
                    <div className="space-y-2">
                      {Object.entries(parsedFiles).map(([fName, sheets]) => (
                        <div key={fName} className="p-3 rounded-lg bg-slate-50 border border-slate-200 text-xs">
                          <div className="font-semibold text-slate-200 truncate">{fName}</div>
                          <div className="mt-2 grid grid-cols-1 gap-2">
                            {sheets.map((sh) => (
                              <label key={sh.name} className="flex items-center gap-2 text-slate-700">
                                <input
                                  type="checkbox"
                                  checked={(selectedSheets[fName] || []).includes(sh.name)}
                                  onChange={() => toggleSheet(fName, sh.name)}
                                  className="accent-blue-500"
                                />
                                <span className="text-sm font-medium">{sh.name}</span>
                                <span className="ml-2 text-xs text-slate-600">{sh.rows.length} filas</span>
                              </label>
                            ))}
                          </div>
                        </div>
                      ))}
                    </div>

                    <div className="flex gap-2">
                      <button
                        onClick={uploadSelectedSheets}
                        disabled={uploadingSheets}
                        className="py-2 px-3 bg-emerald-600 hover:bg-emerald-500 rounded text-xs font-semibold"
                      >
                        {hasSupabase ? 'Subir hojas seleccionadas a Storage' : 'Descargar hojas seleccionadas'}
                      </button>
                      <button onClick={handleProcess} className="py-2 px-3 bg-blue-600 hover:bg-blue-500 rounded text-xs font-semibold">Procesar en Pipeline ETL</button>
                    </div>
                    {uploadingSheets && <div className="text-xs text-slate-600">Subiendo hojas...</div>}
                    {!hasSupabase && (
                      <div className="text-xs text-slate-600 mt-2">No configurado Supabase en entorno. Las hojas se descargarán localmente como JSON.</div>
                    )}
                  </div>
                )}
              </div>
            )}
          </GlassCard>
        </div>

        {/* Informative Side Panel */}
        <div className="space-y-6">
          <GlassCard hoverable={false} className="border-emerald-500/20 bg-emerald-500/[0.01] p-5 space-y-4">
            <div className="flex items-center gap-2">
              <div className="p-1.5 rounded-lg bg-emerald-500/10 text-emerald-400">
                <RefreshCw className="h-4 w-4" />
              </div>
              <div>
                <h3 className="text-sm font-bold text-slate-900">Día Hábil del Periodo</h3>
                <p className="text-[10px] text-slate-600">Indica en qué día hábil del mes están los datos cargados</p>
              </div>
            </div>
            <p className="text-[10px] text-slate-600 leading-relaxed">
              La proyección de cierre de mes en la IA se basa en este número. Si el cubo tiene datos hasta el día 13, ingresa <strong className="text-slate-900">13</strong>. Si pon <strong className="text-slate-900">0</strong> para que se auto-detecte desde las fechas del cubo.
            </p>
            <div className="flex items-center gap-3">
              <input
                type="number"
                min="0"
                max="31"
                value={currentWorkDay}
                onChange={e => setCurrentWorkDay(e.target.value)}
                className="w-20 bg-slate-100 border border-slate-300 focus:border-emerald-500/60 rounded-xl px-3 py-2 text-sm font-bold text-slate-900 text-center focus:outline-none transition-colors"
                placeholder="0"
              />
              <div className="flex-1">
                <p className="text-xs text-slate-700 font-semibold">
                  {(() => {
                    const _totalDias = getDiasHabiles(effectiveUploadPeriod);
                    return currentWorkDay === 0
                      ? 'Auto-detectando desde fechas del cubo'
                      : `Día hábil ${currentWorkDay} de ${_totalDias} del mes`;
                  })()}
                </p>
                {currentWorkDay > 0 && (
                  <div className="mt-1.5 w-full bg-slate-200 h-1.5 rounded-full overflow-hidden">
                    <div
                      className="bg-gradient-to-r from-emerald-500 to-teal-400 h-full rounded-full transition-all duration-500"
                      style={{ width: `${Math.min((currentWorkDay / getDiasHabiles(effectiveUploadPeriod)) * 100, 100)}%` }}
                    />
                  </div>
                )}
              </div>
            </div>
          </GlassCard>

          <GlassCard hoverable={false} className="border-blue-950/40 bg-blue-950/[0.01]">
            <h3 className="text-sm font-bold text-slate-900 mb-3">Integración de Archivos</h3>
            <p className="text-xs text-slate-600 leading-relaxed mb-4">
              La plataforma consolida información de cuatro fuentes principales del ecosistema comercial de Alpina:
            </p>
            <div className="space-y-3.5 text-xs">
              <div className="flex items-start gap-2.5">
                <div className="p-1 rounded bg-blue-500/10 text-blue-400 mt-0.5 font-bold font-mono text-[9px]">1</div>
                <div>
                  <h4 className="font-semibold text-slate-200">Informe Ventas Crédito/Contado</h4>
                  <p className="text-[10px] text-slate-600 mt-0.5">Analiza composición de cartera comercial.</p>
                </div>
              </div>
              <div className="flex items-start gap-2.5">
                <div className="p-1 rounded bg-blue-500/10 text-blue-400 mt-0.5 font-bold font-mono text-[9px]">2</div>
                <div>
                  <h4 className="font-semibold text-slate-200">Resumen de Control Zonal</h4>
                  <p className="text-[10px] text-slate-600 mt-0.5">Mide metas de cumplimiento y facturación.</p>
                </div>
              </div>
              <div className="flex items-start gap-2.5">
                <div className="p-1 rounded bg-blue-500/10 text-blue-400 mt-0.5 font-bold font-mono text-[9px]">3</div>
                <div>
                  <h4 className="font-semibold text-slate-200">Informe Devoluciones</h4>
                  <p className="text-[10px] text-slate-600 mt-0.5">Mapea causas y tasa de devoluciones.</p>
                </div>
              </div>
              <div className="flex items-start gap-2.5">
                <div className="p-1 rounded bg-blue-500/10 text-blue-400 mt-0.5 font-bold font-mono text-[9px]">4</div>
                <div>
                  <h4 className="font-semibold text-slate-200">Seguimiento por Proveedor</h4>
                  <p className="text-[10px] text-slate-600 mt-0.5">Mide participación YoY de marcas.</p>
                </div>
              </div>
            </div>
          </GlassCard>

          <GlassCard hoverable={false} className="border-amber-500/20 bg-amber-500/[0.01]">
            <h3 className="text-sm font-bold text-amber-400 mb-2 flex items-center gap-1.5">
              <Sparkles className="h-4 w-4" />
              Importador del Cubo de Ventas (CLI)
            </h3>
            <p className="text-xs text-slate-600 leading-relaxed mb-3">
              Para procesar el archivo completo del <strong>Cubo de Ventas</strong> (archivos de más de 20MB o 300,000 registros), se recomienda utilizar el importador de consola optimizado por streaming:
            </p>
            <div className="bg-white rounded-lg p-2.5 font-mono text-[10px] text-slate-700 border border-slate-200 select-all overflow-x-auto">
              node scripts/import_cubo.cjs C:\Ruta\Al\Cubo.csv
            </div>
            <p className="text-[10px] text-slate-600 mt-2 leading-relaxed">
              Esto procesará, agrupará la información y la sincronizará directamente en Supabase y el archivo local de la plataforma.
            </p>
          </GlassCard>
        </div>
      </div>
    </div>
  );
};

export default UploadExcel;
