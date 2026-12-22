/**
 * HTTP proof of "cascadeInsert" (apsoai/cli#309) on a generated TypeScript
 * service that runs on PGlite. scripts/scaffold-smoke.sh runs it in the
 * project it scaffolds from test/fixtures/cascade-insert.apsorc:
 *
 *   ts-node test/scripts/cascade-insert-http.ts <project dir>
 *
 * Each step is named by the scenario it proves. The script generates three
 * variants of the fixture, starts each service, and exits 1 when a step
 * fails or is skipped. At the end it puts the fixture back and generates it.
 */

/* eslint-disable no-await-in-loop -- the scenarios run one after another against one service */
import { execFileSync } from "child_process";
import * as fs from "fs";
import * as http from "http";
import * as path from "path";
import { ApsorcType, parseApsorcV2 } from "../../src/lib/apsorc-parser";
import { SMOKE_KEY, Step, checkEndpoints, cliBinPath, smokeTest } from "../../src/lib/verify";

type Res = { status: number; body: string; json: any };
type Row = Record<string, any>;

const CLI_ROOT = path.resolve(__dirname, "../..");

const call = (base: string, method: string, route: string, body?: unknown) =>
  new Promise<Res>((resolve, reject) => {
    const data = body === undefined ? undefined : JSON.stringify(body);
    http
      .request(
        base + route,
        {
          method,
          timeout: 15_000,
          headers: {
            "x-api-key": SMOKE_KEY,
            ...(data && {
              "content-type": "application/json",
              "content-length": Buffer.byteLength(data),
            }),
          },
        },
        (res) => {
          let text = "";
          res.on("data", (d) => {
            text += d;
          });
          res.on("end", () => {
            let json: unknown;
            try {
              json = JSON.parse(text);
            } catch {
              json = undefined;
            }
            resolve({ status: res.statusCode ?? 0, body: text, json });
          });
        }
      )
      .on("timeout", function (this: http.ClientRequest) {
        this.destroy(new Error(`No response to ${method} ${route} within 15s`));
      })
      .on("error", reject)
      .end(data);
  });

const need = (ok: unknown, message: string) => {
  if (!ok) throw new Error(message);
};

/** A client for the started service, with the checks the scenarios share. */
const client = (base: string) => {
  const api = {
    post: (route: string, body: unknown) => call(base, "POST", route, body),
    patch: (route: string, body: unknown) => call(base, "PATCH", route, body),
    get: (route: string) => call(base, "GET", route),
    del: (route: string) => call(base, "DELETE", route),
    async list(route: string): Promise<Row[]> {
      const res = await api.get(`${route}?limit=100`);
      need([200, 206].includes(res.status), `GET ${route}: ${res.status} ${res.body}`);
      return Array.isArray(res.json) ? res.json : res.json.data;
    },
    async create(route: string, body: unknown): Promise<Row> {
      const res = await api.post(route, body);
      need(res.status === 201, `POST ${route}: ${res.status} ${res.body}`);
      return res.json;
    },
    async count(route: string): Promise<number> {
      const rows = await api.list(route);
      return rows.length;
    },
    async authorsNamed(name: string): Promise<number> {
      const rows = await api.list("/Authors");
      return rows.filter((a) => a.name === name).length;
    },
    /** Deletes every Book, then every Author. */
    async wipe() {
      for (const route of ["/Books", "/Authors"])
        for (const row of await api.list(route))
          await api.del(`${route}/${encodeURIComponent(String(row.id ?? row.authorId))}`);
    },
  };
  return api;
};

type Api = ReturnType<typeof client>;
type Scenario = [name: string, run: (api: Api) => Promise<void>];

const variantA: Scenario[] = [
  [
    "[309.8] the service with cascadeDelete and cascadeInsert on one ManyToOne builds and starts",
    async () => {
      const entity = fs.readFileSync("src/autogen/Book/Book.entity.ts", "utf8").replace(/\s+/g, " ");
      need(
        entity.includes('{ onDelete: "CASCADE", cascade: ["insert"] }'),
        "Book.entity.ts has no single options object with onDelete and cascade"
      );
    },
  ],
  [
    '[309.1] POST /Books with title "Dune" and a nested author and no authorId creates both rows',
    async (api) => {
      await api.create("/Books", { title: "Dune", author: { name: "Frank Herbert" } });
      const authors = await api.list("/Authors");
      need(authors.length === 1 && authors[0].name === "Frank Herbert", `Authors: ${JSON.stringify(authors)}`);
      const books = await api.list("/Books");
      need(
        books.length === 1 && books[0].title === "Dune" && books[0].authorId === authors[0].id,
        `Books: ${JSON.stringify(books)}`
      );
    },
  ],
  [
    "[309.4] a nested author that fails AuthorCreate validation gets 400 and stores no row",
    async (api) => {
      const res = await api.post("/Books", { title: "Dune", author: { name: 42 } });
      need(res.status === 400, `status ${res.status} ${res.body}`);
      need(res.body.includes("author.name"), `the error does not name author.name: ${res.body}`);
      need((await api.count("/Authors")) === 0, "an Author row was stored");
      need((await api.count("/Books")) === 0, "a Book row was stored");
    },
  ],
  ...(
    [
      ["no authorId and no author", { title: "Dune" }],
      ["no authorId and author null", { title: "Dune", author: null }],
      ["no authorId and author []", { title: "Dune", author: [] }],
    ] as const
  ).map(
    ([label, body]): Scenario => [
      `[309.7] a POST with ${label} gets 400 and stores no Book`,
      async (api) => {
        const res = await api.post("/Books", body);
        need(res.status === 400, `status ${res.status} ${res.body}`);
        need((await api.count("/Books")) === 0, "a Book row was stored");
      },
    ]
  ),
  [
    '[309.7] a POST with the authorId of a stored Author and author { "name": "X" } gets 400 and stores no Book',
    async (api) => {
      const stored = await api.create("/Authors", { name: "Stored" });
      const res = await api.post("/Books", { title: "Dune", authorId: stored.id, author: { name: "X" } });
      need(res.status === 400, `status ${res.status} ${res.body}`);
      need((await api.count("/Books")) === 0, "a Book row was stored");
      need((await api.authorsNamed("X")) === 0, "an Author named X was stored");
    },
  ],
  [
    "[309.7] a POST with the authorId of a stored Author and author null gets 400 and stores no Book",
    async (api) => {
      const stored = await api.create("/Authors", { name: "Stored" });
      const res = await api.post("/Books", { title: "Dune", authorId: stored.id, author: null });
      need(res.status === 400, `status ${res.status} ${res.body}`);
      need((await api.count("/Books")) === 0, "a Book row was stored");
    },
  ],
  [
    "[309.6] serial: a nested author with a stored id inserts a new Author and leaves the stored one unchanged",
    async (api) => {
      const a1 = await api.create("/Authors", { name: "Original" });
      const book = await api.create("/Books", { title: "Dune", author: { id: a1.id, name: "Changed" } });
      const stored = await api.get(`/Authors/${a1.id}`);
      need(stored.json?.name === "Original", `Author ${a1.id}: ${stored.body}`);
      const row = await api.get(`/Books/${book.id}`);
      const bookAuthor = await api.get(`/Authors/${row.json?.authorId}`);
      need(bookAuthor.json?.name === "Changed", `the Book's author: ${bookAuthor.body}`);
      need((await api.count("/Authors")) === 2, "the database does not have 2 Author rows");
    },
  ],
  [
    '[309.11] a nested author is rolled back when the Book insert fails on the unique title "Dune"',
    async (api) => {
      const seed = await api.create("/Authors", { name: "Seed" });
      await api.create("/Books", { title: "Dune", authorId: seed.id });
      const res = await api.post("/Books", { title: "Dune", author: { name: "New Author" } });
      need(res.status !== 201, `status ${res.status} ${res.body}`);
      need((await api.authorsNamed("New Author")) === 0, "the Author New Author was stored");
    },
  ],
  [
    "[309.13] a PATCH with a nested author inserts no Author",
    async (api) => {
      const seed = await api.create("/Authors", { name: "Seed" });
      const b1 = await api.create("/Books", { title: "Dune", authorId: seed.id });
      const res = await api.patch(`/Books/${b1.id}`, { author: { name: "Sneaky" } });
      need(res.status < 500, `status ${res.status} ${res.body}`);
      need((await api.authorsNamed("Sneaky")) === 0, "the Author Sneaky was stored");
      const row = await api.get(`/Books/${b1.id}`);
      need(row.json?.authorId === seed.id, `Book ${b1.id}: ${row.body}`);
    },
  ],
];

const variantB: Scenario[] = [
  [
    "[309.6] uuid: a nested author with a stored id links the stored Author and leaves it unchanged",
    async (api) => {
      const a1 = await api.create("/Authors", { name: "Original" });
      const book = await api.create("/Books", { title: "Dune", author: { id: a1.id, name: "Changed" } });
      const stored = await api.get(`/Authors/${a1.id}`);
      need(stored.json?.name === "Original", `Author ${a1.id}: ${stored.body}`);
      const row = await api.get(`/Books/${book.id}`);
      need(row.json?.authorId === a1.id, `Book ${book.id}: ${row.body}`);
      need((await api.count("/Authors")) === 1, "the database does not have 1 Author row");
    },
  ],
];

const variantC: Scenario[] = [
  [
    '[309.14] a POST with title "Dune" only is accepted when the relationship is nullable',
    async (api) => {
      const book = await api.create("/Books", { title: "Dune" });
      const row = await api.get(`/Books/${book.id}`);
      need(row.json && row.json.authorId === null, `Book ${book.id}: ${row.body}`);
    },
  ],
];

const typedBook = {
  title: "Dune",
  price: 12.5,
  edition: "print",
  rating: 5,
  weight: 1.25,
  ratio: 2.5,
  metadata: { binding: "paperback" },
};
const textAuthor = { id: "frank-herbert", name: "Frank Herbert" };

const variantD: Scenario[] = [
  [
    "[340.1] numeric strings keep their precision on a cascade insert",
    async (api) => {
      const price = "12.12345678901234567890";
      await api.create("/Books", { ...typedBook, price, author: textAuthor });
      const row = await api.get("/Books/frank-herbert");
      need(row.status === 200 && row.json?.price === price, `stored Book: ${row.body}`);
    },
  ],
  [
    "[340.2] a nested Author may have a non-UUID text primary key",
    async (api) => {
      await api.create("/Books", { ...typedBook, author: textAuthor });
      const row = await api.get("/Authors/frank-herbert");
      need(row.status === 200 && row.json?.name === textAuthor.name, `stored Author: ${row.body}`);
    },
  ],
  [
    "[340.3] jsonb objects and the numeric field aliases pass create validation",
    async (api) => {
      await api.create("/Books", { ...typedBook, author: textAuthor });
      const row = await api.get("/Books/frank-herbert");
      need(row.status === 200 && row.json?.metadata?.binding === "paperback" &&
        row.json?.rating === 5 && row.json?.weight === 1.25 && row.json?.ratio === 2.5, `stored Book: ${row.body}`);
    },
  ],
  [
    "[340.4] a required primary relationship needs a key or a nested parent",
    async (api) => {
      const res = await api.post("/Books", typedBook);
      need(res.status === 400 && res.body.includes("authorId"), `status ${res.status} ${res.body}`);
    },
  ],
  [
    "[340.5] bulk create requires a bulk array",
    async (api) => {
      const res = await api.post("/Books/bulk", {});
      need(res.status === 400, `status ${res.status} ${res.body}`);
    },
  ],
  [
    "[340.6] bulk create refuses a null row",
    async (api) => {
      const res = await api.post("/Books/bulk", { bulk: [null] });
      need(res.status === 400, `status ${res.status} ${res.body}`);
    },
  ],
  [
    "[387.1] bulk writes enforce values, length and numeric bounds before writing",
    async (api) => {
      const author = await api.create("/Authors", textAuthor);
      const valid = { ...typedBook, authorId: author.id };
      for (const [field, value] of [["edition", "other"], ["title", "X"], ["price", -1]] as const) {
        const res = await api.post("/Books/bulk", { bulk: [valid, { ...valid, [field]: value }] });
        need(res.status === 400 && res.body.includes(field), `status ${res.status} ${res.body}`);
        need(await api.count("/Books") === 0, "the invalid batch stored a Book");
      }
      const res = await api.post("/Books/bulk", { bulk: [valid] });
      need(res.status === 201 && await api.count("/Books") === 1, `status ${res.status} ${res.body}`);
    },
  ],
];

type Rc = { entities: Row[]; relationships: Row[] };

const variants: [string, (rc: Rc) => void, Scenario[]][] = [
  [
    "serial Author, unique Book title",
    (rc) => {
      const title = rc.entities.find((e) => e.name === "Book")!.fields.find((f: Row) => f.name === "title");
      title.unique = true;
    },
    variantA,
  ],
  [
    "uuid Author",
    (rc) => {
      rc.entities.find((e) => e.name === "Author")!.primaryKeyType = "uuid";
    },
    variantB,
  ],
  [
    "nullable relationship",
    (rc) => {
      rc.relationships[0].nullable = true;
    },
    variantC,
  ],
  [
    "text Author key, primary relationship and typed Book fields",
    (rc) => {
      rc.entities[0].primaryKeyType = "text";
      rc.entities[1].fields.push(
        { name: "price", type: "numeric", precision: 24, scale: 20, min: 0, max: 100 },
        { name: "edition", type: "varchar", length: 5, values: ["print", "ebook"] },
        { name: "rating", type: "smallint" },
        { name: "weight", type: "double" },
        { name: "ratio", type: "real" },
        { name: "metadata", type: "jsonb" },
      );
      Object.assign(rc.entities[1].fields[0], { minLength: 3, maxLength: 30 });
      rc.relationships[0].primary = true;
    },
    variantD,
  ],
];

const generate = (projectDir: string) =>
  execFileSync(cliBinPath(CLI_ROOT), ["generate", "--language", "typescript"], {
    cwd: projectDir,
    stdio: "inherit",
  });

async function main(): Promise<number> {
  const projectDir = path.resolve(process.argv[2] ?? ".");
  process.chdir(projectDir);
  const rcFile = path.join(projectDir, ".apsorc");
  const fixture = fs.readFileSync(rcFile, "utf8");
  const steps: Step[] = [];
  try {
    for (const [label, change, scenarios] of variants) {
      const rc = JSON.parse(fixture);
      change(rc);
      fs.writeFileSync(rcFile, JSON.stringify(rc, null, 2) + "\n");
      generate(projectDir);
      const { entities, relationshipMap } = parseApsorcV2(rc as ApsorcType);
      console.log(`==> ${label}`);
      const result = await smokeTest(projectDir, entities, relationshipMap, {
        check: async (base, done) => {
          const api = client(base);
          for (const [name, run] of scenarios) {
            let output: string | undefined;
            try {
              await run(api);
            } catch (error) {
              output = (error as Error).message;
            }
            done({ name, ok: output === undefined, output });
            await api.wipe();
          }
        },
      });
      steps.push(...result.steps);
      const ran = new Set(result.steps.map((s) => s.name));
      for (const [name] of scenarios)
        if (!ran.has(name)) steps.push({ name, ok: false, output: "did not run" });
    }
    const appendOnly: Rc = JSON.parse(fixture);
    for (const entity of appendOnly.entities) {
      entity.appendOnly = true;
      entity.fields[0].minLength = 2;
    }
    delete appendOnly.relationships[0].cascadeDelete;
    fs.writeFileSync(rcFile, JSON.stringify(appendOnly, null, 2) + "\n");
    generate(projectDir);
    const { entities, relationshipMap } = parseApsorcV2(appendOnly as ApsorcType);
    console.log("==> appendOnly parent and child");
    const result = await smokeTest(projectDir, entities, relationshipMap, {
      check: async (base, done) => {
        await checkEndpoints(base, "typescript", entities, relationshipMap, done);
        const api = client(base);
        const books = await api.list("/Books");
        const duplicate = await api.post("/Books", {
          id: books[0].id,
          title: "Another Book",
          author: { name: "Another Author" },
        });
        done({
          name: "appendOnly cascade insert refuses an existing child key",
          ok: duplicate.status === 409 && (await api.count("/Books")) === books.length,
          output: duplicate.body,
        });
        const invalid = await api.post("/Books", {
          title: "Another Book",
          author: { name: "X" },
        });
        done({
          name: "cascade insert applies the nested parent's field shorthand",
          ok: invalid.status === 400 && invalid.body.includes("author.name"),
          output: invalid.body,
        });
      },
    });
    steps.push(...result.steps, {
      name: "appendOnly cascade insert",
      ok: result.ok && result.steps.some((s) => s.ok && s.name.endsWith("(cascadeInsert)")),
    });
  } finally {
    fs.writeFileSync(rcFile, fixture);
    generate(projectDir);
  }
  for (const s of steps) {
    // A skipped step proves nothing, so it fails the run.
    const ok = s.ok && s.name !== "skipped";
    console.log(`${ok ? "PASS" : "FAIL"} ${s.name}${s.output && !ok ? `\n     ${s.output}` : ""}`);
  }
  const failed = steps.filter((s) => !s.ok || s.name === "skipped");
  console.log(failed.length === 0 ? "PASS: every cascadeInsert scenario ran" : `FAIL: ${failed.length} step(s)`);
  return failed.length === 0 ? 0 : 1;
}

main().then(
  (code) => {
    process.exitCode = code;
  },
  (error) => {
    console.error(error);
    process.exitCode = 1;
  }
);
