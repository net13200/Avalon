// End-to-end encryption for the relay. Public MQTT brokers forward messages to anyone
// who subscribes to a topic, and Avalon's roles are secret, so every message between a
// player's device and the host is encrypted with a key only those two devices know.
//
// The host has a key pair for the room and publishes its public key. Each player's
// device makes its own key pair and sends its public key with every message. Both
// sides derive the same AES-GCM key with ECDH (P-256), using the Web Crypto API that
// every current browser (and Node) has. GCM also authenticates: a message that was
// not sealed with the key is refused.

const subtle = () => globalThis.crypto.subtle;
const ECDH = { name: 'ECDH', namedCurve: 'P-256' };

export function toB64(bytes) {
  const u = new Uint8Array(bytes);
  let s = '';
  for (let i = 0; i < u.length; i += 0x8000) s += String.fromCharCode(...u.subarray(i, i + 0x8000));
  return btoa(s);
}

export function fromB64(text) {
  const s = atob(text);
  const u = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) u[i] = s.charCodeAt(i);
  return u;
}

/** A new key pair: { privateKey, publicKey } CryptoKeys. */
export const newKeys = () => subtle().generateKey(ECDH, true, ['deriveKey']);

/** The public key as base64 text, to send to the other side. */
export async function publicText(keys) {
  return toB64(await subtle().exportKey('raw', keys.publicKey));
}

/** Key pair to JSON, to keep the host's room key across reloads. */
export const saveKeys = (keys) => subtle().exportKey('jwk', keys.privateKey);

/** Key pair from saveKeys(). */
export async function loadKeys(jwk) {
  const privateKey = await subtle().importKey('jwk', jwk, ECDH, true, ['deriveKey']);
  const { kty, crv, x, y } = jwk;
  const publicKey = await subtle().importKey('jwk', { kty, crv, x, y, ext: true }, ECDH, true, []);
  return { privateKey, publicKey };
}

/** The shared secret key between our key pair and the other side's public key text. */
export async function sharedKey(keys, theirPublic) {
  const pub = await subtle().importKey('raw', fromB64(theirPublic), ECDH, false, []);
  return subtle().deriveKey({ name: 'ECDH', public: pub }, keys.privateKey,
    { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
}

/** Encrypt a JSON value: { iv, ct } as base64. */
export async function seal(key, value) {
  const iv = globalThis.crypto.getRandomValues(new Uint8Array(12));
  const data = new TextEncoder().encode(JSON.stringify(value));
  const ct = await subtle().encrypt({ name: 'AES-GCM', iv }, key, data);
  return { iv: toB64(iv), ct: toB64(ct) };
}

/** Decrypt seal()'s output. Throws if it was not sealed with this key. */
export async function unseal(key, { iv, ct }) {
  const data = await subtle().decrypt({ name: 'AES-GCM', iv: fromB64(iv) }, key, fromB64(ct));
  return JSON.parse(new TextDecoder().decode(data));
}
