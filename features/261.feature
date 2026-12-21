@issue-261
Feature: Login-required apso init writes service identity to .apsorc
  As a developer who creates an Apso service with the CLI
  I want apso init to register every new service and record its identity in .apsorc
  So that each generated service can report its name and ids at startup

  @api @smoke @positive
  Scenario: [261.1] Create a project with "apso init" when APSO_TOKEN is set
    Given no credentials file exists
    And APSO_TOKEN is "tok-261"
    And the active workspace is "my-team" with id "7"
    And servicesApi.create returns a service with slug "my-api" and id "42"
    When I run "apso init --name my-api --language typescript"
    Then the command exits with code 0
    And servicesApi.create is called 1 time with workspace id "7" and name "my-api"
    And the file "my-api/.apso/link.json" has "serviceId" equal to "42"

  @api @critical @positive
  Scenario: [261.2] Write serviceName, serviceId and workspaceId into .apsorc after "apso init"
    Given APSO_TOKEN is "tok-261"
    And the active workspace is "my-team" with id "7"
    And servicesApi.create returns a service with slug "my-api" and id "42"
    When I run "apso init --name my-api --language typescript"
    And servicesApi.create returns the name "My API" for that service
    Then the keys of "my-api/.apsorc" start with "version", "serviceName", "serviceId", "workspaceId"
    And "my-api/.apsorc" has "serviceName" equal to "my-api"
    And "my-api/.apsorc" has "serviceId" equal to "42"
    And "my-api/.apsorc" has "workspaceId" equal to "7"

  @api @critical @positive
  Scenario: [261.3] Write serviceName, serviceId and workspaceId into .apsorc after "apso link"
    Given a project directory with a version 2 .apsorc and no ".apso/link.json"
    And APSO_TOKEN is "tok-261"
    And workspace "my-team" has id "7"
    And servicesApi.create returns a service with name "New API", slug "new-api" and id "99"
    When I run "apso link --workspace my-team --create \"New API\""
    Then the command exits with code 0
    And ".apsorc" has "serviceName" equal to "new-api"
    And ".apsorc" has "serviceId" equal to "99"
    And ".apsorc" has "workspaceId" equal to "7"

  @api @critical @negative
  Scenario: [261.4] Refuse "apso init" without a login and without APSO_TOKEN
    Given no credentials file exists
    And APSO_TOKEN is not set
    When I run "apso init --name my-api --language typescript"
    Then the command fails
    And the error message contains "apso login"
    And the error message contains "APSO_TOKEN"
    And workspacesApi.list is not called
    And servicesApi.create is not called

  @api @critical @negative
  Scenario: [261.5] Reject the removed "--skip-platform" flag on "apso init"
    Given APSO_TOKEN is "tok-261"
    When I run "apso init --name my-api --language typescript --skip-platform"
    Then the command fails
    And the error message contains "--skip-platform"
    And servicesApi.create is not called
    And the directory "my-api" does not exist

  @api @critical @security
  Scenario Outline: [261.6] Create no project directory when "apso init" has no valid credentials
    Given the credentials file has an access token that expired at "2020-01-01T00:00:00.000Z"
    And APSO_TOKEN is <token>
    When I run "apso init --name my-api --language typescript"
    Then the command fails
    And the error message contains "apso login"
    And the directory "my-api" does not exist
    And servicesApi.create is not called

    Examples:
      | token     |
      | not set   |
      | "   "     |

  @api @critical @security
  Scenario: [261.7] Keep APSO_TOKEN off disk after "apso init"
    Given no credentials file exists
    And APSO_TOKEN is "tok-261-secret"
    And the active workspace is "my-team" with id "7"
    And servicesApi.create returns a service with slug "my-api" and id "42"
    When I run "apso init --name my-api --language typescript"
    Then the credentials file does not exist
    And no file under "my-api" contains "tok-261-secret"

  @api @regression @edge-case
  Scenario: [261.8] Replace existing identity keys in .apsorc and do not duplicate them
    Given a .apsorc with version 2, serviceName "old", serviceId "1" and 4-space indent
    When writeApsorcIdentity writes serviceName "my-api", serviceId "42" and workspaceId "7"
    Then it returns true
    And ".apsorc" has "serviceName" equal to "my-api"
    And ".apsorc" has 1 "serviceName" key
    And every key line in ".apsorc" keeps the 4-space indent
    And ".apsorc" keeps its "entities" value

  @api @regression @edge-case
  Scenario: [261.9] Leave a missing or non-JSON .apsorc unchanged
    Given a project directory with no .apsorc
    And a second project directory whose .apsorc contains "not json"
    When writeApsorcIdentity runs on each directory
    Then it returns false for each directory
    And the first directory has no .apsorc
    And the second .apsorc still contains "not json"

  @api @regression @positive
  Scenario: [261.10] Run "apso generate" in an existing project without a login
    Given a project directory with a version 2 .apsorc with language "typescript" and entity "Widget"
    And no credentials file exists
    And APSO_TOKEN is not set
    When I run "apso generate --skip-format"
    Then the command exits with code 0
    And the file "src/autogen/Widget/Widget.entity.ts" exists

  @api @regression @edge-case
  Scenario: [261.11] Accept the identity keys in apsorc.schema.json and in "apso schema validate"
    Given a version 2 .apsorc with serviceName "my-api", serviceId "42", workspaceId "7" and entity "Widget"
    When apsorc.schema.json validates that .apsorc
    And I run "apso schema validate" on that .apsorc
    Then apsorc.schema.json reports 0 errors
    And "apso schema validate" exits with code 0

  @api @regression @edge-case
  Scenario: [261.12] Keep the "--schema" entities and add identity on "apso init --schema"
    Given APSO_TOKEN is "tok-261"
    And the active workspace is "my-team" with id "7"
    And servicesApi.create returns a service with slug "my-api" and id "42"
    And a file "imported.apsorc" with version 2 and entity "Invoice"
    When I run "apso init --name my-api --language typescript --schema imported.apsorc"
    Then "my-api/.apsorc" has entity "Invoice"
    And "my-api/.apsorc" has "serviceId" equal to "42"

  @api @regression @positive
  Scenario: [261.13] Write identity into .apsorc after "apso init" clones a platform service
    Given APSO_TOKEN is "tok-261"
    And the user picks "Clone an existing project", workspace id "7" and service slug "shop-api" with id "55"
    And the cloned project has a version 2 .apsorc
    When I run "apso init" in interactive mode
    Then "shop-api/.apsorc" has "serviceName" equal to "shop-api"
    And "shop-api/.apsorc" has "serviceId" equal to "55"
    And "shop-api/.apsorc" has "workspaceId" equal to "7"

  @e2e @regression @negative
  Scenario: [261.14] Remove every "--skip-platform" use from the CLI repo
    Given the candidate commit of apsoai/cli
    When I search README.md, src, scripts, test and features for "--skip-platform"
    Then the only matches are in "features/261.feature" and in the [261.5] test
    And "scripts/scaffold-smoke.sh", "scripts/auth-smoke.mjs" and "test/commands/dev.go-e2e.test.ts" create their project without a platform call

  @api @critical @security
  Scenario: [261.15] Do not refresh, write or clear credentials when the server rejects APSO_TOKEN
    Given a saved credentials file for user "u-1"
    And APSO_TOKEN is "tok-bad"
    And the API answers every request with status 401
    When I run "apso init --name my-api --language typescript"
    Then the command fails
    And the error message contains "APSO_TOKEN"
    And no request goes to "/api/auth/cli/refresh"
    And the saved credentials file for user "u-1" is unchanged
    And no file under the config directory contains "tok-bad"

  @api @regression @negative
  Scenario: [261.16] Warn and keep .apsorc unchanged when "apso link" cannot parse it
    Given a project directory whose .apsorc has a "// comment" line before "version"
    And APSO_TOKEN is "tok-261"
    And workspace "my-team" has id "7"
    And servicesApi.get returns a service with slug "my-api" and id "42"
    When I run "apso link --workspace my-team --service my-api"
    Then the command exits with code 0
    And the output contains "serviceName"
    And the output contains "my-api"
    And the .apsorc bytes are unchanged

  @api @critical @negative
  Scenario: [261.17] Register no service when the "apso init" target directory exists
    Given APSO_TOKEN is "tok-261"
    And the active workspace is "my-team" with id "7"
    And a directory "my-api" exists in the current directory
    When I run "apso init --name my-api --language typescript"
    Then the command fails
    And the error message contains "my-api"
    And servicesApi.create is not called

  @api @regression @security
  Scenario: [261.18] Keep the install telemetry identity when APSO_TOKEN authenticates
    Given no credentials file exists
    And APSO_TOKEN is "tok-261"
    And the telemetry install id is "inst-1"
    When telemetry starts
    Then the telemetry distinctId is "inst-1"
    And posthog.alias is not called
    And the global config has no "telemetryAliasedUserId" value "token"
