@issue-435
Feature: Resolve UUID entity paths with the TypeScript generator directory name
  As a developer running apso doctor on a generated TypeScript project
  I want checkPkStrategy to look in the exact entity name directory under autogen
  So that generated camelCase and PascalCase UUID entities do not emit false missing-file warnings

  Background:
    Given a temporary TypeScript project with rootFolder "src"

  @api @smoke @positive
  Scenario: [435.1] Pass when a camelCase UUID entity file exists at the generator path
    Given the entity "oauthClient" has primaryKeyType "uuid"
    And the file "src/autogen/oauthClient/oauthClient.entity.ts" exists with "@PrimaryGeneratedColumn(\"uuid\")"
    When checkPkStrategy runs on the project context
    Then checkPkStrategy returns 0 findings

  @api @critical @negative
  Scenario: [435.2] Warn when a camelCase UUID entity file is absent at the generator path
    Given the entity "oauthClient" has primaryKeyType "uuid"
    And the file "src/autogen/oauthClient/oauthClient.entity.ts" does not exist
    When checkPkStrategy runs on the project context
    Then checkPkStrategy returns 1 finding
    And the finding has check "pk-strategy" and severity "warning" and entity "oauthClient"
    And the finding has file "src/autogen/oauthClient/oauthClient.entity.ts"
    And the finding message contains "not found"

  @api @critical @negative
  Scenario: [435.3] Report an error when a camelCase UUID entity file uses @PrimaryColumn()
    Given the entity "oauthClient" has primaryKeyType "uuid"
    And the file "src/autogen/oauthClient/oauthClient.entity.ts" exists with "@PrimaryColumn({ type: \"uuid\" })"
    When checkPkStrategy runs on the project context
    Then checkPkStrategy returns 1 finding
    And the finding has check "pk-strategy" and severity "error" and entity "oauthClient"
    And the finding has file "src/autogen/oauthClient/oauthClient.entity.ts"
    And the finding message contains "@PrimaryColumn()"

  @api @regression @edge-case
  Scenario: [435.4] Check a PascalCase UUID entity file at its exact-case generator directory
    Given the entity "Order" has primaryKeyType "uuid"
    And the file "src/autogen/Order/Order.entity.ts" exists with "@PrimaryGeneratedColumn(\"uuid\")"
    When checkPkStrategy runs on the project context
    Then checkPkStrategy returns 0 findings

  @api @regression @edge-case
  Scenario: [435.5] Ignore a camelCase UUID entity file placed only in the snake_case directory
    Given the entity "oauthClient" has primaryKeyType "uuid"
    And the file "src/autogen/oauth_client/oauthClient.entity.ts" exists with "@PrimaryGeneratedColumn(\"uuid\")"
    And the file "src/autogen/oauthClient/oauthClient.entity.ts" does not exist
    When checkPkStrategy runs on the project context
    Then checkPkStrategy returns 1 finding
    And the finding has check "pk-strategy" and severity "warning" and entity "oauthClient"
    And the finding has file "src/autogen/oauthClient/oauthClient.entity.ts"
    And the finding message contains "not found"
