import { describe, expect, test } from "@jest/globals";
import { ApsorcType, parseApsorcV2 } from "../../../src/lib/apsorc-parser";
import { schemaDdl } from "../../../src/lib/ddl";
import { catalogDiff, readCatalog } from "../../../src/lib/ddl/catalog";
import { changeDdl, downDdl } from "../../../src/lib/ddl/change";
import { alembicMigration, gooseMigration, migrationSql } from "../../../src/lib/ddl/migration-file";
import { openQuestions, planMigration, planWithAnswers } from "../../../src/lib/plan";

// A new "table" option is a new name for the table of the same entity (apsoai/cli#420).
const text = (name: string) => ({ name, type: "text" });
const channel = { name: "Channel", fields: [text("name")] };
const message = {
  name: "Message",
  fields: [
    text("body"),
    { name: "score", type: "integer", default: 1 },
    { name: "status", type: "enum", values: ["new", "old"], default: "new" },
  ],
  indexes: [{ fields: ["body", "channelId"] }],
  uniques: [{ fields: ["body", "score"] }],
  checks: [{ name: "score_positive", expression: '"score" > 0' }],
};
const link = { from: "Message", to: "Channel", type: "ManyToOne", nullable: true };
const tags = { from: "Message", to: "Channel", type: "ManyToMany", to_name: "tags" };
const reply = { from: "Message", to: "Message", type: "ManyToOne", nullable: true, to_name: "parent" };
const schema = (entities: object[], relationships: object[] = [link, tags, reply]) =>
  ({ version: 2, rootFolder: "src", apiType: "Rest", entities, relationships } as unknown as ApsorcType);

const built = async (s: ApsorcType) => {
  const { PGlite } = await import("@electric-sql/pglite");
  const db = new PGlite();
  await db.exec(schemaDdl(parseApsorcV2(s)).join(";\n"));
  return db;
};
type Db = Awaited<ReturnType<typeof built>>;
const noDrift = async (db: Db, s: ApsorcType) => {
  const fresh = await built(s);
  expect(catalogDiff(await readCatalog(fresh), await readCatalog(db))).toEqual([]);
  await fresh.close();
};
const rowsOf = async (db: Db, sql: string) => {
  const { rows } = await db.query(sql);
  return rows;
};
const read = (table: string, columns = '"body", "score", "status", "channelId" AS "link", "parentId"') =>
  `SELECT "id", ${columns} FROM "${table}" ORDER BY "id"`;
const seed = `INSERT INTO "channel" ("name") VALUES ('a'), ('b');
  INSERT INTO "message" ("body", "score", "status", "channelId", "parentId") VALUES ('x', 3, 'old', 2, NULL), ('y', 4, 'new', 1, 1);
  INSERT INTO "message_tags_channel" ("messageId", "channelId") VALUES (1, 2), (2, 1)`;

/** Runs up and down out of each language's file; each pair of queries reads the same rows before and after. */
const roundTrip = async (before: ApsorcType, after: ApsorcType, answers: string[], pairs: [string, string][], rows = seed) => {
  const plan = planWithAnswers(before, after, undefined, answers);
  expect(openQuestions(plan)).toEqual([]);
  const { up } = changeDdl(before, after, plan);
  const reverse = downDdl(before, after, plan) as { down: string[] };
  expect(reverse).not.toHaveProperty("irreversible");
  for (const sql of [
    { up: up.join(";\n"), down: reverse.down.join(";\n") },
    migrationSql("m.py", alembicMigration("2", "1", up, reverse)),
    migrationSql("m.sql", gooseMigration(up, reverse)),
  ]) {
    /* eslint-disable no-await-in-loop */
    const db = await built(before);
    await db.exec(rows);
    const was = [];
    for (const [old] of pairs) was.push(await rowsOf(db, old));
    await db.exec(sql.up);
    await noDrift(db, after);
    for (const [i, [, now]] of pairs.entries()) expect(await rowsOf(db, now)).toEqual(was[i]);
    await db.exec(sql.down!);
    await noDrift(db, before);
    for (const [i, [old]] of pairs.entries()) expect(await rowsOf(db, old)).toEqual(was[i]);
    await db.close();
    /* eslint-enable no-await-in-loop */
  }
  return up;
};
const joined = (table: string, column: string) => `SELECT "${column}" AS "message", "channelId" FROM "${table}" ORDER BY 1`;

describe("an entity that keeps its name and gets a new table (#420)", () => {
  test("[420.1] the table is renamed with its keys, indexes, checks and links, and the plan asks nothing", async () => {
    const [before, after] = [schema([channel, message]), schema([channel, { ...message, table: "messages" }])];
    expect(planMigration(before, after).questions).toEqual([]);
    const up = await roundTrip(before, after, [], [[read("message"), read("messages")], [joined("message_tags_channel", "messageId"), joined("messages_tags_channel", "messagesId")]]);
    expect(up.join("\n")).not.toMatch(/DROP|CREATE/);
  });

  test("[420.1] the target of a link gets a new table, and a table option goes away again", async () => {
    const [before, after] = [schema([channel, message]), schema([{ ...channel, table: "rooms" }, message])];
    const keep: [string, string][] = [[read("message"), read("message")], [read("channel", '"name"'), read("rooms", '"name"')]];
    await roundTrip(before, after, [], keep);
    expect(planMigration(after, before).questions).toEqual([]);
  });

  test("[420.2] a field and a link change in the same migration", async () => {
    const [body, ...rest] = message.fields;
    const after = schema(
      [channel, { ...message, table: "messages", fields: [{ ...body, name: "title" }, ...rest, { ...text("note"), nullable: true }], indexes: [{ fields: ["title", "originId"] }], uniques: [{ fields: ["title", "score"] }] }],
      [{ ...link, to_name: "origin" }, tags, reply]
    );
    await roundTrip(schema([channel, message]), after, ["field:Message.body=rename:title"], [
      [read("message"), read("messages", '"title" AS "body", "score", "status", "originId" AS "link", "parentId"')],
    ]);
  });

  test("[420.2] the entity gets a new name and a new table in the same migration", async () => {
    const after = schema([channel, { ...message, name: "Post", table: "all_posts" }], JSON.parse(JSON.stringify([link, tags, reply]).replace(/"Message"/g, '"Post"')));
    await roundTrip(schema([channel, message]), after, ["entity:Message=rename:Post"], [[read("message"), read("all_posts")]]);
  });

  test("[420.3] two entities take each other's table", async () => {
    const before = schema([channel, message]);
    const after = schema([{ ...channel, table: "message" }, { ...message, table: "channel" }]);
    expect(planMigration(before, after).questions).toEqual([]);
    await roundTrip(before, after, [], [[read("message"), read("channel")], [read("channel", '"name"'), read("message", '"name"')]]);
  });

  test("[420.3] a new entity takes the old table name", async () => {
    const before = schema([channel, message]);
    const after = schema([channel, { ...message, table: "messages" }, { name: "Mail", table: "message", fields: [text("body")] }]);
    expect(planMigration(before, after).questions).toEqual([]);
    await roundTrip(before, after, [], [[read("message"), read("messages")]]);
  });

  test("[420.4] an entity takes the table name of a removed entity: the removed rows go only on the answer drop", async () => {
    const before = schema([channel, message, { name: "Old", table: "archive", fields: [text("body")] }]);
    const after = schema([channel, { ...message, table: "archive" }]);
    expect(planMigration(before, after).questions.map((x) => [x.id, x.options])).toEqual([["entity:Old", ["drop"]]]);
    await roundTrip(before, after, ["entity:Old=drop"], [[read("message"), read("archive")]], `${seed}; INSERT INTO "archive" ("body") VALUES ('z')`);
  });

  test("[420.4] a new entity takes the table name of a removed entity: no old row stays in it", async () => {
    const before = schema([channel, message, { name: "Old", table: "archive", fields: [text("body")] }]);
    const after = schema([channel, message, { name: "Fresh", table: "archive", fields: [text("body")] }]);
    const plan = planWithAnswers(before, after, undefined, ["entity:Old=drop"]);
    const db = await built(before);
    await db.exec(`INSERT INTO "archive" ("body") VALUES ('z')`);
    await db.exec(changeDdl(before, after, plan).up.join(";\n"));
    await noDrift(db, after);
    expect(await rowsOf(db, 'SELECT * FROM "archive"')).toEqual([]);
    await db.close();
  });
});
