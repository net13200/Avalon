// The relay transport against fake MQTT brokers: real encryption, real host session,
// brokers that can lose messages or go down.
import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { relayHostTransport, relayClientTransport } from '../src/net/relay.js';
import { HostSession, C2H, H2C, PROTOCOL } from '../src/host.js';
import { ACTIONS, PHASES } from '../src/index.js';

// Everything started by a test is closed after it, pass or fail.
const running = [];
afterEach(() => { for (const x of running.splice(0)) x.close(); });

const timing = { tick: 40, dead: 400, checkTaken: 60, noHost: 300 };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(check, what, ms = 4000) {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error(`timed out: ${what}`);
    await sleep(10);
  }
}

class FakeBroker {
  constructor() {
    this.clients = new Set();
    this.retained = new Map();
    this.log = [];
    this.lose = () => false; // (topic, payload) => true drops this delivery
  }
  deliver(topic, payload, retain) {
    this.log.push(payload.toString());
    if (retain) {
      if (payload.length) this.retained.set(topic, payload); else this.retained.delete(topic);
    }
    for (const c of this.clients) {
      if (c.subs.has(topic) && !this.lose(topic, payload)) setTimeout(() => c.connected && c.emit('message', topic, payload), 1);
    }
  }
}

function fakeMqtt(brokers) {
  return {
    connect(url) {
      const b = brokers[url];
      const c = new EventEmitter();
      Object.assign(c, { connected: false, reconnecting: false, subs: new Set() });
      setTimeout(() => { c.connected = true; b.clients.add(c); c.emit('connect'); }, 2);
      c.subscribe = (ts) => {
        for (const topic of [].concat(ts)) {
          c.subs.add(topic);
          const r = b.retained.get(topic);
          if (r) setTimeout(() => c.emit('message', topic, r), 1);
        }
      };
      c.publish = (topic, payload, opts) => b.connected !== false && b.deliver(topic, Buffer.from(payload), opts.retain);
      c.end = () => { c.connected = false; b.clients.delete(c); c.emit('close'); };
      c.reconnect = () => {};
      return c;
    },
  };
}

function world() {
  const brokers = { a: new FakeBroker(), b: new FakeBroker() };
  return { brokers, mqtt: fakeMqtt(brokers), urls: ['a', 'b'] };
}

/** A host device running the session over the relay. */
function startHost(w, room, { saved, keys } = {}) {
  const h = { statuses: [], msgs: [], keys };
  h.session = new HostSession({
    hostId: 'h',
    saved,
    send: (to, msg) => (to === 'self' ? h.msgs.push(msg) : h.t.send(to, msg)),
    drop: (to) => h.t.drop(to),
  });
  h.t = relayHostTransport({
    room, v: PROTOCOL, brokers: w.urls, mqtt: w.mqtt, keys, timing,
    onKeys: (k) => { h.keys = k; },
    onMessage: (from, msg) => h.session.receive(from, msg),
    onClose: (from) => h.session.disconnected(from),
    onStatus: (s) => h.statuses.push(s),
  });
  running.push(h.t);
  h.session.receive('self', { type: C2H.HELLO, v: PROTOCOL, pid: 'h', secret: 'sh', name: 'Host' });
  return h;
}

/** A player device. */
function startPlayer(w, room, id, { secret = `s-${id}`, v = PROTOCOL } = {}) {
  const p = { id, msgs: [], statuses: [], opens: 0 };
  p.t = relayClientTransport({
    room, v, brokers: w.urls, mqtt: w.mqtt, timing,
    onOpen: () => { p.opens++; p.t.send({ type: C2H.HELLO, v: PROTOCOL, pid: id, secret, name: id.toUpperCase() }); },
    onMessage: (msg) => p.msgs.push(msg),
    onStatus: (s) => p.statuses.push(s),
  });
  running.push(p.t);
  p.last = () => p.msgs.at(-1);
  return p;
}

test('players reach the host through two brokers, each message handled once, all of it encrypted', async () => {
  const w = world();
  const h = startHost(w, 'ABCD');
  await until(() => h.statuses.includes('ready'), 'host ready');
  const ps = ['p1', 'p2', 'p3', 'p4'].map((id) => startPlayer(w, 'ABCD', id));
  await until(() => h.session.players.length === 5 && ps.every((p) => p.last()?.lobby?.players.length === 5), 'all joined');
  assert.ok(ps.every((p) => p.statuses.at(-1) === 'open'));

  h.session.receive('self', { type: C2H.START });
  await until(() => ps.every((p) => p.last()?.type === H2C.VIEW), 'views');
  const views = ps.map((p) => p.last().view);
  assert.deepEqual(views.map((x) => x.me.role), ps.map((p) => h.session.state.roles[p.id]));
  // Messages came through both brokers but each arrived once, in order.
  for (const p of ps) assert.equal(p.msgs.filter((m) => m.type === H2C.VIEW).length, 1);

  // The leader proposes; everyone votes once even though each vote travels twice.
  const leader = h.session.state.players[h.session.state.leader].id;
  const team = h.session.state.players.slice(0, 2).map((x) => x.id);
  const all = [{ id: 'h', send: (m) => h.session.receive('self', m) }, ...ps.map((p) => ({ id: p.id, send: p.t.send }))];
  all.find((x) => x.id === leader).send({ type: C2H.ACTION, action: { type: ACTIONS.PROPOSE_TEAM, team } });
  await until(() => h.session.state.phase === PHASES.TEAM_VOTE, 'vote phase');
  for (const x of all) x.send({ type: C2H.ACTION, action: { type: ACTIONS.VOTE, approve: true } });
  await until(() => h.session.state.phase === PHASES.QUEST, 'quest phase');
  assert.equal(ps.flatMap((p) => p.msgs).filter((m) => m.type === H2C.ERROR).length, 0, 'no duplicate votes');

  // Nothing readable went through the brokers: no roles, names or secrets.
  const wire = [...w.brokers.a.log, ...w.brokers.b.log].join('\n');
  for (const word of ['merlin', 'assassin', 'servant', 's-p1', '"hello"', '"view"', '"P1"']) {
    assert.ok(!wire.includes(word), `${word} is on the wire`);
  }
  for (const p of ps) p.t.close();
  h.t.close();
});

test('a second host cannot take a room code that is in use', async () => {
  const w = world();
  const h = startHost(w, 'WXYZ');
  await until(() => h.statuses.includes('ready'), 'first host ready');
  const other = startHost(w, 'WXYZ');
  await until(() => other.statuses.includes('room-taken'), 'room taken');
  // The same host coming back with its saved key is welcome.
  const again = startHost(w, 'WXYZ', { keys: h.keys });
  await until(() => again.statuses.includes('ready'), 'resumed host ready');
  for (const x of [h, other, again]) x.t.close();
});

test('the host reloads mid-game: players rejoin by themselves, and moves made meanwhile arrive', async () => {
  const w = world();
  const h = startHost(w, 'RELO');
  await until(() => h.statuses.includes('ready'), 'host ready');
  const ps = ['p1', 'p2', 'p3', 'p4'].map((id) => startPlayer(w, 'RELO', id));
  await until(() => h.session.players.length === 5, 'all joined');
  h.session.receive('self', { type: C2H.START });
  await until(() => ps.every((p) => p.last()?.type === H2C.VIEW), 'views');
  const opensBefore = ps.map((p) => p.opens);

  // The host's page goes away...
  const saved = JSON.parse(JSON.stringify(h.session.snapshot()));
  h.t.close();
  await sleep(50);
  const leader = saved.state.players[saved.state.leader].id;
  const team = saved.state.players.slice(0, 2).map((x) => x.id);
  const mover = ps.find((p) => p.id === leader);
  if (mover) mover.t.send({ type: C2H.ACTION, action: { type: ACTIONS.PROPOSE_TEAM, team } });
  await until(() => ps.every((p) => p.statuses.at(-1) === 'host-away'), 'players see the host away', 3000);

  // ...and comes back with its saved game and key.
  const h2 = startHost(w, 'RELO', { saved, keys: h.keys });
  if (!mover) h2.session.receive('self', { type: C2H.ACTION, action: { type: ACTIONS.PROPOSE_TEAM, team } });
  await until(() => h2.session.lobbyInfo().players.every((p) => p.connected), 'everyone back');
  await until(() => h2.session.state.phase === PHASES.TEAM_VOTE, 'the proposal arrived');
  await until(() => ps.every((p) => p.last()?.view?.phase === PHASES.TEAM_VOTE), 'players see the vote');
  ps.forEach((p, i) => assert.ok(p.opens > opensBefore[i], `${p.id} said hello again`));
  assert.ok(ps.every((p) => p.statuses.at(-1) === 'open'));
  for (const p of ps) p.t.close();
  h2.t.close();
});

test('lost messages are sent again, and a silent device is marked offline until it is back', async () => {
  const w = world();
  const h = startHost(w, 'LOST');
  await until(() => h.statuses.includes('ready'), 'host ready');
  const ps = ['p1', 'p2', 'p3', 'p4'].map((id) => startPlayer(w, 'LOST', id));
  await until(() => h.session.players.length === 5, 'all joined');

  // Both brokers lose the first copy of everything sent to p1 for a while.
  const p1Topic = (topic) => topic.includes('/c/') && ps[0].t && true;
  let losing = true;
  for (const b of Object.values(w.brokers)) b.lose = (topic) => losing && p1Topic(topic) && Math.random() < 0.7;
  h.session.receive('self', { type: C2H.START });
  await sleep(150);
  losing = false;
  await until(() => ps.every((p) => p.last()?.type === H2C.VIEW), 'every view arrives');

  // p2's phone goes quiet (asleep): offline after a while, back when it wakes.
  const p2 = ps[1];
  p2.t.close();
  await until(() => !h.session.lobbyInfo().players.find((p) => p.id === 'p2').connected, 'p2 offline');
  const back = startPlayer(w, 'LOST', 'p2');
  await until(() => back.last()?.view?.me.role === h.session.state.roles.p2, 'p2 back in the seat');
  assert.ok(h.session.lobbyInfo().players.find((p) => p.id === 'p2').connected);
  for (const p of [...ps, back]) p.t.close();
  h.t.close();
});

test('a device on another protocol version is told, and a closed room says so', async () => {
  const w = world();
  const h = startHost(w, 'VERS');
  await until(() => h.statuses.includes('ready'), 'host ready');
  const old = startPlayer(w, 'VERS', 'old', { v: PROTOCOL - 1 });
  await until(() => old.statuses.includes('version'), 'version status');
  const p = startPlayer(w, 'VERS', 'p1');
  await until(() => p.statuses.at(-1) === 'open', 'p1 open');
  h.t.forget();
  await until(() => p.statuses.at(-1) === 'no-host', 'room gone');
  const nobody = startPlayer(w, 'NONE', 'p9');
  await until(() => nobody.statuses.at(-1) === 'no-host', 'no such room');
  for (const x of [old, p, nobody]) x.t.close();
  h.t.close();
});
