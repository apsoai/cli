import inquirer from "inquirer";
import BaseCommand from "../../lib/base-command";
import { ApiClientError } from "../../lib/api/client";
import { envApi, schemaApi, servicesApi, SERVICE_ENVS, type ServiceEnv } from "../../lib/api/services";
import type { Service } from "../../lib/api/types";
import { credentials } from "../../lib/config";
import { authProviders } from "../../lib/types/auth";
import { isInteractive } from "../../lib/utils/interactive";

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

    let issuer = configured?.provider === "clerk" ? configured.jwt.issuer.trim() : undefined;
    const configure = issuer === undefined;
    if (issuer === undefined) {
      const selected = await inquirer.prompt<{ issuer: string }>([{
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
      issuer = selected.issuer.trim();
    }

    const action = configured && configure ? `Replace ${configured.provider} with Clerk for ${service.slug}`
      : `Configure Clerk for ${service.slug}`;
    const message = configure ? `${action} in all environments and store CLERK_SECRET_KEY in ${environment}?`
      : `Set CLERK_SECRET_KEY for ${service.slug} (${environment})?`;
    let providerChanged: boolean;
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
      providerChanged = await envApi.configureClerk(service.id, environment, {
        issuer, expectedAuth: schema.auth ?? null, secret: key.trim(),
      });
    } catch (error) {
      // Prompt and API exceptions can include input. Keep them out of telemetry too.
      if (error instanceof ApiClientError && error.statusCode === 409) {
        this.error("The service sign-in settings changed. Reload the current settings and retry.");
      }
      this.error("Could not confirm the Clerk save. Reload the current settings before you retry.");
    }
    const saved = `Saved CLERK_SECRET_KEY for ${service.slug} (${environment}).`;
    if (!providerChanged) {
      this.log(`${saved} Select Apply Changes for ${environment} in the service dashboard.`);
      return;
    }

    this.log(
      `${saved} Configured Clerk for ${service.slug}. ` +
      "Run 'apso schema pull' in the linked project. Regenerate the service. Deploy the regenerated code."
    );
  }
}
