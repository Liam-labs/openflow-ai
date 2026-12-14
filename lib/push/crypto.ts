/**
 * Web Push cryptography with node:crypto only (no libraries).
 *
 *   VAPID (RFC 8292)            who is sending: a signed token the push service checks
 *   Message encryption (RFC 8291 + RFC 8188, aes128gcm)   only the phone can read the message
 */
import crypto from 'node:crypto';

export const RECORD_SIZE = 4096;
/** salt (16) + record size (4) + id length (1) + sender public key (65). */
const HEADER_LENGTH = 86;
const TAG_LENGTH = 16;
/** The most plaintext one record can hold: the record size less the delimiter byte and the GCM tag. */
export const MAX_PLAINTEXT_BYTES = RECORD_SIZE - 1 - TAG_LENGTH;

export function b64urlEncode(buf: Uint8Array): string {
  return Buffer.from(buf).toString('base64url');
}

/** Decode base64url (padding and standard-alphabet characters tolerated). Returns null when it is not base64 at all. */
export function b64urlDecode(text: string): Buffer | null {
  if (typeof text !== 'string' || text.length === 0 || !/^[A-Za-z0-9_\-+/]+={0,2}$/.test(text)) return null;
  return Buffer.from(text.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''), 'base64url');
}

export interface VapidKeys {
  /** base64url of the 65-byte uncompressed P-256 public key. */
  publicKey: string;
  /** base64url of the 32-byte private scalar. */
  privateKey: string;
}

export function generateVapidKeys(): VapidKeys {
  const ecdh = crypto.createECDH('prime256v1');
  ecdh.generateKeys();
  return { publicKey: b64urlEncode(ecdh.getPublicKey()), privateKey: b64urlEncode(ecdh.getPrivateKey()) };
}

function privateKeyObject(keys: VapidKeys): crypto.KeyObject {
  const pub = b64urlDecode(keys.publicKey);
  const priv = b64urlDecode(keys.privateKey);
  if (!pub || pub.length !== 65 || pub[0] !== 0x04 || !priv || priv.length !== 32) throw new Error('Invalid VAPID key pair');
  return crypto.createPrivateKey({
    format: 'jwk',
    key: {
      kty: 'EC',
      crv: 'P-256',
      x: b64urlEncode(pub.subarray(1, 33)),
      y: b64urlEncode(pub.subarray(33, 65)),
      d: keys.privateKey,
    },
  });
}

/** The JWT (header.claims.signature) a push service expects. `now` is in milliseconds. */
export function createVapidJwt(endpoint: string, keys: VapidKeys, subject: string, now: number = Date.now()): string {
  const header = b64urlEncode(Buffer.from(JSON.stringify({ typ: 'JWT', alg: 'ES256' })));
  const claims = b64urlEncode(Buffer.from(JSON.stringify({
    aud: new URL(endpoint).origin,
    exp: Math.floor(now / 1000) + 12 * 3600,
    sub: subject,
  })));
  const data = `${header}.${claims}`;
  const signature = crypto.sign('sha256', Buffer.from(data), { key: privateKeyObject(keys), dsaEncoding: 'ieee-p1363' });
  return `${data}.${b64urlEncode(signature)}`;
}

/** The Authorization header value for a push request. */
export function vapidAuthorization(endpoint: string, keys: VapidKeys, subject: string, now?: number): string {
  return `vapid t=${createVapidJwt(endpoint, keys, subject, now)}, k=${keys.publicKey}`;
}

/** HKDF-Expand (RFC 5869) for outputs of at most one hash block (32 bytes), which is all Web Push needs. */
function hkdfExpand(prk: Buffer, info: Buffer, length: number): Buffer {
  return crypto.createHmac('sha256', prk).update(Buffer.concat([info, Buffer.from([1])])).digest().subarray(0, length);
}

export interface EncryptOptions {
  /** Raw 32-byte sender (application server) private key. Random when omitted. Injected by tests. */
  senderPrivateKey?: Buffer;
  /** 16-byte salt. Random when omitted. Injected by tests. */
  salt?: Buffer;
}

/**
 * Encrypt one push message for a browser subscription (RFC 8291, aes128gcm).
 * Returns the full request body: salt, record size, sender key, then the encrypted record.
 */
export function encryptPayload(plaintext: Buffer, uaPublic: Buffer, authSecret: Buffer, options: EncryptOptions = {}): Buffer {
  if (uaPublic.length !== 65 || uaPublic[0] !== 0x04) throw new Error('Subscription key must be a 65-byte uncompressed P-256 key');
  if (authSecret.length !== 16) throw new Error('Subscription auth secret must be 16 bytes');
  if (plaintext.length > MAX_PLAINTEXT_BYTES) throw new Error('Message is too large for one push record');
  const salt = options.salt ?? crypto.randomBytes(16);
  if (salt.length !== 16) throw new Error('Salt must be 16 bytes');

  const sender = crypto.createECDH('prime256v1');
  if (options.senderPrivateKey) sender.setPrivateKey(options.senderPrivateKey);
  else sender.generateKeys();
  const asPublic = sender.getPublicKey();
  const ecdhSecret = sender.computeSecret(uaPublic);

  const prkKey = crypto.createHmac('sha256', authSecret).update(ecdhSecret).digest();
  const keyInfo = Buffer.concat([Buffer.from('WebPush: info\0'), uaPublic, asPublic]);
  const ikm = hkdfExpand(prkKey, keyInfo, 32);
  const prk = crypto.createHmac('sha256', salt).update(ikm).digest();
  const cek = hkdfExpand(prk, Buffer.from('Content-Encoding: aes128gcm\0'), 16);
  const nonce = hkdfExpand(prk, Buffer.from('Content-Encoding: nonce\0'), 12);

  const cipher = crypto.createCipheriv('aes-128-gcm', cek, nonce);
  const encrypted = Buffer.concat([cipher.update(Buffer.concat([plaintext, Buffer.from([2])])), cipher.final(), cipher.getAuthTag()]);

  const header = Buffer.alloc(HEADER_LENGTH);
  salt.copy(header, 0);
  header.writeUInt32BE(RECORD_SIZE, 16);
  header[20] = asPublic.length;
  asPublic.copy(header, 21);
  return Buffer.concat([header, encrypted]);
}
