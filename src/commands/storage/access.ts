import { Args, Flags } from "@oclif/core";
import BaseCommand from "../../lib/base-command";
import { storageApi } from "../../lib/api/storage";
import { confirmOrExit, envFlag } from "../../lib/environments";
import { logJson, logTarget, storageRequest, storageTarget, tenantFlag } from "../../lib/storage-target";

// These flags have no default: oclif counts a default as a present flag.
const ACCESS_FLAGS = ["public", "private"];

export default class StorageAccess extends BaseCommand {
  static description = "Change a storage bucket of the linked service to public or private access";

  static examples = [
    `$ apso storage access invoices --public`,
    `$ apso storage access invoices --public --yes`,
    `$ apso storage access invoices --private --env staging --tenant acme`,
    `$ apso storage access invoices --private --json`,
  ];

  static args = {
    bucket: Args.string({ description: "Bucket name", required: true }),
  };

  static flags = {
    public: Flags.boolean({
      description: "Permit public read access to the files in the bucket",
      exactlyOne: ACCESS_FLAGS,
    }),
    private: Flags.boolean({
      description: "Remove public read access from the bucket",
      exactlyOne: ACCESS_FLAGS,
    }),
    yes: Flags.boolean({
      char: "y",
      description: "Skip the confirmation prompt for public access",
      default: false,
    }),
    env: envFlag,
    tenant: tenantFlag,
    json: Flags.boolean({ description: "Output as JSON", default: false }),
  };

  async run(): Promise<void> {
    const { args, flags } = await this.parse(StorageAccess);
    const isPublic = Boolean(flags.public);
    const target = await storageTarget(this, flags);
    if (!flags.json) logTarget(this, target);

    const buckets = await storageRequest(this, target, () => storageApi.listBuckets(target));
    const current = buckets.find((bucket) => bucket.name === args.bucket);
    if (!current) {
      this.error(`No bucket "${args.bucket}" found. Run 'apso storage list' to see the buckets.`);
    }
    if (current.archivedAt !== null) {
      this.error(`Bucket "${current.name}" is archived. You cannot change its access.`);
    }

    if (isPublic) {
      const ok = await confirmOrExit(
        this,
        flags.yes,
        `Change the bucket setting of "${current.name}" to public (service "${target.service}", ` +
          `environment "${target.environment}", tenant "${target.tenant}")? ` +
          "This permits public read access to the files in the bucket."
      );
      if (!ok) return this.log("Cancelled.");
    }

    // The request also goes out when the access is already correct: the server
    // route is idempotent and repairs an incomplete approval record.
    const bucket = await storageRequest(this, target, () =>
      storageApi.setBucketAccess(target, current.id, isPublic)
    );
    if (flags.json) {
      logJson(this, target, { bucket });
      return;
    }
    this.log(`The bucket setting of "${bucket.name}" is now ${isPublic ? "public" : "private"}.`);
  }
}
