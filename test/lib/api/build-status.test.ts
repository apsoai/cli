import { describe, expect, it } from "@jest/globals";
import { toBuildStatus } from "../../../src/lib/api/services";

describe("toBuildStatus (#357)", () => {
  it('[357.7] maps "new" and empty build_status values to "undeployed" in toBuildStatus', () => {
    const newResult = toBuildStatus("100", "new");
    expect(newResult.status).toBe("undeployed");
    expect(newResult.completedAt).toBeUndefined();

    const emptyResult = toBuildStatus("100", "");
    expect(emptyResult.status).toBe("undeployed");
    expect(emptyResult.completedAt).toBeUndefined();
  });

  it('[357.8] maps uppercase "NEW", null, and undefined build_status values to "undeployed"', () => {
    expect(toBuildStatus("100", "NEW").status).toBe("undeployed");
    expect(toBuildStatus("100", null).status).toBe("undeployed");
    // eslint-disable-next-line unicorn/no-useless-undefined -- exercising the undefined build_status case
    expect(toBuildStatus("100", undefined).status).toBe("undeployed");
  });

  it('[357.9] keeps "ready", "failed", "error", and active build_status mappings unchanged in toBuildStatus', () => {
    const updatedAt = "2026-01-01T00:00:00.000Z";

    const readyResult = toBuildStatus("100", "ready", updatedAt);
    expect(readyResult.status).toBe("success");
    expect(readyResult.completedAt).toBe(updatedAt);

    const failedResult = toBuildStatus("100", "failed", updatedAt);
    expect(failedResult.status).toBe("failed");
    expect(failedResult.completedAt).toBe(updatedAt);

    const errorResult = toBuildStatus("100", "error", updatedAt);
    expect(errorResult.status).toBe("failed");
    expect(errorResult.completedAt).toBe(updatedAt);

    const buildingResult = toBuildStatus("100", "TriggeringCodeBuild");
    expect(buildingResult.status).toBe("building");
    expect(buildingResult.completedAt).toBeUndefined();
  });
});
