import { describe, expect, it } from "@jest/globals";
import { execFileSync } from "child_process";

const run = (source: string) =>
  JSON.parse(
    execFileSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `import {cases, makeCases, classify, executeCases, runSuite} from './scripts/postgrest-cases.mjs'; ${source}`,
      ],
      { encoding: "utf8" }
    )
  );
const sample =
  'const registry=[{id:"filter-eq",expected:{status:200,body:[{name:"Alpha"}]}}]; const ok={id:"filter-eq",status:200,body:[{name:"Alpha"}],headers:{}};';
describe("shared read conformance", () => {
  it("[300.1] executes every shared case and reports exact results", () => {
    const result = run(
      "const results=await executeCases(cases, async c=>({...c.expected})); console.log(JSON.stringify(classify(cases,[],results)))"
    );
    expect(result.exitCode).toBe(0);
    expect(result.count).toBeGreaterThan(45);
  });
  it("[300.2] accepts only recorded language gaps", () => {
    const result = run(
      sample.split("filter-eq").join("select-columns") +
        'console.log(JSON.stringify(classify(registry,[{id:"select-columns",reason:"measured"}],[{...ok,body:[]}])) )'
    );
    expect(result.exitCode).toBe(0);
    expect(result.knownGaps[0].id).toBe("select-columns");
  });
  it("[300.3] rejects wrong rows and unexpected projected keys", () => {
    const result = run(
      sample +
        'console.log(JSON.stringify(classify(registry,[],[{...ok,body:[{name:"Alpha",id:1}]}])))'
    );
    expect(result.exitCode).toBe(1);
    expect(result.unexpectedFailures[0].id).toBe("filter-eq");
  });
  it("[403] rejects extra columns when sorting by a relation omitted from select", () => {
    const result = run(
      'const c=makeCases(undefined,1,2).find(c=>c.id==="order-related-without-embed"); const body=[...c.expected.body]; body[0]={...body[0],category:{name:"Accessories"}}; console.log(JSON.stringify({first:c.expected.body[0],report:classify([c],[],[{id:c.id,...c.expected,body}])}))'
    );
    expect(result.first).toEqual({ id: 7, name: "eta" });
    expect(result.report.unexpectedFailures[0].id).toBe("order-related-without-embed");
  });
  it("[300.4] rejects an unlisted server error", () => {
    expect(
      run(
        sample +
          "console.log(JSON.stringify(classify(registry,[],[{...ok,status:500}])))"
      ).exitCode
    ).toBe(1);
  });
  it("[300.5] rejects a passing gap", () => {
    const result = run(
      sample.split("filter-eq").join("select-columns") +
        'console.log(JSON.stringify(classify(registry,[{id:"select-columns",reason:"measured"}],[ok])))'
    );
    expect(result.exitCode).toBe(1);
    expect(result.unexpectedPasses[0].id).toBe("select-columns");
  });
  it("[300.6] checks both ManyToMany related rows and exact nested keys", () => {
    const result = run(
      'const c=cases.find(c=>c.id==="embed-many-to-many"); console.log(JSON.stringify({c,result:classify([c],[],[{id:c.id,...c.expected,body:[{name:"Alpha",tags:[{name:"red"}]}]}])}))'
    );
    expect(result.c.expected.body[0].tags).toHaveLength(2);
    expect(result.result.exitCode).toBe(1);
  });
  it("[300.7] requires exact and unknown count headers", () => {
    const result = run(
      'const registry=cases.filter(c=>["page-count","page-no-count"].includes(c.id)); console.log(JSON.stringify({registry,result:classify(registry,[],registry.map(c=>({id:c.id,...c.expected,headers:{}})))}))'
    );
    expect(
      result.registry.map((c: any) => c.expected.headers["content-range"])
    ).toEqual(["2-3/*", "2-3/7"]);
    expect(result.result.unexpectedFailures).toHaveLength(2);
  });
  it("[300.8] requires 400 for unsupported match syntax", () => {
    expect(
      run(
        'const c=cases.find(c=>c.id==="unsupported-match"); console.log(JSON.stringify([200,500].map(status=>classify([c],[],[{id:c.id,status}]).exitCode)))'
      )
    ).toEqual([1, 1]);
  });
  it("[300.9] rejects unknown gap IDs", () => {
    expect(
      run(
        sample +
          'console.log(JSON.stringify(classify(registry,[{id:"missing-case",reason:"measured"}],[ok])))'
      ).errors.join(" ")
    ).toContain("missing-case");
  });
  it("[300.10] rejects duplicate IDs", () => {
    expect(
      run(
        sample +
          "console.log(JSON.stringify(classify([...registry,...registry],[],[ok])))"
      ).errors.join(" ")
    ).toContain("filter-eq");
  });
  it("[300.11] continues after a request error", () => {
    const result = run(
      'console.log(JSON.stringify(await executeCases(cases.slice(0,2),async c=>{if(c.id===cases[0].id)throw new Error("network");return c.expected})))'
    );
    expect(result).toHaveLength(2);
    expect(result[0].error).toContain("network");
    expect(result[1].status).toBe(200);
  });
  it("[300.12] fails startup independently of gap lists", () => {
    const result = run(
      'console.log(JSON.stringify(await runSuite({registry:cases,gaps:cases.map(c=>({id:c.id,reason:"measured"})),start:async()=>{throw new Error("startup failed")},request:async c=>c.expected})))'
    );
    expect(result.exitCode).toBe(1);
    expect(result.errors.join(" ")).toContain("startup failed");
  });
});
