import { Flags } from "@oclif/core";
import * as fs from "fs";
import * as path from "path";
import inquirer from "inquirer";
import BaseCommand from "../lib/base-command";
import { credentials, projectLink, globalConfig } from "../lib/config";
import { ProjectLinkFile } from "../lib/config/types";
import { workspacesApi, servicesApi } from "../lib/api/services";
import { withUpgradeRetry } from "../lib/upgrade";
import { Workspace, Service } from "../lib/api/types";
import { isInteractive, missingFlag } from "../lib/utils/interactive";
import {
  apsorcIdentityWarning,
  writeApsorcIdentity,
} from "../lib/utils/apsorc-identity";

export default class Link extends BaseCommand {
  static description = "Link this project to a platform service";

  static examples = [
    `$ apso link`,
    `$ apso link --workspace my-team --service my-api`,
    `$ apso link --workspace my-team --create my-new-api`,
    `$ apso link --force`,
  ];

  static flags = {
    workspace: Flags.string({
      char: "w",
      description: "Workspace slug (defaults to the active workspace)",
    }),
    service: Flags.string({
      char: "s",
      description: "Existing service slug to link",
    }),
    create: Flags.string({
      char: "c",
      description: "Create a new service with this name and link it",
    }),
    force: Flags.boolean({
      char: "f",
      description: "Overwrite existing link without confirmation",
      default: false,
    }),
  };

  async run(): Promise<void> {
    const { flags } = await this.parse(Link);

    // Auth guard
    if (!credentials.isValid()) {
      this.error("Not logged in. Run 'apso login' first.");
    }

    // Check .apsorc exists
    const apsorcPath = path.join(process.cwd(), ".apsorc");
    if (!fs.existsSync(apsorcPath)) {
      this.error(
        "No .apsorc found in current directory. Run 'apso init' first or navigate to an Apso project."
      );
    }

    // Check if already linked
    if (projectLink.exists() && !flags.force) {
      const existing = projectLink.read();
      if (!isInteractive()) {
        this.error(
          missingFlag(
            `Already linked to ${existing?.workspaceSlug}/${existing?.serviceSlug}. Pass --force to overwrite.`
          )
        );
      }
      const { confirm } = await inquirer.prompt<{ confirm: boolean }>([
        {
          type: "confirm",
          name: "confirm",
          message: `Already linked to ${existing?.workspaceSlug}/${existing?.serviceSlug}. Overwrite?`,
          default: false,
        },
      ]);
      if (!confirm) {
        this.log("Link unchanged.");
        return;
      }
    }

    // Determine workspace: --workspace flag, then the active workspace, then a
    // prompt (interactive only).
    let workspace: Workspace;
    const active = globalConfig.read();
    if (flags.workspace) {
      workspace = await workspacesApi.get(flags.workspace);
    } else if (active.activeWorkspaceSlug) {
      workspace = await workspacesApi.get(active.activeWorkspaceSlug);
    } else {
      const workspaces = await workspacesApi.list();
      if (workspaces.length === 0) {
        this.error(
          "No workspaces found. Create a workspace at https://app.apso.cloud first."
        );
      }
      if (!isInteractive()) {
        this.error(
          missingFlag("Pass --workspace <slug> or set one with 'apso use'.")
        );
      }
      const response = await inquirer.prompt<{ workspace: Workspace }>([
        {
          type: "list",
          name: "workspace",
          message: "Select a workspace:",
          choices: workspaces.map((ws) => ({
            name: `${ws.name} (${ws.slug})`,
            value: ws,
          })),
        },
      ]);
      workspace = response.workspace;
    }

    // Determine service: --service links an existing one, --create makes a new
    // one, otherwise prompt (interactive only).
    let service: Service;
    if (flags.service) {
      service = await servicesApi.get(workspace.id, flags.service);
    } else if (flags.create) {
      this.log(`Creating service "${flags.create}"...`);
      service = await withUpgradeRetry(() =>
        servicesApi.create(workspace.id, { name: flags.create as string })
      );
      // eslint-disable-next-line no-negated-condition -- clearer as a non-interactive guard in this else-if chain
    } else if (!isInteractive()) {
      this.error(
        missingFlag(
          "Pass --service <slug> to link an existing service, or --create <name> to make a new one."
        )
      );
    } else {
      const servicesResponse = await servicesApi.list(workspace.id);
      const services = servicesResponse.data;

      // "+ Create new service" first so it's always visible, not buried under a
      // long list of existing services.
      const serviceChoices = services.map((svc) => ({
        name: `${svc.name} (${svc.slug})`,
        value: svc,
      }));
      const choices = [
        { name: "+ Create new service", value: null },
        ...(serviceChoices.length > 0
          ? [new inquirer.Separator(), ...serviceChoices]
          : []),
      ];

      const { selectedService } = await inquirer.prompt<{
        selectedService: Service | null;
      }>([
        {
          type: "list",
          name: "selectedService",
          message: "Select a service:",
          choices,
        },
      ]);

      if (selectedService) {
        service = selectedService;
      } else {
        const { serviceName } = await inquirer.prompt<{ serviceName: string }>([
          {
            type: "input",
            name: "serviceName",
            message: "Enter a name for the new service:",
            validate: (input: string) =>
              input.trim() ? true : "Service name is required",
          },
        ]);
        this.log(`Creating service "${serviceName}"...`);
        service = await withUpgradeRetry(() =>
          servicesApi.create(workspace.id, {
            name: serviceName,
          })
        );
      }
    }

    // Write link
    const link: ProjectLinkFile = {
      workspaceId: workspace.id,
      workspaceSlug: workspace.slug,
      serviceId: service.id,
      serviceSlug: service.slug,
      githubRepo: service.githubRepo,
      githubBranch: service.githubBranch,
      linkedAt: new Date().toISOString(),
    };
    projectLink.write(link);
    const identity = {
      serviceName: service.slug,
      serviceId: service.id,
      workspaceId: workspace.id,
    };
    if (!writeApsorcIdentity(process.cwd(), identity)) {
      this.warn(apsorcIdentityWarning(identity));
    }

    this.log(
      `Linked to workspace "${workspace.name}" / service "${service.name}"`
    );
  }
}
