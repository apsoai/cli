import { Args, Flags } from "@oclif/core";
import BaseCommand from "../../lib/base-command";
import { storageApi } from "../../lib/api/storage";
import { envFlag } from "../../lib/environments";
import {
  findBucket,
  logJson,
  logTarget,
  storageRequest,
  storageTarget,
  tenantFlag,
} from "../../lib/storage-target";

export default class StorageFiles extends BaseCommand {
  static description = "List the files of a storage bucket of the linked service";

  static examples = [
    `$ apso storage files invoices`,
    `$ apso storage files invoices --env staging --tenant acme`,
    `$ apso storage files invoices --json`,
  ];

  // Without ignoreStdin, oclif reads an absent argument from a pipe.
  static args = {
    bucket: Args.string({ description: "Bucket name", required: true, ignoreStdin: true }),
  };

  static flags = {
    env: envFlag,
    tenant: tenantFlag,
    json: Flags.boolean({ description: "Output as JSON", default: false }),
  };

  async run(): Promise<void> {
    const { args, flags } = await this.parse(StorageFiles);
    const target = await storageTarget(this, flags);
    if (!flags.json) logTarget(this, target);
    const bucket = await findBucket(this, target, args.bucket);
    const files = await storageRequest(this, target, () => storageApi.listObjects(target, bucket.id));
    if (flags.json) {
      logJson(this, target, { bucket: args.bucket, files });
      return;
    }
    if (files.length === 0) {
      this.log("No files.");
      return;
    }
    const rows = files.map((file) => ({ ...file, size: String(file.size ?? "-") }));
    // A loop, because a spread of a long list into Math.max overflows the stack.
    let nameWidth = 0;
    let sizeWidth = 0;
    for (const { name, size } of rows) {
      nameWidth = Math.max(nameWidth, name.length);
      sizeWidth = Math.max(sizeWidth, size.length);
    }
    for (const { name, size, modifiedAt } of rows) {
      this.log(`${name.padEnd(nameWidth)}  ${size.padStart(sizeWidth)}  ${modifiedAt ?? "-"}`);
    }
  }
}
