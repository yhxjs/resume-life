import { readContext } from "./helpers.mjs";

const invalid = message => { throw Object.assign(new Error(message), { code: "INVALID_ARGUMENT" }); };
const natural = value => Number.isSafeInteger(value) && value >= 0;
const bytes = value => Buffer.byteLength(JSON.stringify(value));

/** Resolve a formal preview's detail pointers before exposing its save token to a workflow. */
export async function readResumeDraftPreview(call, args, { maxBytes, signal } = {}) {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) invalid("简历预览没有可用的检查点空间");
  const tool = "preview_resume_draft_edit";
  const result = await readContext(call, tool, args, true, { maxChars: maxBytes, signal });
  let remaining = maxBytes;
  const consume = size => {
    remaining -= size;
    if (remaining < 0) invalid("完整简历预览超过检查点空间，请拆分流程");
  };
  if (result.value.representation !== "references") {
    consume(bytes(result));
    return result;
  }
  const { previewToken, value: report } = result;
  if (!/^[a-f0-9]{64}$/.test(previewToken ?? "") || report.previewToken !== previewToken || report.sourceRevision !== args.expectedRevision) {
    invalid("简历预览来源或令牌无效");
  }
  delete report.representation;
  delete report.detailInstructions;
  const fields = ["titleBefore", "modules", "changes"];
  // Only the resolved values occupy the checkpoint. Keep their keys and separators in the base size.
  let baseBytes = bytes(result);
  for (const field of fields) {
    const pointer = report[field];
    if (JSON.stringify(pointer) !== JSON.stringify({ detail: { path: [field] } })) invalid("简历预览详情入口无效");
    baseBytes -= bytes(pointer);
  }
  consume(baseBytes);
  // Every detail has its own outer paging revision. Only the proposal revision
  // and preview token are shared with the summary and all other details.
  const page = args.page, proposal = { ...args };
  delete proposal.page;
  delete proposal.detail;
  let reads = 0;
  const readDetail = async path => {
    let offset = 0, first;
    const chunks = [], entries = [], keys = new Set();
    for (;;) {
      signal?.throwIfAborted();
      if (++reads > 100_000 || path.length > 8192) invalid("简历预览详情超过读取上限");
      const part = await readContext(call, tool, { ...proposal, ...(page?.length ? { page: { length: page.length } } : {}),
        detail: { path, offset } }, true, { maxChars: maxBytes, signal });
      const section = part.value;
      if (part.previewToken !== previewToken || section.mode !== "detail" || section.currentRevision !== report.sourceRevision ||
          JSON.stringify(section.path) !== JSON.stringify(path)) invalid("简历预览详情在读取中发生变化");
      if (Object.hasOwn(section, "value")) {
        if (offset !== 0) invalid("简历预览详情类型发生变化");
        consume(bytes(section.value));
        return section.value;
      }
      if (!["string", "array", "object"].includes(section.type) || section.offset !== offset || !natural(section.totalLength) ||
          section.totalLength > maxBytes || first && (section.type !== first.type || section.totalLength !== first.totalLength)) {
        invalid("简历预览详情格式无效");
      }
      if (!first) { first = section; consume(2); }
      let end;
      if (section.type === "string") {
        if (typeof section.text !== "string") invalid("简历预览文本无效");
        consume(bytes(section.text) - 2);
        chunks.push(section.text);
        end = offset + section.text.length;
      } else {
        if (!Array.isArray(section.items) || section.items.length > 50) invalid("简历预览详情条目无效");
        end = offset + section.items.length;
      }
      if (end > first.totalLength || (section.nextOffset === null ? end !== first.totalLength :
          section.nextOffset !== end || end <= offset || end >= first.totalLength)) invalid("简历预览详情游标未推进");
      if (section.type !== "string") {
        for (const [index, item] of section.items.entries()) {
          const position = offset + index;
          if (!item || typeof item.key !== "string" || keys.has(item.key) || section.type === "array" && item.key !== String(position)) {
            invalid("简历预览详情键无效");
          }
          keys.add(item.key);
          consume((position ? 1 : 0) + (section.type === "object" ? bytes(item.key) + 1 : 0));
          const hasValue = Object.hasOwn(item, "value");
          if (hasValue === Object.hasOwn(item, "detail")) invalid("简历预览详情条目无效");
          let child;
          if (hasValue) { consume(bytes(item.value)); child = item.value; }
          else {
            const childPath = [...path, position];
            if (JSON.stringify(item.detail?.path) !== JSON.stringify(childPath)) invalid("简历预览详情路径无效");
            child = await readDetail(childPath);
          }
          entries.push([item.key, child]);
        }
      }
      if (section.nextOffset === null) {
        if (first.type === "string") return chunks.join("");
        return first.type === "array" ? entries.map(([, value]) => value) : Object.fromEntries(entries);
      }
      offset = end;
    }
  };
  for (const field of fields) report[field] = await readDetail([field]);
  if (bytes(result) > maxBytes) invalid("完整简历预览超过检查点空间，请拆分流程");
  return result;
}
