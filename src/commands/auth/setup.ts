import inquirer from "inquirer";
import BaseCommand from "../../lib/base-command";
import { envApi, schemaApi, servicesApi, SERVICE_ENVS, type ServiceEnv } from "../../lib/api/services";
import type { Service } from "../../lib/api/types";
import { credentials } from "../../lib/config";
import { authProviders, type JwtAuthConfig } from "../../lib/types/auth";
import { isInteractive } from "../../lib/utils/interactive";
import { computeSchemaHash } from "../../lib/utils/schema-convert";

export default class AuthSetup extends BaseCommand {
  static description = "Configure Clerk for a service and save its environment secret";
  protected reportErrorText = false;

  async run(): Promise<void> {
    await this.parse(AuthSetup);
    if (!isInteractive()) this.error("Run 'apso auth setup' in an interactive terminal.");
    if (!credentials.isValid()) this.error("Not logged in. Run 'apso login' first.");

    const { data } = await servicesApi.list().catch(() =>
      this.error("Could not load services for the active workspace.")
    );
    if (data.length === 0) this.error("No services found in the active workspace.");
    const { service } = await inquirer.prompt<{ service: Service }>([{
      type: "list",
      name: "service",
      message: "Select a service",
      choices: data.map((s) => ({ name: `${s.name} (${s.slug})`, value: s })),
    }]);
    const rows = await envApi.list(service.id).catch(() =>
      this.error("Could not load service environments.")
    );
    const { environment } = await inquirer.prompt<{ environment: ServiceEnv }>([
      {
        type: "list",
        name: "environment",
        message: "Select an environment",
        choices: SERVICE_ENVS.filter((env) => env === "production" || rows.some((row) => row.environment === env)),
      },
      { type: "list", name: "provider", message: "Select a provider", choices: [{ name: "Clerk", value: "clerk" }] },
    ]);

    const schema = await schemaApi.get("", service.id).catch(() =>
      this.error("Could not load the service schema.")
    );
    if (!schema) this.error("Save a service schema before you configure Clerk.");
    let configured;
    try {
      [configured] = authProviders(schema.auth);
    } catch {
      this.error("Correct the sign-in configuration in the service schema.");
    }

    let auth = configured?.provider === "clerk" ? configured : undefined;
    const configure = !auth;
    if (!auth) {
      const { issuer } = await inquirer.prompt<{ issuer: string }>([{
        type: "input",
        name: "issuer",
        message: "Clerk Frontend API URL",
        validate: (value: string) => {
          try {
            const url = new URL(value.trim());
            if (url.protocol === "https:" && !url.username && !url.password &&
                url.pathname === "/" && !url.search && !url.hash) return true;
          } catch {
            // The prompt displays the same error for an invalid URL.
          }
          return "Enter the HTTPS Frontend API URL from your Clerk dashboard.";
        },
      }]);
      auth = { provider: "clerk", jwt: { issuer: issuer.trim() } } satisfies JwtAuthConfig;
    }

    const action = configured && configure ? `Replace ${configured.provider} with Clerk for ${service.slug}`
      : `Configure Clerk for ${service.slug}`;
    const message = configure ? `${action} and store CLERK_SECRET_KEY in ${environment}?`
      : `Set CLERK_SECRET_KEY for ${service.slug} (${environment})?`;
    try {
      const { confirmed } = await inquirer.prompt<{ confirmed: boolean }>([{
        type: "confirm",
        name: "confirmed",
        message,
        default: false,
      }]);
      if (!confirmed) return;
      const { key } = await inquirer.prompt<{ key: string }>([{
        type: "password",
        name: "key",
        mask: "*",
        message: `CLERK_SECRET_KEY for ${service.slug} (${environment})`,
        validate: (value: string) => Boolean(value.trim()) || "Enter a non-empty secret.",
      }]);
      await envApi.setProtectedSecret(service.id, environment, "CLERK_SECRET_KEY", key.trim());
    } catch {
      // Prompt and API exceptions can include input. Keep them out of telemetry too.
      this.error("Could not confirm registration of CLERK_SECRET_KEY.");
    }
    this.log(`Registered CLERK_SECRET_KEY for ${service.slug} (${environment}).`);
    if (!configure) return;

    const current = await schemaApi.get("", service.id).catch(() =>
      this.error("Could not reload the service schema. Run this command again to configure Clerk.")
    );
    if (!current || computeSchemaHash(current) !== computeSchemaHash(schema)) {
      this.error("The service schema changed. Run this command again to configure Clerk.");
    }
    const updated = await schemaApi.update("", service.id, { ...current, auth }).catch(() =>
      this.error("Could not confirm the Clerk configuration. Check the service schema before you retry.")
    );
    if (computeSchemaHash(updated?.auth ?? null) !== computeSchemaHash(auth)) {
      this.error("Could not confirm the Clerk configuration. Check the service schema before you retry.");
    }
    this.log(`Configured Clerk for ${service.slug}. Sync the schema before you generate the service again.`);
  }
}
