import { expect, jest } from "@jest/globals";

const execFileSync = jest.fn((..._a: unknown[]) => "");
const execSync = jest.fn((..._a: unknown[]) => "");
jest.mock("child_process", () => ({
  execFileSync: (...a: unknown[]) => execFileSync(...a),
  execSync: (...a: unknown[]) => execSync(...a),
}));

import { pushHead } from "../../src/lib/git";

test("[284.11] a branch name from the platform is passed to git as one argument, not through a shell", () => {
  pushHead("/repo", "x;touch pwned");
  expect(execFileSync).toHaveBeenCalledWith(
    "git",
    ["push", "-u", "origin", "HEAD:x;touch pwned"],
    expect.objectContaining({ cwd: "/repo" })
  );
  const opts = execFileSync.mock.calls[0][2] as unknown as { shell?: unknown };
  expect(opts.shell).toBeUndefined();
  expect(execSync).not.toHaveBeenCalled();
});
