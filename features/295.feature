@issue-295
Feature: The CLI refuses two entities that share a table or differ only by letter case
  As a developer generating an Apso service with the CLI
  I want apso schema validate, apso schema lint, the MCP lint tool and apso generate to fail on entities Member and member
  So that apso generate never writes one entity's code over another's

  @e2e @critical @negative
  Scenario: [295.1] apso schema validate --local fails on entities Member and member
    Given a project directory with a version 2 .apsorc that has entities "Member" and "member"
    When I run "apso schema validate --local"
    Then the command fails
    And the output contains "ENTITY_TABLE_COLLISION"
    And the output names the entities "Member" and "member"

  @api @critical @negative
  Scenario: [295.2] parseApsorcV2 throws ApsorcNamingError with code ENTITY_TABLE_COLLISION on entities Member and member
    Given a version 2 .apsorc with entities "Member" and "member"
    When parseApsorcV2 runs on it
    Then it throws an ApsorcNamingError
    And the error has code "ENTITY_TABLE_COLLISION" and entity "member"
    And the error message names the entities "Member" and "member" and the table "member"

  @e2e @critical @negative
  Scenario: [295.3] apso generate stops before it writes any file when entities Member and member clash
    Given a project directory whose only file is a version 2 .apsorc with language "typescript" and entities "Member" and "member"
    When I run "apso generate --skip-format"
    Then the command fails with an ApsorcNamingError whose code is "ENTITY_TABLE_COLLISION"
    And the project directory still contains only the .apsorc file
    And the .apsorc file is byte for byte unchanged

  @e2e @smoke @positive
  Scenario: [295.4] Entities Member and TeamMember with different table names validate and generate
    Given a project directory with a version 2 .apsorc with language "typescript" and entities "Member" and "TeamMember"
    When I run "apso schema validate --local"
    Then the output contains "Validation passed."
    When I run "apso generate --skip-format" in the same directory
    Then the file "src/autogen/Member/Member.entity.ts" exists
    And the file "src/autogen/TeamMember/TeamMember.entity.ts" exists

  @api @regression @edge-case
  Scenario: [295.5] Entities Member and TeamMember with table "member" are reported as a table clash
    Given a version 2 .apsorc with entities "Member" and "TeamMember"
    And "TeamMember" sets "table" to "member"
    When parseApsorcV2 runs on it
    Then it throws an ApsorcNamingError with code "ENTITY_TABLE_COLLISION" and entity "TeamMember"
    And the error message names the entities "Member" and "TeamMember" and the table "member"

  @api @regression @edge-case
  Scenario: [295.6] Entities Member and member still clash when member sets its own table
    Given a version 2 .apsorc with entities "Member" and "member"
    And "member" sets "table" to "member_alt"
    When parseApsorcV2 runs on it
    Then it throws an ApsorcNamingError with code "ENTITY_TABLE_COLLISION" and entity "member"

  @api @regression @security
  Scenario: [295.7] Every lockfile installs a @apso/schema-tools release that has the rule
    When I read package.json, npm-shrinkwrap.json and bun.lock
    Then package.json depends on "@apso/schema-tools" at "^0.3.1"
    And npm-shrinkwrap.json resolves "node_modules/@apso/schema-tools" to a version at or above "0.3.0"
    And bun.lock resolves "@apso/schema-tools" to the same version as npm-shrinkwrap.json

  @api @regression @negative
  Scenario: [295.8] apso schema lint fails on entities Member and member and leaves .apsorc unchanged
    Given a project directory with a version 2 .apsorc that has entities "Member" and "member"
    When I run "apso schema lint"
    Then the command exits with code 1
    And the output contains "ENTITY_TABLE_COLLISION"
    And the .apsorc file is byte for byte unchanged

  @api @regression @negative
  Scenario: [295.9] The MCP lint_schema tool reports ENTITY_TABLE_COLLISION on entities Member and member
    Given a version 2 .apsorc file with entities "Member" and "member"
    When applySchemaToolToFile runs "lint_schema" on that file
    Then the result has lint errorCount 1
    And the lint report contains "ENTITY_TABLE_COLLISION"
    And the result has saved false
