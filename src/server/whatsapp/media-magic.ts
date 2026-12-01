import { baseMime, isForbiddenUploadMime } from "@/server/whatsapp/media-headers";

/**
 * 076 (Fase 4.1) — Validación binaria mediante firmas (magic bytes) y bloqueo
 * de contenido activo disfrazado.
 *
 * Alcance honesto:
 * - Verifica firmas reales únicamente para formatos con cabecera binaria
 *   inequívoca (JPEG, PNG, WebP, GIF, PDF, MP4/3GPP, Ogg, WebM, AMR, MP3, AAC).
 * - Para formatos contenedores o textuales ambiguos (DOCX/XLSX ZIP genérico,
 *   TXT, CSV, BIN) NO declara verificación de formato completo; únicamente
 *   rechaza payloads HTML/SVG/XML+SVG o ejecutables (PE/ELF/shebang) cuando
 *   intentan disfrazarse.
 */

export class MediaBinaryValidationError extends Error {
  readonly code: "invalid_signature" | "active_content_blocked";

  constructor(code: MediaBinaryValidationError["code"], message: string) {
    super(message);
    this.name = "MediaBinaryValidationError";
    this.code = code;
  }
}

const VERIFIABLE_MAGIC_MIMES = new Set([
  "image/jpeg",
  "image/png",
  "image/webp",
  "image/gif",
  "application/pdf",
  "video/mp4",
  "video/3gpp",
  "video/webm",
  "audio/ogg",
  "audio/opus",
  "audio/webm",
  "audio/amr",
  "audio/mpeg",
  "audio/aac",
  "audio/mp4",
]);

function startsWithBytes(buf: Buffer, sig: readonly number[], offset = 0): boolean {
  if (buf.byteLength < offset + sig.length) return false;
  for (let i = 0; i < sig.length; i++) {
    if (buf[offset + i] !== sig[i]) return false;
  }
  return true;
}

function asciiSlice(buf: Buffer, start: number, end: number): string {
  if (buf.byteLength < end) return "";
  return buf.subarray(start, end).toString("ascii");
}

function isJpeg(buf: Buffer): boolean {
  return startsWithBytes(buf, [0xff, 0xd8, 0xff]);
}

function isPng(buf: Buffer): boolean {
  return startsWithBytes(buf, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
}

function isWebp(buf: Buffer): boolean {
  return asciiSlice(buf, 0, 4) === "RIFF" && asciiSlice(buf, 8, 12) === "WEBP";
}

function isGif(buf: Buffer): boolean {
  const head = asciiSlice(buf, 0, 6);
  return head === "GIF87a" || head === "GIF89a";
}

function isPdf(buf: Buffer): boolean {
  const sample = buf.subarray(0, Math.min(buf.byteLength, 32)).toString("latin1");
  return /^\u00ef\u00bb\u00bf?\s*%PDF-/.test(sample) || /^\s*%PDF-/.test(sample);
}

function isIsoBmffMp4(buf: Buffer): boolean {
  return buf.byteLength >= 12 && asciiSlice(buf, 4, 8) === "ftyp";
}

function isOgg(buf: Buffer): boolean {
  return asciiSlice(buf, 0, 4) === "OggS";
}

function isWebm(buf: Buffer): boolean {
  return startsWithBytes(buf, [0x1a, 0x45, 0xdf, 0xa3]);
}

function isAmr(buf: Buffer): boolean {
  const head = asciiSlice(buf, 0, 9);
  return head.startsWith("#!AMR\n") || head.startsWith("#!AMR-WB\n");
}

function isMp3(buf: Buffer): boolean {
  if (asciiSlice(buf, 0, 3) === "ID3") return true;
  if (buf.byteLength < 2) return false;
  return buf[0] === 0xff && (buf[1]! & 0xe0) === 0xe0;
}

function isAac(buf: Buffer): boolean {
  if (asciiSlice(buf, 0, 4) === "ADIF") return true;
  if (buf.byteLength < 2) return false;
  return buf[0] === 0xff && (buf[1]! & 0xf6) === 0xf0;
}

/**
 * Detecta HTML, SVG, scripts embebidos o binarios ejecutables en los primeros bytes.
 */
export function hasDisguisedActiveContent(buf: Buffer): boolean {
  if (buf.byteLength === 0) return false;
  // Ejecutables PE (MZ) o ELF o scripts con shebang (excluyendo AMR válido).
  if (asciiSlice(buf, 0, 2) === "MZ") return true;
  if (startsWithBytes(buf, [0x7f, 0x45, 0x4c, 0x46])) return true;
  if (asciiSlice(buf, 0, 2) === "#!" && !isAmr(buf)) return true;

  const head = buf
    .subarray(0, Math.min(buf.byteLength, 512))
    .toString("utf8")
    .replace(/^\uFEFF/, "")
    .trimStart()
    .toLowerCase();

  if (
    head.startsWith("<!doctype html") ||
    head.startsWith("<html") ||
    head.startsWith("<script") ||
    head.startsWith("<svg")
  ) {
    return true;
  }
  if (head.startsWith("<?xml") && head.includes("<svg")) {
    return true;
  }
  return false;
}

function matchesExpectedSignature(buf: Buffer, mime: string): boolean {
  switch (mime) {
    case "image/jpeg":
      return isJpeg(buf);
    case "image/png":
      return isPng(buf);
    case "image/webp":
      return isWebp(buf);
    case "image/gif":
      return isGif(buf);
    case "application/pdf":
      return isPdf(buf);
    case "video/mp4":
    case "video/3gpp":
    case "audio/mp4":
      return isIsoBmffMp4(buf);
    case "video/webm":
    case "audio/webm":
      return isWebm(buf);
    case "audio/ogg":
    case "audio/opus":
      return isOgg(buf);
    case "audio/amr":
      return isAmr(buf);
    case "audio/mpeg":
      return isMp3(buf);
    case "audio/aac":
      return isAac(buf);
    default:
      return true;
  }
}

export function canVerifyMagicForMime(mime: string | null | undefined): boolean {
  const normalized = baseMime(mime);
  return normalized !== null && VERIFIABLE_MAGIC_MIMES.has(normalized);
}

export function assertSafeMediaBinary(
  data: Buffer,
  mimeType: string | null | undefined,
  opts: { requireMagic?: boolean } = {}
): { verifiedMagic: boolean } {
  const normalized = baseMime(mimeType);
  if (normalized && isForbiddenUploadMime(normalized)) {
    throw new MediaBinaryValidationError(
      "active_content_blocked",
      "Tipo de archivo HTML o SVG bloqueado por seguridad"
    );
  }

  if (hasDisguisedActiveContent(data)) {
    throw new MediaBinaryValidationError(
      "active_content_blocked",
      "Se detectó contenido activo o ejecutable disfrazado en el archivo"
    );
  }

  if (!normalized || !VERIFIABLE_MAGIC_MIMES.has(normalized)) {
    return { verifiedMagic: false };
  }

  if (opts.requireMagic) {
    if (!matchesExpectedSignature(data, normalized)) {
      throw new MediaBinaryValidationError(
        "invalid_signature",
        `El contenido binario del archivo no coincide con el tipo declarado (${normalized})`
      );
    }
    return { verifiedMagic: true };
  }

  return { verifiedMagic: matchesExpectedSignature(data, normalized) };
}
