// Espelho de assinaturas de arquivo, lado servidor.
// Paridade com `src/lib/safeUpload.ts` é obrigatória e travada por teste
// (ver `src/test/security/...`). Mexeu num lado, mexa no outro no MESMO PR.
//
// Ordem de prova: tipo declarado (content_type do objeto) → assinatura lida
// dos bytes (magic number). O que estiver fora do mapa é recusado.

export type FileKind = 'image' | 'pdf';

export interface SignatureRule {
  /** Prefixo de bytes (hex) que identifica o formato real. */
  magic: string;
  kind: FileKind;
}

/** Assinaturas confiadas para upload. Nada além disso entra. */
export const FILE_SIGNATURES: Record<string, SignatureRule[]> = {
  'image/jpeg': [{ magic: 'ffd8ff', kind: 'image' }],
  'image/png': [{ magic: '89504e470d0a1a0a', kind: 'image' }],
  'image/webp': [
    { magic: '52494646', kind: 'image' }, // "RIFF"; precisa de "WEBP" no byte 8
  ],
  'application/pdf': [{ magic: '25504446', kind: 'pdf' }], // "%PDF"
};

/** Tipos que o servidor aceita declarar. Espelho de DOC_MIME_ALLOWLIST. */
export const FILE_MIME_ALLOWLIST: string[] = Object.keys(FILE_SIGNATURES);

/**
 * Confere o magic number de um buffer contra o tipo declarado.
 * WebP exige "RIFF" no byte 0 + "WEBP" no byte 8.
 */
export function matchesSignature(declaredMime: string, head: Uint8Array): boolean {
  const rules = FILE_SIGNATURES[declaredMime];
  if (!rules) return false;
  const bytes = head;
  for (const rule of rules) {
    const magicBytes = hexToBytes(rule.magic);
    if (bytes.length < magicBytes.length) return false;
    let ok = true;
    for (let i = 0; i < magicBytes.length; i++) {
      if (bytes[i] !== magicBytes[i]) { ok = false; break; }
    }
    if (!ok) continue;
    // WebP: verifica o chunk type em offset 8.
    if (declaredMime === 'image/webp') {
      if (bytes.length < 12) return false;
      const type = String.fromCharCode(bytes[8], bytes[9], bytes[10], bytes[11]);
      if (type !== 'WEBP') return false;
    }
    return true;
  }
  return false;
}

function hexToBytes(hex: string): Uint8Array {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}
