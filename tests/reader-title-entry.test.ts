import {expect, test} from "bun:test";
import {resolve} from "node:path";

test.each([
  ["production reader title hook renders its native paragraph and settled-state contracts", "reader-title-entry.isolated.ts"],
  ["retained reader controls release their native tree on trim or disposal", "reader-header-view.isolated.ts"],
])("%s", async (_name,file) => {
  // Bun module mocks are process-global; browser conditions enable real Solid effects.
  const child = Bun.spawn([Bun.which("bun")!, "--conditions=browser", "test", resolve(import.meta.dir, file!)], {stdout: "pipe", stderr: "pipe"});
  const [exit, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
  expect(exit, stdout + stderr).toBe(0);
  expect(stdout + stderr).toMatch(/[1-9]\d* pass/);
});
