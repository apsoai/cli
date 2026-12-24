import { createGenerator } from "../../src/lib/generators";
import { ApsorcType, parseApsorcV2 } from "../../src/lib/apsorc-parser";
import { AuthConfig, GeneratedFile } from "../../src/lib/types";

/**
 * Every autogen file `apso generate` writes for a TypeScript .apsorc, by
 * path, in the order the generate command writes them.
 * @param {ApsorcType} apsorc - The .apsorc content.
 * @param {string} apiType - "rest" or "graphql".
 * @param {AuthConfig} auth - The auth block, if any.
 * @returns {Promise<Map<string, string>>} The file contents by path.
 */
export async function generateTypeScriptService(
  apsorc: ApsorcType,
  apiType: "rest" | "graphql",
  auth?: AuthConfig
): Promise<Map<string, string>> {
  const { entities, relationshipMap } = parseApsorcV2(apsorc);
  const config = { language: "typescript" as const, rootFolder: "src", apiType, entities, relationshipMap, auth };
  const generator = createGenerator(config);
  const validation = generator.validateConfig(config);
  if (!validation.valid) throw new Error(validation.errors.join("\n"));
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
    // eslint-disable-next-line no-await-in-loop -- one entity at a time, as generate does
    for (const generated of await Promise.all([
      generator.generateEntity(options),
      generator.generateDto(options),
      generator.generateService(options),
      generator.generateModule({ ...options, includeController: true }),
      generator.generateController(options),
    ]))
      files.push(...generated);
  }
  files.push(
    ...(await generator.generateGuards(entities, auth, relationshipMap)),
    ...(await generator.generateDomainEvents(entities, apiType)),
    ...(await generator.generateIndexModule(entities, apiType, { auth }))
  );
  return new Map(files.map((f) => [f.path, f.content]));
}
