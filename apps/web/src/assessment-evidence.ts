import { maximumMaterialBytes } from "@jineng/skill-matrix-shared";

export const assessmentEvidenceMaxBytes = maximumMaterialBytes;

export const assessmentEvidenceTypes = [
  "application/pdf",
  "image/jpeg",
  "image/png",
  "image/webp",
] as const;

export type AssessmentEvidenceResult =
  | { ok: true; file: File; compressed: boolean }
  | { ok: false; message: string };

export type EvidenceImageEncoder = (file: File, maxBytes: number) => Promise<File | undefined>;

const unsupportedMessage = "评定证据仅支持 PDF 或 JPG/PNG/WebP 图片";
const pdfTooLargeMessage = "PDF 超过 25MB，无法上传；请压缩 PDF 或拆成多个文件后重试";
const imageStillTooLargeMessage = "图片压缩后仍超过 25MB，请裁剪或换一张较小的图片";

export function isAssessmentEvidenceType(file: File): boolean {
  return (assessmentEvidenceTypes as readonly string[]).includes(file.type);
}

export function isCompressibleEvidenceImage(file: File): boolean {
  return file.type === "image/jpeg" || file.type === "image/png" || file.type === "image/webp";
}

export function evidenceSelectionNotice(
  file: File,
  limit = assessmentEvidenceMaxBytes,
): string {
  if (!isAssessmentEvidenceType(file)) return unsupportedMessage;
  if (file.size <= limit) return "";
  if (file.type === "application/pdf") return pdfTooLargeMessage;
  return "图片超过 25MB，保存时会先压缩再上传";
}

export async function prepareAssessmentEvidence(
  file: File,
  options: { limit?: number; encode?: EvidenceImageEncoder } = {},
): Promise<AssessmentEvidenceResult> {
  const limit = options.limit ?? assessmentEvidenceMaxBytes;
  if (!isAssessmentEvidenceType(file)) return { ok: false, message: unsupportedMessage };
  if (file.size <= limit) return { ok: true, file, compressed: false };
  if (file.type === "application/pdf") return { ok: false, message: pdfTooLargeMessage };
  let compressed: File | undefined;
  try {
    compressed = await (options.encode ?? encodeEvidenceImage)(file, limit);
  } catch {
    compressed = undefined;
  }
  if (!compressed || compressed.size > limit) {
    return { ok: false, message: imageStillTooLargeMessage };
  }
  return { ok: true, file: compressed, compressed: true };
}

async function encodeEvidenceImage(file: File, maxBytes: number): Promise<File | undefined> {
  const bitmap = await createImageBitmap(file);
  try {
    const type = file.type === "image/png" || file.type === "image/webp" ? file.type : "image/jpeg";
    const qualities = type === "image/png" ? [undefined] : [0.9, 0.8, 0.7, 0.6, 0.5, 0.4];
    const scales = [1, 0.85, 0.7, 0.55, 0.4, 0.3];
    for (const scale of scales) {
      const canvas = document.createElement("canvas");
      canvas.width = Math.max(1, Math.round(bitmap.width * scale));
      canvas.height = Math.max(1, Math.round(bitmap.height * scale));
      const context = canvas.getContext("2d");
      if (!context) return undefined;
      context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
      for (const quality of qualities) {
        const blob = await new Promise<Blob | null>((resolve) =>
          canvas.toBlob(resolve, type, quality),
        );
        if (blob && blob.size <= maxBytes) {
          return new File([blob], file.name, { type, lastModified: file.lastModified });
        }
      }
    }
    return undefined;
  } finally {
    bitmap.close();
  }
}
