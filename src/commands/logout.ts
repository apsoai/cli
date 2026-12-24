import { Flags } from "@oclif/core";
import BaseCommand from "../lib/base-command";
import { credentials, globalConfig } from "../lib/config";
import { authApi } from "../lib/api";

export default class Logout extends BaseCommand {
  static description = "Log out from the Apso platform";

  static examples = [
    "$ apso logout",
  ];

  static flags = {
    help: Flags.help({ char: "h" }),
  };

  async run(): Promise<void> {
    await this.parse(Logout);

    // Only the stored login is ended. APSO_TOKEN belongs to the CI job that set it.
    const creds = credentials.readStored();
    if (!creds) {
      this.log("Not logged in.");
      return;
    }

    const email = creds.user.email || "unknown";

    // Revoke the session on the platform. A failure must not stop the local clear.
    let revoked = true;
    try {
      await authApi.logout(creds);
    } catch {
      revoked = false;
    }

    // A separate login can finish while the revoke request is in flight.
    const current = credentials.readStored();
    if (current && current.tokens.accessToken !== creds.tokens.accessToken) {
      if (revoked) {
        this.log(`Logged out from ${email}. Current login kept.`);
      } else {
        this.warn("Platform session not revoked. Current login kept.");
      }
      return;
    }

    // Clear local credentials and active workspace selection so a subsequent
    // login never silently reuses the previous account's workspace.
    credentials.clear();
    globalConfig.clearActiveWorkspace();

    if (!revoked) {
      this.warn("Platform session not revoked. Local credentials cleared.");
    }

    this.log(`Logged out from ${email}`);
  }
}
