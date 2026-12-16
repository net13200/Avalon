// The app controller: identity, hosting or joining a room, and UI events.
//
// URL parameters:
//   ?join=ABCD           prefill the room code (the link behind the lobby's QR code)
//   ?net=local           connect tabs with BroadcastChannel (dev table)
//   ?net=peer            direct WebRTC through PeerJS instead of the relay brokers
//   ?broker=url[,url]    MQTT brokers for the relay (tests run their own)
//   ?signal=host:port    with net=peer: a self-run PeerJS server instead of the public one
//   ?room=ABCD[&host=1]&pid=…&name=…   join or host straight away (dev table, tests)

import { HostSession, C2H, H2C, PROTOCOL } from '../host.js';
import { ACTIONS } from '../game.js';
import { localHostTransport, localClientTransport } from '../net/local.js';
import { peerHostTransport, peerClientTransport } from '../net/peer.js';
import { relayHostTransport, relayClientTransport } from '../net/relay.js';
import { CHARACTER_OPTIONS } from './text.js';
import { render, pickMode } from './render.js';
import { changes } from './events.js';
import { play, unlockAudio, setMuted } from './sound.js';

const root = document.getElementById('app');
const params = new URLSearchParams(location.search);
const NET = ['local', 'peer'].includes(params.get('net')) ? params.get('net') : 'relay';
const LOCAL = NET === 'local';
const SIGNAL = params.get('signal') ?? '';
const BROKERS = params.get('broker')?.split(',').filter(Boolean);
// Test brokers (aedes) speak MQTT 3.1.1; the public ones get MQTT 5, for message expiry.
const MQTT_VERSION = BROKERS ? 4 : 5;

// PeerJS is only needed for net=peer.
if (NET === 'peer' && !globalThis.Peer) {
  await new Promise((resolve) => {
    const tag = document.createElement('script');
    tag.src = 'vendor/peerjs.min.js';
    tag.onload = tag.onerror = resolve;
    document.head.append(tag);
  });
}

// ---------- storage (never throws) ----------

// Two copies of the app on one device (on Android the installed app and a browser tab
// share storage) would share one identity and take turns kicking each other out of
// the same seat. The first copy holds a lock; a copy opened while it runs is a separate
// player for as long as its tab lives. A Web Lock is held even while a copy is frozen
// in the background, which a message to the other copies would not detect.
async function firstCopy() {
  if (LOCAL || !navigator.locks) return true;
  return new Promise((resolve) => {
    navigator.locks.request('avalon-identity', { ifAvailable: true }, (lock) => {
      resolve(Boolean(lock));
      return lock ? new Promise(() => {}) : undefined; // keep it while this page lives
    }).catch(() => resolve(true));
  });
}
const tabHasOwn = (() => { try { return sessionStorage.getItem('avalon.tab') === '1'; } catch { return false; } })();
const TAB_ONLY = LOCAL || tabHasOwn || !(await firstCopy());
if (TAB_ONLY && !LOCAL) { try { sessionStorage.setItem('avalon.tab', '1'); } catch { /* private mode */ } }

// Local mode (and a second copy) keeps identity per tab, so each tab is its own player.
// On a phone the identity must survive closing the browser, so the game can be rejoined.
const backing = () => (TAB_ONLY ? sessionStorage : localStorage);
const store = {
  get(key) {
    try { return JSON.parse(backing().getItem(key)); } catch { return null; }
  },
  set(key, value) {
    try { backing().setItem(key, JSON.stringify(value)); } catch { /* private mode */ }
  },
  remove(key) {
    try { backing().removeItem(key); } catch { /* private mode */ }
  },
};

function randomId(bytes = 8) {
  const b = new Uint8Array(bytes);
  crypto.getRandomValues(b);
  return [...b].map((x) => x.toString(16).padStart(2, '0')).join('');
}

// The player id is public (other players see it); the secret proves a device owns its seat.
// A ?pid= URL parameter overrides the stored id, which the dev table uses for its frames.
const pid = params.get('pid') ?? store.get('avalon.pid') ?? randomId();
if (!params.get('pid')) store.set('avalon.pid', pid);
const secretKey = `avalon.secret.${pid}`;
const secret = store.get(secretKey) ?? randomId(16);
store.set(secretKey, secret);

const ROOM_LETTERS = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
const newRoomCode = () => Array.from({ length: 4 },
  () => ROOM_LETTERS[Math.floor(Math.random() * ROOM_LETTERS.length)]).join('');

/** The link other players open (or scan) to join this room. */
function joinLink(room) {
  const url = new URL(location.pathname, location.origin);
  url.searchParams.set('join', room);
  if (NET !== 'relay') url.searchParams.set('net', NET);
  if (SIGNAL) url.searchParams.set('signal', SIGNAL);
  if (params.get('broker')) url.searchParams.set('broker', params.get('broker'));
  return url.href;
}

// ---------- app state ----------

const app = {
  pid, // the seat this device plays in the current room (another device's, once moved here)
  name: params.get('name') ?? store.get('avalon.name') ?? '',
  joinCode: (params.get('join') ?? '').toUpperCase().slice(0, 4),
  room: null,
  isHost: false,
  joinLink: null,
  netStatus: null,
  lobby: null,
  view: null,
  picked: new Set(),
  revealing: false,
  toast: null,
  rejected: null,
  formError: null,
  sheet: null, // 'history' | 'rules'
  who: null, // mid-game on an unknown device: the seats to pick from
  claiming: null, // the seat this device asked the host for
  moved: false, // this device's seat is now played on another device
  muted: false,
  roleSeen: false,
  fresh: {}, // what was just revealed, for animations
};
// Sound preference is per device, kept across sessions and modes.
try { app.muted = localStorage.getItem('avalon.muted') === '1'; } catch { /* private mode */ }
setMuted(app.muted);

let conn = null; // { send(msg), close(), forget(), reconnectNow() }
let toastTimer = null;
const sessionKey = `avalon.session.${pid}`;
// A saved room is rejoined automatically on the next visit, but not days later.
const SESSION_MAX_AGE = 12 * 60 * 60 * 1000;
const saveSession = (room, host) => store.set(sessionKey, { room, host, at: Date.now() });
// The seat this device took over from another device, per room.
const seatKey = (room) => `avalon.seat.${room}`;
// The last screen seen in a room, shown at once after a reload while reconnecting.
const lastKey = (room) => `avalon.last.${room}`;
const forgetRoom = (room) => { store.remove(sessionKey); store.remove(lastKey(room)); };

function update(patch = {}) {
  Object.assign(app, patch);
  // Re-rendering replaces the DOM: keep an open sheet's scroll position.
  const scrolled = root.querySelector('.sheet-body')?.scrollTop ?? 0;
  root.innerHTML = render(app);
  const body = root.querySelector('.sheet-body');
  if (body) body.scrollTop = scrolled;
}

let freshTimer = null;
function markFresh(fresh) {
  if (!Object.keys(fresh).length) return;
  clearTimeout(freshTimer);
  app.fresh = fresh;
  freshTimer = setTimeout(() => update({ fresh: {} }), 1800);
}

function showToast(text) {
  clearTimeout(toastTimer);
  update({ toast: text });
  toastTimer = setTimeout(() => update({ toast: null }), 3500);
}

// ---------- connecting ----------

// Tell everyone when a player drops out or comes back. Right after this device
// (re)connects, players are still finding their way back, so stay quiet for a moment.
const SETTLE = 15000;
let quietUntil = 0;
const settle = () => { quietUntil = Date.now() + SETTLE; };

function connectionNews(before, after) {
  if (!before || !after || Date.now() < quietUntil) return null;
  const was = new Map(before.players.map((p) => [p.id, p.connected]));
  const others = after.players.filter((p) => p.id !== app.pid);
  const dropped = others.filter((p) => was.get(p.id) === true && !p.connected).map((p) => p.name);
  const back = others.filter((p) => was.get(p.id) === false && p.connected).map((p) => p.name);
  const list = (xs) => (xs.length < 2 ? xs[0] : `${xs.slice(0, -1).join(', ')} and ${xs.at(-1)}`);
  const parts = [];
  if (dropped.length) parts.push(`${list(dropped)} disconnected.`);
  if (back.length) parts.push(`${list(back)} ${back.length > 1 ? 'are' : 'is'} back.`);
  return parts.join(' ') || null;
}

function onHostMessage(msg) {
  const news = msg?.lobby ? connectionNews(app.lobby, msg.lobby) : null;
  if (news) queueMicrotask(() => showToast(news));
  if ((msg?.type === H2C.LOBBY || msg?.type === H2C.VIEW) && !app.isHost) {
    store.set(lastKey(app.room), { lobby: msg.lobby, view: msg.view ?? null, pid: app.pid, at: Date.now() });
  }
  if (app.isHost && (msg?.lobby?.claims?.length ?? 0) > (app.lobby?.claims?.length ?? 0)) play('turn');
  switch (msg?.type) {
    case H2C.LOBBY:
      update({ lobby: msg.lobby, view: null, who: null, picked: new Set(), sheet: app.sheet === 'history' ? null : app.sheet });
      break;
    case H2C.VIEW: {
      const before = app.view;
      const turnChanged = !before || before.phase !== msg.view.phase
        || before.quest !== msg.view.quest || before.leader !== msg.view.leader;
      const happened = changes(before, msg.view, app.pid);
      for (const { name, delay } of happened.sounds) play(name, delay);
      markFresh(happened.fresh);
      update({
        who: null,
        lobby: msg.lobby,
        view: msg.view,
        picked: turnChanged ? new Set() : app.picked,
        roleSeen: before ? app.roleSeen : false,
      });
      break;
    }
    case H2C.ERROR:
      showToast(msg.message);
      break;
    case H2C.REJECTED:
      disconnect();
      forgetRoom(app.room);
      update({ rejected: msg.message, room: null, lobby: null, view: null, who: null, claiming: null });
      break;
    case H2C.WHO:
      update({ who: msg.players, claiming: null, lobby: null, view: null });
      break;
    case H2C.SEAT:
      // The host moved a seat to this device: play as that player from now on.
      store.set(seatKey(app.room), msg.pid);
      store.remove(lastKey(app.room));
      update({ pid: msg.pid, who: null, claiming: null, view: null, roleSeen: false });
      break;
    case H2C.MOVED:
      disconnect();
      store.remove(sessionKey); // don't take the seat back by reloading
      update({ moved: true, sheet: null, revealing: false });
      break;
  }
}

const hello = () => ({ type: C2H.HELLO, v: PROTOCOL, pid: app.pid, secret, name: app.name });

/** Host a room. `resumed` means this device hosted it before (e.g. a reload). */
function hostRoom(room, resumed = false) {
  const snapKey = `avalon.host.${room}`;
  const keyKey = `avalon.hostkey.${room}`;
  const SELF = '@self';
  let transport = null;
  const session = new HostSession({
    hostId: pid,
    saved: store.get(snapKey),
    send: (to, msg) => (to === SELF ? onHostMessage(msg) : transport.send(to, msg)),
    drop: (to) => transport.drop(to),
  });
  session.onChange = () => store.set(snapKey, session.snapshot());

  const onStatus = (status) => {
    if (status === 'room-taken') {
      // Another host already uses this code: pick a fresh one.
      transport.close();
      store.remove(snapKey);
      store.remove(keyKey);
      disconnect();
      return hostRoom(newRoomCode());
    }
    if (status === 'ready' && app.netStatus !== 'ready') settle();
    update({ netStatus: status });
  };
  const opts = {
    room,
    v: PROTOCOL,
    signal: SIGNAL,
    brokers: BROKERS,
    mqttVersion: MQTT_VERSION,
    keys: (resumed && store.get(keyKey)) || undefined, // the room's key, kept across reloads
    onKeys: (k) => store.set(keyKey, k),
    retryTaken: resumed,
    onMessage: (from, msg) => session.receive(from, msg),
    onClose: (from) => session.disconnected(from),
    onStatus,
  };
  transport = LOCAL ? localHostTransport(opts) : NET === 'peer' ? peerHostTransport(opts) : relayHostTransport(opts);

  conn = {
    send: (msg) => session.receive(SELF, msg),
    close: () => transport.close(),
    forget: () => { session.end(); transport.forget?.(); store.remove(snapKey); store.remove(keyKey); },
    reconnectNow: () => {},
  };
  saveSession(room, true);
  update({ room, pid, isHost: true, joinLink: joinLink(room), rejected: null, moved: false, who: null, netStatus: 'connecting' });
  keepAwake();
  conn.send(hello());
}

function joinRoom(room) {
  let heard = false;
  let retry = null;
  // Show the last screen of this room straight away; it updates once the host answers.
  const seatPid = store.get(seatKey(room)) ?? pid;
  const last = store.get(lastKey(room));
  const cached = last && last.pid === seatPid && Date.now() - last.at < SESSION_MAX_AGE ? last : null;
  const opts = {
    room,
    v: PROTOCOL,
    signal: SIGNAL,
    brokers: BROKERS,
    mqttVersion: MQTT_VERSION,
    onMessage: (msg) => {
      heard = true;
      clearInterval(retry);
      onHostMessage(msg);
    },
    // Say hello on every (re)connection. Locally the host may not be open yet, so repeat.
    onOpen: () => {
      transport.send(hello());
      clearInterval(retry);
      if (LOCAL) retry = setInterval(() => (heard ? clearInterval(retry) : transport.send(hello())), 1500);
    },
    onStatus: (status) => {
      const away = (st) => st === 'host-away' || st === 'reconnecting';
      const hostName = app.lobby?.players.find((p) => p.id === app.lobby.hostId)?.name;
      if (hostName && app.netStatus === 'open' && away(status)) showToast(`${hostName} (the host) disconnected.`);
      if (hostName && away(app.netStatus) && status === 'open') showToast(`${hostName} (the host) is back.`);
      if (status === 'open' && app.netStatus !== 'open') settle();
      update({ netStatus: status });
    },
  };
  const transport = LOCAL ? localClientTransport(opts) : NET === 'peer' ? peerClientTransport(opts) : relayClientTransport(opts);
  conn = {
    send: transport.send,
    close: () => { clearInterval(retry); transport.close(); },
    forget: () => {},
    reconnectNow: transport.reconnectNow,
  };
  saveSession(room, false);
  update({
    room, pid: seatPid, isHost: false, joinLink: joinLink(room), rejected: null, moved: false,
    who: null, claiming: null, lobby: cached?.lobby ?? null, view: cached?.view ?? null, netStatus: 'connecting',
  });
  keepAwake();
}

function disconnect() {
  conn?.close();
  conn = null;
  letSleep();
}

// ---------- keeping the screen on ----------

// A sleeping phone drops out of the game, and the host's phone runs it, so keep the
// screen on while in a room. Browsers release the lock when the page is hidden.
let wakeLock = null;
let wantAwake = false;

async function keepAwake() {
  wantAwake = true;
  if (wakeLock || !('wakeLock' in navigator) || document.visibilityState !== 'visible') return;
  try {
    wakeLock = await navigator.wakeLock.request('screen');
    wakeLock.addEventListener('release', () => { wakeLock = null; });
    if (!wantAwake) letSleep();
  } catch {
    wakeLock = null; // not allowed (e.g. battery saver); the game still works
  }
}

function letSleep() {
  wantAwake = false;
  wakeLock?.release().catch(() => {});
  wakeLock = null;
}

function leave() {
  conn?.send({ type: C2H.LEAVE });
  conn?.forget();
  // Give the goodbye a moment to leave before the connection closes.
  const closing = conn;
  conn = null;
  setTimeout(() => closing?.close(), 300);
  letSleep();
  if (app.room) forgetRoom(app.room);
  update({
    room: null, lobby: null, view: null, rejected: null, netStatus: null, picked: new Set(),
    who: null, claiming: null, moved: false,
  });
}

const act = (action) => conn?.send({ type: C2H.ACTION, action });

// ---------- events ----------

function readHomeForm() {
  const form = root.querySelector('[data-form=home]');
  const name = form.name.value.trim();
  const code = form.code.value.trim().toUpperCase();
  app.name = name;
  app.joinCode = code;
  store.set('avalon.name', name);
  return { name, code };
}

async function shareLink() {
  const url = app.joinLink;
  try {
    if (navigator.share) {
      await navigator.share({ title: 'Join my Avalon game', text: `Room ${app.room}`, url });
      return;
    }
    await navigator.clipboard.writeText(url);
    showToast('Link copied.');
  } catch (e) {
    if (e?.name !== 'AbortError') showToast(url);
  }
}

function onAction(el) {
  const { act: what, id } = el.dataset;
  switch (what) {
    case 'host': {
      const { name } = readHomeForm();
      if (!name) return update({ formError: 'Enter your name first.' });
      update({ formError: null });
      return hostRoom(newRoomCode());
    }
    case 'join': {
      const { name, code } = readHomeForm();
      if (!name) return update({ formError: 'Enter your name first.' });
      if (!/^[A-Z]{4}$/.test(code)) return update({ formError: 'Room codes are 4 letters.' });
      update({ formError: null });
      return joinRoom(code);
    }
    case 'leave': return leave();
    case 'claim':
      conn?.send({ type: C2H.CLAIM, pid: id });
      return update({ claiming: id });
    case 'who-back':
      // Ask again: saying hello brings back the list of seats.
      conn?.send(hello());
      return update({ claiming: null });
    case 'reclaim': return joinRoom(app.room);
    case 'claim-yes': return conn.send({ type: C2H.ANSWER_CLAIM, id, allow: true });
    case 'claim-no': return conn.send({ type: C2H.ANSWER_CLAIM, id, allow: false });
    case 'sheet': return update({ sheet: id });
    case 'close-sheet': return update({ sheet: null });
    case 'mute': {
      const muted = !app.muted;
      setMuted(muted);
      try { localStorage.setItem('avalon.muted', muted ? '1' : '0'); } catch { /* private mode */ }
      if (!muted) play('turn');
      return update({ muted });
    }
    case 'share': return shareLink();
    case 'seat-up': return conn.send({ type: C2H.MOVE_SEAT, playerId: id, delta: -1 });
    case 'seat-down': return conn.send({ type: C2H.MOVE_SEAT, playerId: id, delta: 1 });
    case 'kick': return conn.send({ type: C2H.KICK, playerId: id });
    case 'start': return conn.send({ type: C2H.START });
    case 'new-game': return conn.send({ type: C2H.NEW_GAME });
    case 'pick': {
      const mode = pickMode(app.view, app.pid);
      if (!mode) return undefined;
      const picked = new Set(app.picked);
      if (picked.has(id)) picked.delete(id);
      else if (mode.max === 1) { picked.clear(); picked.add(id); }
      else if (picked.size < mode.max) picked.add(id);
      return update({ picked });
    }
    case 'propose': {
      const team = app.view.players.map((p) => p.id).filter((p) => app.picked.has(p));
      return act({ type: ACTIONS.PROPOSE_TEAM, team });
    }
    case 'vote': return act({ type: ACTIONS.VOTE, approve: id === 'yes' });
    case 'quest': return act({ type: ACTIONS.PLAY_QUEST_CARD, success: id === 'success' });
    case 'lady-examine': return act({ type: ACTIONS.LADY_EXAMINE, targetId: [...app.picked][0] });
    case 'assassinate': return act({ type: ACTIONS.ASSASSINATE, targetId: [...app.picked][0] });
    default: return undefined;
  }
}

function onToggle(el) {
  const { lobby } = app;
  if (el.dataset.act === 'lady') {
    return conn.send({ type: C2H.SET_OPTIONS, options: { ladyOfTheLake: el.checked } });
  }
  if (el.dataset.act !== 'character') return undefined;
  const on = new Set(CHARACTER_OPTIONS.filter((c) => c.roles.every((r) => lobby.options.roles.includes(r))).map((c) => c.key));
  if (el.checked) on.add(el.dataset.id); else on.delete(el.dataset.id);
  // Percival and Morgana need Merlin.
  for (const c of CHARACTER_OPTIONS) if (c.needs && !on.has(c.needs)) on.delete(c.key);
  const roles = CHARACTER_OPTIONS.filter((c) => on.has(c.key)).flatMap((c) => c.roles);
  return conn.send({ type: C2H.SET_OPTIONS, options: { roles } });
}

root.addEventListener('click', (e) => {
  const el = e.target.closest('[data-act]');
  if (!el || el.disabled || el.matches('input')) return;
  if (el.dataset.act === 'reveal') return;
  e.preventDefault();
  onAction(el);
});
root.addEventListener('submit', (e) => {
  e.preventDefault();
  onAction({ dataset: { act: 'join' } });
});
root.addEventListener('change', (e) => {
  if (e.target.matches('input[type=checkbox][data-act]')) onToggle(e.target);
});

// Hold to reveal: the role shows only while the button is pressed.
const hide = () => app.revealing && update({ revealing: false });
root.addEventListener('pointerdown', (e) => {
  unlockAudio(); // browsers allow sound only after a user gesture
  if (e.target.closest('[data-act=reveal]')) {
    e.preventDefault();
    update({ revealing: true, roleSeen: true });
  }
});
for (const type of ['pointerup', 'pointercancel', 'blur']) window.addEventListener(type, hide);
root.addEventListener('contextmenu', (e) => app.revealing && e.preventDefault());
root.addEventListener('keydown', (e) => {
  if ((e.key === ' ' || e.key === 'Enter') && e.target.closest?.('[data-act=reveal]')) {
    e.preventDefault();
    if (!app.revealing) update({ revealing: true, roleSeen: true });
  }
});
window.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && app.sheet) update({ sheet: null });
});
window.addEventListener('keyup', (e) => {
  if (e.key === ' ' || e.key === 'Enter') hide();
});

// Phones drop connections while asleep; reconnect as soon as the page is visible again.
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') {
    conn?.reconnectNow();
    if (wantAwake) keepAwake();
  } else {
    hide();
  }
});

// The host's page runs the game: ask before closing it mid-game.
window.addEventListener('beforeunload', (e) => {
  if (app.isHost && app.view && app.view.phase !== 'GAME_OVER') e.preventDefault();
});

// Offline install and fast loading. Skipped on localhost so edits show up immediately.
if ('serviceWorker' in navigator && location.hostname !== 'localhost' && params.get('sw') !== '0') {
  navigator.serviceWorker.register('sw.js').catch(() => {});
}
// Local mode has no connection events, so say goodbye explicitly.
window.addEventListener('pagehide', () => LOCAL && conn?.send({ type: C2H.BYE }));

// ---------- start ----------

const stored = store.get(sessionKey);
const saved = stored && Date.now() - (stored.at ?? 0) < SESSION_MAX_AGE ? stored : null;
if (params.get('room')) {
  const room = params.get('room').toUpperCase();
  if (params.get('host') === '1') hostRoom(room, Boolean(saved?.host && saved.room === room));
  else joinRoom(room);
} else if (saved?.room) {
  if (saved.host) hostRoom(saved.room, true); else joinRoom(saved.room);
} else {
  update();
}
