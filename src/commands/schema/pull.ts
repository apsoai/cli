import { Flags } from "@oclif/core";
import * as fs from "fs";
import inquirer from "inquirer";
import BaseCommand from "../../lib/base-command";
import { credentials, projectLink, createBackup } from "../../lib/config";
import { schemaApi } from "../../lib/api/services";
import { findConfigPath, readApsorcFile } from "../../lib/apsorc-parser";
import { parseStorage } from "../../lib/storage";
import { computeSchemaHash } from "../../lib/utils/schema-convert";
import { isInteractive, missingFlag } from "../../lib/utils/interactive";

export default class SchemaPull extends BaseCommand {
  static description = "Pull remote schema to local .apsorc";

  static examples = [
    `$ apso schema pull`,
    `$ apso schema pull --yes`,
  ];

  static flags = {
    yes: Flags.boolean({
      char: "y",
      description: "Skip confirmation prompt",
      default: false,
    }),
  };

  async run(): Promise<void> {
    const { flags } = await this.parse(SchemaPull);

    // Auth guard
    if (!credentials.isValid()) {
      this.error("Not logged in. Run 'apso login' first.");
    }

    // Link guard
    const link = projectLink.read();
    if (!link) {
      this.error("Project not linked. Run 'apso link' first.");
    }

    // Validate the local schema before the remote request.
    const configPath = findConfigPath();
    if (!configPath) {
      this.error("No .apsorc file found. Run 'apso init' first.");
    }
    const local = readApsorcFile(configPath).apsorc;

    // The platform stores the .apsorc whole, so it is written back as it is.
    let apsorcData = await schemaApi.get(
      link.workspaceSlug,
      link.serviceSlug
    );
    if (!apsorcData) {
      this.error(
        "This service has no schema on the platform yet. Run 'apso schema push' first."
      );
    }

    parseStorage(apsorcData.storage);
    const remoteHash = computeSchemaHash(apsorcData);
    if (apsorcData.storage === undefined && local.storage !== undefined) {
      apsorcData = { ...apsorcData, storage: local.storage };
      this.log("The remote schema omits storage. The local storage declaration is retained. A subsequent schema push publishes this local storage.");
    }

    // Show what will change
    const entities = apsorcData.entities ?? [];
    const entityNames = entities.map((e) => e.name).join(", ");
    this.log(`Remote schema: ${entities.length} entities (${entityNames})`);
    this.log(`Relationships: ${(apsorcData.relationships ?? []).length}`);
    this.log(`Target file: ${configPath}`);

    // Confirm
    if (!flags.yes) {
      if (!isInteractive()) {
        this.error(
          missingFlag(
            "Overwrite local .apsorc with remote schema? Pass --yes to proceed."
          )
        );
      }
      const { confirm } = await inquirer.prompt<{ confirm: boolean }>([
        {
          type: "confirm",
          name: "confirm",
          message: "Overwrite local .apsorc with remote schema?",
          default: false,
        },
      ]);
      if (!confirm) {
        this.log("Pull cancelled.");
        return;
      }
    }

    // Backup existing .apsorc
    const backupPath = createBackup(configPath);
    this.log(`Backup created: ${backupPath}`);

    // Write updated .apsorc
    fs.writeFileSync(configPath, JSON.stringify(apsorcData, null, 2), "utf-8");

    // Update sync metadata
    const hash = computeSchemaHash(apsorcData);
    projectLink.updateSyncMetadata({
      lastSyncedAt: new Date().toISOString(),
      localSchemaHash: hash,
      remoteSchemaHash: remoteHash,
    });

    this.log("Schema pulled successfully.");
  }
}
