import { Flags } from "@oclif/core";
import * as fs from "fs";
import * as path from "path";
// eslint-disable-next-line node/no-missing-import -- eslint-plugin-node cannot resolve package "exports" subpaths
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
// eslint-disable-next-line node/no-missing-import -- eslint-plugin-node cannot resolve package "exports" subpaths
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import BaseCommand from "../../lib/base-command";
import { parseStorage } from "../../lib/storage";
import { track, captureException } from "../../lib/telemetry/telemetry";
import { parseApsorc, findConfigPath, readApsorcFile } from "../../lib/apsorc-parser";
import {
  createGenerator,
  isLanguageSupported,
  getImplementedLanguages,
} from "../../lib";
import {
  ApsorcRelationship,
  AuthConfig,
  Entity,
  GeneratorConfig,
  TargetLanguage,
} from "../../lib/types";
import {
  cascadeInsertErrors,
  parseRelationships,
} from "../../lib/utils/relationships";
import { authEntityNames } from "../../lib/guards";
import { goCascadeInsertErrors } from "../../lib/generators/go";
import { pythonCascadeInsertErrors } from "../../lib/generators/python";
import { DiagnosticContext } from "../../lib/doctor/types";
import {
  runDiagnostics,
  formatFindings,
  isGhAvailable,
  searchExistingIssues,
  fileIssue,
} from "../../lib/doctor/runner";
import {
  JOSE_DEP,
  addMissingDeps,
  ensureMcpWiring,
  isPostgrestOnly,
  writeAccessManifest,
} from "../../lib/utils/crud-deps";
import { typescriptStorageBucket } from "../../lib/hosted-storage";
import { createFile } from "../../lib/utils/file-system";
import { registerSchemaTools } from "../../lib/mcp-schema-tools";
import { registerStorageTools } from "../../lib/mcp-storage-tools";
import { formatLintReport } from "@apso/schema-tools";
import { lintApsorcSchema } from "../../lib/field-shorthands";
import { localSchemaCheck } from "../schema/validate";
import { performance } from "perf_hooks";

export default class McpServe extends BaseCommand {
  static description =
    "Start an MCP server exposing Apso tools over stdio. Used by AI coding agents (Claude Code, Cursor, etc.) to design schemas, generate APIs, and deploy backends.";

  static examples = [
    `$ apso mcp serve`,
    `# In Claude Code settings:`,
    `# { "mcpServers": { "api-tools": { "command": "apso", "args": ["mcp", "serve"] } } }`,
  ];

  static flags = {
    help: Flags.help({ char: "h" }),
  };

  async run(): Promise<void> {
    await this.parse(McpServe);

    const server = new McpServer({
      name: "apso",
      version: "0.10.2",
    });

    // Emit a PostHog event per MCP tool call so agent usage of the server shows
    // up in the same analytics as the CLI. Wrapping server.tool once covers all
    // tools without touching each handler.
    this.instrumentTools(server);

    this.registerTools(server);
    this.registerResources(server);

    const transport = new StdioServerTransport();
    await server.connect(transport);
  }

  /** Wrap every registered tool handler with usage telemetry. */
  private instrumentTools(server: McpServer): void {
    const original = server.tool.bind(server) as (
      ...a: unknown[]
    ) => unknown;
    (server as unknown as { tool: (...a: unknown[]) => unknown }).tool = (
      ...args: unknown[]
    ) => {
      const name = String(args[0]);
      const lastIndex = args.length - 1;
      const handler = args[lastIndex];
      if (typeof handler === "function") {
        const orig = handler as (...h: unknown[]) => Promise<unknown>;
        args[lastIndex] = async (...hArgs: unknown[]) => {
          const start = Date.now();
          try {
            const result = await orig(...hArgs);
            track("mcp_tool_called", {
              tool: name,
              success: true,
              duration_ms: Date.now() - start,
            });
            return result;
          } catch (error) {
            track("mcp_tool_called", {
              tool: name,
              success: false,
              duration_ms: Date.now() - start,
              error: error instanceof Error ? error.message : String(error),
            });
            captureException(error, { mcp_tool: name });
            throw error;
          }
        };
      }
      return original(...args);
    };
  }

  private registerTools(server: McpServer): void {
    // ── granular schema edits (@apso/schema-tools) ─────────────────
    // get_schema, describe_entity, add_entity, add_field, rename_field, ...
    // on the project's .apsorc, each linted before it is written.
    registerSchemaTools(server);
    registerStorageTools(server);

    // ── design_schema ──────────────────────────────────────────────
    server.tool(
      "design_schema",
      "Design a database schema from application requirements. Takes a description of entities, relationships, and business rules. Returns a validated .apsorc schema definition ready for code generation.",
      {
        requirements: z
          .string()
          .describe(
            "Description of the application's data model: entities, fields, relationships, and business rules"
          ),
        language: z
          .enum(["typescript", "python", "go"])
          .optional()
          .describe("Target language for code generation (default: typescript)"),
        multi_tenant: z
          .boolean()
          .optional()
          .describe(
            "Whether to add organization-scoped multi-tenancy (default: true)"
          ),
        auth_provider: z
          .enum([
            "better-auth",
            "auth0",
            "clerk",
            "cognito",
            "none",
          ])
          .optional()
          .describe("Authentication provider (default: none)"),
      },
      async ({ requirements, language, multi_tenant, auth_provider }) => {
        const lang = language || "typescript";
        const tenant = multi_tenant !== false;
        const auth = auth_provider && auth_provider !== "none" ? auth_provider : undefined;

        // Load the schema guide for the agent to reference
        const guideLocations = [
          path.join(__dirname, "../../references/apso-schema-guide.md"),
          path.join(process.cwd(), ".claude/skills/schema-architect/references/apso-schema-guide.md"),
        ];

        let guideContent = "";
        for (const loc of guideLocations) {
          if (fs.existsSync(loc)) {
            guideContent = fs.readFileSync(loc, "utf-8");
            break;
          }
        }

        const schemaTemplate: Record<string, unknown> = {
          version: 2,
          rootFolder: "src",
          language: lang,
          entities: [],
          relationships: [],
        };

        if (auth) {
          schemaTemplate.auth =
            auth === "better-auth"
              ? { provider: auth, url: "https://YOUR_APP/api/auth" }
              : { provider: auth };
        }

        const instructions = [
          "# Schema Design Request",
          "",
          "## Requirements",
          requirements,
          "",
          "## Configuration",
          `- Language: ${lang}`,
          `- Multi-tenancy: ${tenant ? "yes (use scopeBy: \"organizationId\" on business entities)" : "no"}`,
          `- Auth provider: ${auth || "none"}`,
          "",
          "## Schema Template",
          "Start from this template and populate entities, fields, and relationships:",
          "```json",
          JSON.stringify(schemaTemplate, null, 2),
          "```",
          "",
          "## Field Type Reference",
          "Valid types: text, integer, float, decimal, numeric, boolean, date, enum, json, json-plain, array",
          "",
          "## Rules",
          '- Entity names in PascalCase (e.g., "Project", "TaskComment")',
          '- Use "text" not "string". Use "date" not "timestamp".',
          "- Fields are required by default. Use `nullable: true` for optional fields.",
          "- Relationships go in the top-level `relationships` array, not inline on entities.",
          '- Relationship types: OneToMany, ManyToOne, ManyToMany, OneToOne.',
          '- Use `to_name` when an entity has multiple relationships to the same target.',
          "- Add composite indexes for common query patterns: `{ fields: [\"orgId\", \"status\"] }`.",
          "",
        ];

        if (guideContent) {
          instructions.push(
            "## Full Schema Reference",
            guideContent
          );
        }

        return {
          content: [
            {
              type: "text" as const,
              text: instructions.join("\n"),
            },
          ],
        };
      }
    );

    // ── validate_schema ────────────────────────────────────────────
    server.tool(
      "validate_schema",
      "Check a schema definition for errors. Validates field types, relationships, indexes, and constraints. Operates on the .apsorc file in the current project directory.",
      {
        schema_json: z
          .string()
          .optional()
          .describe(
            "Optional: JSON string of a schema to validate. If not provided, reads .apsorc from the current directory."
          ),
      },
      async ({ schema_json }) => {
        try {
          if (schema_json !== undefined) {
            // Validate the provided JSON
            let schema;
            try {
              schema = JSON.parse(schema_json);
            } catch {
              throw new Error("Cannot parse schema JSON.");
            }
            const errors = validateSchemaObject(schema);
            let lintReport = "";
            if (errors.length === 0) {
              const lint = lintApsorcSchema(schema);
              if (lint.issues.length > 0) lintReport = `${formatLintReport(lint)}\n\n`;
              if (lint.errorCount > 0) errors.push(`${lint.errorCount} lint error(s), listed above.`);
            }
            if (errors.length > 0) {
              return {
                content: [
                  {
                    type: "text" as const,
                    text: `${lintReport}Validation failed with ${errors.length} error(s):\n${errors.map((e) => `  - ${e}`).join("\n")}`,
                  },
                ],
                isError: true,
              };
            }
            const entityCount = schema.entities?.length || 0;
            const fieldCount = (schema.entities || []).reduce(
              (sum: number, e: { fields?: unknown[] }) => sum + (e.fields?.length || 0),
              0
            );
            const relCount = schema.relationships?.length || 0;
            return {
              content: [
                {
                  type: "text" as const,
                  text: `Validation passed. ${entityCount} entities, ${fieldCount} fields, ${relCount} relationships.`,
                },
              ],
            };
          }

          // Validate from .apsorc file
          const configPath = findConfigPath();
          if (!configPath) {
            return {
              content: [
                {
                  type: "text" as const,
                  text: "No .apsorc file found in the current directory or parent directories.",
                },
              ],
              isError: true,
            };
          }

          // The same checks as `apso schema validate --local`
          const check = await localSchemaCheck();
          const lines: string[] = [];
          if (check.lintReport) lines.push(check.lintReport, "");
          if (check.stats)
            lines.push(
              `Schema: ${check.stats.entities} entities, ${check.stats.fields} fields, ${check.stats.relationships} relationships`
            );
          for (const warning of check.warnings) lines.push(`Warning: ${warning}`);
          if (check.errors.length > 0) {
            lines.push(
              "",
              `Validation failed with ${check.errors.length} error(s):`,
              ...check.errors.map((e) => `  - ${e}`)
            );
            return { content: [{ type: "text" as const, text: lines.join("\n") }], isError: true };
          }
          lines.push("Validation passed.");
          return { content: [{ type: "text" as const, text: lines.join("\n") }] };
        } catch (error: unknown) {
          const msg = error instanceof Error ? error.message : String(error);
          return {
            content: [
              {
                type: "text" as const,
                text: `Validation error: ${msg}`,
              },
            ],
            isError: true,
          };
        }
      }
    );

    // ── scaffold_api ───────────────────────────────────────────────
    server.tool(
      "scaffold_api",
      "Generate a production-ready REST API from a schema. Creates endpoints, models, validation, DTOs, and OpenAPI docs. Requires an .apsorc file in the current directory.",
      {
        language: z
          .enum(["typescript", "python", "go"])
          .optional()
          .describe(
            "Target language for code generation (default: uses .apsorc config or typescript)"
          ),
        skip_format: z
          .boolean()
          .optional()
          .describe("Skip code formatting after generation (default: false)"),
      },
      async ({ language }) => {
        try {
          const configPath = findConfigPath();
          if (!configPath) {
            return {
              content: [
                {
                  type: "text" as const,
                  text: "No .apsorc file found. Create a schema first using design_schema, or run `apso init` to create a project.",
                },
              ],
              isError: true,
            };
          }

          const {
            rootFolder,
            entities,
            relationshipMap,
            apiType,
            auth,
            query,
            guards,
            http,
            storage,
            language: configLanguage,
          } = parseApsorc();

          // Resolve language
          let lang: TargetLanguage;
          if (language) {
            lang = language as TargetLanguage;
          } else if (configLanguage && isLanguageSupported(configLanguage)) {
            lang = configLanguage;
          } else {
            lang = "typescript";
          }

          const implementedLanguages = getImplementedLanguages();
          if (!implementedLanguages.includes(lang)) {
            return {
              content: [
                {
                  type: "text" as const,
                  text: `Language '${lang}' is not yet implemented. Available: ${implementedLanguages.join(", ")}`,
                },
              ],
              isError: true,
            };
          }

          const rootPath = path.join(process.cwd(), rootFolder);
          const autogenPath = path.join(rootPath, "autogen");
          const lowerCaseApiType = apiType.toLowerCase();
          const postgrestOnly = isPostgrestOnly(query);

          const generatorConfig: GeneratorConfig = {
            language: lang,
            rootFolder,
            apiType: lowerCaseApiType,
            entities,
            relationshipMap,
            auth,
            // The top-level "http" default, as apso generate reads it.
            http,
            storage,
          };

          const generator = createGenerator(generatorConfig);
          const validationResult = generator.validateConfig(generatorConfig);

          if (!validationResult.valid) {
            return {
              content: [
                {
                  type: "text" as const,
                  text: `Configuration validation failed:\n${validationResult.errors.join("\n")}`,
                },
              ],
              isError: true,
            };
          }

          const totalStart = performance.now();
          const filesGenerated: string[] = [];

          // Generate enums
          const enumFiles = await generator.generateEnums(
            entities,
            lowerCaseApiType
          );
          for (const file of enumFiles) {
            const fullPath = path.join(autogenPath, file.path);
            // eslint-disable-next-line no-await-in-loop
            await createFile(fullPath, file.content);
            filesGenerated.push(file.path);
          }

          // Generate per-entity files
          for (const entity of entities) {
            const entityRelationships = relationshipMap[entity.name] || [];
            // eslint-disable-next-line no-await-in-loop
            const allFiles = await Promise.all([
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
              generator.generateController({
                entity,
                relationships: entityRelationships,
                allEntities: entities,
                apiType: lowerCaseApiType,
                relationshipMap,
                auth,
                query,
              }),
              generator.generateModule({
                entity,
                relationships: entityRelationships,
                allEntities: entities,
                apiType: lowerCaseApiType,
              }),
            ]);
            for (const files of allFiles) {
              for (const file of files) {
                const fullPath = path.join(autogenPath, file.path);
                // eslint-disable-next-line no-await-in-loop
                await createFile(fullPath, file.content);
                filesGenerated.push(file.path);
              }
            }
          }

          // Generate guards
          const guardFiles = await generator.generateGuards(entities, auth, relationshipMap);
          for (const file of guardFiles) {
            const fullPath = path.join(autogenPath, file.path);
            // eslint-disable-next-line no-await-in-loop
            await createFile(fullPath, file.content);
            filesGenerated.push(file.path);
          }
          // The access marker, as apso generate writes it: the generated
          // code has the built-in access check.
          if (guardFiles.length > 0)
            writeAccessManifest(process.cwd(), this.config.version);

          // Generate index module
          const indexFiles = await generator.generateIndexModule(
            entities,
            lowerCaseApiType,
            { auth, guards }
          );
          for (const file of indexFiles) {
            const fullPath = path.join(autogenPath, file.path);
            // eslint-disable-next-line no-await-in-loop
            await createFile(fullPath, file.content);
            filesGenerated.push(file.path);
          }

          // The storage tools need the library and the endpoint, as apso generate adds them.
          if (lang === "typescript" && typescriptStorageBucket(auth, storage) !== undefined) {
            ensureMcpWiring(process.cwd(), rootFolder, { storage: true });
            addMissingDeps(process.cwd(), JOSE_DEP);
          }

          const elapsed = (performance.now() - totalStart).toFixed(0);

          let warnings = "";
          if (validationResult.warnings.length > 0) {
            warnings = `\n\nWarnings:\n${validationResult.warnings.join("\n")}`;
          }

          return {
            content: [
              {
                type: "text" as const,
                text: `Generated ${lang} REST API for ${entities.length} entities (${filesGenerated.length} files) in ${elapsed}ms.\n\nOutput: ${autogenPath}\n\nEntities: ${entities.map((e) => e.name).join(", ")}${warnings}\n\nNext steps:\n1. Run \`npm install\` to install dependencies\n2. Run \`apso dev\` to start the local development server\n3. Open http://localhost:3001/api/docs for OpenAPI documentation${
                  lang === "typescript"
                    ? "\n\nList routes take the PostgREST query syntax only: one filter per column as op.value, plus select, order, limit and offset. Example: GET /Projects?status=eq.open&select=id,title,organization(name)&order=id.desc&limit=20. A list is a JSON array; the Content-Range response header has the row range and, with the request header Prefer: count=exact, the total. The older nestjsx parameters (filter, join, sort, s, fields, page) get a 400."
                    : ""
                }`,
              },
            ],
          };
        } catch (error: unknown) {
          const msg = error instanceof Error ? error.message : String(error);
          return {
            content: [
              {
                type: "text" as const,
                text: `Code generation failed: ${msg}`,
              },
            ],
            isError: true,
          };
        }
      }
    );

    // ── setup_auth ─────────────────────────────────────────────────
    server.tool(
      "setup_auth",
      "Add authentication and multi-tenancy to an API. Returns the auth entity definitions and configuration to add to your .apsorc schema. After updating the schema, run scaffold_api to regenerate the code.",
      {
        provider: z
          .enum([
            "better-auth",
            "auth0",
            "clerk",
            "cognito",
            "jwt",
          ])
          .optional()
          .describe("Authentication provider (default: better-auth)"),
      },
      async ({ provider }) => {
        const authProvider = provider || "better-auth";

        const authConfigs: Record<string, object> = {
          "better-auth": {
            // The service verifies the JWTs Better Auth issues (JWT plugin); it does not look sessions up.
            auth: {
              provider: "better-auth",
              // Better Auth's base URL. Keys are read from <url>/jwks.
              url: "https://YOUR_APP/api/auth",
              // The names your definePayload puts in the token.
              claims: {
                workspaceId: "activeOrganizationId",
                roles: "roles",
              },
            },
            entities: [
              {
                name: "User",
                created_at: true,
                updated_at: true,
                fields: [
                  { name: "email", type: "text", length: 255, is_email: true },
                  { name: "name", type: "text", length: 100, nullable: true },
                  { name: "avatar_url", type: "text", nullable: true },
                  { name: "email_verified", type: "boolean", default: "false" },
                ],
              },
              {
                name: "account",
                created_at: true,
                updated_at: true,
                fields: [
                  { name: "providerId", type: "text", length: 50 },
                  { name: "accountId", type: "text", length: 255 },
                  { name: "password", type: "text", nullable: true },
                ],
              },
              {
                name: "session",
                created_at: true,
                updated_at: true,
                fields: [
                  { name: "token", type: "text", length: 255, unique: true },
                  { name: "expiresAt", type: "date" },
                  { name: "ipAddress", type: "text", length: 45, nullable: true },
                  { name: "userAgent", type: "text", nullable: true },
                ],
              },
              {
                name: "verification",
                created_at: true,
                updated_at: true,
                fields: [
                  { name: "identifier", type: "text", length: 255 },
                  { name: "value", type: "text", length: 255 },
                  { name: "expiresAt", type: "date" },
                ],
              },
            ],
            relationships: [
              { from: "User", to: "account", type: "OneToMany" },
              { from: "account", to: "User", type: "ManyToOne" },
              { from: "User", to: "session", type: "OneToMany" },
              { from: "session", to: "User", type: "ManyToOne" },
            ],
          },
          "auth0": {
            auth: {
              provider: "auth0",
              jwt: {
                issuer: "https://YOUR_TENANT.auth0.com/",
                audience: "https://api.yourapp.com",
              },
              // Auth0 custom claims must be namespaced URLs, added by a post-login Action.
              claims: {
                userId: "sub",
                email: "email",
                roles: "https://yourapp.com/roles",
                workspaceId: "https://yourapp.com/org_id",
              },
            },
            entities: [],
            relationships: [],
          },
          clerk: {
            auth: {
              provider: "clerk",
              // Clerk session tokens carry no aud; the active organization is o.id / o.rol.
              jwt: {
                issuer: "https://YOUR_CLERK_FRONTEND_API",
              },
              claims: {
                userId: "sub",
                workspaceId: "o.id",
                roles: "o.rol",
              },
            },
            entities: [],
            relationships: [],
          },
          cognito: {
            auth: {
              provider: "cognito",
              jwt: {
                issuer: "https://cognito-idp.REGION.amazonaws.com/POOL_ID",
                audience: "YOUR_CLIENT_ID",
              },
              claims: {
                userId: "sub",
                email: "email",
                roles: "cognito:groups",
                workspaceId: "custom:org_id",
              },
            },
            entities: [],
            relationships: [],
          },
          jwt: {
            // Any issuer that publishes a JWKS (Supabase Auth, Firebase, WorkOS, Okta, Better Auth's JWT plugin).
            auth: {
              provider: "jwt",
              jwt: {
                issuer: "https://YOUR_ISSUER",
                audience: "YOUR_AUDIENCE",
                jwksUri: "https://YOUR_ISSUER/.well-known/jwks.json",
              },
              claims: {
                userId: "sub",
                email: "email",
                workspaceId: "org_id",
                roles: "roles",
              },
            },
            entities: [],
            relationships: [],
          },
        };

        const config = authConfigs[authProvider] || authConfigs["better-auth"];

        return {
          content: [
            {
              type: "text" as const,
              text: `# Auth Setup: ${authProvider}\n\nMerge the following into your .apsorc file:\n\n\`\`\`json\n${JSON.stringify(config, null, 2)}\n\`\`\`\n\nAfter updating .apsorc:\n1. Run \`apso generate\` (or use the scaffold_api tool) to regenerate code\n2. Run \`npm install\` if new dependencies are needed\n3. Run \`apso dev\` to start the server and create auth tables\n\n${authProvider === "better-auth" ? "**How sign-in works:** the service verifies JWTs from Better Auth; a session cookie or session token gets 401. In your Better Auth config add the `jwt()` plugin, and add the tenant and roles to the token with its `definePayload` option, for example `{ email: user.email, activeOrganizationId: session.activeOrganizationId, roles: [memberRole] }`. The front end gets the token from `GET /api/auth/token` (`authClient.token()` with the `jwtClient` plugin) and sends it as `Authorization: Bearer <token>`. Set `url` to your Better Auth base URL.\n\n**The tables below are for the server only:** `@apso/better-auth-adapter` stores Better Auth's rows through this API with an API key (`x-api-key`). A signed-in user gets 403 on their routes. BetterAuth stores passwords in the `account` table (not User); the `providerId` field must be set to \"credential\" for email/password login to work." : "Replace the issuer, audience and claim names with your " + authProvider + " tenant's values. The service checks each token's signature against the issuer's JWKS. See https://docs.apso.ai/develop/auth/byoa."}`,
            },
          ],
        };
      }
    );

    // ── start_dev_server ───────────────────────────────────────────
    server.tool(
      "start_dev_server",
      "Start the local development environment. Launches PostgreSQL via Docker Compose and starts the API server with hot reload.",
      {
        detach: z
          .boolean()
          .optional()
          .describe("Run containers in the background (default: false)"),
        build: z
          .boolean()
          .optional()
          .describe("Rebuild images before starting (default: false)"),
      },
      async ({ detach, build }) => {
        if (!fs.existsSync(path.join(process.cwd(), "docker-compose.yml"))) {
          return {
            content: [
              {
                type: "text" as const,
                text: "No docker-compose.yml found in the current directory. Make sure you are in an Apso project root. Run `apso init` to create a project first.",
              },
            ],
            isError: true,
          };
        }

        const args = ["dev"];
        if (build) args.push("--build");
        if (detach) args.push("--detach");

        return {
          content: [
            {
              type: "text" as const,
              text: `To start the dev server, run:\n\n\`\`\`bash\napso ${args.join(" ")}\n\`\`\`\n\nThis will:\n1. Start PostgreSQL via Docker Compose\n2. Create database tables from your schema\n3. Start the NestJS server with hot reload\n\nThe API will be available at:\n- API: http://localhost:3001\n- OpenAPI docs: http://localhost:3001/api/docs\n- Health check: http://localhost:3001/health\n\nAlternatively, run these commands individually:\n\`\`\`bash\nnpm run compose      # Start PostgreSQL\nnpm run provision    # Create tables\nnpm run start:dev    # Start API server\n\`\`\``,
            },
          ],
        };
      }
    );

    // ── deploy_api ─────────────────────────────────────────────────
    server.tool(
      "deploy_api",
      "Deploy the API to Apso Cloud. Pushes your code to GitHub, runs database migrations, and deploys your service to Apso Cloud.",
      {
        skip_migrate: z
          .boolean()
          .optional()
          .describe("Skip migration check (default: false)"),
        yes: z
          .boolean()
          .optional()
          .describe("Skip confirmation prompt (default: false)"),
      },
      async ({ skip_migrate, yes }) => {
        const configPath = findConfigPath();
        if (!configPath) {
          return {
            content: [
              {
                type: "text" as const,
                text: "No .apsorc file found. Create and generate a project first.",
              },
            ],
            isError: true,
          };
        }

        const args = ["deploy"];
        if (skip_migrate) args.push("--skip-migrate");
        if (yes) args.push("--yes");

        return {
          content: [
            {
              type: "text" as const,
              text: `To deploy, run:\n\n\`\`\`bash\napso ${args.join(" ")}\n\`\`\`\n\nPrerequisites:\n1. Authenticate: \`apso login\`\n2. Select a workspace: \`apso use <workspace-slug>\` (run \`apso use --list\` to list workspaces and confirm with the user)\n3. Link project: \`apso link\`\n4. Test migrations locally: \`apso migrate\`\n\nThe deploy command will:\n1. Validate the schema\n2. Run migration sandbox\n3. Show SQL preview for pending migrations\n4. Push code to GitHub and deploy to Apso Cloud\n\nAfter deployment:\n- \`apso status\` — Check deployment status\n- \`apso logs\` — View build logs\n- \`apso open\` — Open service dashboard`,
            },
          ],
        };
      }
    );

    // ── diagnose ──────────────────────────────────────────────────
    server.tool(
      "diagnose",
      "Run diagnostic checks on the current project's generated code. Detects issues like missing PK generation strategies, unused imports, unrecognized field types, broken relationships, and migration failures.",
      {},
      async () => {
        try {
          const configPath = findConfigPath();
          if (!configPath) {
            return {
              content: [
                {
                  type: "text" as const,
                  text: "No .apsorc file found in the current directory or parent directories.",
                },
              ],
              isError: true,
            };
          }

          const parsed = parseApsorc();
          const projectRoot = path.dirname(configPath);
          const language: TargetLanguage = parsed.language || "typescript";

          const ctx: DiagnosticContext = {
            entities: parsed.entities,
            relationshipMap: parsed.relationshipMap,
            rootFolder: parsed.rootFolder || "src",
            language,
            projectRoot,
          };

          const findings = await runDiagnostics(ctx);

          if (findings.length === 0) {
            return {
              content: [
                {
                  type: "text" as const,
                  text: "All diagnostic checks passed. No issues found.",
                },
              ],
            };
          }

          const text = formatFindings(findings);
          const errors = findings.filter((f) => f.severity === "error").length;
          const warnings = findings.filter((f) => f.severity === "warning").length;

          return {
            content: [
              {
                type: "text" as const,
                text: `${text}\n${findings.length} finding(s): ${errors} error(s), ${warnings} warning(s)\n\nUse the report_issue tool to file a GitHub issue with these findings.`,
              },
            ],
            isError: errors > 0,
          };
        } catch (error: unknown) {
          const msg = error instanceof Error ? error.message : String(error);
          return {
            content: [
              {
                type: "text" as const,
                text: `Diagnostic error: ${msg}`,
              },
            ],
            isError: true,
          };
        }
      }
    );

    // ── report_issue ──────────────────────────────────────────────
    server.tool(
      "report_issue",
      "File a GitHub issue against apsoai/cli with diagnostic findings or a custom description. Deduplicates against open issues. Requires the gh CLI to be installed and authenticated.",
      {
        title: z.string().describe("Issue title"),
        body: z.string().describe("Issue body (markdown)"),
        confirm: z
          .boolean()
          .default(false)
          .describe(
            "Set to true to actually create the issue. When false, returns a preview and any duplicate issues found."
          ),
      },
      async ({ title, body, confirm }) => {
        try {
          if (!isGhAvailable()) {
            return {
              content: [
                {
                  type: "text" as const,
                  text: "GitHub CLI (gh) is not installed or not authenticated.\nInstall: https://cli.github.com\nAuthenticate: gh auth login",
                },
              ],
              isError: true,
            };
          }

          // Check for duplicates
          const existing = searchExistingIssues(title);
          const dupeInfo =
            existing.length > 0
              ? `\n\nPotentially related open issues:\n${existing.map((i) => `  #${i.number}: ${i.title} (${i.url})`).join("\n")}`
              : "";

          if (!confirm) {
            return {
              content: [
                {
                  type: "text" as const,
                  text: `Issue preview:\n\nTitle: ${title}\n\n${body}${dupeInfo}\n\nCall report_issue again with confirm: true to file this issue.`,
                },
              ],
            };
          }

          // File the issue. fileIssue passes the title as a discrete argv
          // element and the body via a temp file (execFile, shell: false), so
          // backticks / $() / quotes in user-supplied content are never
          // shell-evaluated (no command injection).
          const url = fileIssue(title, body);

          return {
            content: [
              {
                type: "text" as const,
                text: `Issue filed: ${url}${dupeInfo}`,
              },
            ],
          };
        } catch (error: unknown) {
          const msg = error instanceof Error ? error.message : String(error);
          return {
            content: [
              {
                type: "text" as const,
                text: `Failed to file issue: ${msg}`,
              },
            ],
            isError: true,
          };
        }
      }
    );
  }

  private registerResources(server: McpServer): void {
    // ── Schema guide resource ──────────────────────────────────────
    server.resource(
      "schema-reference",
      "apso://schema-guide",
      {
        description:
          "Complete reference for .apsorc schema format: field types, entity definitions, relationship patterns, auth configuration, and working examples.",
        mimeType: "text/markdown",
      },
      async () => {
        // Try to find the schema guide
        const locations = [
          path.join(__dirname, "../../references/apso-schema-guide.md"),
          path.join(
            process.cwd(),
            ".claude/skills/schema-architect/references/apso-schema-guide.md"
          ),
        ];

        for (const loc of locations) {
          if (fs.existsSync(loc)) {
            const content = fs.readFileSync(loc, "utf-8");
            return {
              contents: [
                {
                  uri: "apso://schema-guide",
                  mimeType: "text/markdown" as const,
                  text: content,
                },
              ],
            };
          }
        }

        // Inline minimal reference
        return {
          contents: [
            {
              uri: "apso://schema-guide",
              mimeType: "text/markdown" as const,
              text: INLINE_SCHEMA_REFERENCE,
            },
          ],
        };
      }
    );

    // ── Current schema resource ────────────────────────────────────
    server.resource(
      "current-schema",
      "apso://current-schema",
      {
        description:
          "The .apsorc schema file from the current project directory.",
        mimeType: "application/json",
      },
      async () => {
        const configPath = findConfigPath();
        if (!configPath) {
          return {
            contents: [
              {
                uri: "apso://current-schema",
                mimeType: "text/plain" as const,
                text: "No .apsorc file found in the current directory or parent directories.",
              },
            ],
          };
        }

        let content: string;
        try {
          // The file text can show a duplicate key or a comment that the validation does not see.
          content = JSON.stringify(readApsorcFile(configPath).apsorc, null, 2);
        } catch {
          throw new Error("Cannot read current schema.");
        }
        return {
          contents: [
            {
              uri: "apso://current-schema",
              mimeType: "application/json" as const,
              text: content,
            },
          ],
        };
      }
    );
  }
}

// ── Validation helper ──────────────────────────────────────────────
export function validateSchemaObject(schema: Record<string, unknown>): string[] {
  if (!schema || typeof schema !== "object" || Array.isArray(schema))
    return ["Schema must be an object."];
  try {
    parseStorage(schema.storage);
  } catch (error) {
    return [(error as Error).message];
  }
  const errors: string[] = [];

  if (!schema.version) {
    errors.push('Missing "version" field. Use version: 2.');
  } else if (schema.version !== 2) {
    errors.push(`Version ${schema.version} is not recommended. Use version: 2.`);
  }

  if (!schema.entities || !Array.isArray(schema.entities)) {
    errors.push('"entities" must be an array.');
    return errors;
  }

  const validFieldTypes = [
    "text", "string", "varchar", "integer", "float", "decimal", "numeric",
    "boolean", "date", "timestamptz", "timestamp", "datetime", "uuid", "enum",
    "json", "json-plain", "array",
  ];
  const validRelTypes = ["OneToMany", "ManyToOne", "ManyToMany", "OneToOne"];
  const entityNames = new Set<string>();

  for (const entity of schema.entities as Record<string, unknown>[]) {
    if (!entity.name || typeof entity.name !== "string") {
      errors.push("Entity found with missing or empty name.");
      continue;
    }
    if (entityNames.has(entity.name as string)) {
      errors.push(`Duplicate entity name: "${entity.name}".`);
    }
    entityNames.add(entity.name as string);

    if (entity.fields && Array.isArray(entity.fields)) {
      for (const field of entity.fields as Record<string, unknown>[]) {
        if (!field.name) {
          errors.push(`Entity "${entity.name}": field with missing name.`);
        }
        if (!field.type) {
          errors.push(`Entity "${entity.name}": field "${field.name}" has no type.`);
        } else if (!validFieldTypes.includes(field.type as string)) {
          errors.push(
            `Entity "${entity.name}": field "${field.name}" has invalid type "${field.type}". Valid: ${validFieldTypes.join(", ")}.`
          );
        }
        if (field.type === "enum" && (!field.values || !Array.isArray(field.values))) {
          errors.push(
            `Entity "${entity.name}": enum field "${field.name}" requires a "values" array.`
          );
        }
      }
    }
  }

  if (schema.relationships && Array.isArray(schema.relationships)) {
    for (const rel of schema.relationships as Record<string, unknown>[]) {
      if (!rel.from || !entityNames.has(rel.from as string)) {
        errors.push(
          `Relationship "from" entity "${rel.from}" does not exist.`
        );
      }
      if (!rel.to || !entityNames.has(rel.to as string)) {
        errors.push(
          `Relationship "to" entity "${rel.to}" does not exist.`
        );
      }
      if (!rel.type || !validRelTypes.includes(rel.type as string)) {
        errors.push(
          `Relationship ${rel.from} -> ${rel.to}: invalid type "${rel.type}". Valid: ${validRelTypes.join(", ")}.`
        );
      }
    }
    // The "cascadeInsert" checks apso generate runs.
    if (errors.length === 0) {
      try {
        const relationshipMap = parseRelationships(
          schema.relationships as ApsorcRelationship[]
        );
        const language = String(schema.language ?? "typescript");
        const entities = schema.entities as Entity[];
        const apiType = schema.apiType as string | undefined;
        const http = schema.http as boolean | undefined;
        const auth = schema.auth as AuthConfig | undefined;
        if (language === "go") errors.push(...goCascadeInsertErrors(entities, relationshipMap, apiType, http, auth));
        else if (language === "python") errors.push(...pythonCascadeInsertErrors(entities, relationshipMap, apiType, http, auth));
        else errors.push(...cascadeInsertErrors(entities, relationshipMap, apiType, http, authEntityNames(entities, auth)));
      } catch (error) {
        errors.push((error as Error).message);
      }
    }
  }

  return errors;
}

// ── Inline schema reference (fallback when guide file not found) ──
const INLINE_SCHEMA_REFERENCE = `# Schema Quick Reference

## Field Types
| Type | Description |
|------|-------------|
| text | String/varchar (use \`length\` for max) |
| integer | Integer number |
| float | Floating point |
| decimal | Fixed precision (\`precision\`, \`scale\`) |
| numeric | Alias for decimal |
| boolean | True/false |
| date | Date column |
| enum | Enumerated values (requires \`values\` array) |
| json | JSON (TypeORM simple-json) |
| json-plain | JSON (raw jsonb) |
| array | Array column |

## Entity Structure
\`\`\`json
{
  "name": "EntityName",
  "created_at": true,
  "updated_at": true,
  "primaryKeyType": "serial",
  "scopeBy": "organizationId",
  "emitEvents": true,
  "http": false,
  "fields": [
    { "name": "fieldName", "type": "text", "length": 100 }
  ],
  "indexes": [
    { "fields": ["field1", "field2"], "unique": false }
  ]
}
\`\`\`

## Domain Events (emitEvents)
Set \`emitEvents: true\` (per-entity or as a top-level default) to durably log
state changes. A top-level \`emitEvents: true\` enables it for every entity; an
individual entity can opt out with \`emitEvents: false\` (effective value is
\`entity.emitEvents ?? <top-level emitEvents> ?? false\`).

When at least one entity opts in, the generator emits a single schema-derived
manifest at \`autogen/events/event-emitting.entities.ts\` exporting
\`EVENT_EMITTING_ENTITIES\` (the opted-in entity classes) and
\`EVENT_EMITTING_ENTITY_NAMES\`. The domain-event engine itself ships in the
\`@apso/domain-events\` library and is wired by the \`domain-events\` skill; the
CLI no longer generates the engine code.

## HTTP controllers (http)
Controllers are generated by default. Set \`http: false\` on an entity (or a
top-level \`http: false\` default) to NOT generate/mount its HTTP controller while
still generating the entity, service, DTOs, and module (\`TypeOrmModule.forFeature\`
+ the service). Use this when a hand-written controller owns the route for that
entity (e.g. a custom/Stripe-shaped surface). Effective value is
\`entity.http ?? <top-level http> ?? true\`.

Per framework: NestJS and Gin (Go) actually suppress the controller — those
frameworks can't cleanly override a generated route. For FastAPI it's a no-op:
override by registering your router ahead of the generated \`autogen_router\`
(FastAPI matches in registration order). Currently implemented for NestJS; Go
is tracked separately.

## Append-only entities (appendOnly)
Set \`appendOnly: true\` on an entity whose rows are added and read, never changed
or removed, such as an audit log. TypeScript, Python and Go APIs serve list, get
and create only. There is no update DTO. \`mcp: true\` exposes read and create.
A duplicate key on insert returns 409. \`apso generate\` refuses update or delete
permissions and MCP tools for this entity. It also refuses CASCADE, SET NULL or
SET DEFAULT for foreign key ON DELETE or ON UPDATE actions. Leave \`updated_at\` off.

## Relationship Types
- OneToMany: parent has many children
- ManyToOne: child belongs to parent
- ManyToMany: join table between entities
- OneToOne: one-to-one link

## Relationship Structure
\`\`\`json
{
  "from": "EntityA",
  "to": "EntityB",
  "type": "ManyToOne",
  "to_name": "customName",
  "nullable": false,
  "index": true
}
\`\`\`

## Relationship keys
| Key | Meaning |
|-----|---------|
| cascadeInsert | Opt-in, default false. A create of the ManyToOne entity may send a new parent as a nested object in place of its foreign key; both rows are inserted in one transaction. It never updates a stored parent. The parent route's guards do not run for the nested parent, so generation refuses a parent with \`scopeBy\`, \`permissions\` or \`http: false\`, a Better Auth entity, and a parent with a foreign key to a \`scopeBy\` entity. TypeScript, Python and Go REST |

## Mirroring an existing database
\`apso import\` writes these so the generated service builds the database it was imported from. A new schema rarely needs them.

| Setting | On | Meaning |
|---------|----|---------|
| joinColumnName | relationship | The foreign key column's own name, e.g. \`patient_id\`. The property stays \`patientId\`. TypeScript only |
| foreignKeyName | relationship | The foreign key constraint's name. TypeScript only |
| onDelete | relationship | CASCADE, SET NULL, SET DEFAULT, RESTRICT or NO ACTION. \`cascadeDelete: true\` is CASCADE. SET DEFAULT is TypeScript only |
| onUpdate | relationship | The same rules for a change to the referenced key. Defaults to NO ACTION. TypeScript only |
| joinColumnDefault | relationship | The foreign key column's DEFAULT, as a SQL expression. TypeScript only |
| deferrable | relationship | \`INITIALLY DEFERRED\` or \`INITIALLY IMMEDIATE\`: the key is DEFERRABLE and checked at commit or per statement. TypeScript only |
| primary | relationship | The foreign key column is the entity's primary key, or part of it. No \`id\` is generated |
| primaryKeyName | entity | The primary key constraint's name. TypeScript only |
| primaryKeyType | entity | \`bigserial\` keeps a bigint id 64 bits wide (read and written as a string) |
| primaryKeyDefault | entity | The SQL expression that fills a uuid id, or \`null\` when the column has no default and every create sends the id |
| enumName | field | The Postgres enum type's own name instead of \`<table>_<column>_enum\`. Fields may share one |
| values | field | On a text, varchar or string field: the allowed strings. One CHECK constraint, and \`@IsIn\` on TypeScript requests |
| min | field | The lowest value of an integer, float, decimal or numeric field. CHECK constraint, and \`@Min\` on TypeScript requests |
| max | field | The highest value of an integer, float, decimal or numeric field. CHECK constraint, and \`@Max\` on TypeScript requests |
| minLength | field | The fewest characters of a text, varchar or string field. CHECK constraint, and \`@MinLength\` or \`@Length\` on TypeScript requests |
| maxLength | field | The most characters of a text, varchar or string field. CHECK constraint, and \`@MaxLength\` or \`@Length\` on TypeScript requests |
| checkName | field | The name of the CHECK constraint the shorthands above make, up to 63 bytes. Defaults to TypeORM's \`CHK_\` name |
| timestampType | entity | \`timestamp\` (default) or \`timestamptz\` for created_at and updated_at: one value, or \`{ "created_at": ..., "updated_at": ... }\` |
| timestampNullable | entity | Whether created_at and updated_at accept NULL: one boolean, or one per column |
| timestampDefault | entity | \`false\` when created_at or updated_at has no \`DEFAULT now()\`: one boolean, or one per column. Migrations honor it |
| validate | check | \`false\` keeps a check constraint NOT VALID in migrations |
| primary | field | The field is the primary key, or part of it |
| elementType | field | Element type of an \`array\` field, e.g. \`uuid\` |
| generated | field | The SQL expression of a stored generated column, e.g. \`(quantity * price)\`. Postgres computes it; create and update requests do not accept the field. TypeScript only |
| foreignKeys | entity | A second foreign key on a column, as \`{ name, column, to, onDelete?, onUpdate?, deferrable?, validate? }\`. A database constraint only; \`apso import\` writes it when a column has two keys. TypeScript only |

In \`indexes\` and \`uniques\`, a foreign key may be named by its relationship (\`patient\`), its id property (\`patientId\`) or its column (\`patient_id\`).
`;
