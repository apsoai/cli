import * as fs from "fs";
import { ApsorcType, parseApsorcV2 } from "../../src/lib/apsorc-parser";
import { createGenerator } from "../../src/lib/generators";
import { AuthConfig, GeneratedFile, TargetLanguage } from "../../src/lib/types";

/** Every autogen file `apso generate` writes for an .apsorc, by path. */
export async function generateAll(
  language: TargetLanguage,
  apsorcFile: string
): Promise<Map<string, string>> {
  return generateAllFrom(
    language,
    JSON.parse(fs.readFileSync(apsorcFile).toString())
  );
}

/**
 * Every autogen file `apso generate` writes for an .apsorc object, by path.
 * @param {TargetLanguage} language - The generator to run.
 * @param {ApsorcType} apsorc - The .apsorc content.
 * @param {object} settings - The apiType (lower case, as apso generate passes it), auth block and top-level http flag to generate with. The default is "rest" with no auth.
 * @returns {Promise<Map<string, string>>} The file contents by path.
 */
export async function generateAllFrom(
  language: TargetLanguage,
  apsorc: ApsorcType,
  settings: { apiType?: string; auth?: AuthConfig; http?: boolean } = {}
): Promise<Map<string, string>> {
  const { entities, relationshipMap } = parseApsorcV2(apsorc);
  const apiType = settings.apiType ?? "rest";
  const { auth, http } = settings;
  const generator = createGenerator({
    language,
    rootFolder: ".",
    apiType,
    entities,
    relationshipMap,
    auth,
    http,
  });
  const files: GeneratedFile[] = [
    ...(await generator.generateEnums(entities, apiType)),
    ...(await generator.generateQueryUtils(entities, apiType)),
  ];
  for (const entity of entities) {
    const options = {
      entity,
      relationships: relationshipMap[entity.name] || [],
      allEntities: entities,
      apiType,
      relationshipMap,
      auth,
    };
    // eslint-disable-next-line no-await-in-loop
    for (const generated of await Promise.all([
      generator.generateEntity(options),
      generator.generateDto(options),
      generator.generateService(options),
      generator.generateController(options),
    ]))
      files.push(...generated);
  }
  files.push(
    ...(await generator.generateGuards(entities, auth, relationshipMap)),
    ...(await generator.generateIndexModule(entities, apiType, { auth, http }))
  );
  return new Map(files.map((f) => [f.path, f.content]));
}
