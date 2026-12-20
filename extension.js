/* Port de background.js (extensión v4.73) al programa de escritorio.
   Dashboard -> preload-dash -> ESTE módulo -> ventana del portal (preload-portal + content.js) y de vuelta. */
const { BrowserWindow, session, ipcMain, app } = require('electron');
const fs = require('fs'), path = require('path');
const vault = require('./vault');

const PART = 'persist:portales';
const URLS = { exactian: 'https://contratista.exactian.solutions/', geovictoria: 'https://www.geovictoria.com/es-ar/', ema: 'https://ema.calipso365.com/appserver/explorar', eorder: 'https://eorderargentina.enel.com/geocallesu/w/index.htm' };
const NOMBRES = { geovictoria: 'GeoVictoria', eorder: 'eOrder', ema: 'Calipso', exactian: 'Exactian' };
const SITIO = { geovictoria: 'geovictoria', eorder: 'eorder', ema: 'calipso', exactian: 'exactian' };   /* sitio al que está asociada la cuenta en la bóveda (no importa cómo se llame) */
if (process.env.DF_TEST_URL) { Object.keys(URLS).forEach(k => { URLS[k] = process.env.DF_TEST_URL; }); }   /* solo para pruebas automáticas */
const ECAS_EMA = { eca200: 1, eca300: 1, mata: 1, boti: 1, aud_nuevos: 1, aud_usados: 1, ped_pend: 1 };
const CO_OK = ['GP - EMA T2T3', 'GP - EMA_AQ', 'GP - EMA_GP', 'GP - EMA_RP'];
const esperar = ms => new Promise(r => setTimeout(r, ms));

let tareaAuto = 0, getDash = () => null, dirDatos, dirDesc, job = null, keep = null, emaCap = null, oculto = false;
const log = t => console.log('[ext]', t);
let notificarLog = () => {};

const avisarDash = (msg) => { try { const d = getDash(); if (d && !d.isDestroyed()) d.webContents.send('ext:r', Object.assign({}, msg, { __dfExtR: msg.type })); } catch (e) {} };
const aPortal = (j, msg) => { try { if (j && j.win && !j.win.isDestroyed()) j.win.webContents.send('ext:in', msg); } catch (e) {} };

/* ---- almacenamiento simple (reemplaza chrome.storage.sync / local) ---- */
const jf = n => path.join(dirDatos, n);
const leerJ = n => { try { return JSON.parse(fs.readFileSync(jf(n), 'utf8')); } catch (e) { return {}; } };
const escribirJ = (n, o) => { try { fs.writeFileSync(jf(n), JSON.stringify(o)); } catch (e) {} };

/* ---- depurador (clics y teclas reales, foco emulado) ---- */
async function dbg(wc, met, par) { try { return await wc.debugger.sendCommand(met, par || {}); } catch (e) { return null; } }
async function dbgAdjuntar(wc) {
    try { if (!wc.debugger.isAttached()) wc.debugger.attach('1.3'); } catch (e) { return false; }
    await dbg(wc, 'Emulation.setFocusEmulationEnabled', { enabled: true }); return true;
}
function dbgSoltar(wc) { try { if (wc && !wc.isDestroyed() && wc.debugger.isAttached()) wc.debugger.detach(); } catch (e) {} }

/* ---- cierre y "keep" (la ventana del reporte de eOrder queda un momento por si sigue el paso 2) ---- */
function cerrarVentana(j) { try { if (j && j.win && !j.win.isDestroyed()) { dbgSoltar(j.win.webContents); j.win.destroy(); } } catch (e) {} }
function cerrarKeep() { if (keep) { cerrarVentana(keep); keep = null; } }
function terminarJob(j) {
    if (j && j.tipo === 'eorder' && !j.ubic) { keep = { win: j.win, tipo: 'eorder', t: Date.now(), fecha: j.fecha || '', co: j.co || '', prov: true }; if (job === j) job = null; aPortal(j, { type: 'keep', seg: 20 }); return; }
    if (job === j) job = null; dbgSoltar(j.win && j.win.webContents); setTimeout(() => cerrarVentana(j), 1500);
}

/* ---- ingreso con la cuenta guardada (reemplaza el autocompletado de Chrome) ---- */
async function autoingreso(j) {
    const cta = vault.deSitio(SITIO[j.tipo]); if (!cta || !j.win || j.win.isDestroyed()) return 0;
    if (j.ingresando) return 0; j.ingresando = true;
    try { return await autoingresoUno(j, cta); } finally { j.ingresando = false; }
}
async function autoingresoUno(j, cta) {
    const wc = j.win.webContents;
    /* Escribe como una persona (foco + texto real), así Calipso lo registra y no usa el "@" que trae de fábrica */
    const js = '(function(){function vis(e){return e&&e.offsetParent!==null}var p=[].slice.call(document.querySelectorAll("input[type=password]")).filter(vis)[0];if(!p)return "no";' +
        'var f=p.form||document,us=[].slice.call(f.querySelectorAll("input")).filter(function(i){return vis(i)&&/^(text|email|tel|)$/i.test(i.type||"")});var u=us[us.length-1]||us[0];' +
        'if(u&&!/[A-Za-z0-9]/.test(u.value||"")){u.focus();u.select();return "u"}if(!p.value){p.focus();p.select();return "p"}return "ok"})()';
    let hizo = 0;
    for (let i = 0; i < 3; i++) {
        let r = 'no'; try { r = await wc.executeJavaScript(js, true); } catch (e) { return hizo; }
        if (r === 'u') { await wc.insertText(cta.usuario); hizo = 2; await new Promise(x => setTimeout(x, 250)); }
        else if (r === 'p') { await wc.insertText(cta.clave); hizo = 2; await new Promise(x => setTimeout(x, 250)); }
        else break;
    }
    if (hizo === 2) { log('Ingreso con la cuenta guardada de ' + NOMBRES[j.tipo]); avisarDash({ type: 'status', level: 'info', text: 'Ingresando a ' + NOMBRES[j.tipo] + ' con la cuenta guardada…' }); }
    return hizo;
}

/* ---- inyección de content.js (como la extensión: mundo de la página, al terminar de cargar) ---- */
let codigoContent = null, codigoXlsx = null;
async function inyectar(wc) {
    if (!codigoContent) { codigoContent = fs.readFileSync(process.env.DF_TEST_CONTENT || path.join(__dirname, 'ext', 'content.js'), 'utf8'); codigoXlsx = fs.readFileSync(path.join(__dirname, 'ext', 'xlsx_style.js'), 'utf8'); }
    const host = wc.getURL().replace(/^https?:\/\/([^\/]+).*$/, '$1');
    try { if (/eorderargentina\.enel\.com/.test(host)) await wc.executeJavaScript(codigoXlsx, true); await wc.executeJavaScript(codigoContent, true); } catch (e) { log('No se pudo inyectar content.js: ' + e.message); }
}

function ordenarEjecucion(j) {
    if (!j.win || j.win.isDestroyed()) return;
    const mandar = () => aPortal(j, { type: 'exec', job: j.tipo || 'exactian', eca: j.eca || '', jobId: j.jobId, fecha: j.fecha || '', co: j.co || '', ubic: !!j.ubic, cuad: j.cuad || [], continuar: !!j.continuar, lote: j.lote || null });
    if (j.lote && !j.avLeido) {
        const kav = 'dfAv:' + String(j.lote.nombre || '') + ':' + String((j.lote.b64 || '').length), av = leerJ('ext-avance.json');
        if (j.lote.rehacer) { j.lote.rehacer = false; j.lote.previo = {}; delete av[kav]; escribirJ('ext-avance.json', av); j.lote.avance = null; } else j.lote.avance = av[kav] || null;
        j.avLeido = true;
    }
    mandar();
}

function crearVentana(url, ocultar) {
    const w = new BrowserWindow({ show: false, width: 1280, height: 860, title: 'DataFlow · portal auxiliar', webPreferences: { partition: PART, preload: path.join(__dirname, 'preload-portal.js'), contextIsolation: false, sandbox: false, nodeIntegration: false, backgroundThrottling: false } });
    w.setMenuBarVisibility(false);
    w.webContents.setWindowOpenHandler(({ url: u }) => { w.loadURL(u); return { action: 'deny' }; });
    if (!ocultar) w.showInactive();
    return w;
}

function onRun(msg) {
    const tipo = ['geovictoria', 'eorder', 'ema', 'exactian'].includes(msg.job) ? msg.job : 'exactian';
    const eca = tipo === 'ema' ? (ECAS_EMA[String(msg.eca || '')] ? String(msg.eca) : 'eca200') : '';
    const fecha = /^\d{2}\/\d{2}\/\d{4}$/.test(String(msg.fecha || '')) ? String(msg.fecha) : '', co = CO_OK.includes(String(msg.co || '')) ? String(msg.co) : '';
    const lote = (tipo === 'eorder' && msg.lote && msg.lote.b64) ? msg.lote : null, jobId = String(Date.now());
    const nuevo = (jobPrevio) => {
        const cta = vault.deSitio(SITIO[tipo]); const ocultar = oculto && !!cta && (Date.now() - tareaAuto) < 30000;   /* solo las tareas programadas van en segundo plano; lo que tocás vos se ve */
        avisarDash({ type: 'status', level: 'info', text: 'Abriendo ' + NOMBRES[tipo] + ' en una ventana auxiliar…' });
        const win = crearVentana(URLS[tipo], ocultar), wc = win.webContents;
        const j = { tipo, eca, jobId, win, t: Date.now(), fecha, co, ubic: !!msg.ubic || !!lote, cuad: Array.isArray(msg.cuad) ? msg.cuad.slice(0, 80).map(String) : [], lote, paginas: 0 };
        job = j;
        if (eca === 'ped_pend') vigilarDescargas(j);
        wc.on('did-finish-load', async () => {
            if (job !== j || win.isDestroyed()) return;
            if (j.paginas === 0) { avisarDash({ type: 'status', level: 'info', text: NOMBRES[tipo] + ' cargó. Esperando que termine de iniciar…' }); await dbgAdjuntar(wc); }
            await inyectar(wc); autoingreso(j); if (!j.vigilaLogin) { j.vigilaLogin = setInterval(() => { if (job !== j || !j.win || j.win.isDestroyed() || Date.now() - j.t > 240000) { clearInterval(j.vigilaLogin); return; } autoingreso(j); }, 1500); }   /* el login de Calipso se arma unos segundos después de cargar */
            if (j.paginas >= (j.lote ? 2000 : 14)) return; j.paginas++;
            setTimeout(() => { if (job === j) ordenarEjecucion(j); }, j.paginas === 1 ? 1500 : 2500);
        });
        wc.on('did-fail-load', (_e, code, desc, u, principal) => { if (principal && job === j && code !== -3) avisarDash({ type: 'status', level: 'error', final: true, text: NOMBRES[tipo] + ' no cargó (' + desc + '). Revisá tu conexión y probá de nuevo.' }); });
        win.on('closed', () => { if (job === j) { avisarDash({ type: 'status', level: 'warn', final: true, text: 'Se cerró la ventana de ' + NOMBRES[tipo] + ' antes de terminar.' }); job = null; } if (keep && keep.win === win) keep = null; });
        win.loadURL(URLS[tipo]).catch(() => {});
        setTimeout(() => { if (job === j && j.paginas === 0) avisarDash({ type: 'status', level: 'error', final: true, text: NOMBRES[tipo] + ' tardó demasiado en cargar. Revisá tu conexión y probá de nuevo.' }); }, 45000);
    };
    /* paso 2 de «Reporte + Ubicaciones»: se sigue en la misma ventana si el reporte acaba de bajarse */
    if (!keep) return nuevo();
    if (lote) { cerrarKeep(); return nuevo(); }
    const mismo = tipo === 'eorder' && !!msg.ubic && keep.fecha === fecha && keep.co === co && (Date.now() - (keep.t || 0)) < 45 * 60 * 1000 && keep.win && !keep.win.isDestroyed();
    if (!mismo) { cerrarKeep(); return nuevo(); }
    const j = { tipo: 'eorder', jobId, win: keep.win, t: Date.now(), fecha, co, ubic: true, cuad: Array.isArray(msg.cuad) ? msg.cuad.slice(0, 80).map(String) : [], continuar: true, paginas: 0 };
    keep = null; job = j; avisarDash({ type: 'status', level: 'info', text: 'Sigo en la misma ventana de eOrder (sin repetir el reporte)…' });
    dbgAdjuntar(j.win.webContents).then(() => setTimeout(() => ordenarEjecucion(j), 500));
    j.win.webContents.on('did-finish-load', () => { if (job === j) setTimeout(() => ordenarEjecucion(j), 2500); });
}

/* ---- mensajes que llegan desde la ventana del portal ---- */
async function teclas(j, txt) {
    const wc = j.win.webContents; if (!(await dbgAdjuntar(wc))) return;
    const ESP = { '{down}': { key: 'ArrowDown', code: 'ArrowDown', vk: 40 }, '{enter}': { key: 'Enter', code: 'Enter', vk: 13 }, '{tab}': { key: 'Tab', code: 'Tab', vk: 9 } };
    for (const c of (txt.match(/\{(down|enter|tab)\}|[\s\S]/g) || [])) {
        if (ESP[c]) { const e = ESP[c]; await dbg(wc, 'Input.dispatchKeyEvent', { type: 'rawKeyDown', key: e.key, code: e.code, windowsVirtualKeyCode: e.vk, nativeVirtualKeyCode: e.vk }); await dbg(wc, 'Input.dispatchKeyEvent', { type: 'keyUp', key: e.key, code: e.code, windowsVirtualKeyCode: e.vk, nativeVirtualKeyCode: e.vk }); }
        else { await dbg(wc, 'Input.dispatchKeyEvent', { type: 'keyDown', key: c, text: c, unmodifiedText: c }); await dbg(wc, 'Input.dispatchKeyEvent', { type: 'keyUp', key: c }); }
        await esperar(120);
    }
}
function desdePortal(ev, msg) {
    const j = job; if (msg.type === 'cerrarme') { if (keep && ev.sender === keep.win.webContents) cerrarKeep(); return; }
    if (!j || !j.win || j.win.isDestroyed() || ev.sender !== j.win.webContents) return;
    if (msg.type === 'fase') { j.fase = msg.fase; if (j.tipo === 'ema' && msg.fase === 'ema_export') emaCapturaIniciar(j); }
    else if (msg.type === 'teclas') teclas(j, String(msg.text || ''));
    else if (msg.type === 'click') { j.fase = 'ingresando'; dbgAdjuntar(j.win.webContents).then(async ok => { if (!ok) return; const wc = j.win.webContents, x = msg.x, y = msg.y;
        await dbg(wc, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x, y }); await dbg(wc, 'Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 }); await dbg(wc, 'Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 }); }); }
    else if (msg.type === 'avance') { if (!j.lote) return; const kav = 'dfAv:' + String(j.lote.nombre || '') + ':' + String((j.lote.b64 || '').length), av = leerJ('ext-avance.json');
        if (msg.borrar) { delete av[kav]; escribirJ('ext-avance.json', av); return; } av[kav] = msg.mapa || {}; escribirJ('ext-avance.json', av); avisarDash({ type: 'avance', mapa: msg.mapa || {} }); }
    else if (msg.type === 'file') { avisarDash({ type: 'file', name: msg.name, b64: msg.b64 }); guardarCopia(msg.name, Buffer.from(msg.b64 || '', 'base64')); terminarJob(j); }
    else if (msg.type === 'status') { avisarDash({ type: 'status', text: msg.text, level: msg.level, final: !!msg.final }); notificarLog(NOMBRES[j.tipo] + ': ' + msg.text); if (msg.final) dbgSoltar(j.win.webContents); }
}
function guardarCopia(nombre, buf) {
    try { const h = new Date(), dia = path.join(dirDesc, h.getFullYear() + '-' + ('0' + (h.getMonth() + 1)).slice(-2) + '-' + ('0' + h.getDate()).slice(-2)); fs.mkdirSync(dia, { recursive: true });
        fs.writeFileSync(path.join(dia, String(nombre).replace(/[\/\\:*?"<>|]/g, '_')), buf); } catch (e) {}
}

/* ---- Calipso: captura del Excel con el depurador (Fetch en la respuesta) ---- */
function emaEsAdjunto(headers) {
    let cd = '', ct = ''; (headers || []).forEach(h => { const n = String(h.name || '').toLowerCase(); if (n === 'content-disposition') cd = String(h.value || ''); if (n === 'content-type') ct = String(h.value || '').toLowerCase(); });
    return /attachment/i.test(cd) || /\.xlsx?\b/i.test(cd) || /spreadsheet|ms-excel|excel|octet-stream/.test(ct);
}
async function emaCapturaIniciar(j) {
    const wc = j.win.webContents; emaCap = { wc, hasta: Date.now() + 150000, listo: false, j };
    await dbgAdjuntar(wc); await dbg(wc, 'Fetch.enable', { patterns: [{ urlPattern: '*', requestStage: 'Response' }] });
    setTimeout(() => { if (emaCap && emaCap.wc === wc) { dbg(wc, 'Fetch.disable', {}); emaCap = null; } }, 152000);
    if (!wc.__dfFetchOn) { wc.__dfFetchOn = true;
        wc.debugger.on('message', async (_e, metodo, p) => {
            if (metodo !== 'Fetch.requestPaused' || !emaCap || emaCap.wc !== wc) return; const rid = p.requestId;
            const seguir = async () => { const r = await dbg(wc, 'Fetch.continueResponse', { requestId: rid }); if (r === null) await dbg(wc, 'Fetch.continueRequest', { requestId: rid }); };
            if (p.responseStatusCode === undefined || emaCap.listo || !emaEsAdjunto(p.responseHeaders) || p.responseStatusCode >= 300) return seguir();
            const r = await dbg(wc, 'Fetch.getResponseBody', { requestId: rid }); await seguir(); if (!r || !r.body || !emaCap || emaCap.listo) return;
            const u8 = r.base64Encoded ? Buffer.from(r.body, 'base64') : Buffer.from(r.body, 'utf8'); if (u8.length < 200) return;
            const xlsx = u8[0] === 0x50 && u8[1] === 0x4B, xls = u8[0] === 0xD0 && u8[1] === 0xCF, html = u8[0] === 0x3C, ped = emaCap.j && emaCap.j.eca === 'ped_pend'; if (!xlsx && !xls && !html && !ped) return;
            emaCap.listo = true; const j2 = emaCap.j; if (job !== j2 || j2.enviado) return; j2.enviado = true;
            const nombre = 'Calipso_' + (j2.eca || 'eca200') + (xlsx ? '.xlsx' : (xls || html) ? '.xls' : '.csv'); log('Calipso: llegó el archivo ' + nombre + ' (' + u8.length + ' bytes)'); avisarDash({ type: 'file', name: nombre, b64: u8.toString('base64') }); guardarCopia(nombre, u8);
            dbg(wc, 'Fetch.disable', {}); terminarJob(j2);
        }); }
}

/* ---- descargas normales del portal (GeoVictoria / eOrder / Calipso) ---- */
function engancharDescargas() {
    session.fromPartition(PART).on('will-download', (_e, item) => {
        const tmp = path.join(app.getPath('temp'), 'dfdl-' + Date.now() + '-' + item.getFilename()); item.setSavePath(tmp);
        item.once('done', (_ev, st) => {
            if (st !== 'completed') return; let u; try { u = fs.readFileSync(tmp); fs.unlinkSync(tmp); } catch (e) { return; }
            const j = job; const ped = !!j && j.tipo === 'ema' && j.eca === 'ped_pend'; if (!j || !['geovictoria', 'eorder', 'ema'].includes(j.tipo) || j.enviado || u.length < (ped ? 40 : 200)) return;
            const xlsx = u[0] === 0x50 && u[1] === 0x4B, xls = u[0] === 0xD0 && u[1] === 0xCF; if (ped) log('Calipso: se bajó «' + item.getFilename() + '» (' + u.length + ' bytes)'); if (!xlsx && !(xls && (j.tipo === 'eorder' || j.tipo === 'ema')) && !ped) return;
            const nom = j.tipo === 'ema' ? ('Calipso_' + (j.eca || 'eca200') + ((xlsx || !ped) ? '.xlsx' : '.xls')) : j.tipo === 'eorder' ? (xls ? 'ReporteActividad.xls' : 'ReporteActividad.xlsx') : 'geovictoria_asistencia.xlsx', b64 = u.toString('base64');
            if (j.ubic) { if (j.bufEnviado) return; j.bufEnviado = true; aPortal(j, { type: 'xlsbuf', b64, name: xls ? 'ReporteActividad.xls' : 'ReporteActividad.xlsx' }); return; }
            j.enviado = true; avisarDash({ type: 'file', name: nom, b64 }); guardarCopia(nom, u);
            if (j.tipo === 'eorder') aPortal(j, { type: 'repcopy', b64, name: xls ? 'ReporteActividad.xls' : 'ReporteActividad.xlsx' });
            terminarJob(j);
        });
    });
}

/* Respaldo para «Pedidos pendientes»: si Calipso deja el Excel en la carpeta Descargas sin pasar por la captura, lo toma de ahí (archivo nuevo, xls/xlsx/csv, ya terminado de escribir) */
function vigilarDescargas(j) {
    const dir = app.getPath('downloads'), t0 = j.t - 3000, vistos = {}; let n = 0;
    log('Pedidos pendientes: vigilo la carpeta de Descargas por si el Excel no llega por la captura.');
    const iv = setInterval(() => {
        if (job !== j || j.enviado || ++n > 150) { clearInterval(iv); return; }
        let nombres = []; try { nombres = fs.readdirSync(dir); } catch (e) { return; }
        for (const f of nombres) {
            if (!/\.(xlsx?|csv)$/i.test(f)) continue;
            const fp = path.join(dir, f); let st; try { st = fs.statSync(fp); } catch (e) { continue; }
            if (!st.isFile() || st.mtimeMs < t0 || st.size < 40) continue;
            if (vistos[fp] !== st.size) { vistos[fp] = st.size; continue; }   /* esperar a que el tamaño deje de cambiar */
            let u; try { u = fs.readFileSync(fp); } catch (e) { continue; }
            if (j.enviado) return; j.enviado = true; clearInterval(iv);
            const nom = 'Calipso_ped_pend' + (u[0] === 0x50 && u[1] === 0x4B ? '.xlsx' : /\.csv$/i.test(f) ? '.csv' : '.xls');
            log('Pedidos pendientes: tomé «' + f + '» de Descargas (' + u.length + ' bytes).');
            avisarDash({ type: 'file', name: nom, b64: u.toString('base64') }); guardarCopia(nom, u); terminarJob(j); return;
        }
    }, 3000);
}

function iniciar(opc) {
    getDash = opc.getDash; dirDatos = opc.dirDatos; dirDesc = opc.dirDesc; oculto = !!opc.oculto; if (opc.log) notificarLog = opc.log; fs.mkdirSync(dirDatos, { recursive: true });
    engancharDescargas();
    ipcMain.on('ext:run', (_e, msg) => { try { onRun(msg || {}); } catch (e) { avisarDash({ type: 'status', level: 'error', final: true, text: 'No se pudo iniciar: ' + e.message }); } });
    ipcMain.on('ext:out', desdePortal);
    ipcMain.on('ext:dashPing', () => { if (keep && keep.prov && keep.win && !keep.win.isDestroyed()) { keep.prov = false; keep.t = Date.now(); try { keep.win.webContents.send('ext:in', { type: 'keepOk', seg: 1800 }); } catch (e) {} } });
    ipcMain.handle('ext:syncGet', (_e, keys) => { const s = leerJ('ext-sync.json'), o = {}; (keys || []).forEach(k => { if (k in s) o[k] = s[k]; }); return o; });
    ipcMain.on('ext:syncSet', (_e, k, v) => { const s = leerJ('ext-sync.json'); s[k] = v; escribirJ('ext-sync.json', s); });
}
/* ---- tareas programadas: "aprieta" por su cuenta los botones de la página (los mismos que hoy toca la persona) ---- */
const TAREAS = [
    { id: 'asistencia', nombre: 'Asistencia GeoVictoria', fn: 'asisOnline()' },
    { id: 'vehiculos', nombre: 'Documentación de vehículos (Exactian)', fn: 'vehDocsOnline()' },
    { id: 'ecas', nombre: 'Ecas y matafuegos (Calipso: ECA-200, ECA-300, Matafuegos, Botiquines)', fn: 'ecasExtTodo()' },
    { id: 'auditoria', nombre: 'Auditoría de stock (Calipso: Nuevo y Usado)', fn: 'audExtActualizar()' },
    { id: 'pedidos', nombre: 'Pedidos pendientes (Calipso: Detalle de órdenes de inventario)', fn: 'pedExtActualizar()' }
];
function cfgTareas() { const c = leerJ('tareas.json'); return { oculto: c.oculto !== false, horas: c.horas || {}, ultimas: c.ultimas || {} }; }
function listarTareas() { const c = cfgTareas(); return { oculto: c.oculto, tareas: TAREAS.map(t => ({ id: t.id, nombre: t.nombre, hora: c.horas[t.id] || '', ultima: c.ultimas[t.id] || null })) }; }
function guardarTareas(o) { const c = cfgTareas(); if ('oculto' in o) { c.oculto = !!o.oculto; oculto = c.oculto; } if (o.id) c.horas[o.id] = /^\d{1,2}:\d{2}$/.test(o.hora || '') ? o.hora : ''; escribirJ('tareas.json', c); return true; }
async function ejecutarTarea(id, auto) {
    if (auto) tareaAuto = Date.now();
    const t = TAREAS.find(x => x.id === id), d = getDash(); if (!t || !d || d.isDestroyed()) return false;
    try { await d.webContents.executeJavaScript('(function(){try{' + t.fn + ';return true}catch(e){return String(e)}})()', true); } catch (e) { return false; }
    const c = cfgTareas(); c.ultimas[id] = new Date().toISOString(); escribirJ('tareas.json', c); log('Tarea lanzada: ' + t.nombre); notificarLog('⏰ Lanzada: ' + t.nombre); return true;
}
const hechasHoy = {};
function iniciarPlanificador() {
    oculto = cfgTareas().oculto;
    ipcMain.handle('tareas:listar', () => listarTareas()); ipcMain.handle('tareas:guardar', (_e, o) => guardarTareas(o || {})); ipcMain.handle('tareas:ejecutar', (_e, id) => ejecutarTarea(id));
    setInterval(() => {
        const a = new Date(), p = n => ('0' + n).slice(-2), hm = p(a.getHours()) + ':' + p(a.getMinutes()), dia = a.toDateString(); if (a.getDay() === 0 || job) return;
        const c = cfgTareas(); for (const t of TAREAS) { const h = c.horas[t.id]; if (!h) continue; const [hh, mm] = h.split(':'), ok = p(+hh) + ':' + mm;
            if (ok <= hm && ok >= p(a.getHours()) + ':00' && hechasHoy[t.id] !== dia) { hechasHoy[t.id] = dia; ejecutarTarea(t.id, true); break; } }
    }, 30000);
}
module.exports = { iniciar, onRun, ejecutarTarea, listarTareas, iniciarPlanificador, setOculto: v => { oculto = !!v; } };
