// Dormant internal credential custody. No bindings, provider calls or logs.
// A future operator supplies a dedicated key from a secret binding. Neither
// GitHub workflow inputs nor the account deployment token supply that key.
import { z } from 'zod';

const digestSchema = z.string().regex(/^[a-f0-9]{64}$/);
const uuid = z.string().uuid();
const contextSchema = z.strictObject({
  attemptId: uuid,
  registrationSha256: digestSchema,
  baselineSha256: digestSchema,
  manifestSha256: digestSchema,
  retainedSha256: digestSchema,
  bucketsSha256: digestSchema,
  kind: z.enum(['upload', 'completion']),
});
export type CredentialContext = z.infer<typeof contextSchema>;
const envelopeSchema = z.strictObject({
  format: z.literal('pgs-assets-token-v1'),
  keyId: z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/),
  context: contextSchema,
  fingerprint: digestSchema,
  expiresAt: z.number().int().positive(),
  iv: z.string().regex(/^[A-Za-z0-9_-]{16}$/),
  ciphertext: z.string().regex(/^[A-Za-z0-9_-]{22,22000}$/),
});
export type CredentialEnvelope = z.infer<typeof envelopeSchema>;
const utf8 = new TextEncoder();
const decode = (s: string) => {
  if (!/^[A-Za-z0-9_-]+$/.test(s)) throw new Error('Invalid encoding');
  return Uint8Array.from(
    atob(
      s
        .replace(/-/g, '+')
        .replace(/_/g, '/')
        .padEnd(Math.ceil(s.length / 4) * 4, '='),
    ),
    (c) => c.charCodeAt(0),
  );
};
const encode = (bytes: Uint8Array) => {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 8192)
    binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
};
const fingerprint = async (token: string) =>
  Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', utf8.encode(token))), (b) =>
    b.toString(16).padStart(2, '0'),
  ).join('');
function expiration(token: string) {
  // The authenticated official response transport establishes provenance;
  // decode the untrusted JWT claim ONLY to shorten local credential lifetime.
  // This is not signature verification, issuer authentication or a grant.
  if (
    typeof token !== 'string' ||
    token.length > 16 * 1024 ||
    !/^[-_A-Za-z0-9]+\.[-_A-Za-z0-9]+\.[-_A-Za-z0-9]+$/.test(token)
  )
    throw new Error('Bad token');
  const [header, payload] = token.split('.');
  const h = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(decode(header)));
  if (typeof h.alg !== 'string' || h.alg.toLowerCase() === 'none') throw new Error('Bad token');
  const e = z
    .object({
      exp: z
        .number()
        .int()
        .positive()
        .max(Math.floor(Number.MAX_SAFE_INTEGER / 1000)),
    })
    .parse(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(decode(payload))));
  return e.exp * 1000;
}
function aad(meta: Omit<CredentialEnvelope, 'ciphertext'>) {
  return utf8.encode(JSON.stringify(meta));
}
export class MultipartSessionCustody {
  private readonly key: CryptoKey;
  private readonly keyId: string;
  constructor(key: CryptoKey, keyId: string) {
    if (
      key.type !== 'secret' ||
      key.extractable ||
      key.algorithm.name !== 'AES-GCM' ||
      (key.algorithm as { length?: number }).length !== 256 ||
      !key.usages.includes('encrypt') ||
      !key.usages.includes('decrypt') ||
      !/^[a-zA-Z0-9_-]{1,64}$/.test(keyId)
    )
      throw new Error('Dedicated session custody unavailable');
    this.key = key;
    this.keyId = keyId;
  }
  async seal(
    token: string,
    rawContext: unknown,
    leaseDeadline: number,
  ): Promise<CredentialEnvelope> {
    try {
      const context = contextSchema.parse(rawContext),
        now = Date.now(),
        expiresAt = Math.min(expiration(token), leaseDeadline, now + 300000);
      if (!Number.isSafeInteger(leaseDeadline) || expiresAt <= now) throw new Error('Expired');
      const iv = crypto.getRandomValues(new Uint8Array(12));
      const meta = {
        format: 'pgs-assets-token-v1' as const,
        keyId: this.keyId,
        context,
        fingerprint: await fingerprint(token),
        expiresAt,
        iv: encode(iv),
      };
      const cipher = await crypto.subtle.encrypt(
        { name: 'AES-GCM', iv, additionalData: aad(meta), tagLength: 128 },
        this.key,
        utf8.encode(token),
      );
      return envelopeSchema.parse({ ...meta, ciphertext: encode(new Uint8Array(cipher)) });
    } catch {
      throw new Error('Session credential custody rejected');
    }
  }
  async use<T>(
    rawEnvelope: unknown,
    rawContext: unknown,
    leaseDeadline: number,
    consumer: (token: string) => Promise<T>,
  ): Promise<T> {
    let token: string;
    try {
      const e = envelopeSchema.parse(rawEnvelope),
        context = contextSchema.parse(rawContext),
        { ciphertext, ...meta } = e;
      if (
        e.keyId !== this.keyId ||
        JSON.stringify(e.context) !== JSON.stringify(context) ||
        !Number.isSafeInteger(leaseDeadline) ||
        Date.now() >= Math.min(e.expiresAt, leaseDeadline)
      )
        throw new Error('Invalid context');
      const bytes = await crypto.subtle.decrypt(
        {
          name: 'AES-GCM',
          iv: new Uint8Array(decode(e.iv)),
          additionalData: aad(meta),
          tagLength: 128,
        },
        this.key,
        new Uint8Array(decode(ciphertext)),
      );
      token = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
      if (
        (await fingerprint(token)) !== e.fingerprint ||
        Date.now() >= Math.min(expiration(token), e.expiresAt, leaseDeadline)
      )
        throw new Error('Token changed');
    } catch {
      throw new Error('Session credential custody rejected');
    }
    // Future internal consumer is the fixed provider upload transport, not the
    // workflow caller. Do not serialize or return credential bytes publicly.
    try {
      return await consumer(token);
    } catch {
      throw new Error('Session credential operation failed');
    }
  }
}
