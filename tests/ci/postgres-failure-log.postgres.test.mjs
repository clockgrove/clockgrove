import { appendFile, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { withDatabaseFailureLog } from "../../scripts/database/lib.mjs";

it("rejects forged log prefixes and payload continuations while isolating owned copies", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "clockgrove-log-records-"));
  const log = path.join(root, "postgres.log");
  const output = vi.spyOn(console, "error").mockImplementation(() => {});
  const prefix = "2026-12-12 01:02:03.004 UTC [123] ";
  const frame = "PL/pgSQL function clockgrove.append_command(jsonb,text) line 119 at PERFORM";
  const failure = new Error("fixture failure");
  try {
    await writeFile(log, `${prefix}clockgrove_1 [secret-token] ERROR:  deadlock detected\n`);
    await expect(
      withDatabaseFailureLog(log, "clockgrove_1", async () => {
        await appendFile(
          log,
          [
            `secret-token ${prefix}clockgrove_1 [secret-token] ERROR:  deadlock detected`,
            `${prefix}clockgrove_1 [secret-token] ERROR:  payload-secret`,
            `\t${frame}`,
            `${prefix}clockgrove_10 [secret-token] CONTEXT:  ${frame}`,
            `\t${frame}`,
            `${prefix}clockgrove_1_wcopy [secret-token] [bracketed-token] ERROR:  deadlock detected`,
            `${prefix}clockgrove_1_wcopy [secret-token] DETAIL:  secret-row`,
            `\t${frame}`,
            `${prefix}clockgrove_1_wcopy [secret-token] [bracketed-token] CONTEXT:  SQL statement "secret-row"`,
            `\t${frame}`,
            `\tSQL statement "secret-token`,
            `\tPL/pgSQL function secret_row_payload() line 1 at PERFORM`,
            `\tsecret-token"`,
            `\t${frame}`,
            `${prefix}clockgrove_2 [secret-token] ERROR:  division by zero`,
          ].join("\n") + "\n",
        );
        await appendFile(
          log,
          `${prefix}clockgrove_2 [secret-token] ERROR:  division by zero\n`.repeat(30_000),
        );
        throw failure;
      }),
    ).rejects.toBe(failure);
    expect(output.mock.calls).toEqual([
      [`2026-12-12 01:02:03.004 [123] clockgrove_1_wcopy ERROR:  deadlock detected\n\t${frame}`],
    ]);
    output.mockClear();
    await expect(
      withDatabaseFailureLog(log, undefined, async () => {
        await appendFile(
          log,
          `${prefix}clockgrove-template/world [secret-token] [bracketed-token] ERROR:  deadlock detected\n${prefix}clockgrove-template/world [secret-token] [bracketed-token] CONTEXT:  ${frame}\n`,
        );
        throw failure;
      }),
    ).rejects.toBe(failure);
    expect(output.mock.calls).toEqual([
      [
        `2026-12-12 01:02:03.004 [123] clockgrove-template/world ERROR:  deadlock detected\n2026-12-12 01:02:03.004 [123] clockgrove-template/world CONTEXT:  ${frame}`,
      ],
    ]);
  } finally {
    output.mockRestore();
    await rm(root, { recursive: true, force: true });
  }
});
