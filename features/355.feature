@issue-355
Feature: Include the undeployed production row in apso env list JSON output
  As a developer or script that runs apso env list
  I want JSON output to contain the same environment rows as text output
  So that automation sees production before the first deploy

  Background:
    Given valid CLI credentials are stored
    And "APSO_WORKSPACE_ID" is unset

  @api @smoke @positive
  Scenario: [355.1] Include the production row in JSON when no deployment rows exist
    Given the project link has workspaceId "42", workspaceSlug "932b7e38", serviceId "100", and serviceSlug "cli-audit-ts"
    And GET "/api/services" returns service "cli-audit-ts" with id "100" and no base_url
    And GET "/api/services/100/deployments" returns no deployment rows
    When I run "apso env list --json" and "apso env list"
    Then the JSON output is a 1-item array with id "", environment "production", and status "not deployed yet"
    And the text output prints 1 environment row: "production  not deployed yet      -"
    And the text output contains the line "No staging environment. Add one with 'apso env add staging'."
    And the JSON items match the text environment rows in count and order

  @api @critical @positive
  Scenario: [355.2] Return the same production and staging rows in JSON and text
    Given the project link has workspaceId "42", workspaceSlug "932b7e38", serviceId "100", and serviceSlug "cli-audit-ts"
    And GET "/api/services" returns service "cli-audit-ts" with id "100" and no base_url
    And GET "/api/services/100/deployments" returns:
      | id | environment_type | deployment_status | build_status | deployment_url        |
      | 1  | production       | active            | Ready        | https://p.example.com |
      | 2  | staging          | deploying         | Building     | https://s.example.com |
    When I run "apso env list --json" and "apso env list"
    Then the JSON output is a 2-item array with environments "production" and "staging"
    And JSON item 0 has id "1", environment "production", status "active", buildStatus "Ready", and url "https://p.example.com"
    And JSON item 1 has id "2", environment "staging", status "deploying", buildStatus "Building", and url "https://s.example.com"
    And the text output prints 2 environment rows: "production  Ready                 https://p.example.com" and "staging     Building              https://s.example.com"
    And the text output does not contain "No staging environment."
    And the JSON items match the text environment rows in count and order

  @api @critical @edge-case
  Scenario: [355.3] Include the production row in JSON when only staging exists
    Given the project link has workspaceId "42", workspaceSlug "932b7e38", serviceId "100", and serviceSlug "cli-audit-ts"
    And GET "/api/services" returns service "cli-audit-ts" with id "100" and no base_url
    And GET "/api/services/100/deployments" returns:
      | id | environment_type | deployment_status | build_status | deployment_url        |
      | 2  | staging          | active            | Ready        | https://s.example.com |
    When I run "apso env list --json" and "apso env list"
    Then the JSON output is a 2-item array with environments "production" and "staging"
    And JSON item 0 has id "", environment "production", and status "not deployed yet"
    And JSON item 1 has id "2", environment "staging", status "active", buildStatus "Ready", and url "https://s.example.com"
    And the text output prints 2 environment rows: "production  not deployed yet      -" and "staging     Ready                 https://s.example.com"
    And the text output does not contain "No staging environment."
    And the JSON items match the text environment rows in count and order

  @api @regression @negative
  Scenario: [355.4] Exit with an error when the project is not linked
    Given the project has no link
    When I run "apso env list --json"
    Then the CLI exits with code 2
    And the error message equals "Project not linked. Run 'apso link' first."
    And the CLI sends no HTTP request

  @api @regression @edge-case
  Scenario: [355.5] Preserve API row order when staging appears before production
    Given the project link has workspaceId "42", workspaceSlug "932b7e38", serviceId "100", and serviceSlug "cli-audit-ts"
    And GET "/api/services" returns service "cli-audit-ts" with id "100" and no base_url
    And GET "/api/services/100/deployments" returns:
      | id | environment_type | deployment_status | build_status | deployment_url        |
      | 2  | staging          | active            | Ready        | https://s.example.com |
      | 1  | production       | active            | Ready        | https://p.example.com |
    When I run "apso env list --json" and "apso env list"
    Then the JSON output is a 2-item array with environments "staging" and "production"
    And JSON item 0 has id "2", environment "staging", status "active", buildStatus "Ready", and url "https://s.example.com"
    And JSON item 1 has id "1", environment "production", status "active", buildStatus "Ready", and url "https://p.example.com"
    And the text output prints 2 environment rows: "staging     Ready                 https://s.example.com" and "production  Ready                 https://p.example.com"
    And the text output does not contain "No staging environment."
    And the JSON items match the text environment rows in count and order
