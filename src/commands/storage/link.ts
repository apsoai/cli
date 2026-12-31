import { Args, Flags } from "@oclif/core";
import BaseCommand from "../../lib/base-command";
import { storageApi } from "../../lib/api/storage";
import { envFlag } from "../../lib/environments";
import {
  findStoredFile,
  logJson,
  logTarget,
  storageRequest,
  storageTarget,
  tenantFlag,
} from "../../lib/storage-target";

const LIFETIMES: Record<string, number> = { "15m": 900, "1h": 3600, "1d": 86_400, "7d": 604_800 };

export default class StorageLink extends BaseCommand {
  static description = "Create an expiring link for a stored file of the linked service";

  static examples = [
    `$ apso storage link invoices 2026/january.pdf --expires 1h`,
    `$ apso storage link invoices 2026/january.pdf --expires 7d --env staging --tenant acme`,
    `$ apso storage link invoices 2026/january.pdf --expires 1h --json`,
  ];

  static args = {
    bucket: Args.string({ description: "Bucket name", required: true }),
    file: Args.string({ description: "File name in the bucket", required: true }),
  };

  static flags = {
    // run() does the required check, because the oclif message does not show "--expires".
    expires: Flags.string({ description: "(required) Lifetime of the link", options: Object.keys(LIFETIMES) }),
    env: envFlag,
    tenant: tenantFlag,
    json: Flags.boolean({ description: "Output as JSON", default: false }),
  };

  async run(): Promise<void> {
    const { args, flags } = await this.parse(StorageLink);
    const { expires } = flags;
    if (!expires) this.error(`Add --expires with one of: ${Object.keys(LIFETIMES).join(", ")}.`);
    const expiresIn = LIFETIMES[expires];
    const target = await storageTarget(this, flags);
    if (!flags.json) logTarget(this, target);
    const { bucketId, object } = await findStoredFile(this, target, args.bucket, args.file);
    const url = await storageRequest(this, target, () =>
      storageApi.createLink(target, bucketId, object, expiresIn)
    );
    if (flags.json) {
      logJson(this, target, { bucket: args.bucket, file: object.name, expiresIn, url });
      return;
    }
    this.log(`File:        ${object.name}`);
    this.log(`Expires in:  ${expires}`);
    this.log(`Link:        ${url}`);
  }
}
