// Relay transport: devices talk through free public MQTT brokers over secure WebSockets
// (port 443-style TLS, no server of our own). Direct phone-to-phone WebRTC often fails
// on mobile networks and drops whenever the host switches apps; a relay only needs each
// phone to reach the internet, and a phone that was away simply picks up where it was.
//
// Messages go to two brokers at once, so either can fail. The host's phone still runs
// the game (host.js); the relay only carries messages, end-to-end encrypted (crypto.js).
//
// Topics, under sugigames/avalon/v3/<ROOM>/:
//   info     retained: { v, key, at } - the host's protocol version and public key
//   h        to the host: { c, k, iv, ct } - device id, its public key, sealed message
//   c/<id>   to one device: { iv, ct }
//
// Reliability, since devices come and go (a phone asleep, a reload, a lost signal):
// - A device numbers its messages within a conversation ({ s, n }) and sends them again
//   until the host acknowledges them, so nothing is lost while the host is away.
//   Copies arriving through both brokers, or sent again, are handled once.
// - The host numbers its replies ({ m }) and keeps the last few, so a device that
//   missed one gets it again; older copies are ignored.
// - A device that stays silent is marked offline. When it is back, the host tells it
//   the conversation is closed and it starts a new one with hello, which rejoins its
//   seat (host.js). A host that reloads does the same for everyone.

import { newKeys, publicText, saveKeys, loadKeys, sharedKey, seal, unseal } from './crypto.js';

export const DEFAULT_BROKERS = ['wss://broker.emqx.io:8084/mqtt', 'wss://broker.hivemq.com:8884/mqtt'];
const ROOT = 'sugigames/avalon/v3/';
// Timings in ms; tests pass shorter ones.
export const TIMING = Object.freeze({
  tick: 3000, // heartbeat and resend interval
  dead: 12000, // silence after which the other side counts as away
  checkTaken: 1200, // wait for an existing room's info before taking a code
  noHost: 4000, // no room info after this long: say so
});
const INFO_TTL = 12 * 60 * 60; // seconds a room's info is kept by the brokers
const OPEN_MAX_AGE = 10 * 60 * 1000; // a conversation's first message older than this is a replay
const KEEP_SENT = 12; // replies kept per device, to send again
const MAX_OUTBOX = 50;

const ID = /^[a-z0-9]{8,32}$/;
const randomId = () => Array.from(globalThis.crypto.getRandomValues(new Uint8Array(8)),
  (b) => b.toString(36).padStart(2, '0')).join('').slice(0, 16);
const topics = (room) => {
  const base = `${ROOT}${room.toUpperCase()}/`;
  return { info: `${base}info`, host: `${base}h`, device: (cid) => `${base}c/${cid}` };
};

let mqttLoading = null;
/** MQTT.js from vendor/, loaded on first use (it is large and only needed online). */
export function loadMqtt() {
  if (globalThis.mqtt) return Promise.resolve(globalThis.mqtt);
  mqttLoading ??= new Promise((resolve, reject) => {
    const s = document.createElement('script');
    s.src = new URL('../../vendor/mqtt.min.js', import.meta.url).href;
    s.onload = () => resolve(globalThis.mqtt);
    s.onerror = () => { mqttLoading = null; reject(new Error('Could not load MQTT.')); };
    document.head.append(s);
  });
  return mqttLoading;
}

/**
 * One connection per broker, with subscriptions restored after every reconnect.
 * onMessage(topic, value) gets parsed JSON (null for an empty, i.e. cleared, message).
 */
export function openBus({ brokers, mqtt, mqttVersion = 5, onMessage, onChange = () => {} }) {
  const subs = new Set();
  const clients = brokers.map((url) => {
    const c = mqtt.connect(url, {
      protocolVersion: mqttVersion, clean: true, reconnectPeriod: 2000, connectTimeout: 8000,
      keepalive: 20, clientId: `avalon_${randomId()}`,
    });
    c.on('connect', () => {
      if (subs.size) c.subscribe([...subs], { qos: 1 });
      onChange('connect', c);
    });
    for (const e of ['close', 'offline']) c.on(e, () => onChange(e, c));
    c.on('error', () => {});
    c.on('message', (topic, payload) => {
      let value = null;
      try { value = payload.length ? JSON.parse(payload.toString()) : null; } catch { return; }
      onMessage(topic, value);
    });
    return c;
  });
  return {
    subscribe(topic) {
      subs.add(topic);
      for (const c of clients) if (c.connected) c.subscribe(topic, { qos: 1 });
    },
    publish(topic, value, { retain = false, expiry } = {}, only = null) {
      const payload = value == null ? '' : JSON.stringify(value);
      // MQTT 5 brokers drop a retained room's info by themselves once it expires.
      const opts = { qos: 1, retain, ...(expiry && mqttVersion === 5 ? { properties: { messageExpiryInterval: expiry } } : {}) };
      for (const c of only ? [only] : clients) if (c.connected) c.publish(topic, payload, opts);
    },
    connected: () => clients.filter((c) => c.connected).length,
    wake() {
      for (const c of clients) if (!c.connected && !c.reconnecting) { try { c.reconnect(); } catch { /* closing */ } }
    },
    close() {
      for (const c of clients) { try { c.end(true); } catch { /* already closed */ } }
    },
  };
}

/** Runs fn every tick with whether this device's timers were just asleep. */
function every({ tick, dead }, fn) {
  let last = Date.now();
  const t = setInterval(() => {
    const now = Date.now();
    const slept = now - last > dead;
    last = now;
    fn(now, slept);
  }, tick);
  return () => clearInterval(t);
}

/** Runs async jobs one at a time, in order. */
function serial() {
  let tail = Promise.resolve();
  return (job) => { tail = tail.then(job).catch(() => {}); return tail; };
}

/**
 * Host side. `keys` is a saved key pair (saveKeys) when resuming a room; onKeys gets
 * the pair to save. onStatus: 'connecting' | 'ready' | 'offline' | 'room-taken'.
 * Connection ids passed to onMessage/onClose are the devices' ids.
 */
export function relayHostTransport({
  room, v, brokers = DEFAULT_BROKERS, mqtt, keys: savedKeys, onKeys = () => {},
  onMessage, onClose, onStatus = () => {}, timing, mqttVersion,
}) {
  const T = { ...TIMING, ...timing };
  const t = topics(room);
  const peers = new Map(); // cid -> { k, key, s, last, m, sent: [{ m, box }], seen, open }
  const inbox = serial();
  const outbox = serial();
  let keys = null;
  let myKey = null;
  let bus = null;
  let closed = false;
  let ready = false;
  let infoAt = 0;
  let stopBeat = () => {};
  let current = null; // the device whose message is being handled
  let replied = false;

  const status = () => {
    if (closed || !bus) return;
    onStatus(bus.connected() ? (ready ? 'ready' : 'connecting') : 'offline');
  };
  const publishInfo = (only) => bus.publish(t.info, { v, key: myKey, at: infoAt },
    { retain: true, expiry: INFO_TTL }, only);

  function reply(cid, entry, inner) {
    const s = entry.s;
    outbox(async () => {
      const box = await seal(entry.key, { ...inner, s });
      if (inner.m) {
        entry.sent.push({ m: inner.m, box });
        if (entry.sent.length > KEEP_SENT) entry.sent.shift();
      }
      bus.publish(t.device(cid), box);
    });
  }
  const closeConv = (cid, entry, s) => outbox(async () => {
    bus.publish(t.device(cid), await seal(entry.key, { s, closed: 1 }));
  });

  async function receive(d) {
    if (!d || typeof d !== 'object' || !ID.test(d.c) || typeof d.k !== 'string' || d.k.length > 200) return;
    const cid = d.c;
    let entry = peers.get(cid);
    if (!entry || entry.k !== d.k) {
      if (entry?.open) { entry.open = false; onClose(cid); }
      let key;
      try { key = await sharedKey(keys, d.k); } catch { return; }
      entry = { k: d.k, key, s: null, last: 0, m: 0, sent: [], seen: 0, open: false };
      peers.set(cid, entry);
    }
    let inner;
    try { inner = await unseal(entry.key, d); } catch { return; }
    if (closed || !inner || typeof inner.s !== 'string') return;
    entry.seen = Date.now();

    if (inner.s !== entry.s || !entry.open) {
      // A new conversation starts with message 1 (hello); anything else is from a
      // conversation this host no longer has (it reloaded, or marked the device offline).
      const fresh = inner.n === 1 && Math.abs(Date.now() - inner.t) < OPEN_MAX_AGE && inner.s !== entry.s;
      if (!fresh) return closeConv(cid, entry, inner.s);
      Object.assign(entry, { s: inner.s, last: 0, m: 0, sent: [], open: true });
    }
    if (!inner.n) {
      // Heartbeat: acknowledge, and send again whatever the device missed.
      const seenM = inner.m ?? 0;
      if (seenM < entry.m && !entry.sent.some((x) => x.m === seenM + 1)) {
        // Too far behind to fill in: start over, and hello brings the current view.
        entry.open = false;
        onClose(cid);
        return closeConv(cid, entry, inner.s);
      }
      for (const x of entry.sent) if (x.m > (inner.m ?? 0)) bus.publish(t.device(cid), x.box);
      return reply(cid, entry, { hb: 1, ack: entry.last });
    }
    if (inner.n !== entry.last + 1) {
      if (inner.n <= entry.last) reply(cid, entry, { hb: 1, ack: entry.last });
      return undefined; // a gap: wait for the device to send the missing ones again
    }
    entry.last = inner.n;
    current = cid;
    replied = false;
    try {
      onMessage(cid, inner.msg);
    } finally {
      current = null;
    }
    if (!replied && entry.open) reply(cid, entry, { hb: 1, ack: entry.last });
    return undefined;
  }

  (async () => {
    keys = savedKeys ? await loadKeys(savedKeys) : await newKeys();
    if (!savedKeys) onKeys(await saveKeys(keys));
    myKey = await publicText(keys);
    if (closed) return;
    let other = null;
    bus = openBus({
      brokers,
      mqttVersion,
      mqtt: mqtt ?? await loadMqtt(),
      onMessage: (topic, d) => {
        if (topic === t.host) inbox(() => receive(d));
        else if (topic === t.info && d?.key && d.key !== myKey && Date.now() - (d.at ?? 0) < INFO_TTL * 1000) other = d;
      },
      onChange: (e, client) => {
        if (e === 'connect' && ready) publishInfo(client); // a broker may have lost it
        status();
      },
    });
    bus.subscribe(t.info);
    status();
    // Wait for a broker, then for a room already using this code.
    while (!closed && !bus.connected()) await new Promise((r) => setTimeout(r, 200));
    await new Promise((r) => setTimeout(r, T.checkTaken));
    if (closed) return;
    if (other) {
      onStatus('room-taken');
      return;
    }
    infoAt = Date.now();
    ready = true;
    publishInfo();
    bus.subscribe(t.host);
    status();
    stopBeat = every(T, (now, slept) => {
      for (const [cid, entry] of peers) {
        if (slept) entry.seen = now;
        else if (entry.open && now - entry.seen > T.dead) {
          entry.open = false;
          onClose(cid);
        } else if (!entry.open && now - entry.seen > 60 * 60 * 1000) peers.delete(cid);
      }
    });
  })().catch(() => onStatus('error'));

  return {
    send(cid, msg) {
      const entry = peers.get(cid);
      if (!entry?.open) return;
      if (cid === current) replied = true;
      reply(cid, entry, { m: ++entry.m, ack: entry.last, msg });
    },
    drop(cid) {
      const entry = peers.get(cid);
      if (entry) entry.open = false;
    },
    /** The room is over: remove its info from the brokers. */
    forget() {
      if (bus && ready) bus.publish(t.info, null, { retain: true });
    },
    close() {
      closed = true;
      stopBeat();
      // Let queued messages go out first.
      outbox(() => bus?.close());
    },
  };
}

/**
 * Device side. onOpen() starts each conversation (send hello then); onMessage(msg)
 * gets the host's messages in order. onStatus: 'connecting' | 'open' | 'no-host' |
 * 'host-away' | 'offline' | 'version' (the host runs another protocol version).
 */
export function relayClientTransport({
  room, v, brokers = DEFAULT_BROKERS, mqtt, onMessage, onOpen = () => {}, onStatus = () => {}, timing, mqttVersion,
}) {
  const T = { ...TIMING, ...timing };
  const t = topics(room);
  const cid = randomId();
  const inbox = serial();
  let keys = null;
  let myKey = null;
  let bus = null;
  let closed = false;
  let info = null;
  let key = null;
  let s = null;
  let n = 0;
  let lastM = 0;
  let pending = []; // [{ n, msg }] not yet acknowledged
  let heard = 0;
  let lastStatus = null;
  let stopBeat = () => {};
  const started = Date.now();

  const say = (st) => {
    if (st === lastStatus || closed) return;
    lastStatus = st;
    onStatus(st);
  };
  function status() {
    if (!bus) return;
    const now = Date.now();
    if (!bus.connected()) say('offline');
    else if (info && info.v !== v) say('version');
    else if (!info) say(now - started > T.noHost ? 'no-host' : 'connecting');
    else if (now - heard < T.dead) say('open');
    else say(heard ? 'host-away' : 'connecting');
  }

  const post = (inner) => {
    if (!key || !bus) return;
    const k = key;
    seal(k, inner).then((box) => !closed && k === key && bus.publish(t.host, { c: cid, k: myKey, ...box }));
  };
  function flush() {
    if (!key) return;
    if (pending.length) for (const p of pending) post({ s, n: p.n, t: Date.now(), msg: p.msg });
    else post({ s, m: lastM });
  }
  // Start a conversation: hello first (onOpen), then anything not yet acknowledged.
  // A message the host did handle before it reloaded may arrive twice; the rules
  // refuse the repeat (e.g. a second vote), which is better than losing a move.
  function open() {
    const carry = pending.map((p) => p.msg);
    s = randomId();
    n = 0;
    lastM = 0;
    pending = [];
    onOpen();
    for (const msg of carry) api.send(msg);
  }

  async function useInfo(d) {
    if (!d) { info = null; return status(); } // the host closed the room
    if (typeof d.key !== 'string' || (info && (d.at ?? 0) < (info.at ?? 0))) return undefined;
    if (Date.now() - (d.at ?? 0) > INFO_TTL * 1000) return undefined; // a room long gone
    const changed = !info || d.key !== info.key;
    info = d;
    if (d.v !== v) return status();
    if (changed) {
      try { key = await sharedKey(keys, d.key); } catch { key = null; return undefined; }
      open();
    }
    return status();
  }

  async function fromHost(d) {
    if (!key || !d) return;
    let inner;
    try { inner = await unseal(key, d); } catch { return; }
    if (closed || inner.s !== s) return;
    heard = Date.now();
    if (inner.closed) {
      open(); // the host forgot this conversation: start again with hello
      return;
    }
    if (typeof inner.ack === 'number') pending = pending.filter((p) => p.n > inner.ack);
    status();
    if (inner.m) {
      if (inner.m !== lastM + 1) {
        if (inner.m > lastM + 1) post({ s, m: lastM }); // missed one: ask for it again
        return;
      }
      lastM = inner.m;
      onMessage(inner.msg);
    }
  }

  (async () => {
    keys = await newKeys();
    myKey = await publicText(keys);
    if (closed) return;
    bus = openBus({
      brokers,
      mqttVersion,
      mqtt: mqtt ?? await loadMqtt(),
      onMessage: (topic, d) => inbox(() => (topic === t.info ? useInfo(d) : fromHost(d))),
      onChange: (e) => {
        if (e === 'connect') flush();
        status();
      },
    });
    bus.subscribe(t.info);
    bus.subscribe(t.device(cid));
    status();
    stopBeat = every(T, (now, slept) => {
      if (slept) heard = heard && now;
      flush();
      status();
    });
  })().catch(() => say('offline'));

  const api = {
    send(msg) {
      if (pending.length >= MAX_OUTBOX) pending.shift();
      pending.push({ n: ++n, msg });
      if (key) post({ s, n, t: Date.now(), msg });
    },
    close() {
      closed = true;
      stopBeat();
      bus?.close();
    },
    /** Call when the page is visible again: a phone's connections often die while asleep. */
    reconnectNow() {
      bus?.wake();
      flush();
    },
  };
  return api;
}
