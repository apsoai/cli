import { Flags } from "@oclif/core";
import BaseCommand from "../../lib/base-command";
import { storageApi } from "../../lib/api/storage";
import { envFlag } from "../../lib/environments";
import { logJson, logTarget, storageRequest, storageTarget, tenantFlag } from "../../lib/storage-target";

export default class StorageList extends BaseCommand {
  static description = "List the storage buckets of the linked service";

  static examples = [
    `$ apso storage list`,
    `$ apso storage list --env staging --tenant acme`,
    `$ apso storage list --json`,
  ];

  static flags = {
    env: envFlag,
    tenant: tenantFlag,
    json: Flags.boolean({ description: "Output as JSON", default: false }),
  };

  async run(): Promise<void> {
    const { flags } = await this.parse(StorageList);
    const target = await storageTarget(this, flags);
    if (!flags.json) logTarget(this, target);
    const buckets = await storageRequest(this, target, () => storageApi.listBuckets(target));
    if (flags.json) {
      logJson(this, target, { buckets });
      return;
    }
    if (buckets.length === 0) {
      this.log("No buckets.");
      return;
    }
    const width = Math.max(...buckets.map((bucket) => bucket.name.length));
    for (const bucket of buckets) {
      const access = bucket.isPublic ? "public" : "private";
      this.log(`${bucket.name.padEnd(width)}  ${access}${bucket.archivedAt ? "  archived" : ""}`);
    }
  }
}
