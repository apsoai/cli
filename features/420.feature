@issue-420
Feature: A new table option renames the table and keeps its rows
  As a developer who changes the "table" option of an entity
  I want apso migrate to rename the table
  So that no row is lost

  @positive
  Scenario: [420.1] Only the table option changes
    When the migration runs up and down for TypeScript, Python or Go
    Then the table, its keys, indexes, checks and links are renamed
    And every row stays, and the plan asks no question

  @positive
  Scenario: [420.2] A field, a link or the entity name changes in the same migration
    When the migration runs up and down
    Then every row stays

  @positive
  Scenario: [420.3] Another entity takes the old table name
    When the migration runs up and down
    Then each row stays with its own entity

  @negative
  Scenario: [420.4] A table takes the name of the table of a removed entity
    When I run "apso migrate plan"
    Then the plan asks about the removed entity
    And its rows are dropped only on the answer "drop"
