import assert from "node:assert/strict";
import { readArtifact, readContext } from "../examples/mcp/helpers.mjs";

/** All mutations go through the actual Inspector CLI in an isolated synthetic database. */
export async function checkInspectorWrites(invoke, data, error, era) {
  const call = async (name, args = {}) => data(await invoke("tools/call", name, args));
  const prefix = `inspector-${era}`;
  const create = { title: `Local MCP ${era}`, idempotencyKey: `${prefix}:resume` };
  const resume = await call("create_resume_draft", create);
  assert.deepEqual(await call("create_resume_draft", create), resume);
  const source = { resumeId: resume.id };
  const basis = await readContext(call, "get_resume_draft_context", source);
  const proposal = { ...source, expectedRevision: basis.revision, modules: [
    { key: "basic", type: "basic", label: "Contact", content: { name: "MCP LOCAL OCR CHECK", phone: "13800138000", email: "local@example.com", location: "Test City", birthday: "", links: "" } },
    { key: "summary", type: "summary", label: "Summary", content: { text: "MCP LOCAL OCR CHECK 2026. Maintained local data tools." } },
  ] };
  const preview = await readContext(call, "preview_resume_draft_edit", proposal, true);
  const save = { ...proposal, previewToken: preview.previewToken, idempotencyKey: `${prefix}:save` };
  const saved = await call("save_resume_draft_edit", save);
  assert.deepEqual(await call("save_resume_draft_edit", save), saved);
  const current = await readContext(call, "get_resume_draft_context", source);
  assert.ok(current.value.modules.some(row => row.content.text?.includes("LOCAL OCR")));

  // Separate real Host processes compete against the same source revision.
  const contenders = await Promise.all(["A", "B"].map(async title => {
    const edit = { ...source, expectedRevision: current.revision, title: `Local Agent ${title}`, modules: [] };
    const checked = await readContext(call, "preview_resume_draft_edit", edit, true);
    return { ...edit, previewToken: checked.previewToken, idempotencyKey: `${prefix}:race-${title}` };
  }));
  const race = await Promise.all(contenders.map(args => invoke("tools/call", "save_resume_draft_edit", args, [0, 5])));
  assert.equal(race.filter(result => !result.isError).length, 1, "Exactly one concurrent edit must commit");
  error(race.find(result => result.isError), "CONFLICT");
  const winner = race.findIndex(result => !result.isError);
  assert.deepEqual(await call("save_resume_draft_edit", contenders[winner]), data(race[winner]));
  const after = await readContext(call, "get_resume_draft_context", source);
  assert.equal(after.value.resume.title, contenders[winner].title);

  const exportBasis = await readContext(call, "get_resume_export_context", { source });
  assert.equal(exportBasis.value.canExport, true);
  const exportArgs = { source, expectedRevision: exportBasis.revision, format: "pdf", idempotencyKey: `${prefix}:pdf` };
  const artifact = await call("export_resume", exportArgs);
  assert.deepEqual(await call("export_resume", exportArgs), artifact);
  const pdf = await readArtifact(call, artifact);
  assert.equal(pdf.subarray(0, 5).toString(), "%PDF-");
  const upload = await call("begin_mcp_upload", { filename: "local-ocr.pdf", purpose: "resume", byteLength: pdf.length,
    sha256: artifact.sha256, idempotencyKey: `${prefix}:upload` });
  // Inspector accepts JSON in argv; 4 KiB chunks remain below Windows' process argv budget.
  for (let offset = 0; offset < pdf.length; offset += 4096) {
    const part = pdf.subarray(offset, offset + 4096);
    const state = await call("append_mcp_upload", { uploadId: upload.uploadId, offset, data: part.toString("base64") });
    assert.equal(state.receivedBytes, offset + part.length);
  }
  assert.equal((await call("complete_mcp_upload", { uploadId: upload.uploadId })).status, "complete");
  const extraction = { uploadId: upload.uploadId, ocrMode: "local", pdfMode: "image", idempotencyKey: `${prefix}:ocr` };
  const extracted = await call("extract_uploaded_file", extraction);
  assert.deepEqual(await call("extract_uploaded_file", extraction), extracted);
  const text = await readContext(call, "get_file_extraction", { idempotencyKey: extraction.idempotencyKey });
  assert.match(text.value.text.toUpperCase(), /LOCAL\s+OCR/);
  assert.equal(text.value.ocr?.engine, "local");
  return { passed: true, createReplay: true, previewSaveReplay: true, concurrentHosts: 2, successfulConcurrentWrites: 1,
    staleWriteRejected: true, pdfBytes: pdf.length, pdfSha256: artifact.sha256, localOcr: true, ocrReplay: true,
    ocrCharacters: text.value.text.length, modelCalls: false };
}
