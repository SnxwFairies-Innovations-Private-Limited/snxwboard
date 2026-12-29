import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const read = (path: string): string => readFileSync(new URL(path, import.meta.url), "utf8");
const workflow = read("../../.github/workflows/deploy-edge.yml");
const database = /"database_name":\s*"([^"]+)"/.exec(read("../wrangler.jsonc"))![1];
const step = (name: string): string =>
  workflow.split(/^ {6}- /m).find((block) => block.startsWith(`name: ${name}\n`)) ?? "";

describe("deploy-edge D1 rollback safety", () => {
  it("records the production Time Travel bookmark before migrating and fails without one", () => {
    const record = step("Record D1 Time Travel bookmark");
    expect(record).toContain(`wrangler d1 time-travel info ${database} --json`);
    expect(record).toMatch(/if \[ -z "\$bookmark" \]; then[\s\S]*exit 1/);
    expect(record).toContain("$GITHUB_STEP_SUMMARY");
    expect(workflow.indexOf("name: Record D1 Time Travel bookmark")).toBeLessThan(
      workflow.indexOf("name: Migrate D1 (remote)"),
    );
  });

  it("warns on rollback that the database stays migrated and does not restore it", () => {
    const rollback = step("Roll back on failed smoke check");
    expect(rollback).toContain("The database is NOT rolled back");
    expect(rollback).toContain("GitHub webhooks and digest writes");
    expect(rollback).toContain("${bookmark}");
    expect(workflow).not.toContain("time-travel restore");
  });
});
