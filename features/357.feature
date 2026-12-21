@issue-357
Feature: Report undeployed services in apso status and apso logs
  As a developer who creates a new service with the Apso CLI
  I want apso status and apso logs to report that the service is not deployed yet
  So that I do not wait for a build that does not exist

  @api @smoke @positive
  Scenario: [357.1] Report an undeployed service in apso status when build_status is "new"
    Given valid CLI credentials are stored
    And "APSO_WORKSPACE_ID" is unset
    And the project link has workspaceId "42", workspaceSlug "932b7e38", serviceId "100", and serviceSlug "cli-audit-ts"
    And GET "/api/services" returns service "cli-audit-ts" with id "100" and build_status "new"
    And GET "/api/services/100" returns service "cli-audit-ts" with id "100" and build_status "new"
    And GET "/api/github/connections" returns no connections
    When I run "apso status"
    Then the CLI logs "\nService is not deployed yet. Run 'apso deploy' to deploy it."
    And the CLI does not log "Latest build:"
    And the CLI does not log "  Status: pending"

  @api @smoke @positive
  Scenario: [357.2] Report an undeployed service in apso logs when build_status is "new"
    Given valid CLI credentials are stored
    And "APSO_WORKSPACE_ID" is unset
    And the project link has workspaceId "42", workspaceSlug "932b7e38", serviceId "100", and serviceSlug "cli-audit-ts"
    And GET "/api/services" returns service "cli-audit-ts" with id "100" and build_status "new"
    And GET "/api/services/100" returns service "cli-audit-ts" with id "100" and build_status "new"
    When I run "apso logs"
    Then the CLI logs "Service is not deployed yet. Run 'apso deploy' to deploy it."
    And the CLI does not log "Build: 100"
    And the CLI does not log "Build is still in progress. Try again when it completes."

  @api @critical @edge-case
  Scenario: [357.3] Report an undeployed service in apso status and apso logs when build_status is empty
    Given valid CLI credentials are stored
    And "APSO_WORKSPACE_ID" is unset
    And the project link has workspaceId "42", workspaceSlug "932b7e38", serviceId "100", and serviceSlug "cli-audit-ts"
    And GET "/api/services" returns service "cli-audit-ts" with id "100" and build_status ""
    And GET "/api/services/100" returns service "cli-audit-ts" with id "100" and build_status ""
    And GET "/api/github/connections" returns no connections
    When I run "apso status"
    Then the CLI logs "\nService is not deployed yet. Run 'apso deploy' to deploy it."
    And the CLI does not log "Latest build:"
    When I run "apso logs"
    Then the CLI logs "Service is not deployed yet. Run 'apso deploy' to deploy it."
    And the CLI does not log "Build is still in progress. Try again when it completes."

  @api @critical @negative
  Scenario: [357.4] Report an undeployed service in apso logs with a build id when build_status is "new"
    Given valid CLI credentials are stored
    And "APSO_WORKSPACE_ID" is unset
    And the project link has workspaceId "42", workspaceSlug "932b7e38", serviceId "100", and serviceSlug "cli-audit-ts"
    And GET "/api/services/100" returns service "cli-audit-ts" with id "100" and build_status "new"
    When I run "apso logs 100"
    Then the CLI logs "Service is not deployed yet. Run 'apso deploy' to deploy it."
    And the CLI does not log "Build: 100"
    And the CLI does not log "Build is still in progress. Try again when it completes."

  @api @critical @negative
  Scenario: [357.5] Show build progress text in apso logs for an active build
    Given valid CLI credentials are stored
    And "APSO_WORKSPACE_ID" is unset
    And the project link has workspaceId "42", workspaceSlug "932b7e38", serviceId "100", and serviceSlug "cli-audit-ts"
    And GET "/api/services" returns service "cli-audit-ts" with id "100" and build_status "TriggeringCodeBuild"
    And GET "/api/services/100" returns service "cli-audit-ts" with id "100" and build_status "TriggeringCodeBuild"
    When I run "apso logs"
    Then the CLI logs "Build: 100"
    And the CLI logs "Status: building"
    And the CLI logs "No logs available."
    And the CLI logs "Build is still in progress. Try again when it completes."
    And the CLI does not log "Service is not deployed yet. Run 'apso deploy' to deploy it."

  @api @regression @positive
  Scenario: [357.6] Show latest build details in apso status for a deployed service
    Given valid CLI credentials are stored
    And "APSO_WORKSPACE_ID" is unset
    And the project link has workspaceId "42", workspaceSlug "932b7e38", serviceId "100", and serviceSlug "cli-audit-ts"
    And GET "/api/services" returns service "cli-audit-ts" with id "100" and build_status "Ready"
    And GET "/api/services/100" returns service "cli-audit-ts" with id "100" and build_status "Ready"
    And GET "/api/github/connections" returns no connections
    When I run "apso status"
    Then the CLI logs "Latest build:"
    And the CLI logs "  ID: 100"
    And the CLI logs "  Status: success"
    And the CLI does not log "Service is not deployed yet. Run 'apso deploy' to deploy it."

  @api @smoke @positive
  Scenario: [357.7] Map "new" and empty build_status values to "undeployed" in toBuildStatus
    When I call toBuildStatus with serviceId "100" and buildStatus "new"
    Then the returned status is "undeployed"
    And the returned completedAt is undefined
    When I call toBuildStatus with serviceId "100" and buildStatus ""
    Then the returned status is "undeployed"
    And the returned completedAt is undefined

  @api @regression @edge-case
  Scenario: [357.8] Map uppercase "NEW", null, and undefined build_status values to "undeployed"
    When I call toBuildStatus with serviceId "100" and buildStatus "NEW"
    Then the returned status is "undeployed"
    When I call toBuildStatus with serviceId "100" and buildStatus null
    Then the returned status is "undeployed"
    When I call toBuildStatus with serviceId "100" and buildStatus undefined
    Then the returned status is "undeployed"

  @api @regression @edge-case
  Scenario: [357.9] Keep "ready", "failed", "error", and active build_status mappings unchanged in toBuildStatus
    When I call toBuildStatus with serviceId "100" and buildStatus "ready" and updatedAt "2026-01-01T00:00:00.000Z"
    Then the returned status is "success"
    And the returned completedAt is "2026-01-01T00:00:00.000Z"
    When I call toBuildStatus with serviceId "100" and buildStatus "failed" and updatedAt "2026-01-01T00:00:00.000Z"
    Then the returned status is "failed"
    And the returned completedAt is "2026-01-01T00:00:00.000Z"
    When I call toBuildStatus with serviceId "100" and buildStatus "error" and updatedAt "2026-01-01T00:00:00.000Z"
    Then the returned status is "failed"
    And the returned completedAt is "2026-01-01T00:00:00.000Z"
    When I call toBuildStatus with serviceId "100" and buildStatus "TriggeringCodeBuild"
    Then the returned status is "building"
    And the returned completedAt is undefined
