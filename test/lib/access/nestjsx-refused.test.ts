import { describe, expect, it } from "@jest/globals";
import { once } from "events";
import { createServer, IncomingMessage } from "node:http";
import { AddressInfo } from "net";
import {
  AccessModel,
  buildModel,
  call,
  nestjsxRefused,
  widened,
} from "../../../src/lib/access/cases";
import {
  createReport,
  Language,
  LANGUAGES,
} from "../../../src/lib/access/report";
import { parseApsorcV2 } from "../../../src/lib/apsorc-parser";

const failedLabel =
  "[R7] Project: the nestjsx parameter filter is refused with a 400 that names it";
const key = { "x-api-key": "stub-key" };
const user = () => ({ authorization: "Bearer stub-user" });

function modelFor(language: Language): AccessModel {
  const { entities, relationshipMap } = parseApsorcV2({
    version: 2,
    rootFolder: "src",
    entities: [
      { name: "Organization", fields: [{ name: "name", type: "text" }] },
      {
        name: "Project",
        scopeBy: "organizationId",
        fields: [{ name: "title", type: "text" }],
      },
    ],
    relationships: [{ from: "Organization", to: "Project", type: "OneToMany" }],
  } as any);
  return buildModel(entities, relationshipMap, language, {});
}

type Answer = { status: number; body: unknown; range?: string };

async function withStub(
  language: Language,
  field: string,
  run: (
    base: string,
    model: AccessModel,
    requests: IncomingMessage[]
  ) => Promise<void>,
  override?: (req: IncomingMessage) => Answer | undefined
): Promise<void> {
  const requests: IncomingMessage[] = [];
  const model = modelFor(language);
  const server = createServer((req, res) => {
    requests.push(req);
    const url = new URL(req.url!, "http://stub");
    const parameter = [...url.searchParams.keys()]
      .find((name) => name !== "limit")
      ?.replace(/\[.*$/, "");
    const refusedParameter =
      req.headers["x-crud-dialect"] === "nestjsx"
        ? "X-Crud-Dialect"
        : parameter;
    const answer =
      override?.(req) ??
      (refusedParameter
        ? {
            status: 400,
            body: {
              [field]: `'${refusedParameter}' is refused; use PostgREST`,
            },
          }
        : {
            status: 200,
            body: [{ id: 1, organizationId: 1 }],
            range: "0-0/1",
          });
    res.writeHead(answer.status, {
      "content-type": "application/json",
      ...(answer.range ? { "content-range": answer.range } : {}),
    });
    res.end(JSON.stringify(answer.body));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    await run(
      `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
      model,
      requests
    );
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => {
      server.close((error) => {
        if (error) reject(error);
        else resolve();
      });
    });
  }
}

describe("nestjsx refusal in every language", () => {
  it.each([
    ["typescript", "message"],
    ["python", "detail"],
    ["go", "error"],
  ] as [Language, string][])(
    "[327.1] runs all 14 checks for %s using %s",
    async (language, field) => {
      await withStub(language, field, async (base, model, requests) => {
        const report = createReport(language, () => null);
        await nestjsxRefused({
          base,
          model,
          key,
          user,
          t: report.checker("stub"),
        });
        expect(report.results).toHaveLength(14);
        expect(
          report.results.every(
            (result) => result.pass && result.rules.join(",") === "R7"
          )
        ).toBe(true);
        expect(report.rows().find((row) => row.id === "R7")?.result).toBe(
          "pass"
        );
        const project = model.entities.find(
          (entity) => entity.name === "Project"
        )!;
        expect(project.relations).toHaveLength(1);
        const urls = requests.map((req) => new URL(req.url!, base));
        expect(
          urls.slice(0, 9).map((url) => [...url.searchParams.keys()][0])
        ).toEqual([
          "fields",
          "filter",
          "or",
          "join",
          "sort",
          "s",
          "per_page",
          "page",
          "cache",
        ]);
        expect(urls[9].searchParams.has("filter[]")).toBe(true);
        expect(urls[10].pathname).toBe(`${project.route}/1`);
        expect(urls[10].searchParams.get("join")).toBe(
          project.relations[0].property
        );
        expect(requests[11].headers["x-crud-dialect"]).toBe("nestjsx");
        expect(requests[12].headers.authorization).toBe("Bearer stub-user");
        expect(urls[13].search).toBe("?limit=1");
        expect(
          requests.filter((req) => req.headers["x-api-key"] === "stub-key")
        ).toHaveLength(13);
      });
    }
  );

  it.each(LANGUAGES)(
    "[327.3] reports the unexpected 200 for the legacy filter in %s",
    async (language) => {
      await withStub(
        language,
        "message",
        async (base, model) => {
          const report = createReport(language, () => null);
          await nestjsxRefused({
            base,
            model,
            key,
            user,
            t: report.checker("stub"),
          });
          expect(report.results).toHaveLength(14);
          expect(
            report.results
              .filter((result) => !result.pass)
              .map((result) => result.label)
          ).toEqual([failedLabel]);
          expect(report.rows().find((row) => row.id === "R7")?.result).toBe(
            "FAIL"
          );
        },
        (req) =>
          req.headers["x-api-key"] &&
          req.url?.endsWith("?filter=id%7C%7C%24notnull")
            ? { status: 200, body: [{ id: 1 }, { id: 2 }] }
            : undefined
      );
    }
  );

  it.each([
    { detail: [{ msg: "'filter' PostgREST" }] },
    { detail: null },
    { detail: 7 },
    "'filter' PostgREST",
  ])(
    "[327.7] finishes when the error has no string message: %j",
    async (body) => {
      await withStub(
        "python",
        "detail",
        async (base, model) => {
          const report = createReport("python", () => null);
          await nestjsxRefused({
            base,
            model,
            key,
            user,
            t: report.checker("stub"),
          });
          expect(report.results).toHaveLength(14);
          expect(
            report.results
              .filter((result) => !result.pass)
              .map((result) => result.label)
          ).toEqual([failedLabel]);
        },
        (req) =>
          req.url?.endsWith("?filter=id%7C%7C%24notnull")
            ? { status: 400, body }
            : undefined
      );
    }
  );

  it.each([200, 206])(
    "[327.8] rejects an object envelope with status %s",
    async (status) => {
      await withStub(
        "typescript",
        "message",
        async (base, model) => {
          const project = model.entities.find(
            (entity) => entity.name === "Project"
          )!;
          const res = await call(
            "GET",
            `${base}${project.route}?organizationId=eq.2`,
            { headers: user() }
          );
          const problem = widened(
            model,
            project,
            res,
            { Project: { id: 2 } },
            1
          );
          expect(problem).toBe("answered with an object envelope");
          const report = createReport("typescript", () => null);
          report
            .checker("stub")
            .assert(
              "[R7] Project: column eq the other tenant",
              problem === "",
              problem
            );
          expect(report.rows().find((row) => row.id === "R7")?.result).toBe(
            "FAIL"
          );
        },
        () => ({ status, body: { data: [], total: 2 } })
      );
    }
  );

  it("counts array answers from Content-Range, falling back to their length", () => {
    const model = modelFor("go");
    const project = model.entities.find((entity) => entity.name === "Project")!;
    const res = { status: 206, text: "", json: [{ id: 1, organizationId: 1 }] };
    expect(widened(model, project, res, { Project: { id: 2 } }, 1)).toBe("");
    expect(
      widened(
        model,
        project,
        { ...res, range: "0-0/2" },
        { Project: { id: 2 } },
        1
      )
    ).toContain("total 2");
    expect(
      widened(
        model,
        project,
        { ...res, json: [res.json[0], res.json[0]] },
        {},
        1
      )
    ).toContain("returned 2 rows");
    expect(
      widened(
        model,
        project,
        { ...res, json: [{ id: 2 }] },
        { Project: { id: 2 } },
        1
      )
    ).toContain("another tenant's rows");
  });
});
