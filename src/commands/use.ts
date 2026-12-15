import { Args, Flags } from "@oclif/core";
import inquirer from "inquirer";
import BaseCommand from "../lib/base-command";
import { credentials, globalConfig } from "../lib/config";
import { workspacesApi, servicesApi } from "../lib/api/services";
import { Workspace } from "../lib/api/types";
import { isInteractive, missingFlag } from "../lib/utils/interactive";

/**
 * Select the active workspace for subsequent CLI commands. With no argument it
 * shows an interactive picker; pass a slug/name to set it directly. The choice
 * persists to ~/.apso/config.json and scopes every workspace-aware command.
 */
export default class Use extends BaseCommand {
  static description = "Select the active workspace for CLI commands";

  static examples = [
    "$ apso use",
    "$ apso use my-workspace",
    "$ apso use --list",
    "$ apso use --list --json",
  ];

  static args = {
    workspace: Args.string({
      description: "Workspace slug or name (skips the picker)",
      required: false,
    }),
  };

  static flags = {
    list: Flags.boolean({
      char: "l",
      description: "List available workspaces without changing the active workspace",
      default: false,
    }),
    json: Flags.boolean({
      description: "Output as JSON",
      default: false,
    }),
  };

  async run(): Promise<void> {
    const { args, flags } = await this.parse(Use);

    if (!credentials.isValid()) {
      this.error("Not logged in. Run 'apso login' first.");
    }

    const workspaces = await workspacesApi.list();
    if (workspaces.length === 0) {
      const onboardingUrl = `${globalConfig.read().webUrl}/onboarding/workspace`;
      this.error(
        `You don't have a workspace yet. Workspaces are created in the Apso web app:\n  ${onboardingUrl}\nThen run 'apso use' again to select it.`
      );
    }

    if (flags.list) {
      const activeSlug = globalConfig.read().activeWorkspaceSlug;
      if (flags.json) {
        this.log(
          JSON.stringify(
            {
              activeWorkspaceSlug: activeSlug || null,
              workspaces: workspaces.map((w) => ({
                id: w.id,
                slug: w.slug,
                name: w.name,
              })),
            },
            null,
            2
          )
        );
        return;
      }
      this.log("");
      this.log("Available workspaces:");
      for (const w of workspaces) {
        const marker = w.slug === activeSlug ? " [active]" : "";
        this.log(`  - ${w.name} (${w.slug})${marker}`);
      }
      this.log("");
      return;
    }

    let ws: Workspace | undefined;
    if (args.workspace) {
      ws = workspaces.find(
        (w) =>
          w.slug === args.workspace ||
          w.name === args.workspace ||
          w.id === args.workspace
      );
      if (!ws) {
        const list = workspaces
          .map((w) => `  - ${w.name} (${w.slug})`)
          .join("\n");
        this.error(
          `Workspace not found: ${args.workspace}\nAvailable workspaces:\n${list}\nRun 'apso use <slug>' to select one.`
        );
      }
    } else if (workspaces.length === 1) {
      ws = workspaces[0];
    } else if (isInteractive()) {
      const answer = await inquirer.prompt<{ workspace: Workspace }>([
        {
          type: "list",
          name: "workspace",
          message: "Select your workspace:",
          choices: workspaces.map((w) => ({
            name: `${w.name} (${w.slug})`,
            value: w,
          })),
        },
      ]);
      ws = answer.workspace;
    } else {
      const list = workspaces
        .map((w) => `  - ${w.name} (${w.slug})`)
        .join("\n");
      this.error(
        missingFlag(
          `Multiple workspaces available:\n${list}\nAsk the user which workspace to use, then run 'apso use <slug>'.`
        )
      );
    }

    globalConfig.write({
      activeWorkspaceId: String(ws.id),
      activeWorkspaceSlug: ws.slug,
      activeWorkspaceName: ws.name,
    });

    if (flags.json) {
      this.log(
        JSON.stringify(
          {
            activeWorkspace: {
              id: ws.id,
              slug: ws.slug,
              name: ws.name,
            },
          },
          null,
          2
        )
      );
      return;
    }

    this.log("");
    this.log(`  Now using workspace: ${ws.name} (${ws.slug})`);

    // Show what's in the workspace so the next step is obvious.
    try {
      const listed = await servicesApi.list(ws.id);
      const services = listed.data;
      this.log("");
      if (services.length > 0) {
        this.log("  Services:");
        for (const s of services) {
          this.log(`    - ${s.name} (${s.slug})`);
        }
        this.log("");
        this.log("  Run 'apso link' inside a project to work with one.");
      } else {
        this.log("  No services yet.");
        this.log(
          "  Run 'apso init' to scaffold one, then 'apso deploy' to ship it."
        );
      }
    } catch {
      // listing is a convenience; never fail `use` over it
    }
    this.log("");
  }
}
