import { expect, describe, test } from "@jest/globals";
import { ApsorcType, parseApsorcV2 } from "../../../src/lib/apsorc-parser";
import { schemaDdl } from "../../../src/lib/ddl";
import { catalogDiff, readCatalog } from "../../../src/lib/ddl/catalog";
import { changeDdl, downDdl } from "../../../src/lib/ddl/change";
import { alembicMigration, gooseMigration, migrationSql } from "../../../src/lib/ddl/migration-file";
import { openQuestions, planMigration, planWithAnswers } from "../../../src/lib/plan";

// An entity that is renamed and changed in one migration keeps its rows (#411).
const text = (name: string, more = {}) => ({ name, type: "text", ...more });
const schema = (entities: object[], relationships: object[]): ApsorcType =>
  ({ version: 2, rootFolder: "src", apiType: "Rest", entities, relationships } as unknown as ApsorcType);
const entity = (name: string, fields: object[], more = {}) => ({ name, created_at: true, updated_at: true, fields, ...more });
const status = (values: string[]) => ({ name: "status", type: "enum", values, default: values[0] });

const deployed = schema(
  [
    entity("Workspace", [text("name")]),
    entity("Channel", [text("name", { unique: true }), text("topic", { nullable: true }), status(["open", "shut"]), text("score", { nullable: true })], {
      indexes: [{ fields: ["name", "topic"] }],
    }),
    entity("Message", [text("body")]),
  ],
  [
    { from: "Channel", to: "Workspace", type: "ManyToOne", index: true },
    { from: "Message", to: "Channel", type: "ManyToOne", index: true },
  ]
);
const room = (fields: object[], more = {}) =>
  schema(
    [entity("Workspace", [text("name")]), entity("Room", fields, more), entity("Message", [text("body")])],
    [
      { from: "Room", to: "Workspace", type: "ManyToOne", index: true },
      { from: "Message", to: "Room", type: "ManyToOne", index: true },
    ]
  );
const name = text("name", { unique: true });
const topic = text("topic", { nullable: true });
const score = text("score", { nullable: true });
const index = { indexes: [{ fields: ["name", "topic"] }] };
const index2 = (field: string) => ({ indexes: [{ fields: [field] }] });
const mark = { renamedFrom: "Channel" };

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
const seed = `
INSERT INTO "workspace" ("name") VALUES ('acme');
INSERT INTO "channel" ("name", "topic", "status", "score", "workspaceId") VALUES ('general', 'all', 'open', '7', 1), ('random', NULL, 'shut', NULL, 1);
INSERT INTO "message" ("body", "channelId") VALUES ('hi', 2), ('yo', 1)`;
const channels = 'SELECT "id", "name", "topic", "status"::text AS status, "score" FROM "channel" ORDER BY "id"';

const cases: Record<string, { after: ApsorcType; answers: string[]; sql?: Record<string, string>; rows: object[] }> = {
  "a new optional field": {
    after: room([name, topic, status(["open", "shut"]), score, text("color", { nullable: true })], { ...index, ...mark }),
    answers: [],
    rows: [
      { id: 1, name: "general", topic: "all", status: "open", score: "7", color: null },
      { id: 2, name: "random", topic: null, status: "shut", score: null, color: null },
    ],
  },
  "a renamed field": {
    after: room([name, text("subject", { nullable: true }), status(["open", "shut"]), score], { indexes: [{ fields: ["name", "subject"] }], ...mark }),
    answers: ["field:Room.topic=rename:subject"],
    rows: [
      { id: 1, name: "general", subject: "all", status: "open", score: "7" },
      { id: 2, name: "random", subject: null, status: "shut", score: null },
    ],
  },
  "a new required field, a removed enum value and a new type": {
    after: room([name, topic, status(["open", "closed"]), { name: "score", type: "integer", nullable: true }, text("region")], { ...index, ...mark }),
    answers: ["enum:Room.status:shut=closed", "cast:Room.score=cast", "backfill:Room.region=sql"],
    sql: { "backfill:Room.region": "'us'" },
    rows: [
      { id: 1, name: "general", topic: "all", status: "open", score: 7, region: "us" },
      { id: 2, name: "random", topic: null, status: "closed", score: null, region: "us" },
    ],
  },
};

const planFor = (after: ApsorcType, answers: string[], sql: Record<string, string> = {}) => {
  let plan = planWithAnswers(deployed, after, undefined, ["entity:Channel=rename:Room", ...answers]);
  for (const x of plan.questions) if (sql[x.id]) x.sql = sql[x.id];
  plan = planMigration(deployed, after, plan);
  expect(openQuestions(plan)).toEqual([]);
  return plan;
};

const rowsOf = async (db: Db, sql: string) => {
  const { rows } = await db.query(sql);
  return rows;
};
// One reaction per user and message: the unique set names links that have no to_name.
const reactions = (target: string, more: object = {}, extra: object[] = []) =>
  schema(
    [entity("User", [text("name")]), entity(target, [text("body"), ...extra], { scopeBy: "userId", ...more }), entity("Reaction", [text("emoji")], {
      scopeBy: `${target.toLowerCase()}.userId`,
      indexes: [{ fields: ["userId", `${target.toLowerCase()}Id`], unique: true }],
      uniques: [{ fields: [`${target.toLowerCase()}Id`, "emoji"] }],
    })],
    [
      { from: target, to: "User", type: "ManyToOne" },
      { from: "Reaction", to: "User", type: "ManyToOne" },
      { from: "Reaction", to: target, type: "ManyToOne" },
    ]
  );
const two = (a: object, b: object) => schema([a, b], []);
const entityQuestions = (b: ApsorcType, a: ApsorcType, answers: string[] = []) =>
  planWithAnswers(b, a, undefined, answers).questions.filter((x) => x.kind === "removedEntity");

describe("one migration renames an entity and changes its fields (#411)", () => {
  test.each(Object.keys(cases))("[411.2] %s: rows, links and schema are right after up and down", async (c) => {
    const { after, answers, sql, rows } = cases[c];
    const plan = planFor(after, answers, sql);
    const { up } = changeDdl(deployed, after, plan);
    expect(up.join("\n")).not.toMatch(/DROP TABLE|CREATE TABLE/);
    const reverse = downDdl(deployed, after, plan) as { down: string[] };
    expect(reverse).not.toHaveProperty("irreversible");

    // TypeORM runs the statements as they are; Python and Go run them out of their own file.
    const files = {
      typescript: { up: up.join(";\n"), down: reverse.down.join(";\n") },
      python: migrationSql("m.py", alembicMigration("2", "1", up, reverse)),
      go: migrationSql("m.sql", gooseMigration(up, reverse)),
    };
    for (const file of Object.values(files)) {
      /* eslint-disable no-await-in-loop */
      const db = await built(deployed);
      await db.exec(seed);
      const old = await rowsOf(db, channels);
      await db.exec(file.up);
      await noDrift(db, after);
      const cols = Object.keys(rows[0]).map((k) => (k === "status" ? '"status"::text AS status' : `"${k}"`));
      expect(await rowsOf(db, `SELECT ${cols.join(", ")} FROM "room" ORDER BY "id"`)).toEqual(rows);
      expect(await rowsOf(db, 'SELECT "body", "roomId" FROM "message" ORDER BY "id"')).toEqual([{ body: "hi", roomId: 2 }, { body: "yo", roomId: 1 }]);
      // The sequence came along: the next id is free.
      await db.exec(`INSERT INTO "room" ("name", "workspaceId"${"region" in rows[0] ? ', "region"' : ""}) VALUES ('new', 1${"region" in rows[0] ? ", 'eu'" : ""}); DELETE FROM "room" WHERE "id" = 3`);
      await db.exec(file.down!);
      await noDrift(db, deployed);
      expect(await rowsOf(db, channels)).toEqual(old);
      expect(await rowsOf(db, 'SELECT "body", "channelId" FROM "message" ORDER BY "id"')).toEqual([{ body: "hi", channelId: 2 }, { body: "yo", channelId: 1 }]);
      await db.close();
      /* eslint-enable no-await-in-loop */
    }
  });

  test("links of a renamed entity that become many-to-many come back on down", async () => {
    const after = room([name, topic, status(["open", "shut"]), score], { ...index, ...mark });
    after.relationships = [
      { from: "Room", to: "Workspace", type: "ManyToOne", index: true },
      { from: "Room", to: "Message", type: "ManyToMany" },
    ] as ApsorcType["relationships"];
    const plan = planFor(after, ["relation:Message.Room=copy-links"]);
    const db = await built(deployed);
    await db.exec(seed);
    await db.exec(changeDdl(deployed, after, plan).up.join(";\n"));
    await noDrift(db, after);
    await db.exec((downDdl(deployed, after, plan) as { down: string[] }).down.join(";\n"));
    await noDrift(db, deployed);
    expect(await rowsOf(db, 'SELECT "channelId" FROM "message" ORDER BY "id"')).toEqual([{ channelId: 2 }, { channelId: 1 }]);
    await db.close();
  });
});

describe("names that follow the entity (#411)", () => {
  test("a unique set on a link to the renamed entity, and a scope path through it", async () => {
    const before = reactions("Message");
    const after = reactions("Post", { renamedFrom: "Message" }, [text("title", { nullable: true })]);
    const plan = planWithAnswers(before, after, undefined, ["entity:Message=rename:Post"]);
    expect(openQuestions(plan)).toEqual([]);
    const db = await built(before);
    await db.exec(`INSERT INTO "user" ("name") VALUES ('a'); INSERT INTO "message" ("body", "userId") VALUES ('hi', 1); INSERT INTO "reaction" ("emoji", "userId", "messageId") VALUES (':)', 1, 1)`);
    const { up } = changeDdl(before, after, plan);
    expect(up.join("\n")).not.toMatch(/DROP/);
    await db.exec(up.join(";\n"));
    await noDrift(db, after);
    expect(await rowsOf(db, 'SELECT "postId" FROM "reaction"')).toEqual([{ postId: 1 }]);
    await db.exec((downDdl(before, after, plan) as { down: string[] }).down.join(";\n"));
    await noDrift(db, before);
    await db.close();
  });

  test("an index on a renamed field, with no entity rename", async () => {
    const before = schema([entity("Note", [text("topic")], index2("topic"))], []);
    const after = schema([entity("Note", [text("subject")], index2("subject"))], []);
    const plan = planWithAnswers(before, after, undefined, ["field:Note.topic=rename:subject"]);
    const db = await built(before);
    await db.exec(changeDdl(before, after, plan).up.join(";\n"));
    await noDrift(db, after);
    await db.close();
  });
});

type Link = Record<string, unknown>;
const messages = (db: Db, ...cols: string[]) => rowsOf(db, `SELECT "body", ${cols.map((c) => `"${c}"`).join(", ")} FROM "message" ORDER BY "id"`);
const prop = (l: Link, column: string) => (l.joinColumnName ? `${l.to_name}Id` : column);

describe("links whose own name changes with the entity (#411)", () => {
  const chat = (target: string, links: Link[], keys: string[], more = {}) =>
    schema(
      [entity(target, [text("name"), ...(more as { extra?: object[] }).extra ?? []], target === "Room" ? mark : {}), entity("Message", [text("body")], {
        indexes: [{ fields: keys }],
        uniques: [{ fields: ["body", keys[0]] }],
      })],
      links.map((l) => ({ from: "Message", to: target, type: "ManyToOne", ...l }))
    );
  const rows = `INSERT INTO "channel" ("name") VALUES ('a'), ('b'); INSERT INTO "message" ("body", `;
  const color = { extra: [text("color", { nullable: true })] };

  const names: Array<[string, Link, string, Link, string]> = [
    ["to_name changes", { to_name: "channel" }, "channelId", { to_name: "room" }, "roomId"],
    ["to_name goes away", { to_name: "source" }, "sourceId", {}, "roomId"],
    ["to_name keeps the old column", {}, "channelId", { to_name: "channel" }, "channelId"],
    ["to_name is new", {}, "channelId", { to_name: "place" }, "placeId"],
    ["joinColumnName changes too", { to_name: "channel", joinColumnName: "channel_ref" }, "channel_ref", { to_name: "room", joinColumnName: "room_ref" }, "room_ref"],
  ];
  test.each(names.flatMap((n) => [true, false].map((nullable) => [nullable ? "nullable" : "required", ...n, nullable] as const)))(
    "%s link, %s: the links stay through up and down",
    async (_kind, _name, was, wasColumn, now, nowColumn, nullable) => {
      const before = chat("Channel", [{ ...was, nullable }], [prop(was, wasColumn)]);
      const after = chat("Room", [{ ...now, nullable }], [prop(now, nowColumn)], color);
      const plan = planWithAnswers(before, after, undefined, ["entity:Channel=rename:Room"]);
      expect(openQuestions(plan)).toEqual([]);
      const db = await built(before);
      await db.exec(`${rows}"${wasColumn}") VALUES ('x', 2), ('y', 1)`);
      const { up } = changeDdl(before, after, plan);
      expect(up.join("\n")).not.toMatch(/DROP COLUMN/);
      await db.exec(up.join(";\n"));
      await noDrift(db, after);
      expect(await messages(db, nowColumn)).toEqual([{ body: "x", [nowColumn]: 2 }, { body: "y", [nowColumn]: 1 }]);
      await db.exec((downDdl(before, after, plan) as { down: string[] }).down.join(";\n"));
      await noDrift(db, before);
      expect(await messages(db, wasColumn)).toEqual([{ body: "x", [wasColumn]: 2 }, { body: "y", [wasColumn]: 1 }]);
      await db.close();
    }
  );

  const withLinks = (target: string, links: Link[]) =>
    schema([entity(target, [text("name")], target === "Room" ? mark : {}), entity("Message", [text("body")])], links);
  test.each<[string, (e: string, i: number) => Link[], string, string, string, object[]]>([
    [
      "many-to-many",
      (e, i) => [{ from: "Message", to: e, type: "ManyToMany", to_name: ["sources", "origins"][i] }],
      `INSERT INTO "message" ("body") VALUES ('x'), ('y'); INSERT INTO "message_sources_channel" VALUES (1, 2), (2, 1)`,
      'SELECT "messageId", "channelId" AS "other" FROM "message_sources_channel" ORDER BY 1',
      'SELECT "messageId", "roomId" AS "other" FROM "message_origins_room" ORDER BY 1',
      [{ messageId: 1, other: 2 }, { messageId: 2, other: 1 }],
    ],
    [
      "one-to-many pair",
      (e, i) => [
        { from: e, to: "Message", type: "OneToMany", to_name: ["posts", "entries"][i] },
        { from: "Message", to: e, type: "ManyToOne" },
      ],
      `INSERT INTO "message" ("body", "channelId") VALUES ('x', 2), ('y', 1)`,
      'SELECT "id", "channelId" AS "other" FROM "message" ORDER BY 1',
      'SELECT "id", "roomId" AS "other" FROM "message" ORDER BY 1',
      [{ id: 1, other: 2 }, { id: 2, other: 1 }],
    ],
  ])("%s with a new name: every link row stays through up and down", async (_kind, links, link, was, now, expected) => {
    const before = withLinks("Channel", links("Channel", 0));
    const after = withLinks("Room", links("Room", 1));
    const plan = planWithAnswers(before, after, undefined, ["entity:Channel=rename:Room"]);
    expect(openQuestions(plan)).toEqual([]);
    const db = await built(before);
    await db.exec(`INSERT INTO "channel" ("name") VALUES ('a'), ('b'); ${link}`);
    expect(await rowsOf(db, was)).toEqual(expected);
    await db.exec(changeDdl(before, after, plan).up.join(";\n"));
    await noDrift(db, after);
    expect(await rowsOf(db, now)).toEqual(expected);
    await db.exec((downDdl(before, after, plan) as { down: string[] }).down.join(";\n"));
    await noDrift(db, before);
    expect(await rowsOf(db, was)).toEqual(expected);
    await db.close();
  });

  test("two links to the renamed entity, both with a new name: each one is a question", async () => {
    const before = chat("Channel", [{ to_name: "source" }, { to_name: "target" }], ["sourceId"]);
    const after = chat("Room", [{ to_name: "origin" }, { to_name: "goal" }], ["originId"]);
    const first = planWithAnswers(before, after, undefined, ["entity:Channel=rename:Room"]);
    expect(openQuestions(first).map((x) => [x.id, x.options, x.suggested, x.deployedEntity])).toEqual([
      ["relation:Message.Room:source", ["rename:origin", "rename:goal", "drop-links"], undefined, undefined],
      ["relation:Message.Room:target", ["rename:origin", "rename:goal", "drop-links"], undefined, undefined],
    ]);
    const plan = planWithAnswers(before, after, first, ["relation:Message.Room:source=rename:origin", "relation:Message.Room:target=rename:goal"]);
    expect(openQuestions(plan)).toEqual([]);
    const db = await built(before);
    await db.exec(`${rows}"sourceId", "targetId") VALUES ('x', 2, 1)`);
    await db.exec(changeDdl(before, after, plan).up.join(";\n"));
    await noDrift(db, after);
    expect(await messages(db, "originId", "goalId")).toEqual([{ body: "x", originId: 2, goalId: 1 }]);
    await db.exec((downDdl(before, after, plan) as { down: string[] }).down.join(";\n"));
    await noDrift(db, before);
    expect(await messages(db, "sourceId", "targetId")).toEqual([{ body: "x", sourceId: 2, targetId: 1 }]);
    await db.close();
  });

  test("two links, one of them gone: it is a question, never a silent drop", () => {
    const before = chat("Channel", [{ to_name: "source" }, { to_name: "target" }], ["sourceId"]);
    const after = chat("Room", [{ to_name: "source" }], ["sourceId"]);
    const plan = planWithAnswers(before, after, undefined, ["entity:Channel=rename:Room"]);
    expect(openQuestions(plan).map((x) => [x.id, x.options])).toEqual([["relation:Message.Room:target", ["drop-links"]]]);
  });
});

test("a question about a renamed entity names the deployed entity (#411)", () => {
  const after = room([name, status(["open"]), { name: "score", type: "integer", nullable: true }, text("region")], mark);
  const plan = planWithAnswers(deployed, after, undefined, ["entity:Channel=rename:Room"]);
  const open = openQuestions(plan).map((x) => [x.id, x.deployedEntity]);
  expect(open).toEqual([
    ["field:Room.topic", "Channel"],
    ["enum:Room.status:shut", "Channel"],
    ["cast:Room.score", "Channel"],
  ]);
  expect(planMigration(deployed, after).questions[0]).not.toHaveProperty("deployedEntity");
});

describe("the question for a removed entity (#411)", () => {
  const plain = [name, topic, status(["open", "shut"]), score];
  test("[411.1] renamedFrom is suggested when fields changed, and field questions wait for the answer", () => {
    const after = room([...plain, text("region")], { ...index, ...mark });
    const first = planMigration(deployed, after);
    expect(first.questions.map((x) => [x.id, x.options, x.suggested])).toEqual([["entity:Channel", ["rename:Room", "drop"], "rename:Room"]]);
    expect(planWithAnswers(deployed, after, first, ["entity:Channel=rename:Room"]).questions.map((x) => x.id)).toEqual(["entity:Channel", "backfill:Room.region"]);
  });

  test("[411.3] without renamedFrom a changed entity is an option but not suggested", () => {
    const [q] = entityQuestions(deployed, room([...plain, text("region")], index));
    expect(q.options).toEqual(["rename:Room", "drop"]);
    expect(q).not.toHaveProperty("suggested");
  });

  test("[411.4] two entities with the same fields, both renamed: nothing is suggested, and one answer closes the other's option", () => {
    const before = two(entity("Channel", [text("name")]), entity("Team", [text("name")]));
    const after = two(entity("Room", [text("name")]), entity("Group", [text("name")]));
    expect(entityQuestions(before, after).map((x) => [x.options, x.suggested])).toEqual([
      [["rename:Room", "rename:Group", "drop"], undefined],
      [["rename:Room", "rename:Group", "drop"], undefined],
    ]);
    expect(entityQuestions(before, after, ["entity:Team=rename:Group"]).map((x) => x.options)).toEqual([
      ["rename:Room", "drop"],
      ["rename:Room", "rename:Group", "drop"],
    ]);
    const both = planMigration(before, after, {
      version: 1, from: "", to: "",
      questions: ["Channel", "Team"].map((n) => ({ id: `entity:${n}`, kind: "removedEntity" as const, subject: "", options: [], answer: "rename:Room" })),
    });
    expect(openQuestions(both).map((x) => [x.id, x.options])).toEqual([["entity:Team", ["rename:Group", "drop"]]]);
  });

  test("renamedFrom settles two entities with the same fields", () => {
    const before = two(entity("Channel", [text("name")]), entity("Team", [text("name")]));
    const after = two(entity("Room", [text("name")], { renamedFrom: "Team" }), entity("Group", [text("name")], { renamedFrom: "Channel" }));
    expect(entityQuestions(before, after).map((x) => [x.options, x.suggested])).toEqual([
      [["rename:Group", "drop"], "rename:Group"],
      [["rename:Room", "drop"], "rename:Room"],
    ]);
  });

  test("two removed entities and one new one with the same fields: nothing is suggested", () => {
    const before = two(entity("Channel", [text("name")]), entity("Team", [text("name")]));
    const after = schema([entity("Room", [text("name")])], []);
    expect(entityQuestions(before, after).map((x) => x.suggested)).toEqual([undefined, undefined]);
  });

  test("a second rename after a deploy, and a rename back, are suggested by the same mark", () => {
    const only = (n: string, more = {}) => schema([entity(n, [text("name")], more)], []);
    for (const now of ["Hall", "Channel"])
      expect(entityQuestions(only("Room", mark), only(now, { ...mark, fields: [text("title")] })).map((x) => [x.id, x.suggested])).toEqual([["entity:Room", `rename:${now}`]]);
    // A new Channel with no mark can be another entity.
    expect(entityQuestions(only("Room", mark), only("Channel", { fields: [text("title")] }))[0]).not.toHaveProperty("suggested");
  });

  test("[411.7] two removed entities fit one mark: both offer the rename, and only an exact match is suggested", () => {
    // Channel became Room and was deployed. Then a new, different Channel was deployed.
    const before = two(entity("Room", [text("name")], mark), entity("Channel", [text("code")]));
    const ask = (fields: object[]) =>
      entityQuestions(before, schema([entity("Hall", fields, mark)], [])).map((x) => [x.id, x.options, x.suggested]);
    expect(ask([text("name")])).toEqual([
      ["entity:Room", ["rename:Hall", "drop"], "rename:Hall"],
      ["entity:Channel", ["rename:Hall", "drop"], undefined],
    ]);
    expect(ask([text("name"), text("color")]).map((x) => x[2])).toEqual([undefined, undefined]);
  });

  test("a renamedFrom that is already deployed, or still exists, asks nothing", () => {
    const now = room(plain, { ...index, ...mark });
    expect(planMigration(now, now).questions).toEqual([]);
    const both = schema([...deployed.entities, entity("Room", [text("name")], mark)], deployed.relationships ?? []);
    expect(planMigration(deployed, both).questions).toEqual([]);
  });
});
