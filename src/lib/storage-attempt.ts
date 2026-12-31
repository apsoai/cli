import { createHash, randomUUID } from "crypto";
import * as fs from "fs";
import * as path from "path";
import { UUID } from "./api/storage";
import type { UploadFile } from "./api/storage";
import { ensureGlobalConfigDir, getGlobalConfigDir } from "./config";

const digest = (data: string | Buffer): string => createHash("sha256").update(data).digest("hex");

/**
 * The identifier of one upload, kept on disk until the server confirms the upload.
 * The server returns or completes the same version for a repeated identifier, so a
 * second run after an interruption makes no duplicate version.
 */
export class UploadAttempt {
  id = "";
  /** True when an earlier or parallel run made the identifier. */
  existing = false;

  private readonly record: string;

  private constructor(record: string) {
    this.record = record;
  }

  static start(bucketId: string, file: UploadFile, userId: string): UploadAttempt {
    const key = digest(JSON.stringify([bucketId, file.name, file.contentType, digest(file.bytes), userId]));
    const dir = path.join(getGlobalConfigDir(), "storage-uploads");
    ensureGlobalConfigDir();
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const attempt = new UploadAttempt(path.join(dir, key));
    // A link fails if the record exists, so two parallel runs use one identifier.
    if (!attempt.publish((temporary) => attempt.linkRecord(temporary))) attempt.replace();
    return attempt;
  }

  // Changes to a new identifier, or to the one that a parallel run already stored.
  replace(): void {
    const stored = this.read();
    if (stored && stored !== this.id) {
      this.id = stored;
      this.existing = true;
      return;
    }
    this.publish((temporary) => {
      fs.renameSync(temporary, this.record);
      return true;
    });
  }

  // Removes the record, unless a parallel run already stored a different identifier.
  remove(): void {
    if (this.read() === this.id) fs.rmSync(this.record, { force: true });
  }

  // Writes a new identifier to a temporary file, so a record is never incomplete.
  private publish(move: (temporary: string) => boolean): boolean {
    const id = randomUUID();
    const temporary = `${this.record}.${id}`;
    try {
      fs.writeFileSync(temporary, id, { flag: "wx", mode: 0o600 });
      if (!move(temporary)) return false;
    } finally {
      fs.rmSync(temporary, { force: true });
    }
    this.id = id;
    this.existing = false;
    return true;
  }

  private linkRecord(temporary: string): boolean {
    try {
      fs.linkSync(temporary, this.record);
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
      throw error;
    }
  }

  private read(): string | null {
    try {
      const id = fs.readFileSync(this.record).toString();
      return UUID.test(id) ? id : null;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    }
  }
}
