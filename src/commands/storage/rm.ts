import { Args, Errors, Flags } from "@oclif/core";
import BaseCommand from "../../lib/base-command";
import { storageApi } from "../../lib/api/storage";
import { confirmOrExit, envFlag } from "../../lib/environments";
import {
  findStoredFile,
  logJson,
  logTarget,
  storageRequest,
  storageTarget,
  tenantFlag,
} from "../../lib/storage-target";

const FILE_DESCRIPTION = "File name (this command does not remove a bucket)";

export default class StorageRm extends BaseCommand {
  static description = "Remove one file from a storage bucket of the linked service";

  static examples = [
    `$ apso storage rm invoices 2026/january.pdf`,
    `$ apso storage rm invoices 2026/january.pdf --yes`,
    `$ apso storage rm invoices 2026/january.pdf --env staging --tenant acme`,
    `$ apso storage rm invoices 2026/january.pdf --yes --json`,
  ];

  // Without ignoreStdin, oclif reads an absent argument from a pipe, so the command
  // could remove a file that the command line does not name.
  static args = {
    bucket: Args.string({ description: "Bucket name", required: true, ignoreStdin: true }),
    file: Args.string({
      // The oclif error for an absent file argument shows this text.
      description: FILE_DESCRIPTION,
      required: true,
      ignoreStdin: true,
      // For an empty value, oclif reports only "Unexpected argument".
      parse: async (value) => {
        if (!value) throw new Errors.CLIError(`The file argument is empty. ${FILE_DESCRIPTION}`);
        return value;
      },
    }),
  };

  static flags = {
    yes: Flags.boolean({ char: "y", description: "Skip the confirmation prompt", default: false }),
    env: envFlag,
    tenant: tenantFlag,
    json: Flags.boolean({ description: "Output as JSON (needs --yes)", default: false }),
  };

  async run(): Promise<void> {
    const { args, flags } = await this.parse(StorageRm);
    // A prompt would break the JSON output.
    if (flags.json && !flags.yes) this.error("Add --yes to remove a file with --json.");
    const target = await storageTarget(this, flags);
    if (!flags.json) logTarget(this, target);
    const { bucketId, object } = await findStoredFile(this, target, args.bucket, args.file);

    const ok = await confirmOrExit(
      this,
      flags.yes,
      `Remove the file "${object.name}" from bucket "${args.bucket}" (service "${target.service}", ` +
        `environment "${target.environment}", tenant "${target.tenant}")? ` +
        "This removes the file and all its versions. You cannot undo this."
    );
    if (!ok) return this.log("Cancelled.");

    await storageRequest(this, target, () => storageApi.removeObject(target, bucketId, object.id));
    if (flags.json) {
      logJson(this, target, { bucket: args.bucket, file: object.name, removed: true });
      return;
    }
    this.log(`Removed the file "${object.name}" from bucket "${args.bucket}".`);
  }
}
