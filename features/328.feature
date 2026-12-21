@issue-328
Feature: apso schema lint, apso schema validate, the MCP schema tools and apso generate refuse a check expression that names an unknown column
  As a developer who writes CHECK constraints in a .apsorc schema
  I want every CLI schema gate to fail when a check expression names a column the entity does not have
  So that apso generate never writes a migration that Postgres rejects with "column does not exist"

  Background:
    Given a version 2 .apsorc with entities "Booking" and "Room"
    And "Room" has the field "name" of type "text"
    And "Booking" has the fields "start_date" of type "date" and "end_date" of type "date"
    And a relationship "Booking" ManyToOne "Room"

  @api @smoke @positive
  Scenario: [328.1] Pass lint when every column in a check expression exists on the entity
    Given "Booking" has "checks": [{"name": "booking_dates", "expression": "end_date IS NULL OR end_date >= start_date"}]
    When lintApsorc runs on that .apsorc without fix
    Then the result has errorCount 0
    And no issue has the rule "CHECK_UNKNOWN_COLUMN"
    When parseApsorcV2 runs on it
    Then it throws no error

  @api @critical @negative
  Scenario: [328.2] apso schema lint exits 1 when a check expression names a column the entity does not have
    Given "Booking" has "checks": [{"name": "booking_dates", "expression": "finish_date >= start_date"}]
    When I run "apso schema lint" in the project directory
    Then the command exits with code 1
    And the output contains "CHECK_UNKNOWN_COLUMN"
    And the output contains "finish_date"
    And the .apsorc file is byte for byte unchanged

  @api @critical @negative
  Scenario: [328.3] apso schema validate --local fails when a check expression names a column the entity does not have
    Given a project directory with that .apsorc
    And "Booking" has "checks": [{"name": "booking_dates", "expression": "finish_date >= start_date"}]
    When I run "apso schema validate --local"
    Then the command fails
    And the output contains "CHECK_UNKNOWN_COLUMN"
    And the output contains "finish_date"

  @api @critical @negative
  Scenario: [328.4] parseApsorcV2, which apso generate runs before it writes a file, throws on a check expression with a missing column
    Given "Booking" has "checks": [{"name": "booking_dates", "expression": "finish_date >= start_date"}]
    When parseApsorcV2 runs on it
    Then it throws an ApsorcNamingError
    And the error has code "CHECK_UNKNOWN_COLUMN", entity "Booking" and field "finish_date"
    And the error message contains "apso schema lint"

  @api @regression @negative
  Scenario: [328.5] Refuse an MCP schema operation that leaves a check expression with a missing column
    Given a version 2 .apsorc file where "Booking" has "checks": [{"name": "booking_dates", "expression": "end_date >= start_date"}]
    When applySchemaToolToFile runs "rename_field" with entity "Booking", field "end_date" and newName "finish_date"
    Then the result has ok false
    And the result has saved false
    And the result message contains "CHECK_UNKNOWN_COLUMN"
    And the .apsorc file is byte for byte unchanged
    When the .apsorc file has a check expression "finish_date >= start_date" on "Booking"
    And applySchemaToolToFile runs "lint_schema" on that file
    Then the result has lint errorCount 1
    And the lint report contains "CHECK_UNKNOWN_COLUMN"

  @api @regression @edge-case
  Scenario: [328.6] Accept a relationship key column in a check expression
    Given "Booking" has "checks": [{"name": "booking_room", "expression": "\"roomId\" IS NOT NULL AND end_date >= start_date"}]
    When lintApsorc runs on that .apsorc without fix
    Then no issue has the rule "CHECK_UNKNOWN_COLUMN"
    When parseApsorcV2 runs on it
    Then it throws no error

  @api @regression @security
  Scenario: [328.7] Every lockfile installs a @apso/schema-tools release that has the check-expression rule
    When the pin test reads package.json, npm-shrinkwrap.json and bun.lock
    Then package.json pins "@apso/schema-tools" to "^0.4.3"
    And npm-shrinkwrap.json installs "@apso/schema-tools" version 0.4.3 or later
    And bun.lock installs the same "@apso/schema-tools" version as npm-shrinkwrap.json

  @api @regression @negative
  Scenario: [328.8] Report an unquoted mixed-case relationship key column and tell the user to quote it
    Given "Booking" has "checks": [{"name": "booking_room", "expression": "roomId IS NOT NULL"}]
    When lintApsorc runs on that .apsorc without fix
    Then the result has errorCount 1
    And the issue has the rule "CHECK_UNKNOWN_COLUMN", entity "Booking" and field "roomId"
    And the issue message contains "Write it as \"roomId\" in double quotes."

  @api @critical @negative
  Scenario: [328.9] apso generate stops before it writes any file when a check expression names a missing column
    Given a project directory whose only file is a version 2 .apsorc with language "typescript"
    And "Booking" has "checks": [{"name": "booking_dates", "expression": "finish_date >= start_date"}]
    When I run "apso generate --skip-format"
    Then the command fails with an ApsorcNamingError whose code is "CHECK_UNKNOWN_COLUMN"
    And the project directory still contains only the .apsorc file
    And the .apsorc file is byte for byte unchanged

  @api @regression @negative
  Scenario: [328.10] The MCP validate_schema tool refuses schema_json with a check expression that names a missing column
    Given "Booking" has "checks": [{"name": "booking_dates", "expression": "finish_date >= start_date"}]
    When an MCP client calls "validate_schema" over stdio on "apso mcp serve" with that .apsorc as "schema_json"
    Then the tool result has isError true
    And the tool text contains "CHECK_UNKNOWN_COLUMN"
    And the tool text contains "finish_date"
