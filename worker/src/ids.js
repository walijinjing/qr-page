// 短 id：去掉容易看错的 0/O/1/l/I，6 位约 300 亿种组合，够用
const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789';

export function createId(len = 6) {
  const bytes = new Uint8Array(len);
  crypto.getRandomValues(bytes);
  let out = '';
  for (let i = 0; i < len; i++) {
    out += ALPHABET[bytes[i] % ALPHABET.length];
  }
  return out;
}

export function isValidId(id) {
  if (typeof id !== 'string' || id.length !== 6) return false;
  for (const ch of id) {
    if (ALPHABET.indexOf(ch) === -1) return false;
  }
  return true;
}