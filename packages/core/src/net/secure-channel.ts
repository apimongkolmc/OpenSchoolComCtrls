/**
 * Encrypted, authenticated message channel over TCP (works over IPv4 and IPv6).
 *
 * Handshake: ephemeral X25519 ECDH; the server proves its identity by signing the
 * full transcript with a long-term Ed25519 key (clients pin its fingerprint, learned
 * from discovery / enrollment). Session keys: HKDF-SHA256. Records: AES-256-GCM with
 * implicit per-direction sequence-number nonces (replay/reorder => auth failure).
 * NOTE: custom protocol composed from standard primitives; needs independent
 * security review before production use. See docs/SECURITY.md.
 */
import {
  createCipheriv, createDecipheriv, createHash, createPrivateKey, createPublicKey, diffieHellman,
  generateKeyPairSync, hkdfSync, randomBytes, sign, verify, type KeyObject,
} from 'node:crypto';
import { EventEmitter } from 'node:events';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import type { Socket } from 'node:net';

const MAX_FRAME = 1 << 20;
const MAGIC = Buffer.from('OSCC1');

export interface Identity { privateKey: KeyObject; publicKeyDer: Buffer; fingerprint: string }

export const fingerprintOf = (publicKeyDer: Buffer) => createHash('sha256').update(publicKeyDer).digest('hex');

/** Load or create the long-term Ed25519 identity at `path` (0600). */
export function loadOrCreateIdentity(path: string): Identity {
  let privateKey: KeyObject;
  if (existsSync(path)) privateKey = createPrivateKey(readFileSync(path));
  else {
    privateKey = generateKeyPairSync('ed25519').privateKey;
    writeFileSync(path, privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });
  }
  const publicKeyDer = createPublicKey(privateKey).export({ type: 'spki', format: 'der' }) as Buffer;
  return { privateKey, publicKeyDer, fingerprint: fingerprintOf(publicKeyDer) };
}

function frame(payload: Buffer): Buffer {
  const h = Buffer.alloc(4); h.writeUInt32BE(payload.length);
  return Buffer.concat([h, payload]);
}
const seqNonce = (n: bigint) => { const b = Buffer.alloc(12); b.writeBigUInt64BE(n, 4); return b; };

export interface ClientOptions {
  /** Expected server identity fingerprint. If absent, `onUnknownServer` decides (TOFU). */
  pinnedFingerprint?: string;
  onUnknownServer?: (fingerprint: string) => boolean;
}

/** Events: 'message'(obj), 'close', 'error'(err). Use `ready` before send(). */
export class SecureSocket extends EventEmitter {
  readonly ready: Promise<void>;
  remoteFingerprint?: string;
  #buf: Buffer = Buffer.alloc(0);
  #state: 'hs' | 'open' | 'closed' = 'hs';
  #sendKey?: Buffer; #recvKey?: Buffer;
  #sendSeq = 0n; #recvSeq = 0n;
  #eph = generateKeyPairSync('x25519');
  #myNonce = randomBytes(16);
  #clientHello?: Buffer;

  readonly socket: Socket; readonly side: 'client' | 'server'; private opts: { identity?: Identity } & ClientOptions;
  constructor(socket: Socket, side: 'client' | 'server', opts: { identity?: Identity } & ClientOptions) {
    super();
    this.socket = socket; this.side = side; this.opts = opts;
    let ok!: () => void, fail!: (e: Error) => void;
    this.ready = new Promise((res, rej) => { ok = res; fail = rej; });
    this.ready.catch(() => {}); // surfaced via 'error' too
    this.once('_open', ok);
    this.once('_fail', fail);
    socket.on('data', (d) => this.#onData(d));
    socket.on('close', () => { this.#state = 'closed'; this.emit('_fail', new Error('closed')); this.emit('close'); });
    socket.on('error', (e) => this.#fail(e));
    socket.setNoDelay(true);
    if (side === 'client') {
      this.#clientHello = Buffer.concat([MAGIC, this.#pubRaw(), this.#myNonce]);
      socket.write(frame(this.#clientHello));
    }
  }

  #pubRaw(): Buffer { return (this.#eph.publicKey.export({ type: 'spki', format: 'der' }) as Buffer).subarray(-32); }
  static #pubFromRaw(raw: Buffer): KeyObject {
    return createPublicKey({ key: Buffer.concat([Buffer.from('302a300506032b656e032100', 'hex'), raw]), format: 'der', type: 'spki' });
  }

  #fail(e: Error) {
    if (this.#state === 'closed') return;
    this.#state = 'closed';
    this.emit('_fail', e);
    if (this.listenerCount('error') > 0) this.emit('error', e);
    this.socket.destroy();
  }

  #derive(shared: Buffer, transcript: Buffer) {
    const salt = createHash('sha256').update(transcript).digest();
    const c2s = Buffer.from(hkdfSync('sha256', shared, salt, 'oscc c2s', 32));
    const s2c = Buffer.from(hkdfSync('sha256', shared, salt, 'oscc s2c', 32));
    [this.#sendKey, this.#recvKey] = this.side === 'client' ? [c2s, s2c] : [s2c, c2s];
  }

  #onData(d: Buffer) {
    this.#buf = Buffer.concat([this.#buf, d]);
    try {
      while (this.#buf.length >= 4) {
        const len = this.#buf.readUInt32BE(0);
        if (len > MAX_FRAME) throw new Error('frame too large');
        if (this.#buf.length < 4 + len) return;
        const payload = this.#buf.subarray(4, 4 + len);
        this.#buf = this.#buf.subarray(4 + len);
        this.#onFrame(Buffer.from(payload));
        if (this.#state === 'closed') return;
      }
    } catch (e) { this.#fail(e as Error); }
  }

  #onFrame(p: Buffer) {
    if (this.#state === 'hs') return this.#handshakeFrame(p);
    const nonce = seqNonce(this.#recvSeq);
    const dec = createDecipheriv('aes-256-gcm', this.#recvKey!, nonce);
    dec.setAuthTag(p.subarray(p.length - 16));
    const plain = Buffer.concat([dec.update(p.subarray(0, p.length - 16)), dec.final()]);
    this.#recvSeq++;
    this.emit('message', JSON.parse(plain.toString('utf8')));
  }

  #handshakeFrame(p: Buffer) {
    if (this.side === 'server') {
      // ClientHello: MAGIC | x25519 pub (32) | nonce (16)
      if (p.length !== MAGIC.length + 48 || !p.subarray(0, MAGIC.length).equals(MAGIC)) throw new Error('bad hello');
      const cpub = p.subarray(MAGIC.length, MAGIC.length + 32);
      const id = this.opts.identity!;
      const spub = this.#pubRaw();
      const transcript = Buffer.concat([p, spub, this.#myNonce]);
      const sig = sign(null, transcript, id.privateKey);
      const shared = diffieHellman({ privateKey: this.#eph.privateKey, publicKey: SecureSocket.#pubFromRaw(cpub) });
      const idLen = Buffer.alloc(2); idLen.writeUInt16BE(id.publicKeyDer.length);
      this.socket.write(frame(Buffer.concat([spub, this.#myNonce, idLen, id.publicKeyDer, sig])));
      this.#derive(shared, transcript);
    } else {
      const spub = p.subarray(0, 32), snonce = p.subarray(32, 48);
      const idLen = p.readUInt16BE(48);
      const idDer = p.subarray(50, 50 + idLen), sig = p.subarray(50 + idLen);
      const transcript = Buffer.concat([this.#clientHello!, spub, snonce]);
      const idKey = createPublicKey({ key: idDer, format: 'der', type: 'spki' });
      if (!verify(null, transcript, idKey, sig)) throw new Error('server signature invalid');
      const fp = fingerprintOf(idDer);
      if (this.opts.pinnedFingerprint ? fp !== this.opts.pinnedFingerprint : !this.opts.onUnknownServer?.(fp))
        throw new Error(`untrusted server identity ${fp}`);
      this.remoteFingerprint = fp;
      const shared = diffieHellman({ privateKey: this.#eph.privateKey, publicKey: SecureSocket.#pubFromRaw(spub) });
      this.#derive(shared, transcript);
    }
    this.#state = 'open';
    this.emit('_open');
  }

  send(msg: unknown) {
    if (this.#state !== 'open') throw new Error('channel not open');
    const nonce = seqNonce(this.#sendSeq++);
    const c = createCipheriv('aes-256-gcm', this.#sendKey!, nonce);
    const ct = Buffer.concat([c.update(JSON.stringify(msg), 'utf8'), c.final(), c.getAuthTag()]);
    this.socket.write(frame(ct));
  }
  get open() { return this.#state === 'open'; }
  close() { this.#state = 'closed'; this.socket.destroy(); }
}
