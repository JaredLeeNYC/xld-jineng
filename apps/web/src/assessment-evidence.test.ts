import { describe, expect, test } from "bun:test";
import {
  assessmentEvidenceMaxBytes,
  evidenceSelectionNotice,
  prepareAssessmentEvidence,
} from "./assessment-evidence";

const makeFile = (name: string, type: string, size: number) =>
  new File([new Uint8Array(size)], name, { type });

describe("assessment evidence preparation", () => {
  test("keeps a file at or under the limit unchanged", async () => {
    const file = makeFile("evidence.jpg", "image/jpeg", 1024);
    const result = await prepareAssessmentEvidence(file, { limit: 1024 });
    expect(result).toEqual({ ok: true, file, compressed: false });
  });

  test("compresses an oversized image before upload", async () => {
    const file = makeFile("evidence.png", "image/png", 2048);
    const smaller = makeFile("evidence.png", "image/png", 512);
    let calls = 0;
    const result = await prepareAssessmentEvidence(file, {
      limit: 1024,
      encode: async (input, limit) => {
        calls += 1;
        expect(input).toBe(file);
        expect(limit).toBe(1024);
        return smaller;
      },
    });
    expect(calls).toBe(1);
    expect(result).toEqual({ ok: true, file: smaller, compressed: true });
  });

  test("reports when an image cannot be compressed under the limit", async () => {
    const file = makeFile("evidence.jpg", "image/jpeg", 2048);
    const stillTooBig = makeFile("evidence.jpg", "image/jpeg", 1500);
    expect(
      await prepareAssessmentEvidence(file, {
        limit: 1024,
        encode: async () => stillTooBig,
      }),
    ).toEqual({ ok: false, message: "图片压缩后仍超过 25MB，请裁剪或换一张较小的图片" });
    expect(
      await prepareAssessmentEvidence(file, {
        limit: 1024,
        encode: async () => undefined,
      }),
    ).toEqual({ ok: false, message: "图片压缩后仍超过 25MB，请裁剪或换一张较小的图片" });
    expect(
      await prepareAssessmentEvidence(file, {
        limit: 1024,
        encode: async () => {
          throw new Error("decode failed");
        },
      }),
    ).toEqual({ ok: false, message: "图片压缩后仍超过 25MB，请裁剪或换一张较小的图片" });
  });

  test("keeps PDF unchanged and rejects an oversized PDF with a clear message", async () => {
    const small = makeFile("evidence.pdf", "application/pdf", 1024);
    expect(await prepareAssessmentEvidence(small, { limit: 1024 })).toEqual({
      ok: true,
      file: small,
      compressed: false,
    });
    const large = makeFile("evidence.pdf", "application/pdf", 2048);
    let encoded = false;
    expect(
      await prepareAssessmentEvidence(large, {
        limit: 1024,
        encode: async () => {
          encoded = true;
          return undefined;
        },
      }),
    ).toEqual({
      ok: false,
      message: "PDF 超过 25MB，无法上传；请压缩 PDF 或拆成多个文件后重试",
    });
    expect(encoded).toBe(false);
  });

  test("rejects unsupported evidence types", async () => {
    const file = makeFile("evidence.docx", "application/msword", 10);
    expect(await prepareAssessmentEvidence(file, { limit: 1024 })).toEqual({
      ok: false,
      message: "评定证据仅支持 PDF 或 JPG/PNG/WebP 图片",
    });
  });

  test("shows a selection hint only when the file needs attention", () => {
    expect(assessmentEvidenceMaxBytes).toBe(25 * 1024 * 1024);
    expect(evidenceSelectionNotice(makeFile("a.jpg", "image/jpeg", 10), 1024)).toBe("");
    expect(evidenceSelectionNotice(makeFile("a.png", "image/png", 2048), 1024)).toBe(
      "图片超过 25MB，保存时会先压缩再上传",
    );
    expect(evidenceSelectionNotice(makeFile("a.pdf", "application/pdf", 2048), 1024)).toBe(
      "PDF 超过 25MB，无法上传；请压缩 PDF 或拆成多个文件后重试",
    );
    expect(evidenceSelectionNotice(makeFile("a.txt", "text/plain", 10), 1024)).toBe(
      "评定证据仅支持 PDF 或 JPG/PNG/WebP 图片",
    );
  });
});
