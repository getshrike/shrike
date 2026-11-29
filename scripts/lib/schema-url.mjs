/** True only when `value` is a URL whose host is exactly json-schema.org. */

export function isJsonSchemaOrgSchema(value) {
  if (typeof value !== "string") return false;
  try {
    return new URL(value).hostname === "json-schema.org";
  } catch {
    return false;
  }
}
