import test from "node:test";
import assert from "node:assert/strict";

import { isJsonSchemaOrgSchema } from "../lib/schema-url.mjs";

test("accepts the published JSON Schema draft URL", () => {
  assert.equal(isJsonSchemaOrgSchema("https://json-schema.org/draft/2020-12/schema"), true);
  assert.equal(isJsonSchemaOrgSchema("http://json-schema.org/draft-07/schema#"), true);
});

test("rejects a URL that merely mentions json-schema.org", () => {
  assert.equal(isJsonSchemaOrgSchema("https://evil.example/json-schema.org/schema"), false);
  assert.equal(isJsonSchemaOrgSchema("https://json-schema.org.evil.example/schema"), false);
  assert.equal(isJsonSchemaOrgSchema("https://evil.example/?next=json-schema.org"), false);
});

test("rejects non-URLs and non-strings", () => {
  assert.equal(isJsonSchemaOrgSchema("json-schema.org"), false);
  assert.equal(isJsonSchemaOrgSchema(undefined), false);
  assert.equal(isJsonSchemaOrgSchema({ href: "https://json-schema.org" }), false);
});
