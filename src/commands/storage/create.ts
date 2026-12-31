import { Args, Flags } from "@oclif/core";
import BaseCommand from "../../lib/base-command";
import { storageApi } from "../../lib/api/storage";
import { envFlag } from "../../lib/environments";
import { logJson, logTarget, storageRequest, storageTarget, tenantFlag } from "../../lib/storage-target";

export default class StorageCreate extends BaseCommand {
  static description = "Create a private storage bucket for the linked service";

  static examples = [
    `$ apso storage create invoices`,
    `$ apso storage create invoices --env staging --tenant acme`,
    `$ apso storage create invoices --json`,
  ];

  static args = {
    name: Args.string({ description: "Bucket name", required: true }),
  };

  static flags = {
    env: envFlag,
    tenant: tenantFlag,
    private: Flags.boolean({ description: "Create a private bucket (always the case)", default: false }),
    json: Flags.boolean({ description: "Output as JSON", default: false }),
  };

  async run(): Promise<void> {
    const { args, flags } = await this.parse(StorageCreate);
    if (!args.name.trim()) this.error("Bucket name must not be empty.");
    const target = await storageTarget(this, flags);
    if (!flags.json) logTarget(this, target);
    const bucket = await storageRequest(this, target, () => storageApi.createBucket(target, args.name));
    // The server returns the stored bucket when the name exists, whatever its access is.
    if (bucket.isPublic) {
      this.error(`Bucket "${bucket.name}" exists with public access. This command did not change it.`);
    }
    if (flags.json) {
      logJson(this, target, { bucket });
      return;
    }
    this.log(`Bucket "${bucket.name}" is ready (private).`);
  }
}
