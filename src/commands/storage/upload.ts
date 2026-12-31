import { Args, Flags } from "@oclif/core";
import * as fs from "fs";
import { lookup } from "mime-types";
import * as path from "path";
import BaseCommand from "../../lib/base-command";
import { ApiClientError } from "../../lib/api/client";
import { storageApi } from "../../lib/api/storage";
import type { StorageObject, UploadFile } from "../../lib/api/storage";
import { credentials } from "../../lib/config";
import { envFlag } from "../../lib/environments";
import { UploadAttempt } from "../../lib/storage-attempt";
import {
  findBucket,
  logJson,
  logTarget,
  storageRequest,
  storageTarget,
  tenantFlag,
} from "../../lib/storage-target";
import type { LinkedStorageTarget } from "../../lib/storage-target";

const RELEASED = "STORAGE_UPLOAD_ATTEMPT_RELEASED";
// The server never completes this upload with the same identifier.
const CONFLICTS = new Set(["Retry binding conflicts", "Retry content conflicts"]);

const errorCode = (error: unknown): string => (error as NodeJS.ErrnoException).code ?? "unknown error";

export default class StorageUpload extends BaseCommand {
  // Errors here can contain a local file path, so the text stays on this machine.
  protected reportErrorText = false;

  static description = "Upload one local file to a storage bucket of the linked service";

  static examples = [
    `$ apso storage upload invoices reports/january.pdf`,
    `$ apso storage upload invoices reports/january.pdf --env staging --tenant acme`,
    `$ apso storage upload invoices reports/january.pdf --json`,
  ];

  // Without ignoreStdin, oclif reads an absent argument from a pipe.
  static args = {
    bucket: Args.string({ description: "Bucket name", required: true, ignoreStdin: true }),
    path: Args.string({ description: "Local file to upload", required: true, ignoreStdin: true }),
  };

  static flags = {
    env: envFlag,
    tenant: tenantFlag,
    json: Flags.boolean({ description: "Output as JSON", default: false }),
  };

  async run(): Promise<void> {
    const { args, flags } = await this.parse(StorageUpload);
    const file = this.localFile(args.path);
    const target = await storageTarget(this, flags);
    if (!flags.json) logTarget(this, target);
    const bucket = await findBucket(this, target, args.bucket);

    const attempt = this.keepAttempt(() =>
      UploadAttempt.start(bucket.id, file, credentials.read()?.user?.id ?? "")
    );
    let object: StorageObject;
    try {
      object = await this.send(target, bucket.id, file, attempt);
    } catch (error) {
      if (!(error instanceof ApiClientError) || error.code !== RELEASED) throw error;
      // The server stored no version for a released attempt.
      this.keepAttempt(() => attempt.replace());
      object = await this.send(target, bucket.id, file, attempt);
    }
    if (attempt.existing) {
      const current = await storageRequest(this, target, () =>
        storageApi.findObject(target, bucket.id, file.name)
      );
      if (current?.versionId !== object.versionId) {
        this.forget(attempt);
        this.error(
          `An earlier run uploaded "${file.name}", but the file in bucket "${args.bucket}" now has a newer version or was removed. ` +
            "Run the same command again to upload the file again."
        );
      }
    }
    this.forget(attempt);

    const bytes = file.bytes.length;
    if (flags.json) {
      logJson(this, target, { bucket: args.bucket, file: file.name, bytes, versionId: object.versionId });
      return;
    }
    this.log(`Uploaded "${file.name}" to bucket "${args.bucket}" (${bytes} bytes)`);
  }

  // Reads the file after the checks that need no request.
  private localFile(localPath: string): UploadFile {
    const absolute = path.resolve(process.cwd(), localPath);
    const name = path.basename(absolute);
    let bytes: Buffer | undefined;
    try {
      if (fs.statSync(absolute).isFile()) bytes = fs.readFileSync(absolute);
    } catch (error) {
      this.error(`Could not read the local file "${localPath}" (${errorCode(error)}).`);
    }
    if (!bytes) this.error(`"${localPath}" is not a regular file.`);
    // The server decodes the name a second time, so "%20" would select a different name.
    if (/[%\\\p{Cc}]/u.test(name)) {
      this.error(
        `The file name ${JSON.stringify(name)} contains "%", a backslash or a control character. Rename the file, then upload it.`
      );
    }
    // lookup() reads a name without a dot as an extension.
    const contentType = (path.extname(name) && lookup(name)) || "application/octet-stream";
    return { name, contentType, bytes };
  }

  private async send(
    target: LinkedStorageTarget,
    bucketId: string,
    file: UploadFile,
    attempt: UploadAttempt
  ): Promise<StorageObject> {
    try {
      return await storageRequest(this, target, () =>
        storageApi.uploadObject(target, bucketId, file, attempt.id)
      );
    } catch (error) {
      if (!(error instanceof ApiClientError)) throw error;
      const { statusCode, message } = error;
      if (statusCode === 0 || statusCode === 408) {
        this.error("The upload did not complete. Run the same command again. The CLI continues the same attempt.");
      }
      if (message === "Upload already active") {
        this.error(`${message}. Wait 30 seconds, then run the same command again.`);
      }
      if (statusCode === 409 && CONFLICTS.has(message)) {
        this.forget(attempt);
        this.error(`${message}. Run the same command again to start a new upload.`);
      }
      throw error;
    }
  }

  // An upload without a stored attempt can make a duplicate version, so a failure stops it.
  private keepAttempt<T>(action: () => T): T {
    try {
      return action();
    } catch (error) {
      return this.error(`The CLI could not store the upload attempt (${errorCode(error)}), so it did not send the file.`);
    }
  }

  private forget(attempt: UploadAttempt): void {
    try {
      attempt.remove();
    } catch (error) {
      this.warn(`The CLI could not remove the record of this upload attempt (${errorCode(error)}).`);
    }
  }
}
