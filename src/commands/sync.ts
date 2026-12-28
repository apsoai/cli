import { Flags } from "@oclif/core";
import inquirer from "inquirer";
import BaseCommand from "../lib/base-command";
import { projectLink } from "../lib/config";
import { githubApi, schemaApi, servicesApi } from "../lib/api/services";
import type { Service } from "../lib/api/types";
import { parseApsorc, readApsorcFile } from "../lib/apsorc-parser";
import { serverSidePush } from "../lib/deploy/server-push";
import * as git from "../lib/git";
import {
  connectRepoWithAuthRecovery,
  ensureGithubConnection,
  isGithubAccessError,
} from "../lib/github/auth-flow";
import { isInteractive, missingFlag } from "../lib/utils/interactive";
import { computeSchemaHash } from "../lib/utils/schema-convert";
import { signInIfNeeded } from "./deploy";

/**
 * Push local `.apsorc` schema to the linked Apso service and sync code with GitHub.
 * Deployment remains separate under `apso deploy`.
 */
export default class Sync extends BaseCommand {
  static description =
    "Push .apsorc schema to Apso and sync code with GitHub (does not deploy)";

  static examples = [
    "$ apso sync",
    "$ apso sync --yes",
    "$ apso sync --yes --repo my-org/my-api",
    "$ apso sync --yes --local-git",
    "$ apso sync --skip-code",
    "$ apso sync --skip-schema",
  ];

  static flags = {
    help: Flags.help({ char: "h" }),
    yes: Flags.boolean({
      char: "y",
      description: "Skip confirmation prompts",
      default: false,
    }),
    repo: Flags.string({
      char: "r",
      description: "GitHub repository to connect and sync (owner/name)",
    }),
    branch: Flags.string({
      char: "b",
      description: "GitHub branch to push code to",
      default: "main",
    }),
    "local-git": Flags.boolean({
      description: "Push with local git instead of Apso server-side upload",
      default: false,
    }),
    "skip-schema": Flags.boolean({
      description: "Skip pushing .apsorc schema changes",
      default: false,
    }),
    "skip-code": Flags.boolean({
      description: "Skip GitHub connection and code push",
      default: false,
    }),
    reauth: Flags.boolean({
      description:
        "Open Apso GitHub authorization before repository connection",
      default: false,
    }),
    timeout: Flags.integer({
      description: "Seconds to wait for GitHub authorization",
      default: 300,
    }),
  };

  async run(): Promise<void> {
    const { flags } = await this.parse(Sync);

    if (flags["skip-schema"] && flags["skip-code"]) {
      this.error(
        "Nothing to sync: both --skip-schema and --skip-code are set."
      );
    }

    await signInIfNeeded(this);

    const link = projectLink.read();
    if (!link) {
      this.error("Project not linked. Run 'apso link' first.");
    }

    if (!flags["skip-schema"]) {
      const schemaDone = await this.syncSchema(link, flags.yes);
      if (!schemaDone) {
        return;
      }
    }

    if (!flags["skip-code"]) {
      await this.syncCode(link, {
        repoFlag: flags.repo,
        branch: flags.branch,
        useLocalGit: flags["local-git"],
        reauth: flags.reauth,
        timeoutSeconds: flags.timeout,
      });
    }

    this.log("");
    this.log("Sync complete.");
    this.log("Next: run 'apso deploy' to deploy this service to Apso Cloud.");
  }

  /**
   * Validate and push local `.apsorc` schema changes to the linked service.
   *
   * @param {object} link - Linked workspace and service metadata.
   * @param {boolean} skipConfirm - True when --yes skips confirmation.
   * @returns {Promise<boolean>} True to continue sync, false if user cancelled.
   */
  private async syncSchema(
    link: { workspaceSlug: string; serviceSlug: string },
    skipConfirm: boolean
  ): Promise<boolean> {
    let localSchema;
    try {
      parseApsorc();
      localSchema = readApsorcFile().apsorc;
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : String(error);
      this.error(`Failed to parse .apsorc: ${msg}`);
    }

    const diff = await schemaApi.diff(
      link.workspaceSlug,
      link.serviceSlug,
      localSchema
    );

    if (!diff.hasChanges) {
      this.log("Schema is already in sync.");
      return true;
    }

    this.log("Schema changes to push:\n");
    for (const item of diff.added) {
      this.log(`  + ${item}`);
    }
    for (const item of diff.removed) {
      this.log(`  - ${item}`);
    }
    for (const item of diff.modified) {
      this.log(`  ~ ${item}`);
    }
    this.log(
      `\n${diff.added.length} added, ${diff.removed.length} removed, ${diff.modified.length} modified`
    );

    if (!skipConfirm) {
      if (!isInteractive()) {
        this.error(
          missingFlag(
            "Push these schema changes to the platform? Pass --yes to proceed."
          )
        );
      }
      const { confirm } = await inquirer.prompt<{ confirm: boolean }>([
        {
          type: "confirm",
          name: "confirm",
          message: "Push these schema changes to the platform?",
          default: true,
        },
      ]);
      if (!confirm) {
        this.log("Sync cancelled.");
        return false;
      }
    }

    const updatedSchema = await schemaApi.update(
      link.workspaceSlug,
      link.serviceSlug,
      localSchema
    );

    const localHash = computeSchemaHash(localSchema);
    const remoteHash = computeSchemaHash(updatedSchema ?? localSchema);
    projectLink.updateSyncMetadata({
      lastSyncedAt: new Date().toISOString(),
      localSchemaHash: localHash,
      remoteSchemaHash: remoteHash,
    });

    this.log("Schema pushed to service database.");
    return true;
  }

  /**
   * Ensure GitHub authorization through Apso, connect repository, and push code.
   *
   * @param {object} link - Linked workspace and service metadata.
   * @param {object} opts - Repository, branch, push mode, and timeout options.
   * @returns {Promise<void>} Resolves once code sync completes.
   */
  private async syncCode(
    link: {
      workspaceId: string;
      workspaceSlug: string;
      serviceSlug: string;
    },
    opts: {
      repoFlag?: string;
      branch: string;
      useLocalGit: boolean;
      reauth: boolean;
      timeoutSeconds: number;
    }
  ): Promise<void> {
    const cwd = process.cwd();
    const service = await servicesApi.get(link.workspaceId, link.serviceSlug);

    if (opts.useLocalGit) {
      if (!git.gitAvailable()) {
        this.error(
          "git is required for --local-git. Install git, or remove --local-git."
        );
      }
      git.initRepo(cwd);
    }

    const localRepo = git.gitAvailable() ? git.localRepoFullName(cwd) : null;
    const candidateRepo = opts.repoFlag || localRepo || service.githubRepo;

    let conn;
    try {
      conn = await ensureGithubConnection({
        workspaceId: link.workspaceId,
        workspaceSlug: link.workspaceSlug,
        serviceId: service.id,
        force: opts.reauth,
        repoFullName: opts.reauth ? candidateRepo || undefined : undefined,
        timeoutSeconds: opts.timeoutSeconds,
        log: (msg = "") => this.log(msg),
      });
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : String(error);
      this.error(msg);
    }

    let connectionId = conn.connectionId;
    if (!connectionId) {
      this.error("GitHub connection did not return a connection ID.");
    }

    let repoFullName = candidateRepo;
    if (!repoFullName) {
      repoFullName = await this.resolveOrCreateRepo(connectionId, service);
    }

    if (service.githubRepo !== repoFullName) {
      this.log(`Connect repository ${repoFullName}...`);
      try {
        const linked = await connectRepoWithAuthRecovery({
          serviceId: service.id,
          connectionId,
          repoFullName,
          workspaceId: link.workspaceId,
          workspaceSlug: link.workspaceSlug,
          timeoutSeconds: opts.timeoutSeconds,
          log: (msg = "") => this.log(msg),
        });
        connectionId = linked.connectionId;
        this.log(`Connected repository ${repoFullName}.`);
      } catch (error: unknown) {
        const msg = error instanceof Error ? error.message : String(error);
        this.error(msg);
      }
    }

    if (opts.useLocalGit) {
      git.setOrigin(cwd, git.httpsUrlFor(repoFullName));
      const committed = git.commitAll(cwd, "Sync via Apso CLI");
      this.log(
        committed
          ? `Committed local changes. Push to ${repoFullName}#${opts.branch}...`
          : `Push to ${repoFullName}#${opts.branch}...`
      );
      try {
        git.pushHead(cwd, opts.branch);
      } catch (error: unknown) {
        const msg = error instanceof Error ? error.message : String(error);
        this.error(
          `git push to ${repoFullName} failed. Verify push access and git credentials.\n${msg}`
        );
      }
      this.log(`Pushed to ${repoFullName}#${opts.branch}.`);
      return;
    }

    this.log(
      `Upload code and push to ${repoFullName}#${opts.branch} via Apso GitHub connection...`
    );
    try {
      await serverSidePush({
        cwd,
        serviceId: service.id,
        connectionId,
        branch: opts.branch,
        message: "Sync via Apso CLI",
      });
      this.log(`Pushed to ${repoFullName}#${opts.branch}.`);
    } catch (error: unknown) {
      if (isGithubAccessError(error)) {
        try {
          const recovered = await connectRepoWithAuthRecovery({
            serviceId: service.id,
            connectionId,
            repoFullName,
            workspaceId: link.workspaceId,
            workspaceSlug: link.workspaceSlug,
            timeoutSeconds: opts.timeoutSeconds,
            log: (msg = "") => this.log(msg),
          });
          await serverSidePush({
            cwd,
            serviceId: service.id,
            connectionId: recovered.connectionId,
            branch: opts.branch,
            message: "Sync via Apso CLI",
          });
          this.log(`Pushed to ${repoFullName}#${opts.branch}.`);
          return;
        } catch (recoveryError: unknown) {
          const msg =
            recoveryError instanceof Error
              ? recoveryError.message
              : String(recoveryError);
          this.error(msg);
        }
      }
      const msg = error instanceof Error ? error.message : String(error);
      this.error(
        `Push failed: ${msg}\nRetry, or pass --local-git to push with local git.`
      );
    }
  }

  /**
   * Select an existing repository or create one through the Apso GitHub connection.
   *
   * @param {string} connectionId - Active GitHub connection ID.
   * @param {Service} service - Linked Apso service record.
   * @returns {Promise<string>} Full repository name (owner/repo).
   */
  private async resolveOrCreateRepo(
    connectionId: string,
    service: Service
  ): Promise<string> {
    const repoName = (service.name || service.slug).trim();
    const repos = await githubApi
      .listRepos("", { connectionId, pageSize: 100 })
      .catch(() => ({ data: [] as { fullName: string }[] }));

    if (!isInteractive() || repos.data.length === 0) {
      this.log(`Create GitHub repository "${repoName}"...`);
      const created = await githubApi.createRepo(connectionId, repoName, {
        autoInit: false,
      });
      this.log(`Created ${created.fullName}.`);
      return created.fullName;
    }

    const CREATE = " create";
    const { repo } = await inquirer.prompt<{ repo: string }>([
      {
        type: "list",
        name: "repo",
        message: "Select a GitHub repository to sync:",
        choices: [
          { name: `+ Create new repo "${repoName}"`, value: CREATE },
          new inquirer.Separator(),
          ...repos.data.map((r) => ({ name: r.fullName, value: r.fullName })),
        ],
      },
    ]);
    if (repo === CREATE) {
      this.log(`Create GitHub repository "${repoName}"...`);
      const created = await githubApi.createRepo(connectionId, repoName, {
        autoInit: false,
      });
      this.log(`Created ${created.fullName}.`);
      return created.fullName;
    }
    return repo;
  }
}
