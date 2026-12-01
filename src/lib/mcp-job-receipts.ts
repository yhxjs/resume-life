import { getDb } from "./db";
import { jobInputFingerprint, jobMatchesArguments, jobMatchesReceipt, mcpInputHash } from "./mcp-job-input";

type ReceiptJob = { operation: string; request_key: string; input_hash: string; payload_json: string | null };

/** Read-only proof shared by status summaries and persistent receipt recovery. */
export function matchingJobReceiptFingerprint(job: ReceiptJob, receiptHash: string, uploadId?: unknown): string | undefined {
  if (jobMatchesReceipt(job, receiptHash)) return "operation:" + receiptHash;
  if (job.operation !== "extract_uploaded_file" || job.payload_json !== null) return undefined;
  // Completed legacy jobs discarded their payload. The committed upload and six
  // supported mode combinations can prove both hashes without trusting job status.
  if (typeof uploadId !== "string") return undefined;
  for (const ocrMode of ["off", "local", "vision"] as const) {
    for (const pdfMode of ["auto", "image"] as const) {
      const args = { uploadId, ocrMode, pdfMode };
      if (mcpInputHash(args) === receiptHash && jobMatchesArguments(job, args, job.request_key)) {
        return jobInputFingerprint(args);
      }
    }
  }
  return undefined;
}

/** A shared key does not prove that a legacy job produced the committed result. */
export function getMcpJobReceipt(id: string, options: { metadataOnly?: boolean } = {}, db = getDb()) {
  const job = db.prepare(`SELECT j.operation,j.request_key,j.input_hash,j.payload_json,
    r.input_hash AS receipt_hash,r.created_at AS receipt_created_at
    FROM mcp_jobs j LEFT JOIN mcp_creation_receipts r
      ON r.tool=j.operation AND r.request_key=j.request_key AND r.generation=j.generation
    WHERE j.job_id=?`).get(id) as ReceiptJob &
    { receipt_hash: string | null; receipt_created_at: string | null } | undefined;
  if (!job || job.receipt_hash === null) return undefined;
  let fingerprint = matchingJobReceiptFingerprint(job, job.receipt_hash);
  if (!fingerprint && job.operation === "extract_uploaded_file" && job.payload_json === null && !job.input_hash.startsWith("operation:")) {
    // Cleared legacy jobs need the committed upload ID even for read-only lists.
    // Project only that field; pending jobs and current fingerprints need no body lookup.
    const result = db.prepare(`SELECT json_extract(result_json,'$.uploadId') AS upload_id
      FROM mcp_operation_results WHERE tool=? AND request_key=?`).get(job.operation, job.request_key);
    fingerprint = matchingJobReceiptFingerprint(job, job.receipt_hash, result?.upload_id);
  }
  if (!fingerprint) return undefined;
  if (!options.metadataOnly && fingerprint !== job.input_hash) db.prepare("UPDATE mcp_jobs SET input_hash=? WHERE job_id=?").run(fingerprint, id);
  return { input_hash: job.receipt_hash, created_at: job.receipt_created_at! };
}
