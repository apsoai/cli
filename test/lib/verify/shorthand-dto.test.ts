import { describe, expect, test } from "@jest/globals";
import * as fs from "fs";
import * as path from "path";
import * as ts from "typescript";
import { BadRequestException, ValidationPipe } from "@nestjs/common";
import { generateAll } from "../../helpers/generate-all";
import { ticketApsorc, ticketProject } from "../../helpers/ticket-apsorc";

// apsoai/cli#296: the generated request DTOs refuse a value outside a field
// shorthand with 400. The DTO file is generated, compiled with the TypeScript
// compiler and checked by a real ValidationPipe, as the controller's body pipe
// does. @nestjs/swagger and the enums module are stubbed: their decorators add
// API documentation only.
// @nestjs/common loads reflect-metadata, which emitDecoratorMetadata needs.
function noDecorator(): void {
  // A decorator that adds nothing.
}
const noop = () => noDecorator;
const stubs: Record<string, unknown> = {
  "@nestjs/swagger": { ApiProperty: noop, ApiPropertyOptional: noop, ApiHideProperty: noop },
  "../../enums": {},
};

type DtoClasses = Record<string, new () => unknown>;
const compileDto = async (fields: unknown[]): Promise<DtoClasses> => {
  const dir = ticketProject(ticketApsorc(fields));
  try {
    const files = await generateAll("typescript", path.join(dir, ".apsorc"));
    const source = files.get("Ticket/dtos/Ticket.dto.ts")!;
    const { outputText } = ts.transpileModule(source, {
      compilerOptions: {
        module: ts.ModuleKind.CommonJS,
        target: ts.ScriptTarget.ES2019,
        experimentalDecorators: true,
        emitDecoratorMetadata: true,
      },
    });
    const exports: DtoClasses = {};
    const load = (name: string) => (name in stubs ? stubs[name] : require(name));
    // eslint-disable-next-line no-new-func
    new Function("require", "exports", "module", outputText)(load, exports, { exports });
    return exports;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
};

const pipe = new ValidationPipe({ whitelist: true, transform: true });
const check = (body: unknown, metatype: new () => unknown) => pipe.transform(body, { type: "body", metatype });
const refusal = async (body: unknown, metatype: new () => unknown) => {
  try {
    await check(body, metatype);
  } catch (error) {
    return error;
  }
  throw new Error(`${JSON.stringify(body)} was accepted`);
};

describe("generated request DTOs enforce the field shorthands", () => {
  test("[296.13] a create body whose value is outside the values list gets 400", async () => {
    const { TicketCreate } = await compileDto([{ name: "status", type: "varchar", values: ["open", "closed"] }]);
    const error = await refusal({ status: "deleted" }, TicketCreate);
    expect(error).toBeInstanceOf(BadRequestException);
    expect((error as BadRequestException).getStatus()).toBe(400);
    expect(JSON.stringify((error as BadRequestException).getResponse())).toContain("status");
    const ok = await check({ status: "open" }, TicketCreate);
    expect(ok).toBeInstanceOf(TicketCreate);
    expect(ok).toEqual(expect.objectContaining({ status: "open" }));
  });

  test("[296.14] an update body whose value is above max gets 400", async () => {
    const { TicketUpdate } = await compileDto([{ name: "quantity", type: "integer", min: 0, max: 100 }]);
    const error = await refusal({ quantity: 101 }, TicketUpdate);
    expect(error).toBeInstanceOf(BadRequestException);
    expect((error as BadRequestException).getStatus()).toBe(400);
    expect(JSON.stringify((error as BadRequestException).getResponse())).toContain("quantity");
    const ok = await check({ quantity: 100 }, TicketUpdate);
    expect(ok).toBeInstanceOf(TicketUpdate);
    expect(ok).toEqual(expect.objectContaining({ quantity: 100 }));
  });
});
