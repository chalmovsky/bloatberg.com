// Encrypts small secrets (the mail server password) before they're stored in D1.
// The key is derived from IP_HASH_SALT, a Worker secret, so a copy of the database alone doesn't reveal them.
// If that secret is ever changed, saved passwords can't be read anymore and have to be entered again.

const enc = new TextEncoder()

const b64 = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes))
const unb64 = (s: string) => Uint8Array.from(atob(s), (ch) => ch.charCodeAt(0))

async function keyFrom(secret: string) {
  const base = await crypto.subtle.importKey('raw', enc.encode(secret), 'HKDF', false, ['deriveKey'])
  return crypto.subtle.deriveKey(
    { name: 'HKDF', hash: 'SHA-256', salt: enc.encode('bloatberg-settings'), info: enc.encode('secrets-v1') },
    base,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  )
}

/** "v1.<iv>.<ciphertext>", both base64. */
export async function seal(secret: string, plain: string): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(12))
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, await keyFrom(secret), enc.encode(plain)))
  return `v1.${b64(iv)}.${b64(ct)}`
}

/** The plain text, or null if it can't be decrypted (wrong key, damaged value). */
export async function unseal(secret: string, sealed: string): Promise<string | null> {
  const [v, iv, ct] = sealed.split('.')
  if (v !== 'v1' || !iv || !ct) return null
  try {
    const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: unb64(iv) }, await keyFrom(secret), unb64(ct))
    return new TextDecoder().decode(plain)
  } catch {
    return null
  }
}
