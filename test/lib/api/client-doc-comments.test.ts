import { describe, expect, it } from "@jest/globals";
import * as fs from "fs";
import * as path from "path";
import * as ts from "typescript";

const SOURCE_PATH = path.resolve(__dirname, "../../../src/lib/api/client.ts");
const LIMIT_DOC =
  "Pull an entitlement/limit code + upgrade URL out of an error body.";

const text = fs.readFileSync(SOURCE_PATH, "utf8");
const sourceFile = ts.createSourceFile(
  SOURCE_PATH,
  text,
  ts.ScriptTarget.Latest,
  true
);

function findFunction(name: string): ts.FunctionDeclaration {
  let found: ts.FunctionDeclaration | undefined;
  const visit = (node: ts.Node): void => {
    if (ts.isFunctionDeclaration(node) && node.name?.text === name)
      found = node;
    ts.forEachChild(node, visit);
  };

  visit(sourceFile);
  if (!found) throw new Error(`function ${name} not found in ${SOURCE_PATH}`);
  return found;
}

// ts.getJSDocCommentsAndTags is internal in this TypeScript version, so read the
// leading comment ranges (the public API) and keep the /** ... */ blocks.
function jsDocTexts(name: string): string[] {
  const ranges =
    ts.getLeadingCommentRanges(text, findFunction(name).getFullStart()) ?? [];
  return ranges
    .filter((range) => range.kind === ts.SyntaxKind.MultiLineCommentTrivia)
    .map((range) => text.slice(range.pos, range.end))
    .filter((comment) => comment.startsWith("/**"));
}

describe("src/lib/api/client.ts doc comments (#335)", () => {
  it("[335.1] puts the extractLimitInfo doc comment directly above extractLimitInfo", () => {
    const docs = jsDocTexts("extractLimitInfo");
    expect(docs).toHaveLength(1);
    expect(docs[0]).toContain(LIMIT_DOC);
  });

  it("[335.2] keeps exactly one doc comment above pickMessage", () => {
    const docs = jsDocTexts("pickMessage");
    expect(docs).toHaveLength(1);
    expect(docs[0]).toContain("Pick the error sentence from an error body");
    expect(docs[0]).not.toContain("Pull an entitlement/limit code");
  });

  it("[335.3] keeps one copy of the extractLimitInfo doc text in the file", () => {
    expect(text.split(LIMIT_DOC).length - 1).toBe(1);
  });
});
