@issue-354
Feature: Send the numeric workspace id in apso open --endpoint
  As a developer who links a project with the Apso CLI
  I want apso open --endpoint to send link.workspaceId in X-Workspace-Id
  So that the CLI resolves the service endpoint instead of failing with no active workspace

  Background:
    Given valid CLI credentials are stored
    And "APSO_WORKSPACE_ID" is unset
    And the project link has workspaceId "42", workspaceSlug "932b7e38", serviceId "100", and serviceSlug "cli-audit-ts"

  @api @smoke @positive
  Scenario: [354.1] Send link.workspaceId in X-Workspace-Id for the production endpoint
    Given GET "/api/services" returns service "cli-audit-ts" with id "100" and base_url "https://prod.example.com"
    When I run "apso open --endpoint"
    Then the GET "/api/services" request has header "X-Workspace-Id" equal to "42"
    And the CLI logs "Opening endpoint: https://prod.example.com"
    And the CLI opens "https://prod.example.com"

  @api @critical @positive
  Scenario: [354.2] Send link.workspaceId in X-Workspace-Id for the staging endpoint
    Given GET "/api/services" returns service "cli-audit-ts" with id "100" and no base_url
    And GET "/api/services/100/deployments" returns a "staging" row with deployment_url "https://staging.example.com"
    When I run "apso open --endpoint --env staging"
    Then the GET "/api/services" request has header "X-Workspace-Id" equal to "42"
    And the GET "/api/services/100/deployments" request has header "X-Workspace-Id" equal to "42"
    And the CLI logs "Opening endpoint: https://staging.example.com"
    And the CLI opens "https://staging.example.com"

  @api @critical @negative
  Scenario: [354.3] Print the deploy-first message and exit 2 when the service has no production endpoint
    Given GET "/api/services" returns service "cli-audit-ts" with id "100" and no base_url
    When I run "apso open --endpoint"
    Then the GET "/api/services" request has header "X-Workspace-Id" equal to "42"
    And the CLI exits with code 2
    And the error message equals "Service has no production endpoint. Deploy first with 'apso deploy --env production'."
    And the CLI does not open a browser URL
