@issue-327
Feature: The access rule suite and the docs drop the nestjsx query forms
  As a maintainer of the access rule suite in apsoai/cli
  I want every case to send the PostgREST query syntax and every language to prove the nestjsx refusal
  So that the suite that proves tenant isolation runs no case a generated service can no longer parse

  @api @critical @positive
  Scenario Outline: [327.1] Run the nestjsx refusal checks against a service in each language
    Given a stub service for <language> with a scoped entity "Project" and a user callback
    And the stub answers 400 to each nestjsx parameter with a JSON body whose "<field>" is a string that names the parameter in single quotes and says "PostgREST"
    And the stub answers 400 to the header "X-Crud-Dialect: nestjsx"
    And the stub answers a plain list with a JSON array and the header "Content-Range" "0-0/1"
    When the access cases run their nestjsx refusal checks against the stub with language "<language>"
    Then 14 "[R7]" refusal cases run and all of them pass
    And the cases cover fields, filter, or, join, sort, s, per_page, page and cache, an array parameter, a read by id, the header, a signed-in caller and the plain list

    Examples:
      | language   | field   |
      | typescript | message |
      | python     | detail  |
      | go         | error   |

  @api @critical @security
  Scenario: [327.2] Keep at least one PostgREST case for every access rule in the suite
    Given the nestjsx attempts are removed from src/lib/access/cases.ts and scripts/auth-smoke.mjs
    When the rule list test in test/lib/access/rules.test.ts runs
    Then every rule marked enforced or refused in src/lib/access/rules.json has a case
    And widenAttempts for a scoped entity with one relation returns a column filter, an or group, an and group, an order, a select embed, a select inner embed with a filter and a request with "Prefer: count=exact"
    And no attempt widenAttempts returns has a query that starts with "filter=", "join=", "s=", "sort=", "fields=", "page=", "per_page=" or "cache="

  @api @regression @negative
  Scenario Outline: [327.3] Fail the suite when a service answers a nestjsx parameter with rows
    Given a stub service for <language> that answers every refusal check correctly except "?filter=id%7C%7C%24notnull", which it answers 200 with a JSON array of 2 rows
    When the access cases run their nestjsx refusal checks against the stub with language "<language>"
    Then the case "[R7] Project: the nestjsx parameter filter is refused with a 400 that names it" fails
    And it is the only failed case
    And the report marks R7 as FAIL

    Examples:
      | language   |
      | typescript |
      | python     |
      | go         |

  @api @regression @negative
  Scenario: [327.7] Fail the refusal case when the 400 body has no string message
    Given a stub service that answers 400 to "?filter=id%7C%7C%24notnull" with the body {"detail": [{"msg": "'filter' PostgREST"}]}
    When the access cases run their nestjsx refusal checks against the stub with language "python"
    Then the case "[R7] Project: the nestjsx parameter filter is refused with a 400 that names it" fails
    And the run finishes the remaining refusal cases without throwing

  @api @critical @security
  Scenario: [327.8] Count a list answered as an object envelope as a widened answer
    Given a stub service that answers a cross-tenant column filter with 200 and the body {"data": [], "total": 2}
    When widened checks that answer for a caller who owns 1 row
    Then widened returns a problem that names the envelope
    And the R7 case for that attempt fails

  @api @regression @edge-case
  Scenario: [327.4] Confine nestjsx query forms to refusal checks
    When the rule list test reads src/lib/access/cases.ts and scripts/auth-smoke.mjs, skipping comment lines
    Then neither file contains "postgrestOnly", "nestjsx: true", "nx(" or "NESTJSX"
    And "filter=", "join=", "sort=", "fields=", "page=", "per_page=", "cache=", "||$" and "%7C%7C" appear in cases.ts only inside the function nestjsxRefused
    And those strings in auth-smoke.mjs appear only in the dedicated Python and Go syntax refusal checks
    And the only MCP call in auth-smoke.mjs with a "filter" or "join" argument is the case "[R7,R23] mcp list given nestjsx arguments returns the caller's rows only"

  @api @critical @security
  Scenario Outline: [327.5] Pass the auth smoke run in each language with only PostgREST forms
    Given the branch contains the Python and Go PostgREST cutovers
    When I run "node scripts/auth-smoke.mjs <language> postgrest-access" against Postgres
    Then the run exits 0
    And the per-rule table reports R7 as pass

    Examples:
      | language   |
      | typescript |
      | python     |
      | go         |

  @api @regression @positive
  Scenario: [327.6] Show PostgREST queries only in the README and the access rules doc
    When I read README.md and docs/access-rules.md
    Then no example query in either file uses "filter=", "join=", "s=", "sort=" or a "field||$op||value" condition
    And both files say that TypeScript, Python and Go services refuse every nestjsx parameter and the "X-Crud-Dialect: nestjsx" header with a 400 and have no way back to nestjsx
    And docs/access-rules.md says a relation is loaded by a select embed only, in every language
    And docs/access-rules.md does not mention "nx(" or "nestjsx: true"
