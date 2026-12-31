import { Flags } from "@oclif/core";
import BaseCommand from "../lib/base-command";
import { credentials, projectLink } from "../lib/config";
import { servicesApi, buildApi, githubApi, envApi } from "../lib/api/services";
import type { Environment, ServiceEnv } from "../lib/api/services";
import { asEnv, envFlag } from "../lib/environments";
import { withUpgradeRetry } from "../lib/upgrade";
import * as git from "../lib/git";
import { ParsedApsorc, findConfigPath, parseApsorc, readApsorcFile } from "../lib/apsorc-parser";
import { runMigrationSandbox } from "../lib/migrate/sandbox";
import { createSpinner } from "../lib/utils/spinner";
import { isInteractive, missingFlag } from "../lib/utils/interactive";
import { serverSidePush } from "../lib/deploy/server-push";
import type { Service } from "../lib/api/types";

export default class Deploy extends BaseCommand {
  static description = "Deploy the linked service";

  static examples = [
    `$ apso deploy`,
    `$ apso deploy --yes`,
    `$ apso deploy --skip-migrate`,
    `$ apso deploy --no-wait`,
    `$ apso deploy --env staging`,
  ];

  static flags = {
    env: envFlag,
    "no-wait": Flags.boolean({
      description: "Trigger deploy without waiting for completion",
      default: false,
    }),
    yes: Flags.boolean({
      char: "y",
      description: "Skip confirmation prompt",
      default: false,
    }),
    "skip-migrate": Flags.boolean({
      description: "Skip local migration validation",
      default: false,
    }),
    "skip-push": Flags.boolean({
      description: "Skip uploading + pushing code (redeploy current code)",
      default: false,
    }),
    repo: Flags.string({
      description: "GitHub repo (owner/name) to connect when none is linked yet",
    }),
    branch: Flags.string({
      description:
        'Branch to push to (default: main for production; the staging environment\'s branch, or "staging", for --env staging)',
    }),
    "local-git": Flags.boolean({
      description:
        "Push using your local git instead of the platform (needs local GitHub auth)",
      default: false,
    }),
  };

  async run(): Promise<void> {
    const { flags } = await this.parse(Deploy);
    const env = asEnv(flags.env);

    await signInIfNeeded(this);

    // Link guard
    const link = projectLink.read();
    if (!link) {
      this.error("Project not linked. Run 'apso link' first.");
    }

    // Check the schema before any request.
    let parsed: ParsedApsorc | undefined;
    try {
      parsed = checkSchema(flags["skip-migrate"], flags["skip-push"]);
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : String(error);
      this.error(`Failed to parse .apsorc: ${msg}`);
    }

    // Fetch service
    const service = await servicesApi.get(link.workspaceId, link.serviceSlug);

    // Pick the push branch now that the environment is known, before any push.
    const rows =
      env === "staging" && !flags.branch?.trim() ? await envApi.list(service.id) : [];
    let branch: string;
    try {
      branch = resolvePushBranch(env, flags.branch, rows);
    } catch (error: unknown) {
      this.error(error instanceof Error ? error.message : String(error));
    }

    // Run migration sandbox (unless skipped)
    let migrationCount = 0;
    if (parsed) {
      this.log("Running migration check...");
      const result = await runMigrationSandbox({
        entities: parsed.entities,
        relationshipMap: parsed.relationshipMap,
      });

      if (result.needed) {
        if (!result.success) {
          this.log("");
          this.log("Migration FAILED locally. Deploy aborted.");
          if (result.error) {
            this.log(`Error: ${result.error}`);
          }
          this.log("Fix the schema issue before deploying.");
          this.log("Run 'apso migrate sandbox' for details.");
          this.exit(1);
        }

        migrationCount = result.upSql.length;
        this.log(`Migration validated: ${migrationCount} statement(s).`);

        // Show SQL preview
        this.log("");
        for (const sql of result.upSql) {
          this.log(`  ${sql};`);
        }
        this.log("");
      } else {
        this.log("No schema changes detected.");
      }
    }

    // Sync local code to the connected GitHub repo (the deploy builds from it).
    // Skip for redeploys of already-synced code.
    if (!flags["skip-push"]) {
      await this.syncCodeToGithub(
        service,
        flags.repo,
        branch,
        flags["local-git"]
      );
    }

    // Determine source
    if (service.githubRepo || flags.repo) {
      this.log(
        `Deploying "${service.name}" (${env}) from ${service.githubRepo || flags.repo}#${branch}...`
      );
    } else {
      this.log(`Deploying "${service.name}" (${env}) via Apso Platform...`);
    }

    // Confirmation
    if (!flags.yes && migrationCount > 0) {
      if (!isInteractive()) {
        this.error(
          missingFlag(
            `About to deploy ${migrationCount} migration statement(s). Pass --yes to proceed.`
          )
        );
      }
      const inquirer = await import("inquirer");
      const { confirm } = await inquirer.default.prompt([
        {
          type: "confirm",
          name: "confirm",
          message: `Deploy with ${migrationCount} migration statement(s)?`,
          default: true,
        },
      ]);
      if (!confirm) {
        this.log("Deploy cancelled.");
        return;
      }
    }

    // Trigger build
    const build = await withUpgradeRetry(() =>
      buildApi.trigger(link.workspaceSlug, link.serviceSlug, env),
      { workspaceSlug: link.workspaceSlug, serviceId: service.id }
    );
    this.log(`Build started: ${build.id}`);

    if (flags["no-wait"]) {
      this.log(`Deploy triggered. Run 'apso status --env ${env}' to check progress.`);
      return;
    }

    // Poll with spinner
    const spinner = await createSpinner("Deploying...");
    spinner.start();

    const finalStatus = await buildApi.waitForCompletion(build.id, {
      env,
      onProgress: (status) => {
        spinner.text = `Deploy status: ${status.status}...`;
      },
    });

    if (finalStatus.status === "success") {
      spinner.succeed("Deploy succeeded.");
      const row = env === "production" ? undefined : await envApi.get(service.id, env);
      const endpoint = row ? row.url : service.endpoint;
      if (endpoint) {
        this.log(`Endpoint: ${endpoint}`);
      }
    } else {
      spinner.fail("Deploy failed.");
      if (finalStatus.error) {
        this.log(`Error: ${finalStatus.error}`);
      }
      this.log("Run 'apso logs' to view build logs.");
      this.exit(1);
    }
  }

  /**
   * Push the local scaffold to the service's GitHub repo with the user's own
   * git, and make sure the repo is connected to the service so the provisioner
   * can clone it at deploy time. No code passes through Apso — we read the local
   * git and push straight to GitHub.
   */
  private async syncCodeToGithub(
    service: Service,
    repoFlag: string | undefined,
    branch: string,
    useLocalGit: boolean
  ): Promise<void> {
    const cwd = process.cwd();

    // --local-git needs git + a local repo. The default server-side push reads
    // the files directly and pushes through the platform, so neither is needed.
    if (useLocalGit) {
      if (!git.gitAvailable()) {
        this.error(
          "git is required for --local-git. Install git, or drop --local-git."
        );
      }
      git.initRepo(cwd);
    }

    // Pick the repo: prefer what the local project is already wired to, then the
    // service's connected repo, then --repo, then ask.
    let conn = await githubApi.getConnection();
    if (!conn.connected || !conn.connectionId) {
      // Connecting GitHub is a browser OAuth flow a machine can't complete.
      // Headless: fail with instructions. Interactive: offer to launch it now
      // (opens the browser), wait for the human, then continue the deploy.
      if (!isInteractive()) {
        this.error(
          "GitHub is not connected. Run 'apso github connect' first, then re-run deploy."
        );
      }
      const inquirer = await import("inquirer");
      const { connectNow } = await inquirer.default.prompt([
        {
          type: "confirm",
          name: "connectNow",
          message:
            "GitHub is not connected (required to push code). Connect now? This opens your browser.",
          default: true,
        },
      ]);
      if (!connectNow) {
        this.error(
          "GitHub connection is required to deploy. Run 'apso github connect' when ready, then re-run deploy."
        );
      }
      await this.config.runCommand("github:connect", []);
      conn = await githubApi.getConnection();
      if (!conn.connected || !conn.connectionId) {
        this.error(
          "GitHub still isn't connected. Complete 'apso github connect' and re-run deploy."
        );
      }
    }

    // Only read the local git remote when git is present (a bare machine using
    // the server-side push may not have git at all).
    const localRepo = git.gitAvailable() ? git.localRepoFullName(cwd) : "";
    let repoFullName = localRepo || service.githubRepo || repoFlag;
    if (!repoFullName) {
      repoFullName = await this.resolveRepo(conn.connectionId, service);
    }

    // Connect the repo to the service (records ServiceRepository) unless the
    // service is already linked to this exact repo.
    if (service.githubRepo !== repoFullName) {
      this.log(`Connecting repository ${repoFullName}...`);
      await githubApi.connectRepo(service.id, conn.connectionId, repoFullName);
    }

    if (useLocalGit) {
      // Push with the user's local git credentials.
      git.setOrigin(cwd, git.httpsUrlFor(repoFullName));
      const committed = git.commitAll(cwd, "Deploy via Apso CLI");
      this.log(
        committed
          ? `Committed local changes; pushing to ${repoFullName}#${branch}...`
          : `Pushing to ${repoFullName}#${branch}...`
      );
      try {
        git.pushHead(cwd, branch);
      } catch (error: unknown) {
        const msg = error instanceof Error ? error.message : String(error);
        this.error(
          `git push to ${repoFullName} failed. Ensure you have push access and your git credentials are set up.\n${msg}`
        );
      }
    } else {
      // Default: upload the project and push through the Apso GitHub connection.
      // No local git or gh required.
      this.log(
        `Uploading code and pushing to ${repoFullName}#${branch} via your Apso GitHub connection...`
      );
      try {
        await serverSidePush({
          cwd,
          serviceId: service.id,
          connectionId: conn.connectionId,
          branch,
          message: "Deploy via Apso CLI",
        });
        this.log(`Pushed to ${repoFullName}#${branch}.`);
      } catch (error: unknown) {
        const msg = error instanceof Error ? error.message : String(error);
        this.error(
          `Push failed: ${msg}\nRetry, or use --local-git to push with your local git instead.`
        );
      }
    }
  }

  /**
   * Decide which GitHub repo to deploy to. No local git or `gh` needed to make
   * one — we create it through the user's Apso GitHub connection. Headless (or
   * when the account has no repos) auto-creates a repo named after the service;
   * interactive offers "create new" first, then existing repos.
   */
  private async resolveRepo(
    connectionId: string,
    service: Service
  ): Promise<string> {
    const repoName = (service.name || service.slug).trim();
    const repos = await githubApi
      .listRepos("", { connectionId, pageSize: 100 })
      .catch(() => ({ data: [] as { fullName: string }[] }));

    // Headless, or nothing to pick from: create a repo for this service.
    if (!isInteractive() || repos.data.length === 0) {
      this.log(`Creating GitHub repository "${repoName}"...`);
      const created = await githubApi.createRepo(connectionId, repoName, {
        autoInit: false,
      });
      this.log(`Created ${created.fullName}`);
      return created.fullName;
    }

    // Interactive with existing repos: "create new" first, then the list.
    const inquirer = await import("inquirer");
    const CREATE = " create";
    const { repo } = await inquirer.default.prompt<{ repo: string }>([
      {
        type: "list",
        name: "repo",
        message: "Deploy to which GitHub repository?",
        choices: [
          { name: `+ Create new repo "${repoName}"`, value: CREATE },
          new inquirer.default.Separator(),
          ...repos.data.map((r) => ({ name: r.fullName, value: r.fullName })),
        ],
      },
    ]);
    if (repo === CREATE) {
      this.log(`Creating GitHub repository "${repoName}"...`);
      const created = await githubApi.createRepo(connectionId, repoName, {
        autoInit: false,
      });
      this.log(`Created ${created.fullName}`);
      return created.fullName;
    }
    return repo;
  }
}

/**
 * Check the local schema before a deploy sends a request.
 * --skip-migrate skips the migration check, but a push still uploads .apsorc,
 * so its storage declaration must be valid. With --skip-push too, the deploy
 * does not use the local file.
 *
 * @param {boolean} skipMigrate - The --skip-migrate flag.
 * @param {boolean} skipPush - The --skip-push flag.
 * @returns {ParsedApsorc | undefined} The schema for the migration check, or undefined when it is skipped.
 */
function checkSchema(skipMigrate: boolean, skipPush: boolean): ParsedApsorc | undefined {
  if (!skipMigrate) return parseApsorc();
  if (!skipPush && findConfigPath()) readApsorcFile();
  return undefined;
}

/**
 * The branch a deploy pushes to. An explicit --branch wins; production uses
 * main; staging uses the branch its deployment row builds from, or "staging".
 * Staging never silently lands on the production branch.
 *
 * @param {ServiceEnv} env - The target environment.
 * @param {string | undefined} explicit - The --branch flag, if given.
 * @param {Environment[]} rows - The service's deployment rows (needed for staging only).
 * @returns {string} The branch to push to.
 */
export function resolvePushBranch(
  env: ServiceEnv,
  explicit: string | undefined,
  rows: Environment[]
): string {
  if (explicit?.trim()) return explicit;
  if (env === "production") return "main";
  const staging = rows.find((r) => r.environment === "staging");
  if (!staging) {
    throw new Error("This service has no staging environment. Run 'apso env add staging'.");
  }
  const branch = staging.branch?.trim() || "staging";
  // Production deploys push to main; the production row's own branch is production too.
  const production = rows.find((r) => r.environment === "production")?.branch?.trim();
  if (branch === "main" || branch === production) {
    throw new Error(
      `The staging environment uses the production branch ${branch}. Pass --branch to choose where to push.`
    );
  }
  return branch;
}

type SignInCommand = Pick<BaseCommand, "log" | "error"> & {
  config: { runCommand: (id: string, argv?: string[]) => Promise<unknown> };
};

/**
 * Deploy signs you in instead of stopping. The browser flow needs no TTY, so
 * an agent can run deploy and the person finishes sign-in in the browser. CI
 * has nobody to do that, so it still fails with the token instructions.
 *
 * @param {SignInCommand} cmd - The running command.
 * @returns {Promise<void>} Resolves once valid credentials are stored.
 */
export async function signInIfNeeded(cmd: SignInCommand): Promise<void> {
  if (credentials.isValid()) return;
  if (process.env.CI === "true" || process.env.CI === "1")
    cmd.error(
      'Not logged in. In CI, run `apso login --token "$APSO_API_TOKEN"` before `apso deploy`.'
    );
  cmd.log("You're not signed in to Apso, so signing in first.");
  await cmd.config.runCommand("login");
  if (!credentials.isValid())
    cmd.error("Sign-in didn't finish. Run 'apso login', then re-run deploy.");
}
