@issue-303
Feature: Go filters and Content-Range counts
  As a developer calling a generated Go service
  I want supported PostgREST filters and list counts
  So that I can read matching rows and totals

  Background:
    Given a Go service generated from the conformance fixture is running on Postgres
    And the Gadget table holds 7 rows, including one named "Delta, comma" and one named "Zeta"
    And every request sends the header "X-Crud-Dialect: postgrest"

  @api @smoke @positive
  Scenario: [303.1] Read an exact total
    When I GET "/api/gadgets?order=id.asc&limit=2&offset=2" with the header "Prefer: count=exact"
    Then the response status is 200
    And the response body is a JSON array of 2 rows
    And the response header "Content-Range" is "2-3/7"
    And the response header "Preference-Applied" is "count=exact"

  @api @critical @positive
  Scenario: [303.2] Report an unknown total
    When I GET "/api/gadgets?order=id.asc&limit=2&offset=2"
    Then the response status is 200
    And the response header "Content-Range" is "2-3/*"
    And the response has no "Preference-Applied" header

  @api @critical @positive
  Scenario: [303.3] Keep a comma inside an in value
    When I GET "/api/gadgets?name=in.(\"Delta, comma\",Zeta)&order=name.asc"
    Then the response status is 200
    And the response rows have the names "Delta, comma" and "Zeta"

  @api @regression @positive
  Scenario: [303.4] Filter with is.not_null
    When I GET "/api/gadgets?sku=is.not_null&order=id.asc"
    Then the response status is 200
    And the response rows have the names "Beta", "Delta, comma", and "Zeta"

  @api @regression @positive
  Scenario Outline: [303.5] Filter with a negated comparison
    When I GET "/api/gadgets?qty=not.<op>.10&order=id.asc"
    Then the response status is 200
    And the response rows have the names <names>

    Examples:
      | op  | names                                            |
      | gt  | "Alpha", "Beta", and "Charlie"                     |
      | gte | "Alpha" and "Beta"                                |
      | lt  | "Charlie", "Delta, comma", "Echo", "Zeta", and "eta"|
      | lte | "Delta, comma", "Echo", "Zeta", and "eta"           |

  @api @regression @edge-case
  Scenario: [303.6] Keep a quoted value inside an or group
    When I GET "/api/gadgets?or=(name.eq.\"Delta, comma\",qty.eq.1)&order=id.asc"
    Then the response status is 200
    And the response rows have the names "Alpha" and "Delta, comma"

  @api @regression @edge-case
  Scenario: [303.7] Keep a quoted value inside an and group
    When I GET "/api/gadgets?and=(name.eq.\"Delta, comma\",qty.eq.20)"
    Then the response status is 200
    And the response rows have the name "Delta, comma"

  @api @critical @positive
  Scenario: [303.8] Negate a condition inside an and group
    When I GET "/api/gadgets?and=(qty.not.gte.5,active.is.true)"
    Then the response status is 200
    And the response rows have the name "Alpha"

  @api @critical @positive
  Scenario: [303.9] Negate a condition inside an or group
    When I GET "/api/gadgets?or=(qty.not.lte.50,name.eq.Beta)&order=id.asc"
    Then the response status is 200
    And the response rows have the names "Beta" and "eta"

  @api @critical @positive
  Scenario: [303.10] Count the filtered rows before pagination
    When I GET "/api/gadgets?active=is.true&or=(qty.lt.5,qty.gt.20)&order=id.asc&limit=1" with the header "Prefer: count=exact"
    Then the response status is 200
    And the response body is a JSON array of 1 row
    And the response rows have the name "Alpha"
    And the response header "Content-Range" is "0-0/2"

  @api @regression @edge-case
  Scenario: [303.11] Report a counted empty result
    When I GET "/api/gadgets?qty=gt.100000" with the header "Prefer: count=exact"
    Then the response status is 200
    And the response body is an empty JSON array
    And the response header "Content-Range" is "*/0"

  @api @regression @edge-case
  Scenario: [303.12] Report an empty page after the last row
    When I GET "/api/gadgets?limit=2&offset=50" with the header "Prefer: count=exact"
    Then the response status is 200
    And the response body is an empty JSON array
    And the response header "Content-Range" is "*/7"

  @api @regression @edge-case
  Scenario: [303.13] Report an empty page without a count
    When I GET "/api/gadgets?qty=gt.100000"
    Then the response status is 200
    And the response body is an empty JSON array
    And the response header "Content-Range" is "*/*"

  @api @critical @negative
  Scenario Outline: [303.14] Refuse each unsupported operator
    When I GET "/api/gadgets?<query>"
    Then the response status is 400
    And the error names "<name>"

    Examples:
      | query                         | name       |
      | name=match.^a                 | match      |
      | name=imatch.^a                | imatch     |
      | sku=isdistinct.A-1            | isdistinct |
      | name=fts(english).gears        | fts        |
      | name=plfts.gears              | plfts      |
      | name=phfts.gears              | phfts      |
      | name=wfts.gears               | wfts       |
      | price=cs.{1}                  | cs         |
      | price=cd.{1}                  | cd         |
      | qty=ov.{1,2}                  | ov         |
      | qty=sl.(1,2)                  | sl         |
      | qty=sr.(1,2)                  | sr         |
      | qty=nxr.(1,2)                 | nxr        |
      | qty=nxl.(1,2)                 | nxl        |
      | qty=adj.(1,2)                 | adj        |
      | name=like(any).{Alpha*,Beta*} | like(any)  |
      | name=like(all).{Alpha*,Beta*} | like(all)  |
      | not.and=(qty.gte.5,qty.lte.20)| not.and    |
      | not.or=(qty.gte.5,qty.lte.20) | not.or     |

  @api @critical @negative @security
  Scenario: [303.15] Refuse an unknown field inside a group
    When I GET "/api/gadgets?or=(secret.eq.hidden,name.eq.Alpha)"
    Then the response status is 400
    And the error names "secret"
    And the response body has no Gadget rows

  @api @regression @negative
  Scenario: [303.16] Remove every fixed Go gap
    Given the Go known-gap list still names "filter-in-quoted"
    When the conformance judge receives passing results for all fixed Go cases
    Then the run exits with a failure that names "filter-in-quoted"
    And with every case fixed here removed from the list, the run exits 0

  @api @critical @negative @security
  Scenario: [303.17] Refuse an unknown order column with a count
    When I GET "/api/gadgets?order=secret.asc" with the header "Prefer: count=exact"
    Then the response status is 400
    And the error names "secret"

  @api @regression @positive
  Scenario: [303.18] Count with a projection
    When I GET "/api/gadgets?select=name&order=id.asc&limit=2" with the header "Prefer: count=exact"
    Then the response status is 200
    And the response rows have the names "Alpha" and "Beta"
    And the response header "Content-Range" is "0-1/7"

  @api @regression @positive
  Scenario: [303.19] Read the count token with another preference
    When I GET "/api/gadgets?order=id.asc&limit=2" with the header "Prefer: return=representation, count=exact"
    Then the response status is 200
    And the response header "Content-Range" is "0-1/7"
    And the response header "Preference-Applied" is "count=exact"

  @api @regression @edge-case
  Scenario: [303.20] Count a list with the default limit
    When I GET "/api/gadgets?order=id.asc" with the header "Prefer: count=exact"
    Then the response status is 200
    And the response body is a JSON array of 7 rows
    And the response header "Content-Range" is "0-6/7"
