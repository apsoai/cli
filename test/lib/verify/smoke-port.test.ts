import { afterEach, beforeEach, expect, jest, test } from "@jest/globals";
import * as fs from "fs";
import * as net from "net";
import * as os from "os";
import * as path from "path";
import { smokeTest } from "../../../src/lib/verify";

// A service that answers /health on PORT, in place of the built Go binary.
const SERVER = `#!${process.execPath}
require("http").createServer((_req, res) => res.end("ok")).listen(Number(process.env.PORT), "127.0.0.1");
`;

let dir: string;
let database: net.Server;
const env = { ...process.env };

beforeEach(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "apso-smoke-port-"));
  fs.writeFileSync(path.join(dir, "server.js"), SERVER);
  // Stands in for `go build -o <bin> ./cmd`.
  fs.writeFileSync(
    path.join(dir, "go"),
    `#!/bin/sh\ncp "${dir}/server.js" "$3" && chmod +x "$3" && touch "${dir}/built"\n`,
    { mode: 0o755 }
  );
  database = net.createServer((socket) => socket.end());
  await new Promise<void>((resolve) => {
    database.listen(0, "127.0.0.1", resolve);
  });
  const { port } = database.address() as net.AddressInfo;
  process.env.PATH = `${dir}${path.delimiter}${env.PATH}`;
  process.env.DATABASE_URL = `postgres://127.0.0.1:${port}/none`;
});

afterEach(() => {
  jest.restoreAllMocks();
  process.env = { ...env };
  database.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test("the Go smoke test picks its port after the build, so no other process takes it during the build", async () => {
  const builtAtPick: boolean[] = [];
  const checkedUrls: string[] = [];
  const listen = net.Server.prototype.listen;
  jest.spyOn(net.Server.prototype, "listen").mockImplementation(function (this: net.Server, ...args: unknown[]) {
    builtAtPick.push(fs.existsSync(path.join(dir, "built")));
    return (listen as (...a: unknown[]) => net.Server).apply(this, args);
  } as typeof listen);

  const result = await smokeTest(dir, [], {}, { language: "go", check: async (base) => {
      checkedUrls.push(base);
    } });

  expect(result.steps).toEqual([
    { name: "build", ok: true, output: undefined },
    { name: "start", ok: true, output: undefined },
  ]);
  expect(checkedUrls).toHaveLength(1);
  expect(builtAtPick).toEqual([true]);
});
