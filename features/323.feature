@issue-323
Feature: Python services refuse bad timestamps and name bad operators in a 400
  As a developer calling a generated Python service with the PostgREST query syntax
  I want a 400 that names the column or the operator when my filter value is wrong
  So that I can fix the request instead of getting a 500 or a wrong match

  Background:
    Given a Python service generated from the conformance fixture is running on Postgres
    And every request sends the header "X-Crud-Dialect: postgrest"

  @api @smoke @negative
  Scenario Outline: [323.1] Refuse an offset timestamp that overflows on UTC normalization with a 400 that names the column
    When I GET "/api/gadgets?<column>=lt.<value>"
    Then the response status is 400
    And the error names "<column>"

    Examples:
      | column    | value                     |
      | updatedAt | 0001-01-01T00:00:00%2B01:00 |
      | updatedAt | 9999-12-31T23:59:59-01:00 |
      | createdAt | 0001-01-01T00:00:00%2B01:00 |
      | createdAt | 9999-12-31T23:59:59-01:00 |

  @api @critical @negative
  Scenario: [323.2] Refuse a date-only value with a trailing Z on a DateTime column with a 400
    When I GET "/api/gadgets?createdAt=lt.2024-01-01Z"
    Then the response status is 400
    And the error names "createdAt"

  @api @critical @negative
  Scenario: [323.3] Name the full operator token in the 400 when its modifier holds a period
    When I GET "/api/gadgets?name=like(a.b).x"
    Then the response status is 400
    And the error names "like(a.b)"

  @api @critical @negative
  Scenario: [323.6] Name the full operator token after not. when its modifier holds a period
    When I GET "/api/gadgets?name=not.like(a.b).x"
    Then the response status is 400
    And the error names "like(a.b)"

  @api @regression @edge-case
  Scenario Outline: [323.7] Refuse a malformed operator modifier with a 400
    When I GET "/api/gadgets?<query>"
    Then the response status is 400
    And the error names "<name>"

    Examples:
      | query             | name   |
      | name=like(a.b     | like(a |
      | name=like(a.b)    | name   |

  @api @regression @positive
  Scenario: [323.4] Accept a full timestamp with a trailing Z on a DateTime column
    When I GET "/api/gadgets?createdAt=lt.2999-01-01T00:00:00Z"
    Then the response status is 200
    And the filter compares "createdAt" with "2999-01-01T00:00:00+00:00"

  @api @regression @edge-case
  Scenario: [323.5] Accept an offset timestamp inside the supported range on a column with no time zone
    When I GET "/api/gadgets?updatedAt=lt.2024-01-01T05:00:00%2B05:00"
    Then the response status is 200
    And the filter compares "updatedAt" with "2024-01-01T00:00:00"
