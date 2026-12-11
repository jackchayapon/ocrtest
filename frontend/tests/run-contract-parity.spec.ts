import { expect, test } from "@playwright/test";
import { readFileSync } from "node:fs";
import { runContract } from "../lib/evaluation-contract";
import type { TestCase } from "../types";

// Client copy of MatrixService.run_contract, checked on the same table as the server
// (backend/tests/test_run_contract_parity.py). Runs in Node, no browser.
type Case = { name: string; test: Pick<TestCase, "workflow" | "evaluation_mode">; run: NonNullable<TestCase["runs"]>[number]; expected: 0 | 1 | 2 };
const { cases } = JSON.parse(readFileSync("../backend/tests/fixtures/run_contract_cases.json", "utf8")) as { cases: Case[] };

test("client run contract equals the server rule on every shared case", () => {
  expect(cases.length).toBeGreaterThan(10);
  expect(new Set(cases.map((c) => c.expected))).toEqual(new Set([0, 1, 2]));
  for (const c of cases) expect(runContract(c.test, c.run), c.name).toBe(c.expected);
});
