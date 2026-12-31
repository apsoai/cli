// The storage API stub is part of the CLI (src/lib/access/storage-stub.ts), so
// `apso test access` has it too. Run `npm run build` first.
import stub from "../dist/lib/access/storage-stub.js";

export const { applicationClaims, startStorageStub } = stub;
