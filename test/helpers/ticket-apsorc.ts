import * as fs from "fs";
import * as os from "os";
import * as path from "path";

/** A version 2 .apsorc with one Ticket entity, for the field shorthand tests (apsoai/cli#296). */
export const ticketApsorc = (fields: unknown[], entity: Record<string, unknown> = {}) => ({
  version: 2,
  rootFolder: "src",
  apiType: "Rest",
  entities: [{ name: "Ticket", created_at: true, updated_at: true, fields, ...entity }],
  relationships: [],
});

/** Writes the .apsorc into a new temporary project directory and returns the directory. */
export const ticketProject = (apsorc: unknown): string => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "apso-ticket-"));
  fs.writeFileSync(path.join(dir, ".apsorc"), JSON.stringify(apsorc, null, 2));
  return dir;
};
