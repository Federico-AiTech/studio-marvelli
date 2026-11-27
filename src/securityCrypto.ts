/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

export interface StoredPinRecord {
  salt: string;
  hash: string;
  iterations: number;
  isDefault?: boolean;
  updatedAt: string;
  encPin?: string;
  encIv?: string;
}

const PBKDF2_ITERATIONS = 150000;
const PIN_KEY_DB_NAME = 'marvelli_security_keys';
const PIN_KEY_STORE_NAME = 'pin_keys';

const bytesToBase64 = (bytes: Uint8Array): string => {
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const chunk = bytes.subarray(i, i + chunkSize);
    binary += String.fromCharCode(...chunk);
  }
  return btoa(binary);
};

const base64ToBytes = (b64: string): Uint8Array => {
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
};

const toArrayBuffer = (bytes: Uint8Array): ArrayBuffer => {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy.buffer;
};

const constantTimeEqual = (a: Uint8Array, b: Uint8Array): boolean => {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a[i] ^ b[i];
  }
  return diff === 0;
};

const derivePbkdf2Bits = async (
  secret: string,
  saltBytes: Uint8Array,
  iterations: number
): Promise<Uint8Array> => {
  const encoder = new TextEncoder();
  const baseKey = await window.crypto.subtle.importKey(
    'raw',
    toArrayBuffer(encoder.encode(secret)),
    'PBKDF2',
    false,
    ['deriveBits']
  );
  const bits = await window.crypto.subtle.deriveBits(
    {
      name: 'PBKDF2',
      salt: toArrayBuffer(saltBytes),
      iterations,
      hash: 'SHA-256',
    },
    baseKey,
    256
  );
  return new Uint8Array(bits);
};

const openPinKeyDb = (): Promise<IDBDatabase> => {
  return new Promise((resolve, reject) => {
    if (typeof window === 'undefined' || !window.indexedDB) {
      reject(new Error('IndexedDB non disponibile'));
      return;
    }
    const request = window.indexedDB.open(PIN_KEY_DB_NAME, 1);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(PIN_KEY_STORE_NAME)) {
        db.createObjectStore(PIN_KEY_STORE_NAME);
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error || new Error('Errore IndexedDB'));
  });
};

const getOrCreatePinAesKey = async (uid: string, createIfMissing: boolean): Promise<CryptoKey | null> => {
  const db = await openPinKeyDb();
  try {
    const existing = await new Promise<CryptoKey | undefined>((resolve, reject) => {
      const tx = db.transaction(PIN_KEY_STORE_NAME, 'readonly');
      const req = tx.objectStore(PIN_KEY_STORE_NAME).get(uid);
      req.onsuccess = () => resolve(req.result as CryptoKey | undefined);
      req.onerror = () => reject(req.error);
    });
    if (existing) return existing;
    if (!createIfMissing) return null;

    const newKey = await window.crypto.subtle.generateKey(
      { name: 'AES-GCM', length: 256 },
      false,
      ['encrypt', 'decrypt']
    );
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(PIN_KEY_STORE_NAME, 'readwrite');
      const req = tx.objectStore(PIN_KEY_STORE_NAME).put(newKey, uid);
      req.onsuccess = () => resolve();
      req.onerror = () => reject(req.error);
    });
    return newKey;
  } finally {
    db.close();
  }
};

export const createPinRecord = async (
  pin: string,
  isDefault = false,
  uid?: string
): Promise<StoredPinRecord> => {
  const salt = window.crypto.getRandomValues(new Uint8Array(16));
  const derived = await derivePbkdf2Bits(pin, salt, PBKDF2_ITERATIONS);

  let encPin: string | undefined;
  let encIv: string | undefined;

  if (uid) {
    try {
      const aesKey = await getOrCreatePinAesKey(uid, true);
      if (aesKey) {
        const iv = window.crypto.getRandomValues(new Uint8Array(12));
        const encoded = new TextEncoder().encode(pin);
        const cipherBuffer = await window.crypto.subtle.encrypt(
          { name: 'AES-GCM', iv: toArrayBuffer(iv) },
          aesKey,
          toArrayBuffer(encoded)
        );
        encPin = bytesToBase64(new Uint8Array(cipherBuffer));
        encIv = bytesToBase64(iv);
      }
    } catch {
      // Se IndexedDB non è accessibile, mantiene comunque l'hash PBKDF2 per il blocco schermo
    }
  }

  return {
    salt: bytesToBase64(salt),
    hash: bytesToBase64(derived),
    iterations: PBKDF2_ITERATIONS,
    isDefault,
    updatedAt: new Date().toISOString(),
    ...(encPin && encIv ? { encPin, encIv } : {}),
  };
};

export const decryptPinRecord = async (
  record: StoredPinRecord,
  uid: string
): Promise<string | null> => {
  if (record.encPin && record.encIv) {
    try {
      const aesKey = await getOrCreatePinAesKey(uid, false);
      if (aesKey) {
        const ivBytes = base64ToBytes(record.encIv);
        const cipherBytes = base64ToBytes(record.encPin);
        const plainBuffer = await window.crypto.subtle.decrypt(
          { name: 'AES-GCM', iv: toArrayBuffer(ivBytes) },
          aesKey,
          toArrayBuffer(cipherBytes)
        );
        return new TextDecoder().decode(plainBuffer);
      }
    } catch {
      return null;
    }
  }

  if (record.isDefault) {
    return '1122';
  }

  return null;
};

export const verifyPinAgainstRecord = async (
  pin: string,
  record: StoredPinRecord
): Promise<boolean> => {
  if (!record?.salt || !record?.hash) return false;
  const saltBytes = base64ToBytes(record.salt);
  const expectedBytes = base64ToBytes(record.hash);
  const iterations = record.iterations || PBKDF2_ITERATIONS;
  const actualBytes = await derivePbkdf2Bits(pin, saltBytes, iterations);
  return constantTimeEqual(actualBytes, expectedBytes);
};
