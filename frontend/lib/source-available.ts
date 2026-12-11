import type { TestCase } from "@/types";

const documentOf = (record: TestCase) => record.document?.id ?? record.document_id;

/**
 * Only the request that opens a test case asks the server whether its stored source file still
 * exists (V-09). The answer to a save does not carry `source_available`, and a save does not
 * change the stored file, so the last answer for the same document stays in force until the
 * page asks again.
 */
export function withKnownSource(next: TestCase, previous: TestCase | null | undefined): TestCase {
  if (next.source_available !== undefined || !previous || previous.source_available === undefined) return next;
  return documentOf(previous) === documentOf(next) ? { ...next, source_available: previous.source_available } : next;
}
