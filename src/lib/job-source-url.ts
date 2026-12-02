/** Preserve job IDs in the query and in hash-based career sites. */
export function jobSourceUrl(value: unknown, options: { preserveQueryEncoding?: boolean } = {}): string | null {
  if (typeof value !== "string" || value.length > 8192) return null;
  try {
    const url = new URL(value);
    if (!["https:", "http:"].includes(url.protocol) || url.username || url.password) return null;
    for (const name of [...url.searchParams.keys()]) {
      if (/^(utm_.+|gclid|fbclid)$/i.test(name)) url.searchParams.delete(name);
    }
    // Backups retain previously stored encodings. Runtime comparisons use one serialization.
    if (!options.preserveQueryEncoding) url.search = url.searchParams.toString();
    if (/^#(?:apply|description|details|top)$/i.test(url.hash)) url.hash = "";
    return url.href;
  } catch {
    return null;
  }
}
