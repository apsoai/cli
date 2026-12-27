@issue-439
Feature: Restore passing baseline tests on main
  As a CLI developer
  I want the two failing baseline test suites on main to pass
  So that CI and factory runs report only new failures

  @api @smoke @positive
  Scenario: [439.1] Pass the tenant-claim warning test when Invoice declares organizationId
    Given a project directory with a version 2 .apsorc with language "typescript" and entity "Invoice"
    And "Invoice" has the fields "title" of type "text" and "organizationId" of type "integer"
    And "Invoice" sets "scopeBy" to "organizationId"
    And "auth" sets provider "jwt" with issuer "https://issuer.example.com/" and no tenant claim
    When I run "apso generate --skip-format"
    Then the command succeeds
    And the command emits 1 warning containing "auth provider \"jwt\" (https://issuer.example.com/) has no tenant claim, but Invoice is tenant-scoped"
    And the file "src/autogen/guards/auth.guard.ts" exists

  @api @critical @negative
  Scenario: [439.2] Reject generate when Invoice sets scopeBy without that field
    Given a project directory with a version 2 .apsorc with language "typescript" and entity "Invoice"
    And "Invoice" has only the field "title" of type "text"
    And "Invoice" sets "scopeBy" to "organizationId"
    And "auth" sets provider "jwt" with issuer "https://issuer.example.com/" and no tenant claim
    When I run "apso generate --skip-format"
    Then the command exits with code 1
    And the error output contains "Configuration validation failed:"
    And the error output contains "Invoice.scopeBy \"organizationId\" is not a field or foreign key on Invoice. Available keys: id, title."
    And the file "src/autogen/guards/auth.guard.ts" does not exist

  @api @smoke @positive
  Scenario: [439.3] Skip Python projection runtime tests when Python libraries are absent
    Given "PYTHON" points to an executable that exits 1 for "import sqlalchemy, aiosqlite, fastapi, httpx"
    When Jest runs "test/lib/generators/python-projection.test.ts" with "--json", "--outputFile", and "--coverage=false"
    Then Jest exits with code 0
    And Jest reports 0 failed tests
    And Jest reports 24 skipped tests
    And the Python stub does not receive "driver.py"

  @api @critical @positive
  Scenario: [439.4] Run Python projection runtime tests when Python libraries are available
    Given "PYTHON" points to an executable that exits 0 for "import sqlalchemy, aiosqlite, fastapi, httpx"
    And the executable returns [{"status":200,"body":[{"name":"Alpha","qty":3}]},{"status":200,"body":[{"name":"Alpha","qty":3}]}] for "driver.py"
    When Jest runs "test/lib/generators/python-projection.test.ts" with "--json", "--outputFile", "--coverage=false", and "-t \\[400\\.1\\]"
    Then Jest exits with code 0
    And Jest reports 1 passed test
    And Jest reports 0 failed tests
    And the test "[400.1] list returns exactly selected columns in both header modes" has status "passed"
    And the Python stub receives "driver.py"

  @api @regression @edge-case
  Scenario: [439.5] Keep Python gap-list checks active when Python libraries are absent
    Given "PYTHON" points to an executable that exits 1 for "import sqlalchemy, aiosqlite, fastapi, httpx"
    When Jest runs "test/lib/generators/python-projection.test.ts" with "--json", "--outputFile", and "--coverage=false"
    Then Jest reports 3 passed tests
    And the test "[400.7] fixed scalar conformance cases leave the Python known-gap list" has status "passed"
    And the test "[401] fixed embed cases leave the Python known-gap list" has status "passed"
    And the test "[402] fixed relation cases leave the Python known-gap list" has status "passed"

  @api @critical @positive
  Scenario: [439.6] Execute all 24 Python projection runtime tests when Python libraries are available
    Given "PYTHON" points to an executable that exits 0 for "import sqlalchemy, aiosqlite, fastapi, httpx"
    And the executable returns [{"status":500,"body":{}}] for "driver.py"
    When Jest runs "test/lib/generators/python-projection.test.ts" with "--json", "--outputFile", and "--coverage=false"
    Then Jest reports 27 total tests
    And Jest reports 0 skipped tests
    And the Python stub receives "driver.py" at least 24 times
    And the test "[400.7] fixed scalar conformance cases leave the Python known-gap list" has status "passed"
    And the test "[401] fixed embed cases leave the Python known-gap list" has status "passed"
    And the test "[402] fixed relation cases leave the Python known-gap list" has status "passed"
