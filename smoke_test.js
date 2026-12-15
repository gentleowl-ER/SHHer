// Regression tests for the CBME assessment system (v5.21+)
// Usage: node smoke_test.js index.html
// Runs the page's own JavaScript against a fake browser and an in-memory
// Firestore REST emulator, then replays multi-device sync scenarios.
// Run in Taiwan time on a controllable clock so date logic is deterministic
// (default "now" = 2026-09-26 12:00 Taipei; each call advances 1 ms so ids stay unique).
process.env.TZ = 'Asia/Taipei';
const RealDate = Date; let NOW = RealDate.UTC(2026, 8, 26, 4, 0), TICK = 0;
global.Date = class extends RealDate { constructor(...a) { a.length ? super(...a) : super(NOW + (TICK++)); } static now() { return NOW + (TICK++); } };
const fs = require('fs');
const file = process.argv[2] || 'index.html';
const html = fs.readFileSync(file, 'utf8');
global.__HTML = html;
let js = '';
(html.match(/<script[^>]*>([\s\S]*?)<\/script>/g) || []).forEach(s => { js += s.replace(/<\/?script[^>]*>/g, '') + '\n'; });

// ── Fake browser ──
const LS = {};
global.localStorage = { getItem: k => (k in LS ? LS[k] : null), setItem: (k, v) => { LS[k] = String(v); }, removeItem: k => { delete LS[k]; } };
const els = {};
function mkEl(id) {
  const cls = new Set();
  return { id, value: '', innerHTML: '', textContent: '', checked: false, style: {}, className: '', dataset: {},
    classList: { add: c => cls.add(c), remove: c => cls.delete(c), toggle: (c, f) => { (f === undefined ? !cls.has(c) : f) ? cls.add(c) : cls.delete(c); }, contains: c => cls.has(c) },
    querySelectorAll: () => [], querySelector: () => null, appendChild() {}, addEventListener() {}, closest: () => null, focus() {},
    getContext: () => ({}), insertBefore() {}, remove() {} };
}
global.document = { getElementById: id => (els[id] = els[id] || mkEl(id)), querySelector: () => null, querySelectorAll: () => [],
  addEventListener() {}, createElement: () => mkEl('tmp'), body: { style: {}, classList: { add() {}, remove() {} } }, visibilityState: 'visible', head: { appendChild() {} }, documentElement: { style: { setProperty() {} } } };
global.window = { addEventListener() {}, innerWidth: 1200, scrollTo() {}, open() {} };
global.navigator = { userAgent: 'node' };
global.location = { hostname: 'x', host: 'x', protocol: 'https:' };
global.Chart = function () { return { destroy() {} }; };
global.ALERTS = []; global.CONFIRM = true;
global.alert = m => ALERTS.push(String(m));
global.confirm = () => CONFIRM;

// ── In-memory Firestore REST emulator ──
const STORE = {}; const LOG = []; let FAIL_NEXT = 0;
function segs(p) { const out = []; let i = 0; while (i < p.length) { if (p[i] === '`') { let j = i + 1, s = ''; while (j < p.length && p[j] !== '`') { if (p[j] === '\\') { s += p[j + 1]; j += 2; } else { s += p[j]; j++; } } out.push(s); i = j + 1; if (p[i] === '.') i++; } else { let j = p.indexOf('.', i); if (j < 0) j = p.length; out.push(p.slice(i, j)); i = j + 1; } } return out; }
const resp = (status, body) => ({ ok: status >= 200 && status < 300, status, body, json: async () => body, text: async () => JSON.stringify(body) });
let READS = 0; // Firestore billing: one read per document returned (a query or list returning nothing still costs 1)
// Synchronous core, shared by the page's fetch() and the Apps Script UrlFetchApp mock.
function fsHandle(url, opts = {}) {
  const u = new URL(url); const m = (opts.method || 'GET').toUpperCase();
  if (u.pathname.endsWith(':runQuery')) {
    if (FAIL_NEXT > 0) { FAIL_NEXT--; return resp(503, { error: 'simulated outage' }); }
    const q = JSON.parse(opts.body).structuredQuery, col = q.from[0].collectionId, f = q.where.fieldFilter;
    const lim = Number(f.value.integerValue ?? f.value.doubleValue);
    const hits = Object.entries(STORE).filter(([k]) => k.split('/')[0] === col && k.split('/').length === 2).filter(([, fl]) => {
      const v = fl[f.field.fieldPath]; if (!v) return false; const n = Number(v.integerValue ?? v.doubleValue); return f.op === 'GREATER_THAN' && n > lim; });
    READS += Math.max(1, hits.length);
    return resp(200, hits.length ? hits.map(([k, fl]) => ({ document: { name: k, fields: fl } })) : [{ readTime: 'x' }]);
  }
  const rel = decodeURIComponent(u.pathname.split('/documents/')[1] || '');
  const masks = u.searchParams.getAll('updateMask.fieldPaths');
  if (m !== 'GET') LOG.push(m + ' ' + rel + (masks.length ? ' [' + masks.join(',') + ']' : ''));
  if (FAIL_NEXT > 0) { FAIL_NEXT--; return resp(503, { error: 'simulated outage' }); }
  const parts = rel.split('/');
  if (m === 'GET') { READS += parts.length === 1 ? Math.max(1, Object.keys(STORE).filter(k => k.split('/')[0] === parts[0] && k.split('/').length === 2).length) : 1; }
  if (m === 'GET' && parts.length === 1) return resp(200, { documents: Object.entries(STORE).filter(([k]) => k.split('/')[0] === parts[0] && k.split('/').length === 2).map(([k, f]) => ({ name: k, fields: f })) });
  if (m === 'GET') return STORE[rel] ? resp(200, { fields: STORE[rel] }) : resp(404, {});
  if (m === 'DELETE') { delete STORE[rel]; return resp(200, {}); }
  if (m === 'PATCH') {
    const body = JSON.parse(opts.body);
    if (!masks.length) STORE[rel] = body.fields;
    else {
      const doc = STORE[rel] = STORE[rel] || {};
      masks.forEach(p => {
        const sg = segs(p);
        let src = { mapValue: { fields: body.fields } };
        for (const s of sg) src = src && src.mapValue && src.mapValue.fields ? src.mapValue.fields[s] : undefined;
        let tgt = doc;
        for (let k = 0; k < sg.length - 1; k++) { if (!tgt[sg[k]] || !tgt[sg[k]].mapValue) tgt[sg[k]] = { mapValue: { fields: {} } }; tgt = tgt[sg[k]].mapValue.fields; }
        if (src === undefined) delete tgt[sg[sg.length - 1]]; else tgt[sg[sg.length - 1]] = src;
      });
    }
    return resp(200, { fields: STORE[rel] });
  }
  return resp(400, {});
}
let HOOK = null; // Apps Script web app (doPost) reached by the page's fetch
global.fetch = async (url, opts = {}) => {
  if (new URL(url).host === 'script.google.com') { const out = HOOK(opts.body); return { ok: true, status: 200, json: async () => out }; }
  return fsHandle(url, opts);
};

// ── Google Apps Script sync program, loaded with fake Google services ──
const path = require('path');
const gasFile = path.join(path.dirname(path.resolve(file)), 'automation', 'schedule_sync.gs');
const gasSrc = fs.readFileSync(gasFile, 'utf8');
// env: { sheets: {url: {title, tabs: {name: grid}}}, deny: Set(url), props: {} , reads: [] }
function makeGAS(env) {
  const props = env.props, triggers = env.triggers = [];
  const sheetMock = (tab, grid) => ({
    getDataRange: () => { env.reads.push({ tab, r: 1, c: 1, nr: grid.length, nc: Math.max(...grid.map(r => r.length)) }); return { getDisplayValues: () => grid.map(r => r.map(v => String(v ?? ''))) }; },
    getLastRow: () => grid.length, getLastColumn: () => Math.max(...grid.map(r => r.length)),
    getRange: (r, c, nr, nc) => { env.reads.push({ tab, r, c, nr, nc }); return { getDisplayValues: () => [...Array(nr)].map((_, i) => [...Array(nc)].map((_, j) => String((grid[r - 1 + i] || [])[c - 1 + j] ?? ''))) }; } });
  const SpreadsheetApp = { openByUrl: url => { if (env.noScope) throw new Error('指定的權限不足，無法呼叫 SpreadsheetApp.openByUrl。必要權限：https://www.googleapis.com/auth/spreadsheets'); if (env.deny.has(url) || !env.sheets[url]) throw new Error('You do not have permission'); const sh = env.sheets[url];
    return { getName: () => sh.title, getSheetByName: n => sh.tabs[n] ? sheetMock(n, sh.tabs[n]) : null }; } };
  const UrlFetchApp = { fetch: (url, o) => { if (url.startsWith('https://gentleowl-er.github.io/')) { env.pageReads = (env.pageReads || 0) + 1; return { getResponseCode: () => 200, getContentText: () => env.page || '' }; } const r = fsHandle(url, { method: (o.method || 'get').toUpperCase(), body: o.payload }); return { getResponseCode: () => r.status, getContentText: () => JSON.stringify(r.body) }; } };
  const PropertiesService = { getScriptProperties: () => ({ getProperty: k => props[k] ?? null, setProperty: (k, v) => { props[k] = String(v); } }) };
  const ScriptApp = { getProjectTriggers: () => triggers, deleteTrigger: t => triggers.splice(triggers.indexOf(t), 1),
    newTrigger: fn => ({ timeBased: () => ({ everyHours: n => ({ create: () => triggers.push({ fn, n, getHandlerFunction: () => fn }) }) }) }) };
  const ContentService = { MimeType: { JSON: 'json' }, createTextOutput: t => ({ setMimeType: () => JSON.parse(t) }) };
  const pad = n => String(n).padStart(2, '0');
  const Utilities = { getUuid: () => 'abcd1234-ef56-7890-abcd-ef1234567890', formatDate: (d, tz, f) => f.replace('yyyy', d.getFullYear()).replace('MM', pad(d.getMonth() + 1)).replace('dd', pad(d.getDate())).replace('HH', pad(d.getHours())).replace('mm', pad(d.getMinutes())).replace(/^H$/, String(d.getHours())) };
  const Logger = { log: m => { env.logged = m; } };
  // fake Drive search: env.drive = [{name, url}]; honours the "title contains '…'" part of the query
  const DriveApp = { searchFiles: q => { env.driveQ = (env.driveQ || 0) + 1; const t = (q.match(/title contains '([^']*)'/) || [])[1] || '';
    const list = (env.drive || []).filter(f => f.name.includes(t)).map(f => ({ getName: () => f.name, getUrl: () => f.url })); let i = 0;
    return { hasNext: () => i < list.length, next: () => list[i++] }; } };
  return new Function('DriveApp', 'SpreadsheetApp', 'UrlFetchApp', 'PropertiesService', 'ScriptApp', 'ContentService', 'Utilities', 'Logger',
    gasSrc + '\nreturn {buildMonthSchedule, ssParseNameTable, ssMatchName, ssTitleMonth, syncMonths, hourly, doPost, setup, monthAdd};')(
    DriveApp, SpreadsheetApp, UrlFetchApp, PropertiesService, ScriptApp, ContentService, Utilities, Logger);
}
global.__GASX = { makeGAS, gasSrc, setHook: h => { HOOK = h; } };
global.__H = { STORE, LOG, LS, setFail: n => { FAIL_NEXT = n; }, setNow: ms => { NOW = ms; TICK = 0; }, reads: () => { const r = READS; READS = 0; return r; } };

// ── Scenarios (appended so they share the page's scope) ──
js = js.replace(/\ninit\(\);\s*$/, '\n') + `
;(async function(){
  let pass=0,fail=0;
  const T=(name,cond)=>{if(cond){pass++;}else{fail++;console.log('FAIL  '+name);}};
  autoSyncDebounced=function(){}; scheduleSyncRetry=function(){};
  const {STORE,LOG,setFail}=__H;
  const put=(col,id,obj)=>{STORE[col+'/'+id]=fsEncodeFields(obj);};
  const get=(col,id)=>STORE[col+'/'+id]?fsDecodeFields(STORE[col+'/'+id]):null;
  const writes=()=>LOG.splice(0);
  const nm=id=>(DEF_RES.find(r=>r.id===id)||{}).n; // names come from the page, not this file

  // Core functions must exist
  ['openM','closeM','toggleMode','applyMode'].forEach(f=>T('core '+f,typeof eval(f)==='function'));

  // ── Seed the cloud as another device left it ──
  DEF_RES.forEach(r=>{
    if(r.id==='RM')return;                                    // deleted earlier → must not come back
    const c=JSON.parse(JSON.stringify(r));
    if(r.id==='RA'){c.grad=true;c.no='';}                     // graduated, code released
    if(r.id==='RB'){c.grad=true;c.no='';}                     // graduated
    if(r.id==='RC')c.no='A';
    if(r.id==='RD')c.no='B';
    if(r.id==='RF')c.no='D';
    if(r.id==='RH')c.no='F';
    put('residents',r.id,c);
  });
  put('residents','NEW1',{id:'NEW1',no:'M',n:'新學員',y:'R1',grad:false,ward:{ind:'',obs:'',er:''},cccLevels:{},cccHistory:[],itemLocks:{}});
  DEF_ATT.forEach(a=>put('attendings',a.id,a));
  put('config','schedule',{data:{'2026-09-01':[{attId:'A99',resId:'RC'}]}});
  put('config','cfg',{...JSON.parse(JSON.stringify(CFG)),pw:'secret'});

  // ── 1. Load: cloud is the truth, nothing resurrected ──
  initSyncBase(); await syncDown(true); writes();
  T('deleted RM not resurrected',!RES.some(r=>r.id==='RM'));
  T('graduate code stays blank',getRes('RA').no===''&&getRes('RA').grad===true);
  T('cloud code F for RH',getRes('RH').no==='F');
  T('UI-added resident kept',!!getRes('NEW1'));
  T('cfg from cloud',CFG.pw==='secret');
  T('nothing pending after load',pendingSyncCount()===0);
  await autoSync(); T('idle autoSync writes nothing',writes().length===0);

  // ── 2. A stale device saving an evaluation must not clobber newer cloud data ──
  const rc=get('residents','RC');rc.itemLocks={'PC1-L1-1':true};put('residents','RC',rc);   // admin elsewhere
  const sd=get('config','schedule');sd.data['2026-09-02']=[{attId:'A88',resId:'RF'}];put('config','schedule',sd);
  const cf=get('config','cfg');cf.qEpaM=5;put('config','cfg',cf);
  const rec={id:1001,type:'ms',date:'2026-09-02',resId:'RC',resName:nm('RC'),attId:'A99'};
  ASSESS.unshift(rec);save();await saveCloud(rec);await autoSync();
  const w2=writes();
  T('evaluation save writes only the evaluation',w2.length===1&&w2[0]==='PATCH assessments/1001');
  T('admin locks survived',get('residents','RC').itemLocks['PC1-L1-1']===true);
  T('other date survived',!!get('config','schedule').data['2026-09-02']);
  T('other cfg change survived',get('config','cfg').qEpaM===5);

  // ── 3. Editing one resident writes one document ──
  getRes('RH').y='R4';save();await autoSync();
  const w3=writes();
  T('one resident edit = one write',w3.length===1&&w3[0]==='PATCH residents/RH');
  T('stale local RC not pushed',get('residents','RC').itemLocks['PC1-L1-1']===true);

  // ── 4. Schedule writes only the changed dates ──
  SCHED['2026-09-03']=[{attId:'A99',resId:'RH'}];delete SCHED['2026-09-01'];save();await autoSync();
  const w4=writes();
  T('schedule patch is per-date',w4.length===1&&w4[0].includes('data.\`2026-09-03\`')&&w4[0].includes('data.\`2026-09-01\`'));
  const cs=get('config','schedule').data;
  T('schedule: added / removed / others kept',!!cs['2026-09-03']&&!cs['2026-09-01']&&!!cs['2026-09-02']);

  // ── 5. Deleting a resident sticks ──
  RES=RES.filter(r=>r.id!=='NEW1');save();await autoSync();
  T('delete reaches cloud',writes().some(x=>x==='DELETE residents/NEW1')&&!get('residents','NEW1'));
  await syncDown(true);writes();
  T('deleted resident stays deleted',!getRes('NEW1')&&!getRes('RM'));

  // ── 6. 3-way merge: unsent local edit + remote edit both survive ──
  getRes('RF').y='R4';save();                                   // unsent
  const rd=get('residents','RD');rd.itemLocks={'PC2-L1-1':true};put('residents','RD',rd);   // remote
  await syncDown(true);writes();
  T('unsent local edit kept',getRes('RF').y==='R4');
  T('remote edit adopted',getRes('RD').itemLocks['PC2-L1-1']===true);
  T('remote cfg adopted',CFG.qEpaM===5);
  T('exactly one pending',pendingSyncCount()===1);
  const baseBefore=JSON.stringify(SYNC_BASE);SYNC_BASE=null;initSyncBase();
  T('sync snapshot survives reload',JSON.stringify(SYNC_BASE)===baseBefore&&pendingSyncCount()===1);
  await autoSync();const w6=writes();
  T('only the pending record uploaded',w6.length===1&&w6[0]==='PATCH residents/RF');

  // ── 7. Evaluation saved during an outage is not lost ──
  const rec2={id:1002,type:'ms',date:'2026-09-04',resId:'RH',resName:nm('RH'),attId:'A99'};
  ASSESS.unshift(rec2);save();setFail(1);
  T('failed upload reported',(await saveCloud(rec2))===false&&PENDING_ASSESS.includes('1002'));
  await syncDown(true);
  T('queued evaluation survives download',ASSESS.some(a=>a.id===1002));
  await autoSync();
  T('queued evaluation uploaded on retry',!!get('assessments','1002')&&PENDING_ASSESS.length===0);
  writes();

  // ── 8. Undefined fields don't cause endless re-uploads ──
  getRes('RC').tmpField=undefined;save();await autoSync();writes();await syncDown(true);writes();
  T('undefined/null round-trip stable',pendingSyncCount()===0);

  // ── 9. Schedule header: name first, active codes only, never guess ──
  const yr=new Date().getFullYear();
  getRes('RA').no='A';                                          // a graduate still holding A
  const a3=ATT[2].no;
  document.getElementById('sched-paste').value=['日期\\tA\\tD\\tＦ\\t'+nm('RE'),'9/5\\t99\\t88\\t'+a3+'\\t-'].join('\\n');
  parsePaste();
  const d5=SCHED[yr+'-09-05']||[];
  T('A → active RC, not the graduate',d5.some(e=>e.resId==='RC')&&!d5.some(e=>e.resId==='RA'));
  T('D → RF',d5.some(e=>e.resId==='RF'));
  T('full-width Ｆ → RH',d5.some(e=>e.resId==='RH'));
  getRes('RA').no='';
  const saveSched=JSON.stringify(SCHED);ALERTS.length=0;
  document.getElementById('sched-paste').value=['日期\\tX\\tY\\tZ','9/6\\t99\\t88\\t99'].join('\\n');
  parsePaste();
  T('unresolvable header → stop, no guessing',ALERTS.some(m=>m.includes('不會用猜的'))&&JSON.stringify(SCHED)===saveSched);
  RES.push({id:'TMP2',no:'D',n:'撞代碼',y:'R1',grad:false});
  document.getElementById('sched-paste').value=['日期\\tA\\tD\\tF\\t'+nm('RE'),'9/7\\t99\\t88\\t99\\t88'].join('\\n');
  parsePaste();
  const d7=SCHED[yr+'-09-07']||[];
  T('duplicate active code → column skipped + reported',!d7.some(e=>e.resId==='RF'||e.resId==='TMP2')&&d7.some(e=>e.resId==='RE')&&document.getElementById('paste-result').innerHTML.includes('同時符合'));
  RES=RES.filter(r=>r.id!=='TMP2');

  // ── 10. Adding/editing residents: name is the identity ──
  const n0=RES.length;ALERTS.length=0;
  openResM();document.getElementById('r-n').value=nm('RH');saveRes();
  T('duplicate active name blocked',RES.length===n0&&ALERTS.some(m=>m.includes('同名')));
  openResM();document.getElementById('r-n').value='新人甲';document.getElementById('r-no').value=' f ';saveRes();
  T('code clash blocked (" f " = F)',RES.length===n0&&ALERTS.some(m=>m.includes('已被在職學員')));
  openResM();document.getElementById('r-n').value='新人甲';document.getElementById('r-no').value='ｐ ';saveRes();
  const np=findResByName('新人甲')[0];
  T('new resident saved with normalized code',RES.length===n0+1&&np&&np.no==='P');
  editRes('RH');document.getElementById('r-grad').checked=true;saveRes();
  T('graduation releases code',getRes('RH').grad===true&&getRes('RH').no==='');
  editRes('RH');document.getElementById('r-grad').checked=false;document.getElementById('r-no').value='F';saveRes();

  // ── 11. Merging same-name duplicates keeps everything attached ──
  RES.push({id:'DUPX',no:'',n:' '+nm('RC')+' ',y:'R3',grad:false,cccHistory:[{date:'2025/12',levels:{PC1:3}}],itemLocks:{'X1':true},cccLevels:{},ward:{ind:'',obs:'',er:''}});
  ASSESS.unshift({id:1003,type:'ms',date:'2026-09-08',resId:'DUPX',resName:nm('RC')});
  SCHED['2026-09-08']=[{attId:'A99',resId:'DUPX'}];save();await autoSync();writes();
  T('same-name duplicate detected',findDuplicateNameGroups().some(g=>g.length===2));
  mergeDupResidents(normName(nm('RC')));
  const keep=findResByName(nm('RC'));
  T('one record remains',keep.length===1);
  const k=keep[0];
  T('evaluations re-pointed',ASSESS.filter(a=>a.resName===nm('RC')||a.resId==='DUPX'||a.resId==='RC').every(a=>a.resId===k.id));
  T('schedule re-pointed',SCHED['2026-09-08'].every(e=>e.resId===k.id));
  T('locks + CCC merged, code kept',k.itemLocks['X1']===true&&k.itemLocks['PC1-L1-1']===true&&k.cccHistory.some(h=>h.date==='2025/12')&&k.no==='A');
  await new Promise(r=>setTimeout(r,20));await autoSync();
  const gone=k.id==='RC'?'DUPX':'RC';
  T('merge synced (dup deleted in cloud)',!get('residents',gone)&&!!get('residents',k.id));

  // ── 12. Health check normalizes codes without touching membership ──
  const cnt=RES.length;getRes('RE').no=' e ';CONFIRM=true;await repairRoster();
  T('health check normalizes code',getRes('RE').no==='E'&&RES.length===cnt);

  // ── 13. CCC item codes: alias table, unknown codes reported, never stored ──
  T('alias PBLI → PBLI1',normalizeCCCCode('PBLI')==='PBLI1');
  T('alias pbl2 → PBLI2',normalizeCCCCode(' pbl2 ')==='PBLI2');
  T('full-width ＰＣ１ → PC1',normalizeCCCCode('ＰＣ１')==='PC1');
  T('unknown code → null',normalizeCCCCode('XYZ9')===null);
  const rg=getRes('RG');rg.cccHistory=[];
  document.getElementById('ccc-paste-area').value=[
    '1\\t'+nm('RG')+'\\tR3\\t2026/06\\tPBL2\\t3',
    '2\\t'+nm('RG')+'\\tR3\\t2026/06\\tXYZ9\\t2',
    '3\\t'+nm('RG')+'\\tR3\\t2026/06\\tEPA1\\t3c',
    '4\\t'+nm('RG')+'\\tR3\\t2026/06\\tPC1\\t3a',
    '5\\t'+nm('RG')+'\\tR3\\t2026/06\\tEPA2\\t2.5',
    '6\\t'+nm('RG')+'\\tR3\\t2026/06\\tEPA3\\t4,5',
    '7\\t'+nm('RG')+'\\tR3\\t2026/06\\tEPA4\\t4.3'].join('\\n');
  parseCCCPaste();
  const pr=document.getElementById('ccc-paste-result').innerHTML;
  const lv=(rg.cccHistory[0]||{}).levels||{};
  T('alias imported as PBLI2',lv.PBLI2===3&&!('PBL2' in lv));
  T('unknown code listed with line no., not stored',pr.includes('第 2 行')&&pr.includes('XYZ9')&&!Object.keys(lv).some(k=>k.includes('XYZ')));
  T('3c kept as "3c"',lv.EPA1==='3c');
  T('letter level on Milestone rejected + listed',!('PC1' in lv)&&pr.includes('第 4 行'));
  T('v5.33: EPA half level 2.5 accepted (CCC sheet uses .5)',lv.EPA2==='2.5'&&!pr.includes('第 5 行'));
  T('v5.33: EPA "4,5" (typo) and 4.3 rejected + listed',!('EPA3' in lv)&&!('EPA4' in lv)&&pr.includes('第 6 行')&&pr.includes('第 7 行'));
  await autoSync();writes();

  // ── 14. Legacy codes in stored CCC data are fixed once ──
  rg.cccHistory=[{date:'2025/06',levels:{PBLI:2,PBL2:2.5,XX9:1}},{date:'2025/12',levels:{PBLI:2,PBLI1:3}}];save();await autoSync();writes();
  T('migration reports a change',migrateCCCCodes()===true);
  T('legacy keys renamed',rg.cccHistory[0].levels.PBLI1===2&&rg.cccHistory[0].levels.PBLI2===2.5&&!('PBLI' in rg.cccHistory[0].levels));
  T('clash keeps correct key + noted',rg.cccHistory[1].levels.PBLI1===3&&!('PBLI' in rg.cccHistory[1].levels)&&CCC_MIGRATE_NOTES.length===1);
  T('leftover unknown code surfaced',findUnknownCCCCodes().some(u=>u.key==='XX9'));
  await autoSync();const w14=writes();
  T('migration = one write per resident',w14.length===1&&w14[0]==='PATCH residents/RG');
  T('second run is a no-op',migrateCCCCodes()===false);
  await autoSync();T('no further writes',writes().length===0);

  // ── 15. Growth-chart scales and matrix Milestone source ──
  T('EPA chart: plain 1–5 with halves; old 3a/3b/3c read as 3',['1','2.5','3.5','4.5','5'].map(epaLevelToY).join()==='1,2.5,3.5,4.5,5'&&['3a','3b','3c','2b'].map(epaLevelToY).join()==='3,3,3,2');
  T('matrix reads EPA 4.5 from CCC',(()=>{const t={id:'TX',cccHistory:[{date:'2026/12',levels:{EPA1:'4.5'}}]};return getCCCScore(t,'EPA1',0)===4.5;})());
  T('MS 2.5 stays 2.5 (no 3a/3b mapping)',msScoreToY(2.5)===2.5&&msScoreToY('3')===3&&msScoreToY('3a')===null);
  rg.cccHistory=[{date:'2025/06',levels:{PC1:2}},{date:'2025/12',levels:{PC1:3.5}},{date:'2026/06',levels:{EPA1:'4'}}];
  T('matrix MS = latest CCC score',getCCCMsScore(rg,'PC1')===3.5);
  T('matrix MS without CCC = null',getCCCMsScore(rg,'PC6')===null);
  rg.cccHistory.push({date:'2026/07',levels:{EPA3:'3'}});
  T('matrix EPA plain "3" read from CCC',getCCCScore(rg,'EPA3',0)===3);
  let crash='';
  try{renderShher();document.getElementById('growth-res').value='RG';
    ['epa','ms'].forEach(c=>{document.getElementById('growth-cat').value=c;renderGrowthChart();});}catch(e){crash=e.message;}
  // v5.33: manual 獨立診/留觀/九診 setting and EPA 2a/2b/3a manual levels removed; Milestone locks stay
  T('v5.33: manual SHHER setting + EPA manual levels gone',!__HTML.includes('id="ward-res"')&&typeof setWard==='undefined'&&typeof setCCCLv==='undefined'&&typeof saveCCCSnapshot==='undefined');
  document.getElementById('ccc-res').innerHTML='<option value="RG">RG</option>';document.getElementById('ccc-res').value='RG';renderCCCPanel();
  T('v5.33: CCC panel still shows Milestone locks',document.getElementById('ccc-panel').innerHTML.includes('setItemLk'));
  T('v5.33: CCC panel has no EPA level picker',!document.getElementById('ccc-panel').innerHTML.includes('setCCCLv'));
  T('matrix + growth chart render ('+crash+')',!crash&&document.getElementById('shher-table').innerHTML.includes('可呈現'));

  // ── 16. Whole-database upload is gone ──
  T('no syncUp button or function',typeof syncUp==='undefined'&&!html.includes('syncUp('));

  // ── 17. EPA time charts: every EPA, own points only, real dates ──
  const g=getRes('RG');g.grad=false;g.y='R3';
  const EV=[
    {id:2001,type:'ms',date:'2025-11-20',resId:'RG',resYear:'R2',attName:'甲醫師',epaScores:{EPA1:2},epaFb:{EPA1:'第一次'},overallFb:'整體'},
    {id:2002,type:'ms',date:'2026-02-03',resId:'RG',resYear:'R3',attName:'乙醫師',epaScores:{EPA3:3},overallFb:'x'.repeat(60)},
    {id:2003,type:'ms',date:'2026-02-10',resId:'RG',resYear:'R3',attName:'丙醫師',epaScores:{EPA1:3}},
    {id:2004,type:'ms',date:'2026-02-25',resId:'RC',resYear:'R3',attName:'丙醫師',epaScores:{EPA1:5}},
    {id:2005,type:'ms',date:'2026-03-01',resId:'RG',resYear:'R3',attName:'甲醫師',epaScores:{EPA7:4}}];
  const ser=buildEpaSeries(EV.filter(a=>a.resId==='RG'));
  T('all 7 EPAs built',ser.length===EPA.length&&EPA.length>=7);
  const e1=ser.find(s=>s.id==='EPA1').pts;
  T('EPA1 has only its own points, no gaps',e1.length===2&&e1.every(p=>p.y!=null));
  T('x is real time, ascending, across years',e1[0].x===Date.UTC(2025,10,20)&&e1[1].x===Date.UTC(2026,1,10)&&tsToYM(e1[0].x)==='2025/11');
  T('point carries teacher + per-EPA feedback',e1[0].att==='甲醫師'&&e1[0].fb==='第一次');
  const e3=ser.find(s=>s.id==='EPA3').pts[0];
  T('falls back to overall feedback, cut to 40',e3.fb.length===41&&e3.fb.endsWith('…'));
  const gm=buildGradeMonthly(EV);
  const r3=gm.find(x=>x.yr==='R3');
  T('grade monthly: same grade+month averaged',r3.pts.find(p=>tsToYM(p.x)==='2026/02').y===3.67&&r3.pts.find(p=>tsToYM(p.x)==='2026/02').cnt===3);
  T('grade monthly: grades kept apart (evaluation-time grade)',gm.find(x=>x.yr==='R2').pts.length===1);
  const row1=SHHER_EPA.find(r=>r[0]==='EPA1');
  T('expectation = matrix column',shherExpected(row1,'R3')===row1[6]&&shherExpected(row1,'R1')===row1[2]);
  const CFGS=[];const RealChart=Chart;Chart=function(ctx,cfg){CFGS.push(cfg);return{destroy(){}};};
  const keepA=ASSESS;ASSESS=[...EV,...keepA];
  let crash17='';
  try{
    document.getElementById('ana-r').value='RG';renderAnalytics();
    const c1=CFGS.find(c=>c.type==='line');CFGS.length=0;
    const main=c1.data.datasets.filter(d=>!d._exp),exp=c1.data.datasets.filter(d=>d._exp);
    T('resident chart: each scored EPA one line + dashed expectation',main.length===3&&exp.length===3&&exp.every(d=>d.borderDash));
    T('resident chart: time axis',c1.options.scales.x.type==='linear');
    T('expectation line at current-grade value',exp.find(d=>d._epa==='EPA1').data[0].y===row1[6]);
    T('legend hides dashed entries',c1.options.plugins.legend.labels.filter({datasetIndex:c1.data.datasets.indexOf(exp[0])})===false);
    document.getElementById('ana-r').value='';renderAnalytics();
    const c2=CFGS.find(c=>c.type==='line');CFGS.length=0;
    T('no resident → grade lines',c2.data.datasets.every(d=>/^R[1-4]$/.test(d.label))&&c2.data.datasets.length>=2);
    renderDashCharts();
    const c3=CFGS.find(c=>c.type==='line');
    T('dashboard → grade lines, not first 6 residents',c3&&c3.data.datasets.every(d=>/^R[1-4]$/.test(d.label)));
    CFGS.length=0;showGrad('RG');
    T('graduate chart uses per-EPA series, no expectation',CFGS.some(c=>c.data.datasets.some(d=>d._epa)&&!c.data.datasets.some(d=>d._exp)));
  }catch(e){crash17=e.stack||e.message;}
  T('charts render ('+crash17+')',!crash17);
  Chart=RealChart;ASSESS=keepA;

  // ── 18. v5.24 analytics: heatmap, scope, coverage, CCC radar ──
  const pc1=MS.find(m=>m.id==='PC1').items.map(i=>i.id);
  const HE=[
    {id:3001,type:'ms',date:'2025-12-05',resId:'T1',attName:'甲',selMs:['PC1'],msItems:{[pc1[0]]:'stable',[pc1[1]]:'unstable',[pc1[2]]:'notobserved'}},
    {id:3002,type:'ms',date:'2025-12-20',resId:'T1',attName:'乙',selMs:['PC1','ICS2'],msItems:{[pc1[0]]:'stable'}},
    {id:3003,type:'ms',date:'2026-01-08',resId:'T2',attName:'甲',selMs:['PC1'],msItems:{[pc1[0]]:'notobserved'}},
    {id:3004,type:'ms',date:'2026-01-09',resId:'T3',attName:'丙',selMs:['PC6'],epaScores:{EPA1:3}}];
  const hm=buildMsHeatmap(HE,['2025/12','2026/01']);
  const hPC1=hm.rows.find(r=>r.id==='PC1');
  T('heatmap: stable/unstable summed, not-observed ignored',hPC1.cells[0].s===2&&hPC1.cells[0].u===1&&hPC1.cells[0].pct===67&&hPC1.cells[0].n===2);
  T('heatmap: only-not-observed month → null, not 0%',hPC1.cells[1].pct===null&&hPC1.cells[1].n===1);
  T('heatmap: unassessed cell n=0, pct null',hm.rows.find(r=>r.id==='SBP3').cells[0].n===0&&hm.rows.find(r=>r.id==='SBP3').cells[0].pct===null);
  T('heatmap: 27 rows in MS order, teachers kept',hm.rows.length===MS.length&&hm.rows[0].id===MS[0].id&&hPC1.cells[0].atts.join()==='甲,乙');
  T('lastMonths spans years in order',lastMonths(3,new Date(2026,0,10)).join()==='2025/11,2025/12,2026/01');
  RES.push({id:'T1',no:'',n:'測一',y:'R2',grad:false,cccHistory:[{date:'2026/06',levels:{PC1:2,PC6:3,MK1:4,ICS2:2}}]},
           {id:'T2',no:'',n:'測二',y:'R2',grad:false,cccHistory:[{date:'2026/06',levels:{PC1:3,MK1:2}}]},
           {id:'T3',no:'',n:'測三',y:'R2',grad:true,cccHistory:[{date:'2026/06',levels:{PC1:5,MK1:5}}]});
  const keepA18=ASSESS;ASSESS=[...HE,...keepA18];
  document.getElementById('ana-r').value='';document.getElementById('ana-y').value='R2';
  let sc=anaScope();
  T('scope by grade = current, non-graduated cohort',sc.residents.every(r=>r.y==='R2'&&!r.grad)&&sc.list.some(a=>a.resId==='T1')&&!sc.list.some(a=>a.resId==='T3'));
  document.getElementById('ana-r').value='T3';sc=anaScope();
  T('resident overrides grade',sc.res.id==='T3'&&sc.list.length===1);
  const cov=buildCoverage(HE);
  const cv=id=>[...cov.epa,...cov.ms].find(x=>x.id===id);
  T('coverage: never assessed → none',cv('SBP3').flag==='none'&&cv('EPA2').flag==='none');
  T('coverage: counts per item',cv('PC1').n===3&&cv('ICS2').n===1&&cv('EPA1').n===1);
  const cov2=buildCoverage([...Array(6)].map((_,i)=>({type:'ms',date:'2026-01-0'+(i+1),selMs:MS.map(m=>m.id).filter(id=>id!=='PC2'||i===0)})));
  T('coverage: under half the median → low (own group median)',cov2.ms.find(x=>x.id==='PC2').flag==='low'&&cov2.medMs===6&&cov2.medEpa===0);
  const rdr=buildCatRadar(getRes('T1'));
  const iPC=MS_CATS.indexOf('PC'),iMK=MS_CATS.indexOf('MK'),iSBP=MS_CATS.indexOf('SBP');
  T('radar: competency mean + n/total',rdr.mine[iPC].v===2.5&&rdr.mine[iPC].n===2&&rdr.mine[iPC].total===MS.filter(m=>m.cat==='PC').length);
  T('radar: no CCC for a competency → null',rdr.mine[iSBP].v===null&&rdr.mine[iSBP].n===0);
  T('radar: peer average excludes graduates',rdr.peer[iMK].v===3&&rdr.peer[iMK].n===2);
  T('radar: graduate has no peer line',buildCatRadar(getRes('T3')).peer===null);
  const CF=[];const RC2=Chart;Chart=function(ctx,cfg){CF.push(cfg);return{destroy(){}};};
  const jsErr=[];const keepErr=showJsError;showJsError=m=>jsErr.push(m);
  let crash18='';
  try{
    document.getElementById('ana-r').value='T1';document.getElementById('ana-y').value='';renderAnalytics();
    const rc=CF.find(c=>c.type==='radar'&&c.data.datasets.some(d=>d._n));
    T('CCC radar drawn with peer line + n labels',rc&&rc.data.datasets.length===2&&rc.data.labels[iPC].includes('(2/')&&rc.data.labels[iSBP].includes('—'));
    T('CCC radar: low-n points hollow',rc.data.datasets[0].pointBackgroundColor[iPC]==='transparent');
    const bars=CF.filter(c=>c.type==='bar'&&c.options.indexAxis==='y');
    T('coverage: two horizontal bar charts',bars.length===2&&bars[1].data.labels.length===MS.length);
    T('coverage: base colour for ok, flag colour + text for flagged',bars[1].data.labels.some(l=>l.includes('⚠未評'))&&new Set(bars[1].data.datasets[0].backgroundColor.filter((c,i)=>!bars[1].data.labels[i].includes('⚠')&&!bars[1].data.labels[i].includes('▼'))).size<=1);
    CF.length=0;document.getElementById('ana-r').value='';document.getElementById('ana-y').value='R2';
    ASSESS=[...HE.map(a=>({...a,date:tsToYMD(Date.UTC(new Date().getFullYear(),new Date().getMonth(),5)).replace(/\\//g,'-')})),...keepA18];
    renderAnalytics();
    const html=document.getElementById('ms-heatmap').innerHTML;
    T('heatmap HTML: n=3 full colour, n=1 faded, unassessed hatched',/class="c" [^>]*>67%<small>n=3/.test(html)&&html.includes('class="c empty low"')&&html.includes('class="c empty"'));
    T('no resident → CCC radar hint, no chart',!CF.some(c=>c.type==='radar'&&c.data.datasets.some(d=>d._n))&&document.getElementById('ccc-radar-note').textContent.includes('請選擇'));
    const gl=CF.find(c=>c.type==='line');
    T('grade monthly: low-n points hollow',!gl||gl.data.datasets.every(d=>d.data.every((p,i)=>p.cnt>=LOW_N||d.pointBackgroundColor[i]==='transparent')));
  }catch(e){crash18=e.stack||e.message;}
  T('v5.24 charts render ('+crash18+jsErr.join()+')',!crash18&&!jsErr.length);
  Chart=RC2;showJsError=keepErr;ASSESS=keepA18;RES=RES.filter(r=>!['T1','T2','T3'].includes(r.id));
  document.getElementById('ana-r').value='';document.getElementById('ana-y').value='';

  // ── 19. v5.25: local dates, night-shift default, image block, cross-year roster ──
  const at=(y,mo,d,h,mi)=>__H.setNow(Date.UTC(y,mo-1,d,h-8,mi||0)); // Taipei wall-clock → UTC
  at(2026,9,27,7,30);
  T('07:30 Taipei is today, not yesterday (UTC)',tod()==='2026-09-27');
  T('monthStart local',monthStart('2026-09-27')==='2026-09-01');
  T('dateOffset across month/year',dateOffset('2026-12-31',1)==='2027-01-01'&&dateOffset('2026-03-01',-1)==='2026-02-28');
  at(2026,10,1,7,30);
  ASSESS.unshift({id:4001,type:'ms',date:'2026-10-01',resId:'RE',attId:'A99',selMs:['PC1'],selEpa:['EPA1']});
  T('monthly limit counts this local month at 07:30 on the 1st',mkStr()==='2026-10'&&getMsMonthCnt('RE','PC1')===1&&getEpaMonthCnt('RE','EPA1')===1);
  renderDash();
  T('"today done" uses local today',document.getElementById('st-td').textContent==1);
  ASSESS=ASSESS.filter(a=>a.id!==4001);
  // night shift
  SCHED['2026-09-26']=[{attId:'A99',resId:'RE'}];
  at(2026,9,27,8,30);
  T('before 09:00 + owed yesterday → yesterday',defaultAssessDate('A99')==='2026-09-26');
  T('someone not on shift → today',defaultAssessDate('A88')==='2026-09-27');
  at(2026,9,27,10,0);
  T('after 09:00 → today',defaultAssessDate('A99')==='2026-09-27');
  at(2026,9,27,8,30);
  document.getElementById('f-att').value='A99';fDateAuto=true;onAttChange();
  T('auto date = yesterday + night-shift hint',document.getElementById('f-date').value==='2026-09-26'&&document.getElementById('tshift').textContent.includes('🌙'));
  fDateAuto=false;document.getElementById('f-date').value='2026-09-20';onAttChange();
  T('hand-picked / quick-link date not overwritten',document.getElementById('f-date').value==='2026-09-20');
  ASSESS.unshift({id:4002,type:'ms',date:'2026-09-26',resId:'RE',attId:'A99'});
  T('already evaluated yesterday → today',defaultAssessDate('A99')==='2026-09-27');
  ASSESS=ASSESS.filter(a=>a.id!==4002);
  // image block
  const fill=(pid,cm,type)=>{document.getElementById('embed-img-enabled').checked=true;document.getElementById('eipid').value=pid;document.getElementById('eimg-comment').value=cm;embedImgType=type;};
  const trySave=()=>{const n=ASSESS.length;document.getElementById('f-res').value='RE';document.getElementById('f-att').value='A99';document.getElementById('f-overall-fb').value='回饋內容至少十個字以上';
    selEpa=[];selPcMs=[];selNpcMs=[];document.getElementById('ass-err').classList.add('hidden');['wp3','wp4'].forEach(i=>document.getElementById(i).classList.toggle('active',i==='wp4'));saveAssess();return ASSESS.length>n;};
  fill('','','');
  T('image block on but untouched → saves, no image',trySave()&&ASSESS[0].imgData==null);
  fill('A123','','');
  T('only chart number → not saved',!trySave());
  T('…back on step 4 with the field flagged',document.getElementById('wp3').classList.contains('active')&&!document.getElementById('wp4').classList.contains('active')&&!document.getElementById('eimg-type-err').classList.contains('hidden')&&document.getElementById('ass-err').textContent.includes('影像種類'));
  fill('','','CT');
  T('type only → saves with image',trySave()&&ASSESS[0].imgData&&ASSESS[0].imgData.imgType==='CT');
  T('cancel only clears embedded buttons',!/document\\.querySelectorAll\\('\\.itbtn'\\)/.test(cancelEmbedImg.toString())&&typeof selImgType==='undefined');
  // cross-year roster
  let conf=0;const realConfirm=confirm;confirm=()=>{conf++;return CONFIRM;};
  const a99=getAtt('A99').no;
  const pasteRoster=row=>{document.getElementById('sched-paste').value=['日期\\t'+nm('RE')+'\\t'+nm('RF')+'\\t'+nm('RG'),row+'\\t'+a99+'\\t-\\t-'].join('\\n');parsePaste();return document.getElementById('paste-result').innerHTML;};
  at(2026,12,20,10);CONFIRM=true;conf=0;
  let out=pasteRoster('1/5');
  T('December pasting 1/5 → next year',!!(SCHED['2027-01-05']||[]).some(e=>e.resId==='RE')&&!SCHED['2026-01-05']?.some(e=>e.resId==='RE'&&e.attId==='A99'));
  T('cross-year asks first + result shows year/month',conf===1&&out.includes('2027 年 1 月'));
  CONFIRM=false;out=pasteRoster('1/6');
  T('cancel → nothing written',!SCHED['2027-01-06']&&out.includes('已取消'));
  CONFIRM=true;at(2027,1,3,10);
  pasteRoster('12/28');
  T('January pasting 12/28 → last year',!!(SCHED['2026-12-28']||[]).some(e=>e.resId==='RE'));
  at(2026,9,26,12);conf=0;out=pasteRoster('9/10');
  T('same-year paste: no prompt, year/month shown',conf===0&&(SCHED['2026-09-10']||[]).some(e=>e.resId==='RE')&&out.includes('2026 年 9 月'));
  T('inferYear picks nearest',inferYear(1,5,new Date(2026,11,20))===2027&&inferYear(12,28,new Date(2027,0,3))===2026&&inferYear(6,1,new Date(2026,8,26))===2026);
  confirm=realConfirm;

  // ── 20. v5.26: evaluations cached locally, only changes downloaded ──
  at(2026,9,26,12);
  for(let i=0;i<40;i++)put('assessments',String(1700000000000+i),{id:1700000000000+i,type:'ms',date:'2025-01-01',resId:'RE',resName:nm('RE')});
  const cloudCount=()=>Object.keys(STORE).filter(k=>k.startsWith('assessments/')).length;
  ASSESS_SYNC={cur:0,full:0};__H.reads();
  let pa=await pullAssessments();
  const fullReads=__H.reads();
  T('first sync is a full download',pa.full&&fullReads>=cloudCount()&&ASSESS.some(a=>a.id===1700000000000));
  pa=await pullAssessments();
  const incReads=__H.reads();
  const since=ASSESS_SYNC.cur-ASSESS_OVERLAP,docs=Object.keys(STORE).filter(k=>k.startsWith('assessments/')).map(k=>fsDecodeFields(STORE[k]));
  const expReads=1+Math.max(1,docs.filter(d=>(d.upd||0)>since).length)+Math.max(1,docs.filter(d=>d.id>since).length);
  T('next sync reads tombstones + last-hour changes only ('+incReads+' vs '+cloudCount()+' evaluations)',!pa.full&&incReads===expReads&&incReads<cloudCount()/4);
  at(2026,9,26,13);
  const t1=Date.now();
  put('assessments',String(t1),{id:t1,upd:t1,type:'ms',date:'2026-09-26',resId:'RE',resName:nm('RE'),attId:'A99'});
  const t2=t1+5;
  put('assessments',String(t2),{id:t2,type:'ms',date:'2026-09-26',resId:'RF',resName:nm('RF')}); // older page: no upd
  const old=get('assessments','1700000000005');old.resId='RF';old.upd=t2+5;put('assessments','1700000000005',old); // re-pointed by a merge elsewhere
  await pullAssessments();
  T('new evaluation from another device arrives',ASSESS.some(a=>a.id===t1));
  T('evaluation from an older page (no upd) arrives via id',ASSESS.some(a=>a.id===t2));
  T('edited evaluation (merge) updates locally',ASSESS.find(a=>a.id===1700000000005).resId==='RF');
  // deletions
  const dd=get('config','assessDel')||{data:{}};dd.data=dd.data||{};dd.data['1700000000006']=Date.now();put('config','assessDel',dd);delete STORE['assessments/1700000000006'];
  await pullAssessments();
  T('deletion on another device removes it here',!ASSESS.some(a=>a.id===1700000000006));
  ASSESS=ASSESS.filter(a=>a.id!==1700000000007);await deleteAssessCloud(1700000000007);writes();
  T('delete leaves a tombstone and removes the document',!!get('config','assessDel').data['1700000000007']&&!get('assessments','1700000000007'));
  setFail(1);await deleteAssessCloud(1700000000008);ASSESS=ASSESS.filter(a=>a.id!==1700000000008);
  T('failed delete is queued',PENDING_DEL_ASSESS.includes('1700000000008'));
  await retryPendingAssess();writes();
  T('queued delete retried: tombstone + document gone',!PENDING_DEL_ASSESS.length&&!!get('config','assessDel').data['1700000000008']&&!get('assessments','1700000000008'));
  // pending upload survives an incremental download
  const loc={id:Date.now(),type:'ms',date:'2026-09-26',resId:'RE',resName:nm('RE')};ASSESS.unshift(loc);save();setFail(1);await saveCloud(loc);
  await pullAssessments();
  T('unsent evaluation kept after incremental download',ASSESS.some(a=>a.id===loc.id)&&PENDING_ASSESS.includes(String(loc.id)));
  await retryPendingAssess();writes();
  T('uploads stamp upd',get('assessments',String(loc.id)).upd>=loc.id);
  // self-repair + manual full
  ASSESS_SYNC.full=Date.now()-8*864e5;pa=await pullAssessments();
  T('older than 7 days → full download',pa.full);
  __H.reads();await syncDown(false,{full:true});writes();
  T('manual full re-download reads everything',__H.reads()>=cloudCount()&&document.getElementById('fb-status').textContent.includes('完整下載'));
  // settings page + old imaging page
  T('old imaging page code removed',typeof initImg==='undefined'&&typeof saveImg==='undefined'&&typeof connectFB==='undefined'&&!html.includes('id="page-imaging"'));
  T('settings page: no open-rules / upload / file:// instructions',!/allow read, write|同步到雲端|從雲端同步|gist|githack/i.test(html.slice(html.indexOf('id="page-firebase"'),html.indexOf('</main>'))));
  T('settings page keeps status, download, full re-download, diagnostics',['fb-conn-live','onclick="syncDown()"','onclick="fullResync()"','runFBDiagnostics()'].every(k=>html.includes(k)));
  ASSESS.unshift({id:5,type:'imaging',date:'2024-05-01',resId:'RE',resName:nm('RE'),attName:'甲',imgData:{imgType:'CT'},stars:{[IMG_CR[0]]:4}});
  let dcrash='';try{viewDet(5);}catch(e){dcrash=e.message;}
  T('legacy imaging evaluation still opens ('+dcrash+')',!dcrash);
  ASSESS=ASSESS.filter(a=>a.id!==5);
  // EPA legend: dashed expectation lines hidden from legend, toggled with their EPA
  const lg=epaResChartConfig([{type:'ms',date:'2026-01-01',epaScores:{EPA1:2,EPA2:3}},{type:'ms',date:'2026-02-01',epaScores:{EPA1:3}}],{grad:false,y:'R2'});
  const dsl=lg.data.datasets,vis=dsl.map(()=>true);
  T('legend lists EPAs only',dsl.filter((d,i)=>lg.options.plugins.legend.labels.filter({datasetIndex:i})).every(d=>!d._exp)&&dsl.some(d=>d._exp));
  const fake={chart:{isDatasetVisible:i=>vis[i],setDatasetVisibility:(i,v)=>{vis[i]=v;},update(){}}};
  lg.options.plugins.legend.onClick(null,{datasetIndex:dsl.findIndex(d=>d._epa==='EPA1'&&!d._exp)},fake);
  T('clicking an EPA hides its line and dashed line together',dsl.every((d,i)=>d._epa==='EPA1'?vis[i]===false:vis[i]===true));

  // ── 21. v5.27: required picks follow what the resident can still be assessed on ──
  at(2026,9,26,13);
  const allEpa=EPA.map(e=>e.id),allPc=MS.filter(m=>m.cat==='PC').map(m=>m.id),allNpc=MS.filter(m=>m.cat!=='PC').map(m=>m.id);
  EPA.forEach(e=>CFG.enEpa[e.id]=true);MS.forEach(m=>CFG.enMs[m.id]=true);
  const mkRes=(id,locks,extra)=>{RES=RES.filter(r=>r.id!==id);RES.push({id,no:'',n:'測試'+id,y:'R2',grad:false,itemLocks:Object.fromEntries(locks.map(k=>[k,true])),cccLevels:{},cccHistory:[],ward:{ind:'',obs:'',er:''},...(extra||{})});};
  // walk the wizard like a teacher: pick what is required, score, save
  const walk=(resId,pick)=>{
    ALERTS.length=0;selEpa=[];selPcMs=[];selNpcMs=[];epaScores={};epaFb={};msScores={};embedImgType='';
    ['eipid','eimg-comment'].forEach(i=>document.getElementById(i).value='');
    document.getElementById('f-res').value=resId;document.getElementById('f-att').value='A99';curStep=0;
    const path=[];goStep(1);path.push(curStep);
    if(curStep===1){(pick.epa||[]).forEach(togEpa);(pick.pc||[]).forEach(togPc);(pick.npc||[]).forEach(togNpc);goStep(2);path.push(curStep);}
    if(curStep===2){selEpa.forEach(id=>epaScores[id]=3);goStep(3);path.push(curStep);}
    if(curStep===3){goStep(4);path.push(curStep);}
    const n=ASSESS.length;document.getElementById('f-overall-fb').value='回饋內容至少十個字以上喔';if(curStep===4)saveAssess(); // save button lives on step 5
    return{path,saved:ASSESS.length===n+1,rec:ASSESS[0]};
  };
  // 1) every EPA locked
  mkRes('SX1',allEpa);
  let rr=selRules('SX1');
  T('EPA all locked → EPA required 0 with reason',rr.epa.req===0&&rr.epa.why==='已全部完成'&&rr.pc.req===2&&rr.npc.req===2);
  let w=walk('SX1',{pc:allPc.slice(0,2),npc:allNpc.slice(0,2)});
  T('EPA all locked → EPA scoring step skipped, saves',w.path.join()==='1,3,4'&&w.saved&&Object.keys(w.rec.epaScores).length===0&&w.rec.epaAvg==null);
  T('step bar says skipped + why',document.getElementById('ws2-skip').textContent.includes('本次略過')&&document.getElementById('ws2-skip').textContent.includes('已全部完成'));
  goStep(1);T('EPA counter shows 0/0 + reason',document.getElementById('ec').textContent.includes('0/0')&&document.getElementById('ec').textContent.includes('已全部完成'));
  // 2) only one PC left
  mkRes('SX2',allPc.slice(1));
  rr=selRules('SX2');
  T('one PC available → PC required 1',rr.pc.req===1&&rr.pc.avail.join()===allPc[0]&&rr.pc.why==='已全部完成');
  w=walk('SX2',{epa:[allEpa[0]],pc:[],npc:allNpc.slice(0,2)});
  T('picking 0 of 1 PC is blocked',!w.saved&&curStep===1&&ALERTS.some(m=>m.includes('PC Milestone')&&m.includes('1 項')));
  w=walk('SX2',{epa:[allEpa[0]],pc:[allPc[0]],npc:allNpc.slice(0,2)});
  T('one PC picked → passes all steps, saves',w.path.join()==='1,2,3,4'&&w.saved&&w.rec.selPcMs.length===1);
  goStep(1);T('PC counter shows x/1 + reason',/\\/1（已全部完成）/.test(document.getElementById('pc-cnt').textContent));
  // 3) everything locked → straight to feedback; imaging card follows
  mkRes('SX3',[...allEpa,...allPc,...allNpc]);
  const card=document.getElementById('embed-img-card'),home=document.getElementById('embed-img-home'),alt=document.getElementById('embed-img-alt');
  card.parentNode=home;[home,alt].forEach(p=>p.appendChild=c=>{c.parentNode=p;});
  w=walk('SX3',{});
  T('all locked → jumps from step 1 to feedback, saves',w.path.join()==='4'&&w.saved&&w.rec.selMs.length===0&&w.rec.msPresRate==null);
  T('imaging card moved to feedback step',card.parentNode===alt);
  goStep(3);T('back from feedback skips empty steps',curStep===0);
  mkRes('SX4',[]);walk('SX4',{epa:[allEpa[0]],pc:allPc.slice(0,2),npc:allNpc.slice(0,2)});
  T('imaging card returns to Milestone step when it is not skipped',card.parentNode===home);
  // 4) this month's limits reached
  mkRes('SX5',[],{epaMonthLimits:Object.fromEntries(allEpa.map(k=>[k,1])),msMonthLimits:Object.fromEntries(allNpc.map(k=>[k,1]))});
  ASSESS.unshift({id:Date.now(),type:'ms',date:'2026-09-10',resId:'SX5',selEpa:allEpa,selMs:allNpc,selPcMs:[],selNpcMs:allNpc,epaScores:{}});
  rr=selRules('SX5');
  T('limits reached → reason "本月次數已滿"',rr.epa.req===0&&rr.epa.why==='本月次數已滿'&&rr.npc.req===0&&rr.pc.req===2);
  w=walk('SX5',{pc:allPc.slice(0,2)});
  T('limits reached → saves with PC only',w.path.join()==='1,3,4'&&w.saved&&w.rec.selNpcMs.length===0);
  // 5) switch removed: old flag ignored
  mkRes('SX6',allPc.slice(2),{msSelRelax:true});
  w=walk('SX6',{epa:[allEpa[0]],pc:[allPc[0]],npc:allNpc.slice(0,2)});
  T('old relax flag no longer lets teachers under-pick',!w.saved&&ALERTS.some(m=>m.includes('請選擇 2 項')));
  T('relax switch gone from the page',!html.includes('r-ms-relax')&&!html.includes('Milestone 選擇免強制'));
  // 6) statistics cope with evaluations without EPA / Milestones
  const bare=ASSESS.filter(a=>['SX1','SX3'].includes(a.resId));
  const RC3=Chart;const CF3=[];Chart=function(ctx,cfg){CF3.push(cfg);return{destroy(){}};};
  const jsE=[];const keepE=showJsError;showJsError=m=>jsE.push(m);let crash21='';
  try{
    renderDash();
    document.getElementById('ana-y').value='';document.getElementById('ana-r').value='SX3';renderAnalytics();
    document.getElementById('ana-r').value='';renderAnalytics();
    renderHistory();bare.forEach(a=>viewDet(a.id));renderMissing();
    getRes('SX3').grad=true;showGrad('SX3');getRes('SX3').grad=false;
  }catch(e){crash21=e.stack||e.message;}
  Chart=RC3;showJsError=keepE;
  const outs=['st-epa','dash-tbody','hist-tbody','ms-heatmap','cov-note','epa-prog'].map(i=>document.getElementById(i).innerHTML+document.getElementById(i).textContent).join('');
  T('stats pages render evaluations with no EPA/Milestones ('+crash21+jsE.join()+')',!crash21&&!jsE.length&&bare.length>=2);
  T('no NaN in stats output',!/NaN/.test(outs)&&!JSON.stringify(CF3.map(c=>c.data.datasets.map(d=>d.data))).includes('NaN'));
  RES=RES.filter(r=>!/^SX/.test(r.id));ASSESS=ASSESS.filter(a=>!/^SX/.test(a.resId));

  // ── 22. v5.28: monthly roster from Google Sheets (Apps Script) — attendings BY NAME ──
  const {makeGAS,gasSrc,setHook}=__GASX;
  const core=t=>t.slice(t.indexOf('// ==SCHED-CORE-BEGIN=='),t.indexOf('// ==SCHED-CORE-END=='));
  T('page and Apps Script share the identical parsing core',core(html).length>500&&core(html)===core(gasSrc));
  const attBy=n=>ATT.find(a=>a.n===n);
  const A_ZENG=attBy('曾孟元'),A_WANG=attBy('王鎮珄');
  T('fixture: system code 20 is 王鎮珄, not 曾孟元',A_WANG&&A_WANG.no==='20'&&A_ZENG&&A_ZENG.no!=='20');
  getRes('RG').grad=false;const rfNo=getRes('RF').no;
  const SC=[['','E',rfNo,'X','Y','','','','','',''],
            ['',nm('RE'),'',nm('RG'),'外院學員','','','','','',''],
            ['已填數量','0','0','0','0'],
            ['10/1','20','-','26','3','','1','','20','王鎮珄'],   // right side = old code table, must be ignored
            ['10/2','55','20','-','-','','2','','26','某人'],
            ['10/3','-','-','-','-'],
            ['10/15','26','-','-','-'],
            ['','白','白','夜','白'],
            ['自動-白','-','-','-','-']];
  const BT=[[],[],[]];const put2=(r,c,v)=>{(BT[r]=BT[r]||[])[c]=v;};
  put2(1,0,'日 期');put2(1,47,'醫師姓名');put2(1,49,'聯絡電話');put2(2,47,'主治醫師');
  [['20','曾孟元'],['26','王鎮珄(西園)'],['55','蔡行瀚'],['3','葉俊廷'],['',''],['','住院醫師'],['A',nm('RE')]].forEach((p,i)=>{put2(3+i,46,p[0]);put2(3+i,47,p[1]);if(p[0])put2(3+i,49,'PHONE');});
  for(let i=0;i<BT.length;i++)BT[i]=BT[i]||[];
  // pure core first
  const nt=ssParseNameTable(BT.map(r=>[...Array(60)].map((_,i)=>r[i]||'')));
  T('name table: codes from the 醫師姓名 table only, stops at the blank row',nt['20']==='曾孟元'&&nt['26']==='王鎮珄(西園)'&&!nt['A']&&Object.keys(nt).length===4);
  const res10=buildMonthSchedule({month:'2026-10',grid:SC,nameTable:nt,residents:RES,attendings:ATT});
  const d1=res10.dates['2026-10-01']||[],d2=res10.dates['2026-10-02']||[];
  T('October: code 20 = 曾孟元 (not system 20 = 王鎮珄)',d1.some(e=>e.resId==='RE'&&e.attId===A_ZENG.id)&&!d1.some(e=>e.resId==='RE'&&e.attId===A_WANG.id));
  T('王鎮珄(西園) matches 王鎮珄 by name',d1.some(e=>e.resId==='RG'&&e.attId===A_WANG.id));
  T('code-only resident column (empty name) uses row-1 code',d2.some(e=>e.resId==='RF'&&e.attId===A_ZENG.id));
  T('unknown attending skipped + recorded, never guessed',!d2.some(e=>e.resId==='RE')&&res10.skippedCodes.some(x=>x.code==='55'&&x.name==='蔡行瀚'&&x.n===1));
  T('unknown resident column skipped + recorded',res10.skippedRes.some(x=>x.label==='外院學員')&&!Object.values(res10.dates).flat().some(e=>e.attId===attBy('葉俊廷').id));
  T('only the sheet dates, empty day kept as empty',res10.days===4&&Array.isArray(res10.dates['2026-10-03'])&&res10.dates['2026-10-03'].length===0&&res10.first==='2026-10-01'&&res10.last==='2026-10-15');
  T('year from the source month',Object.keys(buildMonthSchedule({month:'2027-01',grid:[[],[],[],['1/5']],nameTable:{},residents:RES,attendings:ATT}).dates)[0]==='2027-01-05'
    &&Object.keys(buildMonthSchedule({month:'2026-12',grid:[[],[],[],['12/31'],['1/1']],nameTable:{},residents:RES,attendings:ATT}).dates).join()==='2026-12-31,2027-01-01');
  T('ROC title month',ssTitleMonth('雙和115-10急診值班表')==='2026-10');
  // Apps Script end-to-end on the emulator
  const OCT='https://docs.google.com/spreadsheets/d/oct',NOV='https://docs.google.com/spreadsheets/d/nov';
  const env={sheets:{[OCT]:{title:'雙和115-10急診值班表',tabs:{Shiftcard:SC,'班表':BT}}},deny:new Set([NOV]),props:{FB_PROJECT:'p',FB_API_KEY:'k',SYNC_TOKEN:'tok123'},reads:[]};
  const G=makeGAS(env);
  put('config','schedule',{data:{'2026-09-30':[{attId:'A99',resId:'RE'}],'2026-10-15':[{attId:'A99',resId:'RE'}],'2026-11-01':[{attId:'A88',resId:'RE'}]}});
  const cfg0=get('config','cfg')||{};cfg0.schedSrc={'2026-10':OCT,'2026-11':NOV};cfg0.schedHour=5;put('config','cfg',cfg0);
  at(2026,10,20,10);writes();
  let logs=G.syncMonths(['2026-10','2026-11'],'manual');
  const sch=get('config','schedule').data;
  T('sync writes October dates only; other dates untouched',sch['2026-09-30'][0].attId==='A99'&&sch['2026-11-01'][0].attId==='A88'&&sch['2026-10-15'][0].attId===A_WANG.id&&sch['2026-10-01'].some(e=>e.attId===A_ZENG.id));
  const w22=writes();
  T('one schedule write per month + one log write',w22.filter(x=>x.startsWith('PATCH config/schedule')).length===1&&w22.filter(x=>x.startsWith('PATCH config/schedLog')).length===1);
  T('log: month, title, days, entries, skipped codes',logs[0].ok&&logs[0].month==='2026-10'&&logs[0].days===4&&logs[0].titleMonth==='2026-10'&&logs[0].skippedCodes.some(x=>x.code==='55'));
  T('unshared sheet: log names the month',!logs[1].ok&&logs[1].error.includes('2026-11')&&logs[1].error.includes('沒有共用'));
  T('phone column never read',!env.reads.some(r=>r.tab==='班表'&&r.c<=50&&r.c+r.nc-1>=50&&r.r+r.nr-1>=4));
  T('log stored in config/schedLog',(get('config','schedLog').entries||[]).length===2);
  env.noScope=true;const lsc=G.syncMonths(['2026-10'],'manual');env.noScope=false;
  T('missing spreadsheets permission → says re-authorize, not "not shared"',!lsc[0].ok&&lsc[0].error.includes('授權不足')&&!lsc[0].error.includes('沒有共用'));
  // daily schedule: only at the configured hour, once a day, this month (+ next if set)
  env.deny.delete(NOV);env.sheets[NOV]={title:'雙和115-11急診值班表',tabs:{Shiftcard:[[],[],[],['11/1','20']],'班表':BT}};
  at(2026,10,20,4,30);T('before the hour → nothing',G.hourly()===null);
  at(2026,10,20,5,10);let hr=G.hourly();
  T('at the hour → this month + next month',hr&&hr.map(x=>x.month).join()==='2026-10,2026-11'&&hr.every(x=>x.ok));
  at(2026,10,20,5,40);T('same day → not again',G.hourly()===null);
  const cfg1=get('config','cfg');delete cfg1.schedSrc['2026-11'];cfg1.schedSrc['2026-10']=OCT;put('config','cfg',cfg1);
  at(2026,11,1,5,5);hr=G.hourly();
  T('new month without a URL → logged reminder; past month not re-read',hr.length===1&&hr[0].month==='2026-11'&&!hr[0].ok&&hr[0].error.includes('尚未設定'));
  writes();
  // web app: pass-code required
  const bad=G.doPost({postData:{contents:JSON.stringify({token:'nope',action:'sync'})}});
  T('wrong pass-code refused, nothing written',bad.ok===false&&writes().length===0);
  // ── v5.32: each month's sheet found in Drive by its title — no link to paste ──
  const DEC='https://docs.google.com/spreadsheets/d/dec',DEC2='https://docs.google.com/spreadsheets/d/dec2',TEACH='https://docs.google.com/spreadsheets/d/teach';
  env.sheets[DEC]={title:'雙和115-12急診值班表',tabs:{Shiftcard:[[],[],[],['12/1','20']],'班表':BT}};
  env.drive=[{name:'雙和115-12教學活動表',url:TEACH},{name:'Copy of 雙和115-12急診值班表',url:DEC2},{name:'雙和115-12急診值班表',url:DEC}];
  writes();let la=G.syncMonths(['2026-12'],'manual');
  T('auto-find: exact title only (not copies / other sheets), log says auto',la[0].ok&&la[0].src==='auto'&&la[0].title==='雙和115-12急診值班表');
  T('auto-find: link remembered in cfg.schedAuto (one write)',(get('config','cfg').schedAuto||{})['2026-12']===DEC&&writes().filter(x=>x.startsWith('PATCH config/cfg')).length===2);
  G.syncMonths(['2026-12'],'manual');
  T('auto-find: same link next time → no extra schedAuto write',writes().filter(x=>x.startsWith('PATCH config/cfg')).length===1);
  const cfgM=get('config','cfg');cfgM.schedSrc['2026-12']=OCT;put('config','cfg',cfgM);
  la=G.syncMonths(['2026-12'],'manual');
  T('a pasted link wins over the Drive search',la[0].src==='manual'&&la[0].title==='雙和115-10急診值班表');
  delete cfgM.schedSrc['2026-12'];put('config','cfg',cfgM);
  env.drive.push({name:'雙和115-12急診值班表',url:DEC2});writes();
  la=G.syncMonths(['2026-12'],'manual');
  T('two files with the same title → refused, never guessed',!la[0].ok&&la[0].error.includes('2 份')&&!writes().some(x=>x.startsWith('PATCH config/schedule')));
  env.drive.pop();
  at(2026,11,28,5,5);hr=G.hourly();
  T('hourly: next month found in Drive → synced with this month',hr.map(x=>x.month).join()==='2026-11,2026-12'&&hr[1].ok&&hr[1].src==='auto');
  env.drive=[];at(2026,11,29,5,5);hr=G.hourly();
  T('hourly: next month not out yet → quietly skipped (no error entry)',hr.length===1&&hr[0].month==='2026-11');
  env.drive=[{name:'雙和115-11急診值班表',url:NOV}];env.sheets[NOV]=env.sheets[NOV]||{title:'雙和115-11急診值班表',tabs:{Shiftcard:[[],[],[],['11/1','20']],'班表':BT}};
  at(2026,11,30,5,5);hr=G.hourly();
  T('hourly: this month with no pasted link → found by title',hr[0].month==='2026-11'&&hr[0].ok&&hr[0].src==='auto');
  env.drive=[];writes();
  // v5.32: no script properties to type — Firebase config read once from the public page; setup makes the pass-code
  const env2={sheets:{},deny:new Set(),props:{},reads:[],page:'<script>const FB_CONFIG={apiKey:"KEYX",authDomain:"x",projectId:"p"};</script>'};
  const G2=makeGAS(env2);G2.setup();
  T('setup: pass-code generated and shown once, Firebase config read from the page and remembered',env2.props.SYNC_TOKEN==='abcd1234ef567890abcd'&&env2.props.FB_PROJECT==='p'&&env2.props.FB_API_KEY==='KEYX'&&env2.pageReads===1&&String(env2.logged).includes('abcd1234ef567890abcd'));
  G2.setup();G2.doPost({postData:{contents:JSON.stringify({token:'abcd1234ef567890abcd',action:'ping'})}});
  T('setup again keeps the same pass-code; page not re-read',env2.props.SYNC_TOKEN==='abcd1234ef567890abcd'&&env2.pageReads===1);
  const env3={sheets:{},deny:new Set(),props:{},reads:[],page:'<html>nothing</html>'};let eSet='';
  try{makeGAS(env3).setup();}catch(e){eSet=e.message;}
  T('setup: no Firebase config on the page → clear error, no trigger',eSet.includes('FB_API_KEY')&&env3.triggers.length===0);
  T('setup installs one hourly trigger',(G.setup(),G.setup(),env.triggers.length===1&&env.triggers[0].fn==='hourly'));
  // admin page: paste a URL → immediate sync through the web app → schedule refreshed
  setHook(body=>G.doPost({postData:{contents:body}}));
  CFG.schedSrc={};CFG.schedHookUrl='https://script.google.com/macros/s/x/exec';saveSchedToken('tok123');
  at(2026,10,26,10);
  T('admin reminder when this month has no source',schedSrcWarn().level==='err');
  schedY=2026;schedMo=9;document.getElementById('ss-url').value=OCT;
  await addSchedSrc();writes();
  T('paste URL → synced now, months shown for confirmation',CFG.schedSrc['2026-10']===OCT&&document.getElementById('ss-result').innerHTML.includes('115-10')&&document.getElementById('ss-result').innerHTML.includes('10/1–10/15'));
  T('schedule on the page refreshed from the cloud',(SCHED['2026-10-01']||[]).some(e=>e.attId===A_ZENG.id));
  const hk1=CFG.schedHookUrl,au1=CFG.schedAuto;CFG.schedHookUrl='';CFG.schedAuto={};
  T('after the 25th, missing next month → gentle reminder (no sync program)',schedSrcWarn().level==='warn');
  CFG.schedHookUrl=hk1;CFG.schedAuto=au1;
  T('sync program set → no reminder to paste next month (it is found by title)',schedSrcWarn()===null);
  CFG.schedSrc['2026-11']=NOV;T('both months set → no reminder',schedSrcWarn()===null);
  // page: an auto-found month shows as found, no red warning, no paste needed
  const src0=CFG.schedSrc,au0=CFG.schedAuto;CFG.schedSrc={};CFG.schedAuto={'2026-10':OCT};schedY=2026;schedMo=9;renderSchedSrc();
  T('page: auto-found month shown, no warning',schedSrcWarn()===null&&document.getElementById('ss-cur').innerHTML.includes('自動找到')&&document.getElementById('ss-cur').innerHTML.includes('雙和115-10急診值班表'));
  CFG.schedAuto={};renderSchedSrc();
  T('page: not found yet → red warning names the expected file title',schedSrcWarn().level==='err'&&schedSrcWarn().msg.includes('雙和115-10急診值班表'));
  CFG.schedSrc=src0;CFG.schedAuto=au0;renderSchedSrc();
  env.sheets[OCT].title='雙和115-09急診值班表';await syncSchedMonth('2026-10');writes();
  T('title month ≠ configured month → red warning',document.getElementById('ss-result').innerHTML.includes('不同'));
  env.sheets[OCT].title='雙和115-10急診值班表';
  // the sync saved October's code→name table in config/cfg, and the page picked it up
  T('sync stores the month’s name table (cfg.schedNames)',(get('config','cfg').schedNames||{})['2026-10']?.['20']==='曾孟元'&&(CFG.schedNames||{})['2026-10']?.['20']==='曾孟元');
  // manual paste: no name-table box; the synced table matches attendings by name; Shiftcard block → names row
  // codes row has an unknown code (X) → only the names row can identify all three residents
  const block=[['','E',rfNo,'X'],['',nm('RE'),nm('RF'),nm('RG')],['10/1','20','-','26']].map(r=>r.join('\\t')).join('\\n');
  document.getElementById('sched-paste').value=block;CFG.schedNames={...(CFG.schedNames||{}),'2026-10':{'20':'曾孟元','26':'王鎮珄(西園)'}};
  delete SCHED['2026-10-01'];parsePaste();
  T('manual paste uses the names row + name table: 20 → 曾孟元, 26 → 王鎮珄',(SCHED['2026-10-01']||[]).some(e=>e.resId==='RE'&&e.attId===A_ZENG.id)&&(SCHED['2026-10-01']||[]).some(e=>e.resId==='RG'&&e.attId===A_WANG.id)&&document.getElementById('paste-result').innerHTML.includes('以姓名對應'));
  const savedNames=CFG.schedNames;CFG.schedNames={};delete SCHED['2026-10-01'];parsePaste();
  T('month never synced: system codes + red warning',(SCHED['2026-10-01']||[]).some(e=>e.resId==='RE'&&e.attId===A_WANG.id)&&document.getElementById('paste-result').innerHTML.includes('還沒有醫師姓名表'));
  CFG.schedNames=savedNames;
  await autoSync();writes();

  // ── v5.29: quick-fill keeps the shift date; date ↔ schedule reminder; monthly sheet link on the schedule page ──
  isAdmin=false;CONFIRM=true;at(2026,10,29,10,30);
  SCHED['2026-10-28']=[{attId:'A99',resId:'RE'}];SCHED['2026-10-29']=[];
  ASSESS=ASSESS.filter(a=>!(a.attId==='A99'&&a.resId==='RE'&&a.date>='2026-10-20'));
  navToAssess('A99','RE','2026-10-28');
  T('未填答名單「填寫」keeps the shift date (was reset to today)',document.getElementById('f-date').value==='2026-10-28'&&document.getElementById('f-res').value==='RE');
  quickAssessOnDate('A99','RE','2026-10-28');
  T('pending-card button keeps the shift date, no delay',document.getElementById('f-date').value==='2026-10-28');
  nav('assess');document.getElementById('f-att').value='A99';document.getElementById('f-res').value='RE';onAttChange();
  T('picking the resident at 10:30 → last night’s unfilled shift',document.getElementById('f-date').value==='2026-10-28'&&document.getElementById('f-date-check').innerHTML.includes('✅'));
  fDateAuto=false;document.getElementById('f-date').value='2026-10-29';onAttChange();
  const chk=document.getElementById('f-date-check').innerHTML;
  T('wrong date → red warning with one-tap fix',chk.includes('⚠')&&chk.includes('改成 10/28'));
  setShiftDate('2026-10-28');
  T('one-tap fix sets the shift date',document.getElementById('f-date').value==='2026-10-28'&&document.getElementById('f-date-check').innerHTML.includes('✅'));
  let asked=0;const conf0=confirm;confirm=()=>{asked++;return CONFIRM;};
  document.getElementById('f-date').value='2026-10-29';dateAsked='';CONFIRM=false;v0();v0();
  T('leaving step 1 asks once; 取消 keeps the date',asked===1&&document.getElementById('f-date').value==='2026-10-29');
  document.getElementById('f-date').value='2026-10-30';CONFIRM=true;v0();
  T('確定 → changed to the owed shift',asked===2&&document.getElementById('f-date').value==='2026-10-28');
  confirm=conf0;
  const saveNow=()=>{const n=ASSESS.length;document.getElementById('f-overall-fb').value='病史詢問完整，鑑別診斷可再加強';document.getElementById('embed-img-enabled').checked=false;selEpa=[];selPcMs=[];selNpcMs=[];saveAssess();return ASSESS.length>n;};
  T('saved',saveNow());
  T('thank-you page names the completed shift',document.getElementById('ty-shift').innerHTML.includes('已完成：10/28'));
  T('shift no longer pending',!getPendingDates('A99').some(p=>p.date==='2026-10-28'&&p.resIds.includes('RE')));
  nav('assess');document.getElementById('f-att').value='A99';document.getElementById('f-res').value='RE';fDateAuto=false;document.getElementById('f-date').value='2026-10-25';onAttChange();
  T('no owed shift left → neutral note, not red',document.getElementById('f-date-check').innerHTML.includes('ℹ')&&!document.getElementById('f-date-check').innerHTML.includes('⚠'));
  saveNow();
  T('off-schedule save → thank-you page warns',document.getElementById('ty-shift').innerHTML.includes('⚠'));
  // monthly sheet link lives on the schedule page, for the month on screen
  isAdmin=true;const LINK='https://docs.google.com/spreadsheets/d/oct/edit';CFG.schedSrc={'2026-10':LINK};CFG.schedAuto={};
  schedY=2026;schedMo=10;renderSched();
  T('schedule page: month without a link says so',document.getElementById('ss-title').textContent==='2026年11月'&&document.getElementById('ss-cur').innerHTML.includes('還沒'));
  schedMo=9;renderSched();
  T('schedule page: this month’s link shown',document.getElementById('ss-cur').innerHTML.includes(LINK));
  document.getElementById('ss-url').value=LINK;addSchedSrc();
  T('same link again → no re-save',document.getElementById('ss-result').innerHTML.includes('已經是'));
  CONFIRM=false;document.getElementById('ss-url').value='https://docs.google.com/spreadsheets/d/other/edit';addSchedSrc();
  T('replacing a link asks first (取消 keeps the old one)',CFG.schedSrc['2026-10']===LINK);
  CONFIRM=true;isAdmin=false;

  // ── v5.30: say plainly when automatic schedule sync isn't set up ──
  isAdmin=true;const hook0=CFG.schedHookUrl;let tok0='';try{tok0=localStorage.getItem(SCHED_TOKEN_KEY)||'';}catch(e){}
  CFG.schedHookUrl='';renderSched();
  T('no sync program → red "自動同步尚未啟用"',document.getElementById('ss-setup').innerHTML.includes('尚未啟用'));
  document.getElementById('ss-url').value='https://docs.google.com/spreadsheets/d/nov/edit';schedMo=10;addSchedSrc();
  T('saving a link without the sync program says nothing was fetched',document.getElementById('ss-result').innerHTML.includes('還沒抓班表'));
  CFG.schedHookUrl='https://script.google.com/macros/s/x/exec';saveSchedToken('');renderSched();
  T('sync program set, no pass-code on this device → info note',document.getElementById('ss-setup').innerHTML.includes('通關碼'));
  saveSchedToken('tok');renderSched();
  T('fully set up → no setup note',document.getElementById('ss-setup').innerHTML==='');
  const f0=global.fetch;global.fetch=async()=>({ok:true,status:200,json:async()=>{throw new Error('Unexpected token <');}});
  let em='';try{await callSchedHook({action:'ping'});}catch(e){em=e.message;}
  T('web app returns a login page → actionable message',em.includes('所有人'));
  global.fetch=f0;CFG.schedHookUrl=hook0;saveSchedToken(tok0);delete CFG.schedSrc['2026-11'];isAdmin=false;

  // ── v5.31: teacher departure keeps evaluations, leaves pickers and reminders ──
  isAdmin=true;CONFIRM=true;at(2026,11,2,10);
  const dep=ATT.find(a=>a.id==='A99');
  SCHED['2026-11-01']=[{attId:'A99',resId:'RE'},{attId:'A88',resId:'RF'}];
  ASSESS.unshift({id:9901,type:'ms',date:'2026-10-20',resId:'RE',resName:nm('RE'),attId:'A99',attName:dep.n,selEpa:[],epaScores:{},msItems:{}});
  const nAss=ASSESS.filter(a=>a.attId==='A99').length;
  T('before: departed-to-be shows in reminders',getPendingInRange('2026-11-01','2026-11-01').some(e=>e.attId==='A99'));
  setAttLeft('A99',true);
  T('marked left with date',dep.left===true&&dep.leftAt==='2026-11-02');
  T('evaluations kept',ASSESS.filter(a=>a.attId==='A99').length===nAss);
  T('not in 未填答名單 / 提醒',!getPendingInRange('2026-11-01','2026-11-01').some(e=>e.attId==='A99')&&getPendingInRange('2026-11-01','2026-11-01').some(e=>e.attId==='A88'));
  T('no pending list for a departed attending',getPendingDates('A99').length===0);
  const optVals=id=>{const sel=document.getElementById(id);return (sel._opts||[]).map(o=>o.value);};
  T('identity picker hides departed',!document.getElementById('att-sel-grid').innerHTML.includes("selAtt('A99')")||(showAttSel(),!document.getElementById('att-sel-grid').innerHTML.includes("selAtt('A99')")));
  currentAttId=null;selAtt('A99');
  T('cannot pick a departed identity',currentAttId===null);
  renderAtt();
  T('management page lists departed separately with restore',document.getElementById('att-tbody').innerHTML.includes('已離職（')&&document.getElementById('att-tbody').innerHTML.includes("setAttLeft('A99',false)"));
  await autoSync();
  T('departure synced to the cloud',get('attendings','A99').left===true);
  CONFIRM=false;const nAtt=ATT.length;delAtt('A88');
  T('delete with evaluations offers departure instead (取消 = no change)',ATT.length===nAtt||!ASSESS.some(a=>a.attId==='A88'));
  CONFIRM=true;setAttLeft('A99',false);
  T('restore',!dep.left&&!dep.leftAt&&getPendingInRange('2026-11-01','2026-11-01').some(e=>e.attId==='A99'));
  ASSESS=ASSESS.filter(a=>a.id!==9901);isAdmin=false;

  console.log((fail?'❌':'✅')+' '+pass+' passed, '+fail+' failed');
  process.exitCode=fail?1:0;
})().catch(e=>{console.log('❌ CRASH',e&&e.stack||e);process.exitCode=1;});
`;
eval(js);
