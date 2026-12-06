/**
 * Coffre des secrets d'intégration (jetons OAuth Garmin des opérateurs), séparé des données de santé.
 * Chiffrement AES-256-GCM avec la clé GIX_ENCRYPTION_KEY (32 octets, en base64 ou hexadécimal).
 *  - GIX_VAULT_FILE défini → enregistré chiffré sur disque (écriture atomique).
 *  - sinon → en mémoire (perdu au redémarrage, suffisant pour une démo).
 * En production : remplacer par le coffre de l'entreprise (HSM, Vault, KMS…) en gardant cette interface.
 */
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { rename, writeFile } from 'node:fs/promises';

export interface Vault {
  get<T>(key: string): T | undefined;
  set(key: string, value: unknown): Promise<void>;
  delete(key: string): Promise<void>;
}

function keyFromEnv(): Buffer {
  const raw = process.env.GIX_ENCRYPTION_KEY?.trim();
  if (!raw) {
    if (process.env.NODE_ENV === 'production') throw new Error('GIX_ENCRYPTION_KEY est obligatoire en production (32 octets, base64)');
    // Démo : clé éphémère, les jetons ne survivent pas à un redémarrage
    return randomBytes(32);
  }
  const buf = /^[0-9a-f]{64}$/i.test(raw) ? Buffer.from(raw, 'hex') : Buffer.from(raw, 'base64');
  if (buf.length !== 32) throw new Error('GIX_ENCRYPTION_KEY doit faire 32 octets (base64 ou 64 caractères hexadécimaux)');
  return buf;
}

export function encrypt(key: Buffer, plain: string): string {
  const iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', key, iv);
  const data = Buffer.concat([c.update(plain, 'utf8'), c.final()]);
  return ['v1', iv.toString('base64'), c.getAuthTag().toString('base64'), data.toString('base64')].join('.');
}

export function decrypt(key: Buffer, box: string): string {
  const [v, iv, tag, data] = box.split('.');
  if (v !== 'v1') throw new Error('Format de coffre inconnu');
  const d = createDecipheriv('aes-256-gcm', key, Buffer.from(iv, 'base64'));
  d.setAuthTag(Buffer.from(tag, 'base64'));
  return Buffer.concat([d.update(Buffer.from(data, 'base64')), d.final()]).toString('utf8');
}

/** Coffre chiffré : chaque valeur est chiffrée individuellement, les clés (identifiants) sont hachées. */
export class EncryptedVault implements Vault {
  private boxes: Record<string, string> = {};
  private writeChain: Promise<void> = Promise.resolve();
  private seq = 0;
  constructor(
    private key: Buffer,
    private file?: string,
  ) {
    if (file) {
      try {
        this.boxes = JSON.parse(readFileSync(file, 'utf8'));
      } catch {
        this.boxes = {};
      }
    }
  }
  private id(k: string) {
    return createHash('sha256').update(k).digest('hex');
  }
  get<T>(k: string): T | undefined {
    const b = this.boxes[this.id(k)];
    return b ? (JSON.parse(decrypt(this.key, b)) as T) : undefined;
  }
  async set(k: string, value: unknown) {
    this.boxes[this.id(k)] = encrypt(this.key, JSON.stringify(value));
    await this.flush();
  }
  async delete(k: string) {
    delete this.boxes[this.id(k)];
    await this.flush();
  }
  private flush() {
    if (!this.file) return Promise.resolve();
    const file = this.file;
    const snapshot = JSON.stringify(this.boxes);
    const run = async () => {
      const tmp = `${file}.${process.pid}.${++this.seq}.tmp`;
      await writeFile(tmp, snapshot, { mode: 0o600 });
      await rename(tmp, file);
    };
    this.writeChain = this.writeChain.catch(() => undefined).then(run);
    return this.writeChain;
  }
}

export const vaultFromEnv = (): Vault => new EncryptedVault(keyFromEnv(), process.env.GIX_VAULT_FILE || undefined);
