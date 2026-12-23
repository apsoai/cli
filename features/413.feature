@issue-413
Feature: A changed or removed link is never dropped without a question
  As a developer who changes a link in .apsorc
  I want apso migrate to keep its values or to ask
  So that no link is lost by a new name

  Background:
    Given the deployed schema has "Message" rows that link to "Channel" rows

  @positive
  Scenario: [413.1] The only link between two entities gets a new to_name
    Given the link is nullable or required
    When the migration runs up and down for TypeScript, Python or Go
    Then the column is renamed and every value stays
    And the plan asks no question

  @positive
  Scenario: [413.2] Two links get new names
    When I run "apso migrate plan"
    Then each link is a question that offers each new name and "drop-links"
    And the answers decide which column keeps which values

  @negative
  Scenario: [413.3] A many-to-many is removed
    When I run "apso migrate plan"
    Then the plan asks before it drops the join table

  @positive
  Scenario: [413.4] A many-to-many changes its direction
    When I run "apso migrate plan"
    Then the plan asks, and suggests the rename
    And that answer keeps every row of the join table through up and down

  @negative
  Scenario: [413.6] A link gets another target
    Given the link keeps its name, or its name goes to another link
    When the migration runs up
    Then no id of the old target stays in a link to the new target
    And the plan asks before the old ids are dropped

  @negative
  Scenario: [413.5] Any other change of links
    When a migration drops a link column or a join table
    Then the plan has a "drop-links" or "copy-links" answer for it
