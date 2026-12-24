import { describe, expect, jest, test } from "@jest/globals";
import { ApsorcType, parseApsorcV2 } from "../../../src/lib/apsorc-parser";

jest.setTimeout(60_000);
import { schemaDdl } from "../../../src/lib/ddl";
import { catalogDiff, readCatalog } from "../../../src/lib/ddl/catalog";
import { changeDdl, downDdl } from "../../../src/lib/ddl/change";
import { alembicMigration, gooseMigration, migrationSql } from "../../../src/lib/ddl/migration-file";
import { openQuestions, planMigration, planWithAnswers } from "../../../src/lib/plan";

// A link that changes with no entity rename keeps its values or asks (apsoai/cli#413).
const text = (name: string) => ({ name, type: "text" });
const schema = (relationships: object[], more: object = {}) =>
  ({
    version: 2,
    rootFolder: "src",
    apiType: "Rest",
    entities: [
      { name: "Channel", fields: [text("name")] },
      { name: "Message", fields: [text("body")], ...more },
      { name: "Room", fields: [text("name")] },
    ],
    relationships,
  } as unknown as ApsorcType);

const m2o = (more: object = {}) => ({ from: "Message", to: "Channel", type: "ManyToOne", nullable: true, ...more });
const o2m = (more: object = {}) => ({ from: "Channel", to: "Message", type: "OneToMany", nullable: true, ...more });
const o2o = (more: object = {}) => ({ from: "Message", to: "Channel", type: "OneToOne", nullable: true, ...more });
const m2m = (more: object = {}) => ({ from: "Message", to: "Channel", type: "ManyToMany", ...more });
const turned = (more: object = {}) => ({ from: "Channel", to: "Message", type: "ManyToMany", ...more });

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
const asked = (b: ApsorcType, a: ApsorcType) => planMigration(b, a).questions.map((x) => [x.id, x.options, x.suggested]);

/** Runs up and down out of each language's file, and reads `was` and `now` around them. */
const roundTrip = async (before: ApsorcType, after: ApsorcType, answers: string[], seed: string, was: string, now: string, back?: object[], then?: object[]) => {
  const plan = planWithAnswers(before, after, undefined, answers);
  expect(openQuestions(plan)).toEqual([]);
  const { up } = changeDdl(before, after, plan);
  const reverse = downDdl(before, after, plan) as { down: string[] };
  expect(reverse).not.toHaveProperty("irreversible");
  const files = {
    typescript: { up: up.join(";\n"), down: reverse.down.join(";\n") },
    python: migrationSql("m.py", alembicMigration("2", "1", up, reverse)),
    go: migrationSql("m.sql", gooseMigration(up, reverse)),
  };
  for (const sql of Object.values(files)) {
    /* eslint-disable no-await-in-loop */
    const db = await built(before);
    await db.exec(`INSERT INTO "channel" ("name") VALUES ('a'), ('b'); INSERT INTO "room" ("name") VALUES ('c'), ('d'); ${seed}`);
    const rows = await rowsOf(db, was);
    expect(rows).toHaveLength(2);
    await db.exec(sql.up);
    await noDrift(db, after);
    if (now) expect(await rowsOf(db, now)).toEqual(then ?? rows);
    await db.exec(sql.down!);
    await noDrift(db, before);
    expect(await rowsOf(db, was)).toEqual(back ?? rows);
    await db.close();
    /* eslint-enable no-await-in-loop */
  }
  return up;
};
const byColumn = (column: string) => `SELECT "id", "${column}" AS "link" FROM "message" ORDER BY "id"`;
const messages = (column: string) => `INSERT INTO "message" ("body", "${column}") VALUES ('x', 2), ('y', 1)`;

describe("a foreign key column that changes its name (#413)", () => {
  test.each<[string, object[], string, object[], string, object?, object?]>([
    ["[413.1] a new to_name on a nullable link", [m2o({ to_name: "source" })], "sourceId", [m2o({ to_name: "origin" })], "originId"],
    ["[413.1] a new to_name on a required link", [m2o({ to_name: "source", nullable: false })], "sourceId", [m2o({ to_name: "origin", nullable: false })], "originId"],
    ["a first to_name", [m2o()], "channelId", [m2o({ to_name: "origin" })], "originId"],
    ["a new joinColumnName", [m2o()], "channelId", [m2o({ joinColumnName: "channel_fk" })], "channel_fk"],
    ["a OneToMany declared again as a ManyToOne with a name", [o2m()], "channelId", [m2o({ to_name: "origin" })], "originId"],
    ["both sides declared, and one of them goes", [o2m(), m2o()], "channelId", [m2o({ to_name: "origin" })], "originId"],
    ["a new to_name on a OneToOne", [o2o()], "channelId", [o2o({ to_name: "origin" })], "originId"],
    [
      "an index and a unique set on the link",
      [m2o({ to_name: "source", index: true })], "sourceId",
      [m2o({ to_name: "origin", index: true })], "originId",
      { indexes: [{ fields: ["body", "sourceId"] }], uniques: [{ fields: ["source", "body"] }] },
      { indexes: [{ fields: ["body", "originId"] }], uniques: [{ fields: ["origin", "body"] }] },
    ],
  ])("%s: every value stays through up and down, with no question", async (_name, was, wasColumn, now, nowColumn, ...more) => {
    const [before, after] = [schema(was, more[0]), schema(now, more[1])];
    expect(asked(before, after)).toEqual([]);
    const up = await roundTrip(before, after, [], messages(wasColumn), byColumn(wasColumn), byColumn(nowColumn));
    expect(up.join("\n")).not.toMatch(/DROP COLUMN/);
  });

  test("[413.2] two links with new names: each one is a question, and the answers keep the values", async () => {
    const before = schema([m2o({ to_name: "source" }), m2o({ to_name: "target" })]);
    const after = schema([m2o({ to_name: "origin" }), m2o({ to_name: "goal" })]);
    const options = ["rename:origin", "rename:goal", "drop-links"];
    expect(asked(before, after)).toEqual([
      ["relation:Message.Channel:source", options, undefined],
      ["relation:Message.Channel:target", options, undefined],
    ]);
    await roundTrip(
      before, after,
      ["relation:Message.Channel:source=rename:goal", "relation:Message.Channel:target=rename:origin"],
      `INSERT INTO "message" ("body", "sourceId", "targetId") VALUES ('x', 2, 1), ('y', 1, NULL)`,
      'SELECT "id", "sourceId" AS "a", "targetId" AS "b" FROM "message" ORDER BY "id"',
      'SELECT "id", "goalId" AS "a", "originId" AS "b" FROM "message" ORDER BY "id"'
    );
  });

  test("one link becomes two: the plan asks which one has the values", () => {
    expect(asked(schema([m2o()]), schema([m2o({ to_name: "origin" }), m2o({ to_name: "goal" })]))).toEqual([
      ["relation:Message.Channel:channel", ["rename:origin", "rename:goal", "drop-links"], undefined],
    ]);
  });

  test("one unnamed link of a renamed entity becomes two: down brings the values back", async () => {
    const before = schema([m2o()]);
    const after: ApsorcType = JSON.parse(JSON.stringify(schema([m2o({ to_name: "origin" }), m2o({ to_name: "goal" })])).replace(/"Channel"/g, '"Space"'));
    await roundTrip(before, after, ["entity:Channel=rename:Space", "relation:Message.Space:space=rename:goal"], messages("channelId"), byColumn("channelId"), byColumn("goalId"));
  });

  test("a second link next to the first one asks nothing", () => {
    expect(asked(schema([o2m(), m2o()]), schema([o2m(), m2o({ to_name: "origin" })]))).toEqual([]);
  });

  test("a removed link is a question, however it was declared", () => {
    for (const link of [m2o(), o2m(), o2o()])
      expect(asked(schema([link]), schema([]))).toEqual([["relation:Message.Channel", ["drop-links"], undefined]]);
  });
});

const joinRows = (table: string) => `SELECT "messageId", "channelId" FROM "${table}" ORDER BY "messageId"`;
const joinSeed = (table: string) => `INSERT INTO "message" ("body") VALUES ('x'), ('y'); INSERT INTO "${table}" ("messageId", "channelId") VALUES (1, 2), (2, 1)`;

const room = (more: object = {}) => m2o({ to: "Room", ...more });
const keysOn = (a: string, b: string) => ({ indexes: [{ fields: ["body", a] }, { fields: [b] }], uniques: [{ fields: [a, b] }] });
const bothLinks = (channel: string, other: string) => `SELECT "id", "${channel}" AS "channel", "${other}" AS "room" FROM "message" ORDER BY "id"`;

const none = [{ id: 1, link: null }, { id: 2, link: null }];
const without = (name: string, s: ApsorcType): ApsorcType => ({ ...s, entities: s.entities.filter((e) => e.name !== name) });

describe("a link that points to another entity (#413)", () => {
  test("[413.6] a link that keeps its name is a question, and no id of the old entity stays in it", async () => {
    const index = { indexes: [{ fields: ["body", "ownerId"] }] };
    const [before, after] = [schema([m2o({ to_name: "owner" })], index), schema([room({ to_name: "owner" })], index)];
    expect(asked(before, after)).toEqual([["relation:Message.Channel", ["drop-links"], undefined]]);
    await roundTrip(before, after, ["relation:Message.Channel=drop-links"], messages("ownerId"), byColumn("ownerId"), byColumn("ownerId"), none, none);
  });

  test("[413.6] a link gets a new name, and a link to another entity takes the old name", async () => {
    const [before, after] = [schema([m2o({ to_name: "source" })]), schema([m2o({ to_name: "origin" }), room({ to_name: "source" })])];
    expect(asked(before, after)).toEqual([]);
    const both = 'SELECT "id", "originId" AS "link" FROM "message" WHERE "sourceId" IS NULL ORDER BY "id"';
    await roundTrip(before, after, [], messages("sourceId"), byColumn("sourceId"), both);
  });

  test("[413.6] two links to different entities change names with each other", async () => {
    const before = schema([m2o({ to_name: "a" }), room({ to_name: "b" })], keysOn("aId", "bId"));
    const after = schema([m2o({ to_name: "b" }), room({ to_name: "a" })], keysOn("bId", "aId"));
    expect(asked(before, after)).toEqual([]);
    await roundTrip(before, after, [], `INSERT INTO "message" ("body", "aId", "bId") VALUES ('x', 2, 1), ('y', 1, NULL)`, bothLinks("aId", "bId"), bothLinks("bId", "aId"));
  });

  test.each([
    ["an index", { indexes: [{ fields: ["body"], where: '"ownerId" IS NOT NULL' }] }],
    ["a unique index", { indexes: [{ fields: ["body"], unique: true, where: '"ownerId" IS NOT NULL' }] }],
    ["an index on the link", { indexes: [{ fields: ["ownerId"], where: '"ownerId" > 0' }] }],
  ])("[413.6] %s with a condition on the link is made again", async (_name, index) => {
    const [before, after] = [schema([m2o({ to_name: "owner" })], index), schema([room({ to_name: "owner" })], index)];
    await roundTrip(before, after, ["relation:Message.Channel=drop-links"], messages("ownerId"), byColumn("ownerId"), byColumn("ownerId"), none, none);
  });

  const fk = { joinColumnName: "owner_fk" };
  test.each<[string, string, object, object]>([
    ["a check", "ownerId", {}, { checks: [{ name: "c1", expression: '"ownerId" > 0' }] }],
    ["a check with no name", "ownerId", {}, { checks: [{ expression: '"ownerId" > 0' }] }],
    ["a check that is not validated", "ownerId", {}, { checks: [{ name: "c1", expression: '"ownerId" > 0', validate: false }] }],
    ["a check on the link and a field", "ownerId", {}, { checks: [{ name: "c1", expression: `"ownerId" > 0 OR body <> 'ownerId'` }, { name: "c2", expression: "body <> ''" }] }],
    ["a check with the name in capitals and no quotes", "owner_fk", fk, { checks: [{ name: "c1", expression: "OWNER_FK > 0" }] }],
    ["an index with the name in capitals and no quotes", "owner_fk", fk, { indexes: [{ fields: ["body"], where: "OWNER_FK > 0" }] }],
    ["an index in SQL", "ownerId", {}, { sqlIndexes: [{ name: "i1", columns: '"ownerId" DESC' }, { name: "i2", columns: "lower(body)", where: '"ownerId" > 0' }] }],
  ])("[423] %s on a link with a new target is there after up and down", async (_name, column, link, more) => {
    const [before, after] = [schema([m2o({ to_name: "owner", ...link })], more), schema([room({ to_name: "owner", ...link })], more)];
    await roundTrip(before, after, ["relation:Message.Channel=drop-links"], messages(column), byColumn(column), byColumn(column), none, none);
  });

  test("[413.6] the old target is removed in the same change: its question is the only one, and no old id stays", async () => {
    const [before, after] = [schema([m2o({ to_name: "owner" })]), without("Channel", schema([room({ to_name: "owner" })]))];
    expect(asked(before, after)).toEqual([["entity:Channel", ["drop"], undefined]]);
    await roundTrip(before, after, ["entity:Channel=drop"], messages("ownerId"), byColumn("ownerId"), byColumn("ownerId"), none, none);
  });

  test("[413.6] the same for a join table with fixed names", async () => {
    const fixed = { joinTableName: "feeds", joinColumnName: "messageId", inverseJoinColumnName: "channelId" };
    const [before, after] = [schema([m2m(fixed)]), without("Channel", schema([m2m({ ...fixed, to: "Room" })]))];
    expect(asked(before, after)).toEqual([["entity:Channel", ["drop"], undefined]]);
    await roundTrip(before, after, ["entity:Channel=drop"], joinSeed("feeds"), joinRows("feeds"), joinRows("feeds"), [], []);
  });

  test("[413.6] a join table with fixed names gets another target", async () => {
    const fixed = { joinTableName: "feeds", joinColumnName: "messageId", inverseJoinColumnName: "channelId" };
    const [before, after] = [schema([m2m(fixed)]), schema([m2m({ ...fixed, to: "Room" })])];
    expect(asked(before, after)).toEqual([["relation:Message.Channel:channels", ["drop-links"], undefined]]);
    await roundTrip(before, after, ["relation:Message.Channel:channels=drop-links"], joinSeed("feeds"), joinRows("feeds"), joinRows("feeds"), [], []);
  });
});

describe("a join table that changes (#413)", () => {
  test("[413.3] a removed many-to-many is a question, and drops the table only on that answer", async () => {
    const [before, after] = [schema([m2m()]), schema([])];
    expect(asked(before, after)).toEqual([["relation:Message.Channel:channels", ["drop-links"], undefined]]);
    const table = "message_channels_channel";
    await roundTrip(before, after, ["relation:Message.Channel:channels=drop-links"], joinSeed(table), joinRows(table), "", []);
  });

  test("[413.4] a many-to-many that changes its direction is a question, and the rename keeps the rows", async () => {
    const [before, after] = [schema([m2m()]), schema([turned()])];
    expect(asked(before, after)).toEqual([["relation:Message.Channel:channels", ["rename:messages", "drop-links"], "rename:messages"]]);
    const [was, now] = ["message_channels_channel", "channel_messages_message"];
    await roundTrip(before, after, ["relation:Message.Channel:channels=rename:messages"], joinSeed(was), joinRows(was), joinRows(now));
  });

  test.each<[string, object[], object[], string]>([
    ["a new to_name", [m2m({ to_name: "sources" })], [m2m({ to_name: "origins" })], "message_origins_channel"],
    ["a joinTableName", [m2m({ to_name: "sources" })], [m2m({ to_name: "sources", joinTableName: "feeds" })], "feeds"],
    [
      "a new to_name on a link declared from both sides",
      [m2m({ to_name: "sources", bi_directional: true, joinTableName: "message_sources_channel" }), turned({ to_name: "posts", bi_directional: true })],
      [m2m({ to_name: "origins", bi_directional: true, joinTableName: "feeds" }), turned({ to_name: "posts", bi_directional: true })],
      "feeds",
    ],
  ])("%s: every row stays through up and down, with no question", async (_name, was, now, table) => {
    const [before, after] = [schema(was), schema(now)];
    expect(asked(before, after)).toEqual([]);
    await roundTrip(before, after, [], joinSeed("message_sources_channel"), joinRows("message_sources_channel"), joinRows(table));
  });

  test("a many-to-many that becomes a ManyToOne is a question", () => {
    expect(asked(schema([m2m()]), schema([m2o()]))).toEqual([["relation:Message.Channel:channels", ["drop-links"], undefined]]);
  });

  test("copy-links puts each link in the join table, and down brings it back", async () => {
    const copied = 'SELECT "messageId" AS "id", "channelId" AS "link" FROM "message_channels_channel" ORDER BY 1';
    await roundTrip(schema([m2o()]), schema([m2m()]), ["relation:Message.Channel=copy-links"], messages("channelId"), byColumn("channelId"), copied);
  });

  test("copy-links does the same for a link from an entity to itself", async () => {
    const self = { from: "Message", to: "Message", nullable: true };
    const before = schema([{ ...self, type: "ManyToOne", to_name: "parent" }]);
    const after = schema([{ ...self, type: "ManyToMany", to_name: "related", joinColumnName: "messageId", inverseJoinColumnName: "relatedId" }]);
    const copied = 'SELECT "messageId" AS "id", "relatedId" AS "link" FROM "message_relateds_message" ORDER BY 1';
    const seed = `INSERT INTO "message" ("body") VALUES ('x'), ('y'); UPDATE "message" SET "parentId" = 3 - "id"`;
    await roundTrip(before, after, ["relation:Message.Message=copy-links"], seed, byColumn("parentId"), copied);
  });

  test("copy-links is offered only when the many-to-many is new", () => {
    expect(asked(schema([m2o()]), schema([m2m()]))[0][1]).toEqual(["copy-links", "drop-links"]);
    expect(asked(schema([m2o({ to_name: "origin" }), m2m()]), schema([m2m()]))[0][1]).toEqual(["drop-links"]);
  });
});

const links = (ddl: string[]) =>
  new Map(
    ddl.flatMap((x) => {
      const m = x.match(/^ALTER TABLE "(\w+)" ADD CONSTRAINT .* FOREIGN KEY \("(\w+)"\) REFERENCES "(\w+)"/);
      return m ? [[`${m[1]}.${m[2]}`, m[3]] as [string, string]] : [];
    })
  );
/** Which entity's ids each old link column holds after `up`, read from the statements only. */
const trace = (from: string[], up: string[]) => {
  let at = links(from);
  const move = (to: (table: string, column: string) => string | undefined) => {
    at = new Map([...at].flatMap(([k, v]) => {
      const now = to(...(k.split(".") as [string, string]));
      return now ? [[now, v] as [string, string]] : [];
    }));
  };
  for (const x of up) {
    let m = x.match(/^ALTER TABLE "(\w+)" RENAME COLUMN "(\w+)" TO "(\w+)"/);
    if (m) move((t, c) => `${t}.${t === m![1] && c === m![2] ? m![3] : c}`);
    m = x.match(/^ALTER TABLE "(\w+)" RENAME TO "(\w+)"/);
    if (m) move((t, c) => `${t === m![1] ? m![2] : t}.${c}`);
    m = x.match(/^ALTER TABLE "(\w+)" DROP COLUMN "(\w+)"/);
    if (m) move((t, c) => (t === m![1] && c === m![2] ? undefined : `${t}.${c}`));
    m = x.match(/^DROP TABLE "(\w+)"/);
    if (m) move((t, c) => (t === m![1] ? undefined : `${t}.${c}`));
  }
  return at;
};

/** The entities that a set of links does not use, so they can be removed; "" is none. */
const gone = (now: object[]) => ["", "Channel", "Room"].filter((name) => !name || !JSON.stringify(now).includes(`"${name}"`));

test("[413.5] no change of links drops a column or a table without a drop-links or copy-links answer", async () => {
  const fixed = { joinTableName: "feeds", joinColumnName: "messageId", inverseJoinColumnName: "otherId" };
  const shapes: object[][] = [
    [], [m2o()], [m2o({ to_name: "source" })], [m2o({ to_name: "origin" })], [m2o({ joinColumnName: "channel_fk" })], [o2m()], [o2m(), m2o()],
    [o2m(), m2o({ to_name: "origin" })], [m2o({ to_name: "source" }), m2o({ to_name: "origin" })], [o2o()], [o2o({ to_name: "origin" })],
    [m2m()], [m2m({ to_name: "sources" })], [turned()], [m2m(), turned()], [m2m(), m2o()], [m2m({ to_name: "sources" }), m2m({ to_name: "origins" })],
    [m2m({ bi_directional: true }), turned({ bi_directional: true })],
    [{ from: "Channel", to: "Message", type: "ManyToOne", nullable: true }],
    [{ from: "Message", to: "Message", type: "ManyToOne", nullable: true, to_name: "parent" }],
    [{ from: "Message", to: "Message", type: "ManyToMany", to_name: "related", joinColumnName: "messageId", inverseJoinColumnName: "relatedId" }],
    [m2o({ to: "Room" })], [m2o({ to: "Room", to_name: "source" })], [m2o({ to: "Room", to_name: "source" }), m2o({ to_name: "origin" })],
    [m2o({ to: "Room", to_name: "origin" }), m2o({ to_name: "source" })],
    [m2m(fixed)], [m2m({ ...fixed, to: "Room" })], [m2m({ to: "Room" })],
  ];
  for (const was of shapes)
    for (const [now, removed, pick] of shapes.flatMap((x) => gone(x).flatMap((name) => [0, -1].map((i) => [x, name, i] as const)))) {
      const [before, after] = [schema(was), without(removed, schema(now))];
      let plan = planMigration(before, after);
      let n = 0;
      for (let open = openQuestions(plan); open.length > 0; open = openQuestions(plan)) {
        open[0].answer = open[0].options.at(pick);
        if (++n > 20) throw new Error(JSON.stringify({ was, now, open }));
        plan = planMigration(before, after, plan);
      }
      const lost = plan.questions.filter((x) => x.answer === "drop-links" || x.answer === "copy-links").length;
      const { up } = changeDdl(before, after, plan);
      const drops = up.filter((x) => /DROP COLUMN|DROP TABLE/.test(x));
      // A removed entity has its own question, and its links go with it.
      if (removed) expect(plan.questions.map((x) => [x.id, x.answer])).toContainEqual([`entity:${removed}`, "drop"]);
      else if (drops.length !== lost) throw new Error(JSON.stringify({ was, now, drops, questions: plan.questions }));
      const back = downDdl(before, after, plan) as { down: string[] };
      expect(back).not.toHaveProperty("irreversible");
      const ddl = [before, after].map((s) => schemaDdl(parseApsorcV2(s)));
      // Ids of one entity never end up in a link to another one.
      for (const [from, to, sql] of [[ddl[0], ddl[1], up], [ddl[1], ddl[0], back.down]])
        for (const [column, target] of trace(from, sql))
          expect({ was, now, column, target: links(to).get(column) }).toEqual({ was, now, column, target });
    }
}, 60_000);
