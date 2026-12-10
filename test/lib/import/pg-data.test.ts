import { expect, describe, test, jest, beforeEach } from "@jest/globals";
import { Client } from "pg";
import {
  PgSourceReader,
  PgTargetWriter,
} from "../../../src/lib/import/pg-data";

jest.mock("pg", () => ({ Client: jest.fn() }));

const realPg = jest.requireActual<any>("pg");
const MockClient = Client as unknown as jest.Mock;
let configs: any[] = [];

const sslOf = (config: any) =>
  new realPg.Client(config).connectionParameters.ssl;

describe("pg-data SSL choice", () => {
  beforeEach(() => {
    configs = [];
    MockClient.mockImplementation((config: any) => {
      configs.push(config);
      return {
        connect: () => Promise.resolve(),
        query: async () => ({ rows: [], rowCount: 0 }),
        end: () => Promise.resolve(),
      };
    });
  });

  test("[168.6] the data copy picks SSL for the source and the target separately", async () => {
    await PgSourceReader.connect(
      "postgresql://postgres:s3cr3t@db.ref.supabase.co:5432/postgres",
      "public"
    );
    await PgTargetWriter.connect(
      "postgresql://postgres:postgres@localhost:55440/postgres",
      "public"
    );
    expect(sslOf(configs[0])).toEqual({ rejectUnauthorized: false });
    expect(sslOf(configs[1])).toBe(false);
  });

  test("[168.10] the data copy gives the same hint when the target refuses SSL", async () => {
    MockClient.mockImplementation(() => ({
      connect: () =>
        Promise.reject(
          new Error("The server does not support SSL connections")
        ),
      end: () => Promise.resolve(),
    }));
    const error = await PgTargetWriter.connect(
      "postgresql://postgres:s3cr3t@db.internal:5432/postgres?application_name=apso",
      "public"
    ).then(
      () => "",
      (error_: Error) => error_.message
    );
    expect(error).toContain("The server does not support SSL connections");
    expect(error).toContain("&sslmode=disable");
    expect(error).not.toContain("s3cr3t");
  });
});
