import { Args, Flags } from "@oclif/core";
import { randomUUID } from "crypto";
import * as fs from "fs";
import * as path from "path";
import { Readable, Transform } from "stream";
import { pipeline } from "stream/promises";
import type { ReadableStream } from "stream/web";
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

const LINK_SECONDS = 60;
const IDLE_LIMIT_MS = 30_000;

// Has a fixed message only: the text of a fetch error can contain the link.
class DownloadError extends Error {
  constructor(message: string, readonly exit = 1) {
    super(message);
  }
}

const INTERRUPTED = "The download stopped before the end. Run the command again.";

function refusal(status: number): string {
  if (status >= 300 && status < 400) {
    return `The platform server sent a redirect (status ${status}). The CLI does not follow it.`;
  }
  if (status >= 400 && status < 500) {
    return `The platform server refused the download, or its link expired (status ${status}). Run the command again.`;
  }
  return `The platform server could not send the file (status ${status}). Try again later.`;
}

// The byte count that the response must have, or null when nothing gives it.
function expectedBytes(size: number | null, headers: Headers): number | null {
  if (size !== null) return size;
  const length = headers.get("content-length");
  return length && /^\d+$/.test(length) && !headers.has("content-encoding") ? Number(length) : null;
}

// Writes the link's bytes to a temporary file, then moves it to the destination,
// so an existing file stays until the download is complete.
async function saveLink(url: string, size: number | null, destination: string): Promise<number> {
  const controller = new AbortController();
  const temporary = path.join(path.dirname(destination), `.apso-download-${randomUUID()}`);
  // The first cause to stop the download. The abort makes later errors that say less.
  let stopped: DownloadError | undefined;
  const stop = (message: string, exit?: number): DownloadError => {
    stopped ??= new DownloadError(message, exit);
    controller.abort();
    return stopped;
  };
  const onInterrupt = () => {
    stop("You stopped the download.", 130);
  };
  const onTerminate = () => {
    stop("A signal stopped the download.", 143);
  };
  const idle = setTimeout(() => {
    stop("The download stopped because no data arrived for 30 seconds.");
  }, IDLE_LIMIT_MS);
  process.on("SIGINT", onInterrupt);
  process.on("SIGTERM", onTerminate);
  try {
    const response = await storageApi.openLink(url, controller.signal);
    idle.refresh();
    if (response.status !== 200) throw stop(refusal(response.status));

    const expected = expectedBytes(size, response.headers);
    let bytes = 0;
    const counter = new Transform({
      transform(chunk: Buffer, _encoding, done) {
        idle.refresh();
        bytes += chunk.length;
        if (expected !== null && bytes > expected) {
          done(stop(`The platform server sent more than the expected ${expected} bytes.`));
          return;
        }
        done(null, chunk);
      },
    });
    const source = response.body ? Readable.fromWeb(response.body as ReadableStream) : Readable.from([]);
    const output = fs.createWriteStream(temporary, { flags: "wx" });
    const closed = new Promise<void>((resolve) => {
      output.once("close", () => resolve());
    });
    try {
      await pipeline(source, counter, output, { signal: controller.signal });
    } finally {
      // pipeline can reject before the file closes, and an open file can appear again after its removal.
      await closed;
    }
    if (stopped) throw stopped;
    if (expected !== null && bytes !== expected) throw stop(INTERRUPTED);
    // Synchronous, so no signal can arrive between the check above and the end of the move.
    fs.renameSync(temporary, destination);
    return bytes;
  } catch (error) {
    await fs.promises.rm(temporary, { force: true }).catch(() => {
      // The cause of the failed download is more useful than this error.
    });
    if (stopped) throw stopped;
    // Only a file system error has a syscall here: fetch puts a socket error in its cause.
    const { syscall, code } = error as NodeJS.ErrnoException;
    throw new DownloadError(syscall ? `Could not write "${destination}" (${code}).` : INTERRUPTED);
  } finally {
    clearTimeout(idle);
    process.off("SIGINT", onInterrupt);
    process.off("SIGTERM", onTerminate);
  }
}

export default class StorageDownload extends BaseCommand {
  static description = "Download a stored file of the linked service";

  static examples = [
    `$ apso storage download invoices 2026/january.pdf`,
    `$ apso storage download invoices 2026/january.pdf --out copy.pdf --yes`,
    `$ apso storage download invoices 2026/january.pdf --env staging --tenant acme --json`,
  ];

  static args = {
    bucket: Args.string({ description: "Bucket name", required: true }),
    file: Args.string({ description: "File name in the bucket", required: true }),
  };

  static flags = {
    out: Flags.string({ description: "Local path to write (default: the last part of the file name)" }),
    env: envFlag,
    tenant: tenantFlag,
    yes: Flags.boolean({ char: "y", description: "Replace an existing local file without a prompt", default: false }),
    json: Flags.boolean({ description: "Output as JSON", default: false }),
  };

  async run(): Promise<void> {
    const { args, flags } = await this.parse(StorageDownload);
    const { destination, exists } = this.localPath(args.file, flags.out);
    const question = `Replace the local file "${destination}"?`;
    // A prompt would break the JSON output.
    if (exists && flags.json && !flags.yes) this.error(`${question} Pass --yes to proceed.`);

    const target = await storageTarget(this, flags);
    if (!flags.json) logTarget(this, target);
    const { bucketId, object } = await findStoredFile(this, target, args.bucket, args.file);
    // The link expires after 60 seconds, so no prompt can come after the request for it.
    if (exists && !(await confirmOrExit(this, flags.yes, question))) {
      this.log("Cancelled.");
      return;
    }
    const url = await storageRequest(this, target, () =>
      storageApi.createLink(target, bucketId, object, LINK_SECONDS)
    );
    let bytes: number;
    try {
      bytes = await saveLink(url, object.size, destination);
    } catch (error) {
      if (error instanceof DownloadError) this.error(error.message, { exit: error.exit });
      throw error;
    }
    if (flags.json) {
      logJson(this, target, { bucket: args.bucket, file: object.name, path: destination, bytes });
      return;
    }
    this.log(`Saved ${destination} (${bytes} bytes)`);
  }

  // The absolute path to write, after the checks that need no request.
  private localPath(file: string, out?: string): { destination: string; exists: boolean } {
    const name = out ?? file.slice(file.lastIndexOf("/") + 1);
    if (out === undefined && (["", ".", ".."].includes(name) || name.includes("\\") || name.includes("\0"))) {
      this.error("The file name does not end with a plain local file name. Add --out with a local path.");
    }
    const destination = path.resolve(process.cwd(), name);
    try {
      if (!fs.statSync(path.dirname(destination), { throwIfNoEntry: false })?.isDirectory()) {
        this.error(`The directory of "${name}" does not exist.`);
      }
      // lstat also finds a link with no target, which the download would replace.
      const entry =
        fs.statSync(destination, { throwIfNoEntry: false }) ??
        fs.lstatSync(destination, { throwIfNoEntry: false });
      if (name.endsWith("/") || entry?.isDirectory()) {
        this.error(`"${name}" is a directory. Add --out with the path of a file.`);
      }
      if (entry && !entry.isFile() && !entry.isSymbolicLink()) this.error(`"${name}" is not a regular file.`);
      return { destination, exists: Boolean(entry) };
    } catch (error) {
      const { syscall, code } = error as NodeJS.ErrnoException;
      if (syscall) this.error(`Could not read the local path "${name}" (${code}).`);
      throw error;
    }
  }
}
