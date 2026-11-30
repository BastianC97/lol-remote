// server.js — Servidor que corre en tu PC.
// El celular habla con este servidor, y este servidor habla con el cliente de LoL.
//
//   Celular  --HTTP-->  server.js (tu PC, puerto 3000)  --HTTPS-->  Cliente LoL (LCU)

const express = require('express');
const path = require('path');
const crypto = require('crypto');
const lcu = require('./lcu');
const config = require('./config');
const setup = require('./setup');
const notifier = require('./notifier');
const live = require('./live');
const chat = require('./chat');

const PORT = Number(process.env.PORT) || 3000;
const cfg = config.load();

const app = express();
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

// Página de configuración con el QR (solo se puede abrir desde el mismo PC)
setup.mount(app, { cfg, port: PORT });

// ---------- Seguridad: código secreto ----------
// El código va dentro del QR. Sin él no se puede usar la API.
function sameSecret(a, b) {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}
app.use('/api', (req, res, next) => {
  const given = String(req.get('x-pin') || req.query.pin || '').trim();
  if (sameSecret(given, cfg.token)) return next();
  res.status(401).json({ error: 'Código incorrecto. Vuelve a escanear el QR.' });
});

// Envuelve los handlers para no repetir try/catch
const handle = (fn) => async (req, res) => {
  try {
    res.json(await fn(req));
  } catch (err) {
    const notFound = err.message === 'LCU_NOT_FOUND' || err.code === 'ECONNREFUSED';
    res.status(notFound ? 503 : 500).json({
      error: notFound ? 'No encuentro el cliente de LoL. ¿Está abierto?' : err.message,
    });
  }
};

// Hace una acción en la LCU y lanza error si el cliente la rechaza
async function act(method, endpoint, body) {
  const r = await lcu.request(method, endpoint, body);
  if (r.status >= 400) {
    const info = r.json();
    throw new Error(info?.message || `El cliente respondió ${r.status}`);
  }
  return { ok: true };
}

// ---------- Estado general ----------
// El celular consulta esto cada segundo.
app.get('/api/state', handle(async () => {
  let phase;
  try {
    phase = await lcu.get('/lol-gameflow/v1/gameflow-phase');
  } catch {
    return { connected: false };
  }
  if (phase === null) return { connected: false };

  const state = { connected: true, phase };
  const flow = await lcu.get('/lol-gameflow/v1/session');
  state.gameMode = flow?.gameData?.queue?.gameMode || null;
  state.queueName = flow?.gameData?.queue?.description || null;

  if (phase === 'Lobby') {
    const lobby = await lcu.get('/lol-lobby/v2/lobby');
    const invites = await lcu.get('/lol-lobby/v2/lobby/invitations').catch(() => null);
    if (lobby) state.lobby = await summarizeLobby(lobby, invites || []);
  }

  if (phase === 'Matchmaking') {
    const s = await lcu.get('/lol-matchmaking/v1/search');
    state.search = s && { timeInQueue: s.timeInQueue, estimatedQueueTime: s.estimatedQueueTime };
  }

  if (phase === 'ReadyCheck') {
    const rc = await lcu.get('/lol-matchmaking/v1/ready-check');
    state.readyCheck = rc && { state: rc.state, playerResponse: rc.playerResponse, timer: rc.timer };
  }

  if (phase === 'ChampSelect') {
    const s = await lcu.get('/lol-champ-select/v1/session');
    if (s) state.champSelect = summarizeSession(s);
    const page = await lcu.get('/lol-perks/v1/currentpage');
    state.currentRunePageId = page?.id ?? null;
  }

  return state;
}));

// Lobby: integrantes, dueño, invitaciones y líneas
const summonerNames = new Map(); // puuid/summonerId -> { name, tag }
async function whoIs(m) {
  if (m.gameName) return { name: m.gameName, tag: m.gameTag || m.tagLine || '' };
  const key = String(m.puuid || m.summonerId || '');
  if (!key) return { name: m.summonerName || '', tag: '' };
  if (!summonerNames.has(key)) {
    const s = m.puuid
      ? await lcu.get(`/lol-summoner/v2/summoners/puuid/${encodeURIComponent(m.puuid)}`).catch(() => null)
      : await lcu.get(`/lol-summoner/v1/summoners/${m.summonerId}`).catch(() => null);
    summonerNames.set(key, { name: s?.gameName || s?.displayName || m.summonerName || '', tag: s?.tagLine || '' });
  }
  return summonerNames.get(key);
}

async function summarizeLobby(l, invites) {
  const meM = l.localMember || {};
  const pos = (v) => (v && v !== 'UNSELECTED' ? v : '');
  const members = [];
  for (const m of l.members || []) {
    const who = await whoIs(m);
    members.push({
      name: who.name,
      tag: who.tag,
      icon: m.summonerIconId || 0,
      isMe: m.puuid ? m.puuid === meM.puuid : m.summonerId === meM.summonerId,
      isLeader: !!m.isLeader,
      first: pos(m.firstPositionPreference),
      second: pos(m.secondPositionPreference),
    });
  }
  const owner = members.find((m) => m.isLeader);
  return {
    // El cliente avisa si este modo usa selección de línea
    canPickPositions: !!l.gameConfig?.showPositionSelector,
    queueId: l.gameConfig?.queueId || 0,
    isLeader: !!meM.isLeader,
    canInvite: !!(meM.isLeader || meM.allowedInviteOthers),
    owner: owner ? (owner.isMe ? 'Tú' : owner.name) : '',
    maxSize: l.gameConfig?.maxLobbySize || 5,
    first: pos(meM.firstPositionPreference),
    second: pos(meM.secondPositionPreference),
    members,
    // Invitaciones enviadas que siguen esperando respuesta
    pending: (invites || [])
      .filter((i) => i.state === 'Pending')
      .map((i) => ({ summonerId: i.toSummonerId, puuid: i.toPuuid || '', name: i.toSummonerName || '' })),
  };
}

// Reduce la sesión de selección (muy grande) a lo que la web necesita
function summarizeSession(s) {
  const me = s.localPlayerCellId;
  const actions = (s.actions || []).flat();

  // Acción que está activa AHORA para mí (mi turno de pick o ban)
  const active = actions.find((a) => a.actorCellId === me && a.isInProgress && !a.completed);
  // Mi pick pendiente (sirve para "hoverear" antes de que sea mi turno)
  const pendingPick = actions.find((a) => a.actorCellId === me && a.type === 'pick' && !a.completed);

  const bans = { ally: [], enemy: [] };
  for (const a of actions) {
    if (a.type === 'ban' && a.completed && a.championId) {
      (a.isAllyAction ? bans.ally : bans.enemy).push(a.championId);
    }
  }
  // Algunos modos llenan s.bans directamente
  if (!bans.ally.length && s.bans?.myTeamBans) bans.ally = s.bans.myTeamBans.filter(Boolean);
  if (!bans.enemy.length && s.bans?.theirTeamBans) bans.enemy = s.bans.theirTeamBans.filter(Boolean);

  const mapPlayer = (p) => ({
    cellId: p.cellId,
    isMe: p.cellId === me,
    name: p.gameName || p.summonerName || '',
    position: p.assignedPosition || '',
    championId: p.championId || 0,
    intentId: p.championPickIntent || 0,
    spell1Id: p.spell1Id,
    spell2Id: p.spell2Id,
  });

  const mine = (s.myTeam || []).find((p) => p.cellId === me);

  // Intercambios que ofrece el cliente (cada modo usa los suyos):
  //  - trades:          cambiar campeón con un aliado (ARAM, Draft después de elegir)
  //  - pickOrderSwaps:  cambiar el orden de pick
  //  - positionSwaps:   cambiar de rol
  // state: AVAILABLE (se puede pedir), SENT (lo pedí yo), RECEIVED (me lo pidieron), BUSY, INVALID...
  const swaps = [];
  for (const [kind, list] of [['trades', s.trades], ['swaps', s.pickOrderSwaps], ['position-swaps', s.positionSwaps]]) {
    for (const t of list || []) {
      if (['AVAILABLE', 'SENT', 'RECEIVED'].includes(t.state)) {
        swaps.push({ kind, id: t.id, cellId: t.cellId, state: t.state });
      }
    }
  }

  return {
    timerPhase: s.timer?.phase,                       // PLANNING, BAN_PICK, FINALIZATION
    timeLeftMs: s.timer?.adjustedTimeLeftInPhase ?? 0,
    myTeam: (s.myTeam || []).map(mapPlayer),
    theirTeam: (s.theirTeam || []).map(mapPlayer),
    bans,
    myTurn: active ? { id: active.id, type: active.type, championId: active.championId } : null,
    pendingPickId: pendingPick?.id ?? null,
    mySpells: mine ? [mine.spell1Id, mine.spell2Id] : [0, 0],
    myChampionId: mine?.championId || 0,
    // ¿Este modo me deja elegir/banear con la grilla? (ARAM, por ejemplo, no)
    hasActions: actions.some((a) => a.actorCellId === me && !a.completed),
    // ARAM y modos aleatorios: banca y reroll
    bench: s.benchEnabled ? (s.benchChampions || []).map((b) => b.championId).filter(Boolean) : null,
    allowRerolling: !!s.allowRerolling,
    rerollsRemaining: s.rerollsRemaining ?? 0,
    swaps,
  };
}

// ---------- Datos estáticos (campeones, hechizos, runas) ----------
let championCache = null;
app.get('/api/champions', handle(async () => {
  if (!championCache) {
    const all = await lcu.get('/lol-game-data/assets/v1/champion-summary.json');
    championCache = (all || [])
      .filter((c) => c.id > 0)
      .map((c) => ({ id: c.id, name: c.name }))
      .sort((a, b) => a.name.localeCompare(b.name));
  }
  // Solo existen durante la selección de campeón
  const pickable = await lcu.get('/lol-champ-select/v1/pickable-champion-ids').catch(() => null);
  const bannable = await lcu.get('/lol-champ-select/v1/bannable-champion-ids').catch(() => null);

  // El cliente trae dos versiones de algunos campeones (normal y LoL Classic)
  // con el mismo nombre. Dejamos una sola: la que se puede elegir en esta
  // partida; si no hay info, la de ID más bajo (la versión normal).
  const pickSet = new Set(pickable || []);
  const banSet = new Set(bannable || []);
  const score = (c) => (pickSet.has(c.id) ? 2 : 0) + (banSet.has(c.id) ? 1 : 0);
  const byName = new Map();
  for (const c of championCache) {
    const key = c.name.toLowerCase();
    const prev = byName.get(key);
    if (!prev || score(c) > score(prev) || (score(c) === score(prev) && c.id < prev.id)) {
      byName.set(key, c);
    }
  }
  const champions = [...byName.values()].sort((a, b) => a.name.localeCompare(b.name));

  return { champions, pickable, bannable };
}));

let spellCache = null;
app.get('/api/spells', handle(async () => {
  if (!spellCache) {
    const all = await lcu.get('/lol-game-data/assets/v1/summoner-spells.json');
    spellCache = (all || [])
      .filter((s) => s.id > 0 && s.gameModes?.length)
      .map((s) => ({ id: s.id, name: s.name, iconPath: s.iconPath, gameModes: s.gameModes }));
  }
  return spellCache;
}));

app.get('/api/runes', handle(async () => {
  const pages = (await lcu.get('/lol-perks/v1/pages')) || [];
  return pages
    .filter((p) => p.isValid !== false)
    .map((p) => ({ id: p.id, name: p.name, isActive: p.isActive }));
}));

// Proxy de imágenes del cliente (íconos de campeones y hechizos)
app.get('/api/img', async (req, res) => {
  const p = String(req.query.p || '');
  if (!p.startsWith('/lol-game-data/assets/')) return res.status(400).end();
  try {
    const r = await lcu.request('GET', p);
    if (r.status !== 200) return res.status(r.status).end();
    res.set('Content-Type', r.headers['content-type'] || 'image/png');
    res.set('Cache-Control', 'public, max-age=86400');
    res.send(r.buffer);
  } catch {
    res.status(503).end();
  }
});

// ---------- Acciones ----------
app.post('/api/accept', handle(() => act('POST', '/lol-matchmaking/v1/ready-check/accept')));
app.post('/api/decline', handle(() => act('POST', '/lol-matchmaking/v1/ready-check/decline')));
app.post('/api/queue/start', handle(() => act('POST', '/lol-lobby/v2/lobby/matchmaking/search')));
app.post('/api/queue/stop', handle(() => act('DELETE', '/lol-lobby/v2/lobby/matchmaking/search')));

// ---------- Modos de juego y lobby ----------
// Grupos para mostrar las colas como en el cliente
function queueGroup(q) {
  if (q.category === 'VersusAi') return 'bots';
  if (q.isRanked) return 'ranked';
  if (q.gameMode === 'CLASSIC' || q.gameMode === 'SWIFTPLAY') return 'normal';
  return 'special'; // ARAM, Arena, URF, modos rotativos...
}

app.get('/api/queues', handle(async () => {
  const all = (await lcu.get('/lol-game-queues/v1/queues')) || [];
  const seen = new Set();
  return all
    .filter((q) => q.id > 0
      && q.queueAvailability === 'Available'
      && q.category !== 'Custom'
      && q.gameMode !== 'TFT' && !/^TFT/i.test(q.gameMode || '')
      && q.gameMode !== 'TUTORIAL' && !/tutorial/i.test(q.type || ''))
    .map((q) => ({
      id: q.id,
      name: q.description || q.name || q.shortName || `Cola ${q.id}`,
      detail: q.detailedDescription || '',
      group: queueGroup(q),
      gameMode: q.gameMode,
    }))
    // Algunas colas vienen repetidas con el mismo nombre: dejar una
    .filter((q) => (seen.has(q.name) ? false : seen.add(q.name)))
    .sort((a, b) => a.name.localeCompare(b.name));
}));

// Crear lobby o cambiar el modo del lobby actual: { queueId }
app.post('/api/lobby', handle((req) => {
  const queueId = Number(req.body?.queueId);
  if (!Number.isInteger(queueId) || queueId <= 0) throw new Error('Modo inválido');
  return act('POST', '/lol-lobby/v2/lobby', { queueId });
}));

// Salir del lobby
app.post('/api/lobby/leave', handle(() => act('DELETE', '/lol-lobby/v2/lobby')));

// ---------- Amigos e invitaciones ----------
const FRIEND_STATUS = {
  outOfGame: 'En línea', inQueue: 'En cola', championSelect: 'Seleccionando campeón',
  inGame: 'En partida', hosting_NORMAL: 'En un lobby', hosting_RANKED_SOLO_5x5: 'En un lobby',
};
app.get('/api/friends', handle(async () => {
  const list = (await lcu.get('/lol-chat/v1/friends')) || [];
  const friends = list.map((f) => {
    const offline = !f.availability || f.availability === 'offline';
    const mobile = f.availability === 'mobile';
    const inLol = !offline && !mobile && (!f.product || f.product === 'league_of_legends');
    const gs = f.lol?.gameStatus || '';
    let status = 'Desconectado';
    if (mobile) status = 'En el celular';
    else if (!offline && !inLol) status = 'En otro juego';
    else if (inLol) status = FRIEND_STATUS[gs] || (gs.startsWith('hosting') ? 'En un lobby' : 'En línea');
    if (inLol && f.availability === 'away') status = 'Ausente';
    return {
      name: f.gameName || f.name || '',
      tag: f.gameTag || '',
      icon: f.icon || 0,
      summonerId: f.summonerId || 0,
      puuid: f.puuid || '',
      status,
      online: inLol,
      // Se puede invitar si está conectado al LoL y no está jugando
      invitable: inLol && !['inGame', 'championSelect'].includes(gs),
    };
  });
  // Primero los que se pueden invitar, luego el resto de conectados, luego por nombre
  friends.sort((a, b) => (b.invitable - a.invitable) || (b.online - a.online) || a.name.localeCompare(b.name));
  return friends;
}));

// Invitar al lobby: { summonerId, puuid }
app.post('/api/invite', handle(async (req) => {
  const summonerId = Number(req.body?.summonerId) || 0;
  const puuid = String(req.body?.puuid || '');
  if (!summonerId && !puuid) throw new Error('Amigo inválido');
  // Según la versión del cliente se invita por summonerId o por puuid
  let r = summonerId ? await lcu.request('POST', '/lol-lobby/v2/lobby/invitations', [{ toSummonerId: summonerId }]) : null;
  if ((!r || r.status >= 400) && puuid) {
    r = await lcu.request('POST', '/lol-lobby/v2/lobby/invitations', [{ toPuuid: puuid }]);
  }
  if (!r || r.status >= 400) throw new Error(r?.json()?.message || 'No se pudo enviar la invitación');
  return { ok: true };
}));

// Línea en el lobby: { first, second } con TOP, JUNGLE, MIDDLE, BOTTOM, UTILITY o FILL
const POSITIONS = ['TOP', 'JUNGLE', 'MIDDLE', 'BOTTOM', 'UTILITY', 'FILL', 'UNSELECTED'];
app.post('/api/positions', handle((req) => {
  const first = String(req.body?.first || 'UNSELECTED');
  let second = String(req.body?.second || 'UNSELECTED');
  if (!POSITIONS.includes(first) || !POSITIONS.includes(second)) throw new Error('Línea inválida');
  if (first === 'FILL' || second === first) second = 'UNSELECTED';
  return act('PUT', '/lol-lobby/v1/lobby/members/localMember/position-preferences', {
    firstPreference: first,
    secondPreference: second,
  });
}));

// Elegir campeón: { championId, lock }
//  - Si es mi turno: marca el campeón y, si lock=true, lo confirma.
//  - Si no es mi turno: solo lo deja como "intención" (hover).
app.post('/api/champ', handle(async (req) => {
  const { championId, lock } = req.body || {};
  if (!Number.isInteger(championId)) throw new Error('championId inválido');

  const s = await lcu.get('/lol-champ-select/v1/session');
  if (!s) throw new Error('No estás en selección de campeón');
  const sum = summarizeSession(s);

  const actionId = sum.myTurn?.id ?? sum.pendingPickId;
  if (actionId == null) throw new Error('No tienes un pick ni ban pendiente');

  const canLock = !!sum.myTurn && !!lock;
  return act('PATCH', `/lol-champ-select/v1/session/actions/${actionId}`, {
    championId,
    ...(canLock ? { completed: true } : {}),
  });
}));

// Hechizos: { spell1Id, spell2Id }
app.post('/api/spells', handle((req) => {
  const { spell1Id, spell2Id } = req.body || {};
  return act('PATCH', '/lol-champ-select/v1/session/my-selection', { spell1Id, spell2Id });
}));

// Página de runas: { id }
app.post('/api/runes', handle((req) => {
  const id = Number(req.body?.id);
  return act('PUT', '/lol-perks/v1/currentpage', id);
}));

// ARAM: tomar un campeón de la banca
app.post('/api/bench', handle((req) => {
  const id = Number(req.body?.championId);
  if (!Number.isInteger(id)) throw new Error('championId inválido');
  return act('POST', `/lol-champ-select/v1/session/bench/swap/${id}`);
}));

// ARAM: reroll (dado)
app.post('/api/reroll', handle(() => act('POST', '/lol-champ-select/v1/session/my-selection/reroll')));

// Intercambios: { kind: trades|swaps|position-swaps, id, action: request|accept|decline|cancel }
app.post('/api/swap', handle((req) => {
  const { kind, id, action } = req.body || {};
  if (!['trades', 'swaps', 'position-swaps'].includes(kind)) throw new Error('Tipo inválido');
  if (!['request', 'accept', 'decline', 'cancel'].includes(action)) throw new Error('Acción inválida');
  if (!Number.isInteger(id)) throw new Error('id inválido');
  return act('POST', `/lol-champ-select/v1/session/${kind}/${id}/${action}`);
}));

// Chat del lobby / selección / post-partida
const currentPhase = () => lcu.get('/lol-gameflow/v1/gameflow-phase').catch(() => null);
app.get('/api/chat', handle(async () => chat.read(await currentPhase())));
app.post('/api/chat', handle(async (req) => chat.send(await currentPhase(), req.body?.body)));

// Estadísticas de la partida en curso (API oficial del juego, puerto 2999)
app.get('/api/live', handle(() => live.summary()));

const server = app.listen(PORT, '0.0.0.0', () => {
  const setupUrl = `http://localhost:${PORT}/setup`;
  console.log('');
  console.log('  ==========================================');
  console.log('              LoL Remote activo');
  console.log('  ==========================================');
  console.log('');
  console.log('  Escanea el QR que se abrió en tu navegador.');
  console.log(`  Si no se abrió, entra a: ${setupUrl}`);
  console.log('');
  console.log('  NO cierres esta ventana mientras lo uses.');
  console.log('');
  if (!process.env.NO_BROWSER) setup.openBrowser(setupUrl);

  // Avisos al celular (partida encontrada / tu turno)
  notifier.startWatching({
    getTopic: () => cfg.ntfyTopic,
    isEnabled: () => cfg.ntfyEnabled,
    getClickUrl: () => setup.clickUrl(cfg, PORT),
  });
});

server.on('error', async (err) => {
  if (err.code !== 'EADDRINUSE') throw err;
  // El puerto está ocupado: probablemente LoL Remote ya está abierto
  const already = await setup.isRunning(PORT);
  if (already) {
    console.log('\n  LoL Remote ya estaba abierto. Abriendo la página del QR...');
    setup.openBrowser(`http://localhost:${PORT}/setup`);
  } else {
    console.log(`\n  ERROR: otro programa está usando el puerto ${PORT}.`);
    console.log('  Cierra ese programa o reinicia el PC e intenta de nuevo.');
  }
  setTimeout(() => process.exit(0), already ? 4000 : 30000);
});
