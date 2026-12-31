import { Flags } from "@oclif/core";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import inquirer from "inquirer";
import {
  parseApsorc,
  createGenerator,
  isLanguageSupported,
  getImplementedLanguages,
} from "../lib";
import { TargetLanguage, GeneratorConfig } from "../lib/types";
import BaseCommand from "../lib/base-command";
import { isInteractive, missingFlag } from "../lib/utils/interactive";
import { performance } from "perf_hooks";
import {
  createFile,
  findStaleGeneratedFiles,
  listGeneratedDirFiles,
  removeFileAndEmptyParents,
  removeStaleGeneratedFiles,
} from "../lib/utils/file-system";
import {
  Drift,
  LOCK_PATH,
  checkAgainstLock,
  checkWithoutLock,
  formatDriftReport,
  hashContent,
  readLock,
  toProjectPath,
  writeLock,
} from "../lib/utils/autogen-lock";
import { installCoAuthorHook, installVerifyHook } from "../lib/utils/git-hooks";
import { tenantClaimWarnings } from "../lib/guards";
import { hostedStorageBuckets, servesMcp, typescriptStorageBucket } from "../lib/hosted-storage";
import {
  JOSE_DEP,
  PYJWT_DEP,
  PYTHON_GRAPHQL_DEP,
  TS_GRAPHQL_DEPS,
  addMissingDeps,
  addMissingPythonDep,
  ensureCrudDeps,
  isPostgrestOnly,
  ensureAppMcpWiring,
  ensureGoLogging,
  ensureLoggingWiring,
  ensureMcpWiring,
  removeAppMcpWiring,
  writeAccessManifest,
} from "../lib/utils/crud-deps";
import { ensurePythonLogging } from "../lib/generators/python";
import { upgradeOrmConfigForPglite } from "../lib/utils/pglite-upgrade";
import { checkCompilation } from "../lib/utils/generate-compile";
import { hasLegacyRestBootstrap } from "../lib/utils/typescript-graphql-bootstrap";

export default class Generate extends BaseCommand {
  static description =
    "Generate code from .apsorc schema.\n\n" +
    "The command records the hash of each generated file in .apso/autogen.lock. " +
    "If a file in autogen/ was changed, added or deleted by hand since then, the command stops and writes nothing. " +
    "Use --force to discard those changes. On a project with no lock, use --adopt to write the generated code and create the lock.";

  static examples = [
    `$ apso generate`,
    `$ apso generate --skip-format`,
    `$ apso generate --force`,
    `$ apso generate --adopt`,
    `$ apso generate --verify`,
    `$ apso generate --language typescript`,
    `$ apso generate --language python`,
    `$ apso generate --language go`,
  ];

  static flags = {
    help: Flags.help({ char: "h" }),
    "skip-format": Flags.boolean({
      description: "Skip Biome formatting after generation (TypeScript only)",
      default: false,
    }),
    force: Flags.boolean({
      description:
        "Write the generated code even when files in autogen/ were changed by hand or .apso/autogen.lock is not valid; lists each discarded change",
      default: false,
    }),
    adopt: Flags.boolean({
      description:
        "On a project with no .apso/autogen.lock, write the generated code over files that differ and create the lock",
      default: false,
    }),
    verify: Flags.boolean({
      description: "Check that .apsorc, the lock, and generated files agree without changing project files",
      exclusive: ["force", "adopt"],
    }),
    language: Flags.string({
      char: "l",
      description: "Target language for code generation (typescript, python, go). If not specified, uses .apsorc config or prompts.",
      options: ["typescript", "python", "go"],
    }),
  };

  static args = {};

  async run(): Promise<void> {
    const { flags } = await this.parse(Generate);
    const skipFormat = flags["skip-format"];
    const { force, adopt, verify } = flags;

    const hasProjectSchema = (adopt || verify) &&
      fs.statSync(".apsorc", { throwIfNoEntry: false })?.isFile();
    if (verify && !hasProjectSchema) {
      this.error("No .apsorc found in this directory. Run verification from the project directory.", { exit: 1 });
    }

    const totalBuildStart = performance.now();
    const { rootFolder, entities, relationshipMap, apiType, auth, emitEvents, http, coAuthor, query, guards, storage, language: configLanguage } = parseApsorc();
    const lowerCaseApiType = apiType.toLowerCase();
    const postgrestOnly = isPostgrestOnly(query);
    const emptyRestTemplate = entities.length === 0 && lowerCaseApiType === "rest" && (adopt || verify);
    if (emptyRestTemplate && !hasProjectSchema) {
      this.error("No .apsorc found in this directory. Run adoption from the project directory.", { exit: 1 });
    }

    // Resolve language: flag > .apsorc > prompt
    let language: TargetLanguage;
    if (flags.language) {
      language = flags.language as TargetLanguage;
    } else if (configLanguage && isLanguageSupported(configLanguage)) {
      language = configLanguage;
      console.log(`[apso] Using language from .apsorc: ${language}`);
    } else {
      // Headless (CI / no TTY / APSO_NONINTERACTIVE): never block on a prompt.
      // Fail fast and name the flag so the caller can retry deterministically.
      if (!isInteractive()) {
        this.error(
          missingFlag(
            'Pass --language <typescript|python|go> or set "language" in .apsorc.'
          )
        );
      }
      const implementedLanguages = getImplementedLanguages();
      const { selectedLanguage } = await inquirer.prompt<{ selectedLanguage: TargetLanguage }>([
        {
          type: "list",
          name: "selectedLanguage",
          message: "Select target language for code generation:",
          choices: implementedLanguages.map((lang) => ({
            name: lang === "typescript" ? "TypeScript (NestJS + TypeORM)" :
                  lang === "python" ? "Python (FastAPI + SQLAlchemy)" :
                  "Go (Gin + GORM)",
            value: lang,
          })),
          default: "typescript",
        },
      ]);
      language = selectedLanguage;
    }

    if (!isLanguageSupported(language)) {
      this.error(`Unsupported language: ${language}. Supported: typescript, python, go`);
    }

    const implementedLanguages = getImplementedLanguages();
    if (!implementedLanguages.includes(language)) {
      this.error(
        `Language '${language}' is not yet implemented. Currently available: ${implementedLanguages.join(", ")}`
      );
    }

    const rootPath = path.join(process.cwd(), rootFolder);
    const autogenPath = path.join(rootPath, "autogen");

    console.log(`[apso] Generating ${language} code for ${entities.length} entities...`);

    if (entities.length === 0 && !emptyRestTemplate) {
      console.log(
        "[apso] No entities found in .apsorc — nothing to generate. Check that the file exists and defines an `entities` array."
      );
    }

    let generatedFileCount = 0;

    // Every path this run writes and its content. Nothing is written to the
    // project until the drift check below passes (apsoai/cli#306).
    const generated = new Map<string, string>();
    const writeGenerated = (filePath: string, content: string): void => {
      generated.set(path.join(autogenPath, filePath), content);
    };

    const generatorConfig: GeneratorConfig = {
      language,
      rootFolder,
      apiType: lowerCaseApiType,
      entities,
      relationshipMap,
      auth,
      emitEvents,
      http,
      storage,
    };

    const generator = createGenerator(generatorConfig);

    const validationResult = generator.validateConfig(generatorConfig);
    // Empty REST templates still generate common files that need drift checks.
    const errors = emptyRestTemplate
      ? validationResult.errors.filter((error) => error !== "No entities defined in configuration")
      : validationResult.errors;
    if (errors.length > 0) {
      this.error(`Configuration validation failed:\n${errors.join("\n")}`, { exit: 1 });
    }
    if (validationResult.warnings.length > 0) {
      console.log(`[apso] Warnings:\n${validationResult.warnings.join("\n")}`);
    }
    if (language === "typescript" && lowerCaseApiType === "graphql" && entities.length > 0 &&
        hasLegacyRestBootstrap(process.cwd(), rootFolder)) {
      this.error(
        `The legacy TypeScript scaffold starts the REST module. Update the scaffold to a template with ${rootFolder}/app-module.loader.ts, or configure your entry point to start ${rootFolder}/app.module.graphql.ts. Then run apso generate again.`,
        { exit: 1 }
      );
    }
    const pythonStorageTools = language === "python" && hostedStorageBuckets(auth, storage).length > 0;
    for (const warning of tenantClaimWarnings(entities, auth, pythonStorageTools)) this.warn(warning);

    // Generate enums
    const enumFiles = await generator.generateEnums(entities, lowerCaseApiType);
    for (const file of enumFiles) {
      writeGenerated(file.path, file.content);
    }
    generatedFileCount += enumFiles.length;

    // Generate shared query utilities
    const queryUtilFiles = await generator.generateQueryUtils(entities, lowerCaseApiType);
    for (const file of queryUtilFiles) {
      writeGenerated(file.path, file.content);
    }
    generatedFileCount += queryUtilFiles.length;

    // Generate per-entity files
    for (const entity of entities) {
      console.log(`[apso] Building... ${entity.name}`);
      const entityBuildStart = performance.now();
      const entityRelationships = relationshipMap[entity.name] || [];

      // Effective HTTP flag: entity overrides the top-level default, which
      // defaults to true. GraphQL uses resolvers, so the flag doesn't apply
      // there. The flag only does real suppression where a generated route
      // can't be cleanly overridden without removing it (see apsoai/cli#95):
      //   - TypeScript (NestJS): suppress the controller + its module wiring.
      //   - Go (Gin): suppress the handler + its route registration (Gin
      //     panics on a duplicate method+path, so overriding needs removal).
      //   - Python (FastAPI): NO-OP. FastAPI matches in registration order, so
      //     a hand-written APIRouter included before autogen_router in main.py
      //     shadows the generated route without removing it. We only emit an
      //     informational notice pointing at that pattern.
      const effectiveHttp = entity.http ?? http ?? true;
      const httpSuppressible =
        (language === "typescript" || language === "go") &&
        lowerCaseApiType === "rest";
      const includeController = httpSuppressible ? effectiveHttp : true;
      if (httpSuppressible && !includeController) {
        const artifact = language === "go" ? "handler + routes" : "controller";
        console.log(
          `[apso]   ${entity.name}: http=false — skipping generated ${artifact}`
        );
      } else if (
        language === "python" &&
        lowerCaseApiType === "rest" &&
        effectiveHttp === false
      ) {
        console.log(
          `[apso]   ${entity.name}: http=false is a no-op for FastAPI — to replace a ` +
            `generated route, include your own APIRouter before autogen_router in main.py ` +
            `(first match wins). See the custom-endpoints skill.`
        );
      }

      const generationTasks = [
        generator.generateEntity({
          entity,
          relationships: entityRelationships,
          allEntities: entities,
          apiType: lowerCaseApiType,
        }),
        generator.generateDto({
          entity,
          relationships: entityRelationships,
          allEntities: entities,
          apiType: lowerCaseApiType,
          auth,
        }),
        generator.generateService({
          entity,
          relationships: entityRelationships,
          allEntities: entities,
          apiType: lowerCaseApiType,
          relationshipMap,
          auth,
          postgrestOnly,
        }),
        generator.generateModule({
          entity,
          relationships: entityRelationships,
          allEntities: entities,
          apiType: lowerCaseApiType,
          includeController,
        }),
      ];
      if (includeController) {
        generationTasks.push(
          generator.generateController({
            entity,
            relationships: entityRelationships,
            allEntities: entities,
            apiType: lowerCaseApiType,
            relationshipMap,
            auth,
            query,
          })
        );
      }

      // eslint-disable-next-line no-await-in-loop
      const allFiles = await Promise.all(generationTasks);

      for (const files of allFiles) {
        for (const file of files) {
          writeGenerated(file.path, file.content);
          generatedFileCount += 1;
        }
      }

      const entityBuildTime = performance.now() - entityBuildStart;
      console.log(
        `[apso] Finished building entity '${entity.name}' in ${entityBuildTime.toFixed(2)} ms`
      );
    }

    // Generate guards
    const guardFiles = await generator.generateGuards(entities, auth, relationshipMap);
    for (const file of guardFiles) {
      writeGenerated(file.path, file.content);
    }
    generatedFileCount += guardFiles.length;

    // Generate domain-event spine (only when at least one entity opts in)
    const domainEventFiles = await generator.generateDomainEvents(
      entities,
      lowerCaseApiType,
      { emitEvents }
    );
    for (const file of domainEventFiles) {
      writeGenerated(file.path, file.content);
    }

    // Generate index module
    const indexFiles = await generator.generateIndexModule(entities, lowerCaseApiType, { emitEvents, http, auth, guards });
    for (const file of indexFiles) {
      writeGenerated(file.path, file.content);
    }
    generatedFileCount += indexFiles.length;

    const projectDir = process.cwd();
    const finalContent = await this.formatGenerated(
      generated,
      autogenPath,
      language === "typescript" && !skipFormat && generatedFileCount > 0
    );
    if (skipFormat) {
      console.log("[apso] Skipping formatting (--skip-format flag set)");
    } else if (generatedFileCount === 0) {
      console.log("[apso] Skipping formatting (no files were generated)");
    }

    // Drift check (apsoai/cli#306): stop before any write in the project when
    // a file in autogen/ was changed, added or deleted by hand.
    const toRel = (absolutePath: string) => toProjectPath(projectDir, absolutePath);
    const autogenRel = toRel(autogenPath);
    const extensionsDir = toRel(path.join(rootPath, "extensions")) + "/";
    const generatedRel = new Map<string, string>();
    for (const [absolutePath, content] of finalContent) generatedRel.set(toRel(absolutePath), content);
    const onDisk = listGeneratedDirFiles(autogenPath).map((file) => toRel(file));

    const lockRead = readLock(projectDir, autogenRel);
    if (verify) {
      if (lockRead.status !== "ok") {
        let action = "Restore it or run apso generate.";
        if (emptyRestTemplate) {
          action = lockRead.status === "missing" ? "Run apso generate --adopt." : "Restore it.";
        }
        this.error(`${LOCK_PATH} is ${lockRead.status}. ${action}`, { exit: 1 });
      }
      const { lock } = lockRead;
      const { drift } = checkAgainstLock(projectDir, lock, generatedRel, onDisk);
      if (drift.length > 0) {
        this.stopOnDrift(drift, { hasLock: true, extensionsDir });
      }

      const lockedFileCount = Object.keys(lock.files).length;
      const matchesLock = (files: Map<string, string>): boolean =>
        files.size === lockedFileCount &&
        [...files].every(([file, content]) => lock.files[toRel(file)] === hashContent(content));
      // The lock can also record output from a run with --skip-format.
      if (!matchesLock(finalContent) && !matchesLock(generated)) {
        this.error(`Generated output differs from ${LOCK_PATH}. Run apso generate and commit the result.`, { exit: 1 });
      }
      this.log("[apso] Generated files match .apsorc and the lock.");
      return;
    }
    if (emptyRestTemplate && lockRead.status !== "missing") {
      this.error(`${LOCK_PATH} is already present. Empty template adoption requires a new lock.`, { exit: 1 });
    }
    if (lockRead.status === "invalid" && !force) {
      this.logToStderr(
        `[apso] apso generate stopped. ${LOCK_PATH} is not a valid lock file (for example, it has a merge conflict). Nothing was written.\n` +
          `[apso] Restore it from git, or run apso generate --force to compare nothing and write a new lock.`
      );
      this.error(`${LOCK_PATH} is not a valid lock file. Restore it, or run apso generate --force to replace it.`);
    }
    const lock = lockRead.status === "ok" ? lockRead.lock : undefined;

    let discarded: Drift[] = [];
    let deleteFiles: string[] = [];
    let staleFiles: string[] = [];
    if (lock) {
      const { drift, obsolete } = checkAgainstLock(projectDir, lock, generatedRel, onDisk);
      if (drift.length > 0 && !force) {
        this.stopOnDrift(drift, { hasLock: true, extensionsDir, adoptIgnored: adopt });
      }
      discarded = drift.filter((item) =>
        item.state === "changed" || item.state === "obsolete" ||
        (item.state === "added" && generatedRel.has(item.path))
      );
      // An empty schema removes no obsolete file, as before the lock.
      deleteFiles = [
        ...(entities.length > 0 ? obsolete : []),
        ...drift
          .filter((item) => item.state === "added" && !generatedRel.has(item.path))
          .map((item) => item.path),
      ];
    } else {
      staleFiles = findStaleGeneratedFiles(autogenPath, new Set(finalContent.keys())).map((file) => toRel(file));
      if (emptyRestTemplate && staleFiles.length > 0) {
        this.logToStderr(staleFiles.join("\n"));
        this.error(
          "Cannot adopt an empty template with obsolete generated files. Restore their entities or move the files before you retry."
        );
      }
      const drift = checkWithoutLock(projectDir, generatedRel, staleFiles);
      if (drift.length > 0 && !force && !adopt) {
        this.stopOnDrift(drift, { hasLock: false, extensionsDir });
      }
      discarded = drift.filter((item) => item.state === "changed");
    }

    for (const [absolutePath, content] of finalContent) {
      // eslint-disable-next-line no-await-in-loop
      await createFile(absolutePath, content);
    }

    const deleted: string[] = [];
    if (lock) {
      for (const file of new Set(deleteFiles)) {
        removeFileAndEmptyParents(path.join(projectDir, file), autogenPath);
        deleted.push(file);
      }
    } else if (entities.length > 0) {
      // Files under autogen/ with the Apso header that this run did not write
      // belong to an entity removed or renamed in .apsorc (apsoai/cli#157).
      for (const removed of removeStaleGeneratedFiles(autogenPath, new Set(finalContent.keys()))) {
        deleted.push(toRel(removed));
      }
    }

    for (const item of discarded) this.logToStderr(`[apso] Discarded hand edit: ${item.path}`);
    for (const file of deleted) {
      if (discarded.some((item) => item.path === file)) continue;
      console.log(`[apso] Removed ${lock && !lock.files[file] ? "added file" : "stale"} ${file}`);
    }

    if (entities.length > 0 || emptyRestTemplate) {
      const files: Record<string, string> = {};
      for (const [file, content] of generatedRel) files[file] = hashContent(content);
      const afterWrite = listGeneratedDirFiles(autogenPath).map((file) => toRel(file));
      const present = new Set(afterWrite);
      // A later lock adds no seeds. Empty adoption keeps only preexisting seeds.
      const seeds = (lock?.seeds ?? (emptyRestTemplate ? onDisk : afterWrite))
        .filter((file) => present.has(file) && !files[file]);
      writeLock(projectDir, { cliVersion: this.config.version, files, seeds });
    }

    // Generated TS code imports @apso/crud*. Projects from the v1 template
    // (@nestjsx/crud) don't declare those, and every entity then fails to
    // compile with TS2307. Older v2 projects declare a release without the
    // PostgREST-only option the controllers set. Declare the packages, or
    // raise their range, so the next install picks them up.
    if (language === "typescript" && generatedFileCount > 0) {
      const added = ensureCrudDeps(process.cwd(), postgrestOnly);
      if (added.length > 0) {
        console.log(
          `[apso] Set ${added.join(", ")} in package.json to the version the generated code needs. Run npm install before building.`
        );
      }
      // The pre-deploy checks run on PGlite; give a stock v1 config support.
      if (upgradeOrmConfigForPglite(process.cwd())) {
        console.log(
          "[apso] Updated src/orm.config.ts so `apso migrate verify` and `apso test smoke` can run on a local PGlite database. Run npm install before building."
        );
      }
    }

    // Entities that opt in to MCP, and the storage tools, need the library and its endpoint.
    const storageTools =
      language === "typescript" && typescriptStorageBucket(auth, storage) !== undefined;
    if (language === "typescript" && servesMcp(language, generatorConfig)) {
      const wired = ensureMcpWiring(process.cwd(), rootFolder, { storage: storageTools });
      if (wired.length > 0)
        console.log(
          `[apso] Set up MCP tools at /mcp/internal for API keys, and at /mcp for signed-in users when .apsorc has an auth block (updated ${wired.join(", ")}). Run npm install before building.`
        );
    }

    if (
      (language === "python" || language === "go") &&
      !servesMcp(language, generatorConfig)
    ) {
      const unwired = removeAppMcpWiring(process.cwd(), language);
      if (unwired.length > 0)
        console.log(
          `[apso] No entity has mcp any more: removed the /mcp endpoint from ${unwired.join(", ")}.`
        );
    }

    if (
      (language === "python" || language === "go") &&
      servesMcp(language, generatorConfig)
    ) {
      const wired = ensureAppMcpWiring(process.cwd(), language);
      if (wired.length > 0)
        console.log(
          `[apso] Set up MCP tools at /mcp/internal for API keys, and at /mcp for signed-in users when .apsorc has an auth block (updated ${wired.join(", ")}). ${
            language === "python"
              ? "Reinstall the project's dependencies."
              : "Run go mod tidy before building; the MCP SDK needs Go 1.25."
          }`
        );
    }

    if (language === "python" && generatedFileCount > 0) {
      ensurePythonLogging(process.cwd());
    }

    if (language === "go" && generatedFileCount > 0) {
      ensureGoLogging(process.cwd());
    }

    // Request logging: who called, the request id, and why a guard refused.
    if (language === "typescript" && generatedFileCount > 0) {
      const logging = ensureLoggingWiring(process.cwd(), rootFolder);
      if (logging.changed.length > 0)
        console.log(
          `[apso] Set up request logging with @apso/logging (updated ${logging.changed.join(", ")}). Run npm install before building.`
        );
      if (logging.manual.length > 0)
        console.warn(
          `[apso] Could not add request logging to ${logging.manual.join(", ")}. There, import { useApsoLogging } from '@apso/logging', create the app with NestFactory.create(AppModule, { bufferLogs: true }) and call useApsoLogging(app) on the next line.`
        );
    }

    // The generated auth code (the API key check in every service, and JWT
    // sign-in) imports a JWT library; declare it.
    if (
      language === "typescript" &&
      addMissingDeps(process.cwd(), JOSE_DEP).length > 0
    )
      console.log(
        "[apso] Added jose to package.json (the generated guards import it). Run npm install before building."
      );
    if (language === "typescript" && lowerCaseApiType === "graphql") {
      const added = addMissingDeps(process.cwd(), TS_GRAPHQL_DEPS);
      if (added.length > 0)
        console.log(
          `[apso] Added ${added.join(", ")} to package.json (the generated GraphQL modules import them). Run npm install before building.`
        );
    }
    if (
      language === "python" &&
      addMissingPythonDep(process.cwd(), PYJWT_DEP)
    )
      console.log(
        `[apso] Added ${PYJWT_DEP} to pyproject.toml (the generated auth module imports it). Reinstall the project's dependencies.`
      );
    if (
      language === "python" &&
      lowerCaseApiType === "graphql" &&
      addMissingPythonDep(process.cwd(), PYTHON_GRAPHQL_DEP)
    )
      console.log(
        "[apso] Added strawberry-graphql to pyproject.toml (the generated GraphQL API imports it). Reinstall the project's dependencies."
      );
    if (language === "go")
      console.log(
        "[apso] Before building, run:\n" +
          "[apso]   go mod tidy\n" +
          "[apso]   go run github.com/swaggo/swag/cmd/swag@latest init -g cmd/main.go -o docs (or: swag init -g cmd/main.go -o docs)\n" +
          "[apso] The generated auth middleware imports github.com/golang-jwt/jwt/v5 and github.com/MicahParks/keyfunc/v3, and cmd/main.go imports app/docs."
      );
    if (language === "python") {
      const main = path.join(process.cwd(), "app", "main.py");
      if (
        fs.existsSync(main) &&
        !fs.readFileSync(main, "utf8").includes("autogen_router")
      )
        console.warn(
          "[apso] app/main.py does not include autogen_router, so the generated routes are not served. Add: from app.autogen import autogen_router; app.include_router(autogen_router)"
        );
    }
    if (language === "go") {
      const main = path.join(process.cwd(), "cmd", "main.go");
      if (
        fs.existsSync(main) &&
        fs.readFileSync(main, "utf8").includes("AutoMigrate(models.All()")
      )
        console.warn(
          "[apso] cmd/main.go runs db.AutoMigrate(models.All()...) for DATABASE_SYNC. gorm can't create the enum types, constraints and names the migrations from apso migrate use, so the two databases would differ. Replace that call with: models.Migrate(db)"
        );
    }

    // The marker the hosted platform reads from the pushed source: this code
    // has the built-in access check.
    if (
      guardFiles.length > 0 &&
      writeAccessManifest(process.cwd(), this.config.version)
    )
      console.warn(
        "[apso] .apso/manifest.json is git-ignored. Commit it: the Apso platform reads it from the pushed code to confirm the service checks API keys itself."
      );

    const totalBuildTime = performance.now() - totalBuildStart;
    console.log(
      `[apso] Finished building all entities in ${totalBuildTime.toFixed(2)} ms`
    );

    const verifyHook = installVerifyHook(projectDir);
    if (verifyHook.reason === "custom-hookspath") {
      this.log("[apso] To check generated files with your custom core.hooksPath, call .apso/hooks/pre-commit from your pre-commit hook.");
    }

    // Best-effort: install the commit co-author hook so commits that include
    // Apso-generated files credit Apso as a co-author. Never fails the command.
    try {
      const result = installCoAuthorHook(process.cwd(), {
        disabled: coAuthor === false,
      });
      if (result.installed) {
        console.log("[apso] Commit co-author hook installed (.apso/hooks)");
      } else if (result.reason === "custom-hookspath") {
        console.log(
          "[apso] A custom git core.hooksPath is already configured (e.g. husky), so the Apso co-author hook was not installed.\n" +
            "[apso] To credit Apso on commits that include generated files, add this trailer to your existing prepare-commit-msg hook when the staged diff touches an `autogen/` path:\n" +
            '[apso]   git interpret-trailers --in-place --if-exists addIfDifferent --trailer "Co-authored-by: Apso <bot@apso.ai>" "$1"'
        );
      }
    } catch {
      // Never let hook installation fail the generate command.
    }

    const compilation = await checkCompilation(projectDir, language, {
      graphql: lowerCaseApiType === "graphql",
      mcp: servesMcp(language, generatorConfig),
      storage: storageTools,
    });
    if (compilation.status === "skipped") {
      this.logToStderr(`[apso] Warning: Skipped compilation. ${compilation.reason}`);
    } else if (compilation.status === "failed") {
      if (compilation.output) this.logToStderr(compilation.output.trimEnd());
      this.error("Project compilation failed. See the compiler output above.", { exit: 1 });
    }
  }

  /**
   * Print the drift report to stderr and fail. The error message has the file
   * count only: telemetry receives it, so it must hold no path or code.
   */
  private stopOnDrift(
    drift: Drift[],
    options: { hasLock: boolean; extensionsDir: string; adoptIgnored?: boolean }
  ): never {
    this.logToStderr(formatDriftReport(drift, options));
    const count = drift.length === 1 ? "1 file" : `${drift.length} files`;
    return this.error(
      options.hasLock
        ? `${count} in the generated directory changed by hand since the last generate. Nothing was written; see the list above, or run apso generate --force.`
        : `${count} in the generated directory differ from the generated code and there is no lock. Nothing was written; see the list above, or run apso generate --adopt.`
    );
  }

  /**
   * Format the generated TypeScript files once with the bundled Biome, in a
   * temporary directory, and return the final content of every generated
   * file. The project itself is never formatted. If Biome fails, the
   * unformatted content is used.
   */
  private async formatGenerated(
    generated: Map<string, string>,
    autogenPath: string,
    format: boolean
  ): Promise<Map<string, string>> {
    const result = new Map(generated);
    const tsFiles = [...generated.keys()].filter((file) => file.endsWith(".ts"));
    if (!format || tsFiles.length === 0) return result;
    const formatStart = performance.now();
    console.log("[apso] Formatting generated files...");
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "apso-format-"));
    try {
      const tempPath = (file: string) => path.join(tempDir, path.relative(autogenPath, file));
      for (const file of tsFiles) {
        // eslint-disable-next-line no-await-in-loop
        await createFile(tempPath(file), generated.get(file) as string);
      }
      // Biome is bundled with the CLI and invoked directly, so it's a fast
      // native pass with no npx download. The bundled config sets the 2-space
      // style and unsafeParameterDecoratorsEnabled, so Biome can parse NestJS
      // parameter decorators (@Body(), @ParsedRequest(), ...).
      const biomeBin = require.resolve("@biomejs/biome/bin/biome");
      const biomeConfigDir = path.join(__dirname, "..", "lib", "biome");
      await this.runCommand(
        "node",
        [biomeBin, "format", "--write", `--config-path=${biomeConfigDir}`, tempDir],
        true
      );
      for (const file of tsFiles) result.set(file, fs.readFileSync(tempPath(file), "utf8"));
      const formatTime = performance.now() - formatStart;
      console.log(`[apso] Finished formatting in ${formatTime.toFixed(2)} ms`);
    } catch (error: unknown) {
      // Formatting is best-effort: never fail generation over it.
      const msg = error instanceof Error ? error.message : JSON.stringify(error);
      console.warn(`[apso] Skipped formatting (${msg})`);
      return new Map(generated);
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
    return result;
  }
}
