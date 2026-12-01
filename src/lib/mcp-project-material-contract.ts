import * as z from "zod/v4";

export const materialTextSchema = z.string().refine(value => value.isWellFormed(), "材料字段必须是完整的 Unicode 文本");

/** The same optional fields are accepted by formal edits and rebase proposals. */
export const materialEditFields = {
  title: materialTextSchema.trim().min(1).max(200).optional(),
  content: materialTextSchema.min(1).max(100_000).optional(),
  filename: materialTextSchema.max(1000).optional(),
};
export const materialEditInputSchema = z.strictObject({
  projectId: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  materialId: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  expectedRevision: z.string().regex(/^[a-f0-9]{64}$/),
  ...materialEditFields,
});
