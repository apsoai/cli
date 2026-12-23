@issue-411
Feature: Rename an entity and change its fields in one migration
  As a developer who renames an entity in .apsorc
  I want apso migrate to keep its rows, also when its fields changed
  So that a rename is never a delete and an add

  Background:
    Given the deployed schema has the entity "Channel" with rows, and "Message" rows that link to it

  @positive
  Scenario: [411.1] renamedFrom suggests the rename when fields changed
    Given the new schema has "Room" with renamedFrom "Channel" and other fields
    When I run "apso migrate plan"
    Then the question for "Channel" offers "rename:Room" and "drop", and suggests "rename:Room"
    And the field questions for "Room" come after that answer

  @positive
  Scenario: [411.2] One migration renames the table and changes its fields
    Given the plan answers the rename and its field questions
    When the migration runs for TypeScript, Python or Go
    Then every row, value and link is kept
    And the down migration brings back the old table with its values

  @negative
  Scenario: [411.3] Without renamedFrom a rename is an option, not a suggestion
    Given "Room" has no renamedFrom and other fields than "Channel"
    When I run "apso migrate plan"
    Then the question for "Channel" offers "rename:Room" and suggests nothing

  @negative
  Scenario: [411.4] Two entities with the same fields are both renamed
    When I run "apso migrate plan"
    Then neither question has a suggestion
    And an entity that one answer took is no longer an option for the other question

  @positive
  Scenario: [411.6] A link gets a new name together with its entity
    Given "Message" has one link to "Channel" with to_name "channel"
    And the new schema has that link to "Room" with to_name "room"
    When the migration runs up and down
    Then every link is kept
    And two links with new names are a question each, never a silent drop

  @negative
  Scenario: [411.7] Two removed entities fit one renamedFrom
    Given the deployed schema has "Room" with renamedFrom "Channel", and a new "Channel"
    And the new schema has only "Hall" with renamedFrom "Channel"
    When I run "apso migrate plan"
    Then the questions for "Room" and "Channel" both offer "rename:Hall"
    And only an entity with the same fields as "Hall" gets the suggestion

  @positive
  Scenario: [411.5] apso generate accepts renamedFrom
    When I run "apso generate" for TypeScript, Python or Go
    Then it writes the same code as without renamedFrom
