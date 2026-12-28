import { Flags } from "@oclif/core";
import inquirer from "inquirer";
import BaseCommand from "../../lib/base-command";
import { credentials, projectLink } from "../../lib/config";
import { githubApi } from "../../lib/api/services";
import {
  ensureGithubConnection,
  openBrowserUrl,
  defaultSleep,
} from "../../lib/github/auth-flow";
import { isInteractive } from "../../lib/utils/interactive";

/**
 * Connect or re-authorize a GitHub account through Apso.
 */
export default class GithubConnect extends BaseCommand {
  static description =
    "Connect a GitHub account to push generated code to a repo";

  static examples = [
    "$ apso github connect",
    "$ apso github connect --force",
    "$ apso github connect --force --repo my-org/my-api",
  ];

  static flags = {
    help: Flags.help({ char: "h" }),
    "workspace-id": Flags.string({
      description: "Workspace id to connect (defaults to the linked project)",
    }),
    force: Flags.boolean({
      char: "f",
      aliases: ["reauth"],
      description: "Re-authorize GitHub through Apso even if already connected",
      default: false,
    }),
    repo: Flags.string({
      char: "r",
      description:
        "Verify access to a specific repository (owner/name) after authorization",
    }),
    timeout: Flags.integer({
      description: "Seconds to wait for the connection",
      default: 300,
    }),
  };

  async run(): Promise<void> {
    const { flags } = await this.parse(GithubConnect);

    if (!credentials.isValid()) {
      this.error("Not authenticated. Run 'apso login' first.");
    }

    const link = projectLink.read();
    const workspaceId =
      flags["workspace-id"] ||
      process.env.APSO_WORKSPACE_ID ||
      link?.workspaceId;

    if (!workspaceId) {
      this.error(
        "No workspace. Run 'apso link' first, or pass --workspace-id."
      );
    }

    const existing = await githubApi.getConnection();
    if (existing.connected && !flags.force && !flags.repo) {
      this.log(
        `GitHub is already connected${
          existing.login ? ` as ${existing.login}` : ""
        }.`
      );
      this.log(
        "Run 'apso github connect --force' to re-authorize organization access through Apso."
      );
      return;
    }

    const confirmAfterAuth = async (): Promise<boolean> => {
      if (!isInteractive()) {
        return true;
      }
      const { done } = await inquirer.prompt<{ done: boolean }>([
        {
          type: "confirm",
          name: "done",
          message: "Did you complete GitHub authorization in your browser?",
          default: true,
        },
      ]);
      return done;
    };

    try {
      const conn = await ensureGithubConnection({
        workspaceId,
        workspaceSlug: link?.workspaceSlug,
        serviceId: link?.serviceId,
        force: flags.force || Boolean(flags.repo),
        repoFullName: flags.repo,
        timeoutSeconds: flags.timeout,
        log: (msg = "") => this.log(msg),
        openUrl: openBrowserUrl,
        sleep: defaultSleep,
        confirmAfterAuth,
      });

      this.log("");
      this.log(`Connected to GitHub${conn.login ? ` as ${conn.login}` : ""}.`);
      if (flags.repo) {
        this.log(`Verified access to ${flags.repo}.`);
      }
      this.log(
        "Next: run 'apso sync' to sync schema and code, or 'apso deploy' to deploy."
      );
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : String(error);
      this.error(msg);
    }
  }
}
