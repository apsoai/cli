@issue-301
Feature: Python services answer PostgREST filters and counts the way TypeScript services do
  As a developer calling a generated Python service with the PostgREST query syntax
  I want the filters and Content-Range counts that a generated TypeScript service supports
  So that I get the same rows and totals from a service in either language

  Background:
    Given a Python service generated from the conformance fixture is running on Postgres
    And the Gadget table holds 7 rows, including one named "Delta, comma" and one named "Zeta"
    And every request sends the header "X-Crud-Dialect: postgrest"

  @api @smoke @positive
  Scenario: [301.1] Read the total from Content-Range when the list is sent with Prefer: count=exact
    When I GET "/api/gadgets?order=id.asc&limit=2" with the header "Prefer: count=exact"
    Then the response status is 206
    And the response body is a JSON array of 2 rows
    And the response header "Content-Range" is "0-1/7"
    And the response header "Preference-Applied" is "count=exact"

  @api @critical @positive
  Scenario: [301.2] Set Content-Range with an unknown total when no count is asked for
    When I GET "/api/gadgets?order=id.asc&limit=2&offset=2"
    Then the response status is 200
    And the response header "Content-Range" is "2-3/*"
    And the response header "Range-Unit" is "items"
    And the response header "Access-Control-Expose-Headers" includes "Content-Range"
    And the response has no "Preference-Applied" header

  @api @regression @edge-case
  Scenario: [301.3] Report an empty page past the end with the counted total
    When I GET "/api/gadgets?limit=2&offset=50" with the header "Prefer: count=exact"
    Then the response status is 200
    And the response body is an empty JSON array
    And the response header "Content-Range" is "*/7"

  @api @critical @positive
  Scenario: [301.14] Count only the rows that the filters and groups keep
    When I GET "/api/gadgets?active=is.true&or=(qty.lt.5,qty.gt.20)" with the header "Prefer: count=exact"
    Then the response status is 200
    And the response rows are the rows where active is true and qty is below 5 or above 20
    And the "Content-Range" total equals the number of rows returned

  @api @regression @edge-case
  Scenario: [301.15] Report a counted empty result as */0
    When I GET "/api/gadgets?qty=gt.100000" with the header "Prefer: count=exact"
    Then the response status is 200
    And the response body is an empty JSON array
    And the response header "Content-Range" is "*/0"

  @api @critical @positive
  Scenario: [301.4] Filter with in.() on a quoted value that holds a comma
    When I GET "/api/gadgets?name=in.(\"Delta, comma\",Zeta)&order=name.asc"
    Then the response status is 200
    And the response rows have the names "Delta, comma" and "Zeta"

  @api @critical @positive
  Scenario: [301.5] Compare a date column with gte
    When I GET "/api/gadgets?released=gte.2024-01-01"
    Then the response status is 200
    And every returned row has "released" on or after "2024-01-01"
    And the rows match the rows a generated TypeScript service returns for the same request

  @api @regression @positive
  Scenario: [301.16] Compare a timestamptz column with an ISO time that ends in Z
    When I GET "/api/gadgets?createdAt=lt.2999-01-01T00:00:00Z"
    Then the response status is 200
    And the response body is a JSON array of 7 rows

  @api @regression @edge-case
  Scenario: [301.17] Check a date column for null without parsing a date
    When I GET "/api/gadgets?released=not.is.null"
    Then the response status is 200
    And every returned row has a non-null "released"

  @api @regression @negative
  Scenario: [301.6] Refuse a date comparison whose value is not a date
    When I GET "/api/gadgets?released=gte.yesterday"
    Then the response status is 400
    And the error names "released"

  @api @regression @positive
  Scenario: [301.7] Filter with is.not_null
    When I GET "/api/gadgets?sku=is.not_null"
    Then the response status is 200
    And every returned row has a non-null "sku"
    And no row with a null "sku" is returned

  @api @regression @positive
  Scenario Outline: [301.8] Filter with a negated comparison
    When I GET "/api/gadgets?qty=not.<op>.10"
    Then the response status is 200
    And the response rows are the rows where qty <sql> 10

    Examples:
      | op  | sql |
      | gt  | <=  |
      | gte | <   |
      | lt  | >=  |
      | lte | >   |

  @api @regression @positive
  Scenario: [301.9] Negate a condition inside an and group
    When I GET "/api/gadgets?and=(qty.not.gte.5,active.is.true)"
    Then the response status is 200
    And the response rows are the rows where qty < 5 and active is true

  @api @regression @edge-case
  Scenario: [301.10] Use a quoted value with a comma inside an or group
    When I GET "/api/gadgets?or=(name.eq.\"Delta, comma\",qty.eq.1)"
    Then the response status is 200
    And the response rows are the row named "Delta, comma" and the rows where qty = 1

  @api @critical @negative
  Scenario: [301.11] Refuse the match operator with a 400 that names it
    When I GET "/api/gadgets?name=match.^[AB]"
    Then the response status is 400
    And the error names "match"

  @api @regression @negative
  Scenario Outline: [301.12] Keep refusing each unsupported operator with a 400 that names it
    When I GET "/api/gadgets?<query>"
    Then the response status is 400
    And the error names "<name>"

    Examples:
      | query                              | name       |
      | name=imatch.^a                     | imatch     |
      | sku=isdistinct.A-1                 | isdistinct |
      | name=fts(english).gears            | fts        |
      | meta=cs.{"color":"red"}            | cs         |
      | meta=cd.{"color":"red"}            | cd         |
      | qty=ov.{1,2}                       | ov         |
      | qty=sl.(1,2)                       | sl         |
      | name=like(any).{Alpha*,Beta*}      | like(any)  |
      | not.and=(qty.gte.5,qty.lte.20)     | not.and    |
      | not.or=(qty.gte.5,qty.lte.20)      | not.or     |

  @api @regression @negative
  Scenario: [301.13] Fail the conformance run when a fixed case stays on the Python known-gap list
    Given the Python known-gap list still names the case for [301.4]
    When the conformance run is run against the generated Python service
    Then the run exits with a failure that names the case for [301.4]
    And with every case fixed here removed from the list, the run exits 0
