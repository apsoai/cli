import { describe, expect, it } from "@jest/globals";
import * as fs from "fs";
import * as path from "path";
import { parseStorage } from "../../src/lib/storage";
import { MCP_STORAGE_DEP, PYTHON_MCP_DEP } from "../../src/lib/utils/crud-deps";

/**
 * The @apso/cli version that releases hosted storage, or null before that release.
 * The pull request from release/storage to main is the source of this value.
 */
const STORAGE_RELEASE_VERSION: string | null = "2.3.0";

// The last @apso/mcp version without the hosted storage tools.
const MCP_BEFORE_STORAGE = "0.5.0";
const NOT_RELEASED = "Not released";
const LANGUAGES = ["TypeScript", "Python", "Go"];
const CLI = "Minimum @apso/cli";
const SHARED = "Minimum shared package";

const root = path.join(__dirname, "..", "..");
const GUIDE = "docs/hosted-storage-upgrade.md";
const read = (file: string): string =>
  fs.readFileSync(path.join(root, file)).toString();
const realGuide = (): string => read(GUIDE);

interface CheckInput {
  cliVersion: string | null;
  mcpVersion: string;
  pythonMcpDep: string;
  baseBranch?: string;
}

const realInput: CheckInput = {
  cliVersion: STORAGE_RELEASE_VERSION,
  mcpVersion: MCP_STORAGE_DEP["@apso/mcp"].replace(/^\D+/, ""),
  pythonMcpDep: PYTHON_MCP_DEP,
  baseBranch: process.env.GITHUB_BASE_REF,
};
const released: CheckInput = {
  cliVersion: "9.8.7",
  mcpVersion: "9.9.9",
  pythonMcpDep: PYTHON_MCP_DEP,
};

// The text below a level 2 heading, up to the next one.
function section(text: string, heading: string): string {
  const found = text
    .split(/^## /m)
    .find((part) => part.startsWith(heading + "\n"));
  if (!found) throw new Error("No section: " + heading);
  return found.slice(heading.length + 1);
}

const cellsOf = (line: string): string[] =>
  line
    .split("|")
    .slice(1, -1)
    .map((cell) => cell.trim());
const plain = (cell = ""): string => cell.replace(/`/g, "").trim();

function versionTable(guide: string): { columns: string[]; rows: string[][] } {
  const [header = [], , ...rows] = section(guide, "Required versions")
    .split("\n")
    .filter((line) => line.startsWith("|"))
    .map((line) => cellsOf(line));
  return { columns: header.map((cell) => plain(cell)), rows };
}

// One message for each problem in the "Required versions" table.
function guideProblems(guide: string, input: CheckInput): string[] {
  const problems: string[] = [];
  const { columns, rows } = versionTable(guide);
  const mcpReleased = input.mcpVersion !== MCP_BEFORE_STORAGE;
  const cliExpected = input.cliVersion ?? NOT_RELEASED;
  const mcpExpected =
    "@apso/mcp " + (mcpReleased ? input.mcpVersion : NOT_RELEASED);

  for (const language of LANGUAGES) {
    const row = rows.find((cells) => plain(cells[0]) === language);
    if (!row) {
      problems.push(language + ": the row is absent");
      continue;
    }
    const cli = plain(row[columns.indexOf(CLI)]);
    if (cli !== cliExpected)
      problems.push(
        `${language}: the @apso/cli version is "${cli}", expected "${cliExpected}"`
      );
    const shared = plain(row[columns.indexOf(SHARED)]);
    if (language === "TypeScript" && shared !== mcpExpected)
      problems.push(
        `TypeScript: the shared package is "${shared}", expected "${mcpExpected}"`
      );
    if (
      language === "Python" &&
      !row[columns.indexOf(SHARED)]?.includes("`" + input.pythonMcpDep + "`")
    )
      problems.push(
        `Python: the requirement is different, expected "${input.pythonMcpDep}" in "${shared}"`
      );
  }

  if (input.baseBranch === "main") {
    if (!input.cliVersion)
      problems.push(
        `Set STORAGE_RELEASE_VERSION and the CLI versions in ${GUIDE} before the release to main`
      );
    if (!mcpReleased)
      problems.push(
        `Set MCP_STORAGE_DEP to the storage release and the @apso/mcp version in ${GUIDE} before the release to main`
      );
  }
  return problems;
}

// The guide with one table cell replaced, found by its row and its column.
function withCell(
  guide: string,
  language: string,
  column: string,
  value: string
): string {
  const index = versionTable(guide).columns.indexOf(column);
  let replaced = 0;
  const result = guide
    .split("\n")
    .map((line) => {
      const cells = cellsOf(line);
      if (!line.startsWith("|") || plain(cells[0]) !== language || index < 0)
        return line;
      replaced += 1;
      cells[index] = value;
      return "| " + cells.join(" | ") + " |";
    })
    .join("\n");
  if (replaced !== 1)
    throw new Error("Expected one cell: " + language + ", " + column);
  return result;
}

function withVersions(guide: string, cli: string, mcp: string): string {
  let result = withCell(guide, "TypeScript", SHARED, "`@apso/mcp` " + mcp);
  for (const language of LANGUAGES)
    result = withCell(result, language, CLI, cli);
  return result;
}

const releasedGuide = (): string => withVersions(realGuide(), "9.8.7", "9.9.9");

// Expect each text in this order; each search starts after the previous match.
function expectInOrder(text: string, parts: string[]): void {
  let from = 0;
  for (const part of parts) {
    const at = text.indexOf(part, from);
    if (at < 0) throw new Error('"' + part + '" is absent or out of order');
    from = at + part.length;
  }
}

// Each apso command in a bash block or in an inline code span.
function apsoCommands(guide: string): string[] {
  const blocks = [
    ...guide.matchAll(/^\s*```bash\n([\S\s]*?)^\s*```/gm),
  ].flatMap((match) => match[1].split("\n"));
  const prose = guide.replace(/^\s*```[\S\s]*?^\s*```/gm, "");
  const spans = [...prose.matchAll(/`([^\n`]+)`/g)].map((match) => match[1]);
  return [...blocks, ...spans]
    .map((line) => line.trim())
    .filter((line) => /^apso(\s|$)/.test(line));
}

// The module of the longest command path that has a file in src/commands.
function commandFile(words: string[]): string | undefined {
  for (let length = words.length; length > 0; length -= 1) {
    const base = path.join(root, "src", "commands", ...words.slice(0, length));
    const file = [base + ".ts", path.join(base, "index.ts")].find((candidate) =>
      fs.existsSync(candidate)
    );
    if (file) return file;
  }
  return undefined;
}

describe("claims for the storage tools (#501)", () => {
  it("[501.9] states the necessary claims for each tool", () => {
    const claims = section(realGuide(), "Token claims");
    const [header = [], , ...rows] = claims
      .split("\n")
      .filter((line) => line.startsWith("|"))
      .map((line) => cellsOf(line));
    expect(header.map((cell) => plain(cell))).toEqual([
      "Tool",
      "storage: permission",
      "Scopes when auth.scopes is true (TypeScript)",
    ]);
    const none = "None in TypeScript, Python or Go";
    expect(rows.map((row) => row.map((cell) => plain(cell)))).toEqual([
      ["upload_file", none, "storage:upload and storage:write"],
      ["list_files", none, "storage:list"],
      ["download_file", none, "storage:download"],
      ["delete_file", none, "storage:remove"],
    ]);

    for (const statement of [
      "TypeScript, Python and Go need no tenant claim for storage tools.",
      "The service always sends tenant `default`.",
      "A `storage:` name in the `permissions` claim has no effect.",
      "If a bucket policy permits `remove` for `signed-in`, each signed-in user can permanently delete all files of that bucket.",
    ])
      expect(claims).toContain(statement);

    const guide = realGuide();
    expect(guide).toContain("The TypeScript tools take no `bucket` argument.");
    expect(guide).toContain(
      "do not set `APSO_STORAGE_VALIDATE_BUCKET` for a TypeScript service"
    );
    const regenerate = section(guide, "Regenerate the service");
    expect(regenerate).toMatch(
      /new TypeScript project with no `\.apso\/autogen\.lock`.*exit with code 2/
    );
    expectInOrder(regenerate, [
      "commit the project",
      "apso generate --adopt",
      "`--adopt` writes over generated files that differ",
    ]);
  });
});

describe("hosted storage upgrade guide (#486)", () => {
  it("[486.1] shows the required CLI and package versions for each language", () => {
    const { columns, rows } = versionTable(realGuide());
    expect(columns).toEqual(["Language", CLI, SHARED]);
    expect(rows.map((row) => row[0])).toEqual(LANGUAGES);
    expect(new Set(rows.map((row) => row[1])).size).toBe(1);
    expect(rows[0][1]).not.toBe("");
    expect(rows[0][2]).toContain("@apso/mcp");
    expect(rows[1][2]).toContain(PYTHON_MCP_DEP);
    expect(rows[1][2]).toContain("No shared Apso package");
    expect(rows[2][2]).toContain("No shared Apso package");
  });

  it("[486.2] matches the documented versions with the release constants", () => {
    expect(guideProblems(realGuide(), realInput)).toEqual([]);
    expect(guideProblems(releasedGuide(), released)).toEqual([]);
  });

  it("[486.3] fails the check when a documented version is different", () => {
    for (const language of LANGUAGES) {
      const problems = guideProblems(
        withCell(releasedGuide(), language, CLI, "9.8.6"),
        released
      );
      expect(problems).toHaveLength(1);
      expect(problems[0]).toContain(language);
      expect(problems[0]).toContain("9.8.6");
      expect(problems[0]).toContain("9.8.7");
    }

    for (const version of ["9.9.8", NOT_RELEASED]) {
      const problems = guideProblems(
        withVersions(realGuide(), "9.8.7", version),
        released
      );
      expect(problems).toHaveLength(1);
      expect(problems[0]).toContain("@apso/mcp");
      expect(problems[0]).toContain(version);
      expect(problems[0]).toContain("9.9.9");
    }

    const python = withCell(
      releasedGuide(),
      "Python",
      SHARED,
      "No shared Apso package. `mcp>=1.0,<2`"
    );
    const problems = guideProblems(python, released);
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain("Python");
    expect(problems[0]).toContain(PYTHON_MCP_DEP);
  });

  it.each(LANGUAGES)(
    "[486.4] fails the check when the guide omits %s",
    (language) => {
      const guide = releasedGuide()
        .split("\n")
        .filter((line) => !line.startsWith("| " + language + " |"))
        .join("\n");
      const problems = guideProblems(guide, released);
      expect(problems).toHaveLength(1);
      expect(problems[0]).toContain(language);
    }
  );

  it("[486.5] shows no version number before the storage release", () => {
    const input: CheckInput = {
      ...released,
      cliVersion: null,
      mcpVersion: "0.5.0",
    };
    const guide = withVersions(realGuide(), NOT_RELEASED, NOT_RELEASED);
    expect(guideProblems(guide, input)).toEqual([]);

    const cli = guideProblems(withCell(guide, "Go", CLI, "2.2.1"), input);
    expect(cli).toHaveLength(1);
    expect(cli[0]).toContain("2.2.1");

    const mcp = guideProblems(
      withVersions(guide, NOT_RELEASED, "0.5.0"),
      input
    );
    expect(mcp).toHaveLength(1);
    expect(mcp[0]).toContain("@apso/mcp");
    expect(mcp[0]).toContain("0.5.0");
  });

  it("[486.6] refuses a release to main without the storage versions", () => {
    const noCli = guideProblems(
      withVersions(realGuide(), NOT_RELEASED, "9.9.9"),
      {
        ...released,
        cliVersion: null,
        baseBranch: "main",
      }
    );
    expect(noCli).toHaveLength(1);
    expect(noCli[0]).toContain("STORAGE_RELEASE_VERSION");
    expect(noCli[0]).toContain(GUIDE);

    const noMcp = guideProblems(
      withVersions(realGuide(), "9.8.7", NOT_RELEASED),
      {
        ...released,
        mcpVersion: "0.5.0",
        baseBranch: "main",
      }
    );
    expect(noMcp).toHaveLength(1);
    expect(noMcp[0]).toContain("MCP_STORAGE_DEP");
    expect(noMcp[0]).toContain(GUIDE);

    expect(
      guideProblems(releasedGuide(), { ...released, baseBranch: "main" })
    ).toEqual([]);
  });

  it("[486.7] shows a valid storage declaration for .apsorc", () => {
    const block = /```json\n([\S\s]*?)```/.exec(
      section(realGuide(), "Add the storage declaration")
    );
    const { storage } = JSON.parse(block?.[1] ?? "{}");
    expect(parseStorage(storage)).toEqual({
      buckets: [{ name: "invoices", public: false }],
    });
  });

  it("[486.8] shows the regenerate and redeploy commands for an existing service", async () => {
    const guide = realGuide();
    expectInOrder(section(guide, "Regenerate the service"), [
      "apso schema validate --local",
      "apso generate",
    ]);
    expectInOrder(section(guide, "Redeploy the service"), [
      "apso storage create invoices --env staging",
      "apso schema push",
      "apso deploy --env staging",
      "apso storage create invoices --env production",
      "apso deploy --env production",
    ]);

    const commands = apsoCommands(guide).filter(
      (command) => command !== "apso --version"
    );
    expect(commands).toContain("apso generate --adopt");
    for (const command of commands) {
      const words = command.split(/\s+/).slice(1);
      const file = commandFile(words);
      if (!file) throw new Error("Not a CLI command: " + command);
      // eslint-disable-next-line no-await-in-loop -- one command at a time, so a failure names it
      const { default: commandClass } = await import(file);
      const flags = Object.keys(commandClass.flags ?? {});
      for (const word of words.filter((item) => item.startsWith("--"))) {
        const flag = word.slice(2).split("=")[0];
        if (!flags.includes(flag))
          throw new Error("Not a flag of the command: " + command);
      }
    }
  });

  it("[486.9] shows the procedure to verify the four hosted storage tools", () => {
    // The first numbered list of the section; a second one is for absent tools.
    const procedure =
      /^1\. .*(?:\n\d+\. .*)+/m.exec(
        section(realGuide(), "Verify the storage tools")
      )?.[0] ?? "";
    expect(procedure).toContain("/mcp");
    expectInOrder(procedure, [
      "upload_file",
      "list_files",
      "download_file",
      "delete_file",
    ]);
    expect(procedure).toContain(
      "Compare the downloaded bytes with the uploaded bytes."
    );
    expect(procedure).toMatch(
      /delete_file.*version ID.*deletes only the uploaded version/
    );
  });

  it("[486.10] states that files uploaded before redeployment stay available", () => {
    expect(section(realGuide(), "Existing files")).toContain(
      "Files that you uploaded before the redeployment stay available."
    );
  });

  it("[486.11] states that a service without storage does not change", () => {
    expect(section(realGuide(), "Services without storage")).toContain(
      "A service without a `storage` declaration does not change."
    );
  });

  it("[486.12] links to the guide from README.md", () => {
    expect(section(read("README.md"), "Storage declarations")).toContain(
      "](" + GUIDE + ")"
    );
    expect(fs.existsSync(path.join(root, GUIDE))).toBe(true);
  });
});
