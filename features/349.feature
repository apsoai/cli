@issue-349
Feature: Classify schema guard errors as user errors
  As a developer who runs apso generate
  I want schema validation failures to retain their user error classification
  So that Sentry receives unexpected failures and PostHog records command failures

  @api @smoke @positive
  Scenario: [349.1] Preserve valid generation
    Given a valid schema contains a "Project" entity
    When I generate TypeScript files
    Then the generated files contain the "Project" entity

  @api @critical @negative @security
  Scenario: [349.2] Refuse MCP exposure of an auth entity
    Given Better Auth uses "https://app.example.com/api/auth"
    And the "AccountUser" auth entity has mcp set to true
    When I call "authEntityNames"
    Then the error message starts with "AccountUser.mcp: AccountUser is an auth entity"
    And "isUserError" returns true for the error

  @api @critical @negative
  Scenario: [349.3] Classify the removed API key provider
    Given auth.provider is "api-key"
    When I call "assertSignInProvider"
    Then the error message starts with 'auth.provider "api-key" was removed.'
    And "isUserError" returns true for the error

  @api @critical @negative @security
  Scenario: [349.4] Refuse an unscoped permission grant
    Given "Project" has a direct scopeBy field
    And "RolePermission" has role and permission fields and explicit create, update and delete permissions
    And "RolePermission" has no scopeBy field
    When I call "getPermissionConfig"
    Then the error message starts with "RolePermission needs a direct scopeBy field"
    And "isUserError" returns true for the error

  @api @critical @negative
  Scenario: [349.5] Classify the missing Better Auth URL
    Given auth.provider is "better-auth"
    And auth.url is absent
    When I call "resolveJwtAuth"
    Then the error message starts with 'auth.url is required for the "better-auth" provider'
    And "isUserError" returns true for the error

  @api @critical @negative
  Scenario: [349.6] Classify the missing JWT issuer
    Given auth.provider is "jwt"
    And auth.jwt.issuer is absent
    When I call "resolveJwtAuth"
    Then the error message is 'auth.jwt.issuer is required for the "jwt" provider'
    And "isUserError" returns true for the error

  @api @critical @negative
  Scenario: [349.7] Classify permissions without auth in TypeScript generation
    Given "Project" has read permissions for "admin"
    And the schema has no auth block
    When I generate TypeScript files
    Then the error message is "permissions in .apsorc need an auth block: roles come from the signed-in caller"
    And "isUserError" returns true for the error

  @api @critical @negative
  Scenario: [349.8] Classify permissions without auth in Python generation
    Given "Project" has read permissions for "admin"
    And the schema has no auth block
    When I generate Python files
    Then the error message is "permissions in .apsorc need an auth block: roles come from the signed-in caller"
    And "isUserError" returns true for the error

  @api @critical @negative
  Scenario: [349.9] Classify permissions without auth in Go generation
    Given "Project" has read permissions for "admin"
    And the schema has no auth block
    When I generate Go files
    Then the error message is "permissions in .apsorc need an auth block: roles come from the signed-in caller"
    And "isUserError" returns true for the error

  @api @critical @negative
  Scenario: [349.10] Retain command failure telemetry for a schema error
    Given a permissions-without-auth error comes from the TypeScript generator
    And telemetry calls have test spies
    When "BaseCommand.catch" handles the error for "generate"
    Then "captureException" has zero calls
    And "capturePostHogException" receives the original error
    And "track" receives "cli_command_failed" with user_error set to true
    And "shutdownTelemetry" is called
    And the oclif error result retains the original message

  @api @regression @negative
  Scenario: [349.11] Report an unexpected internal error
    Given the error is a TypeError with message "unexpected internal failure"
    And telemetry calls have test spies
    When "BaseCommand.catch" handles the error for "generate"
    Then "isUserError" returns false for the error
    And "captureException" receives the original error
    And "track" receives "cli_command_failed" with user_error set to false
