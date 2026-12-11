// ANDYMINE – servidor dedicado (WebSocket)
// Nadie hace de anfitrión: el servidor guarda los cambios del mundo y reenvía a los jugadores.
// Cada jugador entra con su propio internet.
// Los mobs, los ítems del suelo y las dimensiones los simula cada cliente (el servidor no genera terreno);
// el servidor se encarga de bloques, posiciones, chat, skins, golpes y de dormir entre todos.
const http = require('http');
const fs = require('fs');
const path = require('path');
const { WebSocketServer } = require('ws');

const PORT = +process.env.PORT || 3000;
const NAME = (process.env.SERVER_NAME || 'ANDYMINE').slice(0, 24);
const MOTD = (process.env.MOTD || 'Servidor dedicado').slice(0, 60);
const SEED = String(process.env.SEED || 'andymine');
const SIZE = +process.env.WORLD_SIZE || 320;          // 192, 320, 720 o 1024
const MODE = process.env.GAMEMODE === 'creative' ? 'creative' : 'survival';
const MAXP = +process.env.MAX_PLAYERS || 16;
const SAVE = path.join(process.env.DATA_DIR || __dirname, 'world.json');
const STALE_MS = 20000;                                // sin señales de un jugador -> se le saca

// ---- estado del mundo ----
let edits = new Map();            // índice de bloque -> [bloque, agua, lava]
let lastPos = {};                 // última posición por nombre
let tod0 = Math.random(), t0 = Date.now(), dirty = false;
try {
  const d = JSON.parse(fs.readFileSync(SAVE, 'utf8'));
  if (d.seed === SEED && d.size === SIZE) {
    edits = new Map(d.edits); lastPos = d.lastPos || {};
    tod0 = d.tod || tod0;
    console.log('Mundo cargado:', edits.size, 'bloques modificados');
  }
} catch (_) {}
function save() {
  if (!dirty) return; dirty = false;
  const tod = (tod0 + (Date.now() - t0) / 1000 / 1200) % 1;
  try { fs.writeFileSync(SAVE, JSON.stringify({ seed: SEED, size: SIZE, tod, lastPos, edits: [...edits] })); } catch (e) { console.error('No se pudo guardar:', e.message); }
}
setInterval(save, 20000);
for (const sg of ['SIGINT', 'SIGTERM']) process.on(sg, () => { dirty = true; save(); process.exit(0); });

// ---- http (también sirve el juego si pones ANDYMINE-O.html junto al servidor) ----
const server = http.createServer((req, res) => {
  if (req.url === '/health') { res.writeHead(200); return res.end('ok'); }
  const f = [process.env.GAME_FILE, 'ANDYMINE-SERV2.html', 'ANDYMINE-O.html', 'index.html']
    .filter(Boolean).map(n => path.join(__dirname, n)).find(n => fs.existsSync(n));
  if (f) { res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }); return fs.createReadStream(f).pipe(res); }
  res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end('Servidor ANDYMINE activo. Jugadores: ' + players.size + '/' + MAXP);
});
const wss = new WebSocketServer({ server, maxPayload: 4 * 1024 * 1024 });

// ---- jugadores ----
const players = new Map();        // id -> { ws, name, seen, sl, dim }
const skins = new Map();          // id -> skin (data:image/png;base64,...)
const okSkin = d => typeof d === 'string' && d.startsWith('data:image/png;base64,') && d.length < 30000;
let lastSl = '';
// dormir entre todos: cuando todos los jugadores (los que no están en otra dimensión) duermen, pasa la noche
function checkSleep() {
  const act = [...players.values()].filter(p => !p.dim);
  if (!act.length) { lastSl = ''; return; }
  const n = act.filter(p => p.sl).length, c = n + '/' + act.length;
  if (n && n === act.length) {
    tod0 = 0.02; t0 = Date.now(); dirty = true;
    bc({ t: 'night' }); for (const p of players.values()) p.sl = false; lastSl = '';
  } else if (c !== lastSl) { lastSl = c; if (n) bc({ t: 'slc', x: 'Durmiendo: ' + c }); }
}
let nextId = 1;
const okName = n => /^[A-Za-z0-9_]{3,16}$/.test(n);
const tx = (ws, m) => { if (ws.readyState === 1) ws.send(JSON.stringify(m)); };
const bc = (m, notId) => { const s = JSON.stringify(m); for (const [id, p] of players) if (id !== notId && p.ws.readyState === 1) p.ws.send(s); };
const say = t => bc({ t: 'c', x: t });
const num = v => (typeof v === 'number' && isFinite(v)) ? v : 0;

function drop(id) {
  const p = players.get(id); if (!p) return;
  players.delete(id); skins.delete(id);
  try { p.ws.terminate(); } catch (_) {}
  bc({ t: 'bye', id });
  checkSleep();
  say(p.name + ' salió');
  console.log('salió', p.name, '·', players.size, 'jugadores');
}

wss.on('connection', ws => {
  let id = null;
  const first = setTimeout(() => { if (!id) ws.terminate(); }, 15000);
  ws.on('message', raw => {
    let m; try { m = JSON.parse(raw); } catch (_) { return; }
    if (!m || typeof m.t !== 'string') return;
    if (!id) {
      if (m.t === 'q') { tx(ws, { t: 'info', n: NAME, m: MOTD, p: players.size, x: MAXP }); setTimeout(() => ws.close(), 300); return; }
      if (m.t !== 'hello') return;
      const name = String(m.n || '');
      if (!okName(name)) { tx(ws, { t: 'no' }); return; }
      // si la misma cuenta vuelve a entrar y su conexión vieja ya está muerta, se reemplaza
      for (const [oid, p] of players) if (p.name.toLowerCase() === name.toLowerCase()) {
        if (Date.now() - p.seen > 3500) drop(oid); else { tx(ws, { t: 'no' }); return; }
      }
      if (players.size >= MAXP) { tx(ws, { t: 'full' }); return; }
      clearTimeout(first);
      id = 'p' + (nextId++);
      players.set(id, { ws, name, seen: Date.now() });
      const e = []; for (const [i, v] of edits) e.push(i, v[0], v[1], v[2]);
      tx(ws, { t: 'init', n: NAME, seed: SEED, w: SIZE, v: 3, e, tod: (tod0 + (Date.now() - t0) / 1000 / 1200) % 1, g: MODE, sp: null, pp: lastPos[name] || null });
      for (const [sid, d] of skins) tx(ws, { t: 'skin', id: sid, d });   // skins de los que ya estaban
      say(name + ' entró');
      console.log('entró', name, '·', players.size, 'jugadores');
      return;
    }
    const me = players.get(id); if (!me) return;
    me.seen = Date.now();
    switch (m.t) {
      case 'p': {                       // posición / pose
        lastPos[me.name] = [Math.round(num(m.x) * 100) / 100, Math.round(num(m.y) * 100) / 100, Math.round(num(m.z) * 100) / 100];
        const sl = !!m.sl; if (sl !== !!me.sl) { me.sl = sl; checkSleep(); }
        bc({ ...m, t: 'p', id, n: me.name }, id); break;
      }
      case 'b': {                       // bloques cambiados
        if (!Array.isArray(m.a) || m.a.length % 4) return;
        const lim = SIZE * SIZE * 96;
        for (let k = 0; k < m.a.length; k += 4) {
          const i = m.a[k] | 0; if (i < 0 || i >= lim) continue;
          edits.set(i, [m.a[k + 1] | 0, m.a[k + 2] | 0, m.a[k + 3] | 0]);
        }
        dirty = true; bc({ t: 'b', a: m.a }, id); break;
      }
      case 'h': {                       // golpe a otro jugador
        const to = players.get(m.to); if (to) tx(to.ws, { t: 'h', to: m.to, d: num(m.d), kx: num(m.kx), kz: num(m.kz) }); break;
      }
      case 'c': {                       // chat
        const x = String(m.x || '').slice(0, 120); if (!x) return;
        say(m.s ? '» ' + me.name + ' ' + x.slice(0, 60) : me.name + ': ' + x); break;
      }
      case 'skin': {                    // skin del jugador (se reenvía con su id de servidor)
        if (m.d !== null && !okSkin(m.d)) return;
        if (m.d) skins.set(id, m.d); else skins.delete(id);
        bc({ t: 'skin', id, d: m.d || null }, id); break;
      }
      case 'dim': me.dim = !!m.v; me.sl = false; checkSleep(); break;   // está en el Nether: no cuenta para dormir
      case 'ka': break;                 // solo mantiene viva la conexión
      case 'leave': drop(id); break;
    }
  });
  ws.on('close', () => { clearTimeout(first); if (id) drop(id); });
  ws.on('error', () => { if (id) drop(id); });
});

// jugadores que dejaron de dar señales (error, sin internet...) desaparecen del servidor
setInterval(() => {
  const now = Date.now();
  for (const [id, p] of players) if (now - p.seen > STALE_MS) { console.log('sin señales:', p.name); drop(id); }
  bc({ t: 'ka' });
}, 2000);

server.listen(PORT, () => console.log(`ANDYMINE "${NAME}" en el puerto ${PORT} · mundo ${SIZE}x${SIZE} · semilla "${SEED}" · ${MODE}`));
