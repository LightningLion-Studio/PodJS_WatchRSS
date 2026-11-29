import { expect, test } from "bun:test";
import { resolve } from "node:path";

test("saved routes apply teen mode to retained RSS articles", async () => {
  const child = Bun.spawn([
    Bun.which("bun")!, "--conditions=browser", "test", resolve(import.meta.dir, "saved-routes.isolated.ts"),
  ], { stdout: "pipe", stderr: "pipe" });
  const [code, out, err] = await Promise.all([
    child.exited, new Response(child.stdout).text(), new Response(child.stderr).text(),
  ]);
  expect(code, out + err).toBe(0);
  expect(out + err).toContain("2 pass");
});
