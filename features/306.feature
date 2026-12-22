@issue-306
Feature: Lock file and drift check for generated code
  As a developer who runs apso generate
  I want the CLI to refuse to overwrite hand edits in autogen/
  So that I do not lose changes that belong in .apsorc or in extensions/

  @api @smoke @positive
  Scenario: [306.1] Write the lock file after a clean generate
    Given a TypeScript project with entities "Gadget" and "Widget" and no file in "src/autogen"
    When I run "apso generate --skip-format"
    Then the exit code is 0
    And ".apso/autogen.lock" has "cliVersion" equal to the CLI version
    And ".apso/autogen.lock" has a sha256 for each file that the run generated
    And each sha256 in ".apso/autogen.lock" equals the sha256 of that file on disk

  @api @critical @negative
  Scenario: [306.2] Stop and write nothing when a generated file was edited by hand
    Given a TypeScript project that has a lock from a clean generate
    And I append the line "// hand edit" to "src/autogen/Widget/Widget.service.ts"
    And I add entity "Part" to ".apsorc"
    When I run "apso generate --skip-format"
    Then the exit code is not 0
    And the output names "src/autogen/Widget/Widget.service.ts" with a diff that shows "// hand edit"
    And the output says to put schema changes in ".apsorc" and behavior in "src/extensions/"
    And no file in the project has changed, ".apso/autogen.lock" and "package.json" included
    And "src/autogen/Part" does not exist

  @api @critical @negative
  Scenario: [306.3] Stop when a file was added to or deleted from the generated directory
    Given a TypeScript project that has a lock from a clean generate
    And I add the file "src/autogen/Widget/extra.ts"
    And I delete the file "src/autogen/Gadget/Gadget.controller.ts"
    When I run "apso generate --skip-format"
    Then the exit code is not 0
    And the output names "src/autogen/Widget/extra.ts" as added
    And the output names "src/autogen/Gadget/Gadget.controller.ts" as deleted
    And no file in the project has changed

  @api @critical @positive
  Scenario: [306.4] Overwrite a hand-edited file with --force and list what was discarded
    Given a TypeScript project that has a lock from a clean generate
    And I append the line "// hand edit" to "src/autogen/Widget/Widget.service.ts"
    When I run "apso generate --skip-format --force"
    Then the exit code is 0
    And the output lists "src/autogen/Widget/Widget.service.ts" as a discarded hand edit
    And "src/autogen/Widget/Widget.service.ts" does not contain "// hand edit"
    And ".apso/autogen.lock" has the sha256 of the new "src/autogen/Widget/Widget.service.ts"

  @api @critical @negative
  Scenario: [306.5] Report differing files and write no lock on a project that has no lock
    Given a TypeScript project with generated files and no ".apso/autogen.lock"
    And I append the line "// hand edit" to "src/autogen/Widget/Widget.service.ts"
    When I run "apso generate --skip-format"
    Then the exit code is not 0
    And the output names "src/autogen/Widget/Widget.service.ts" and "--adopt"
    And ".apso/autogen.lock" does not exist
    And no file in the project has changed

  @api @regression @positive
  Scenario: [306.6] Write the lock with --adopt on a project that has no lock
    Given a TypeScript project with generated files and no ".apso/autogen.lock"
    And I append the line "// hand edit" to "src/autogen/Widget/Widget.service.ts"
    When I run "apso generate --skip-format --adopt"
    Then the exit code is 0
    And the output lists "src/autogen/Widget/Widget.service.ts" as a discarded hand edit
    And "src/autogen/Widget/Widget.service.ts" does not contain "// hand edit"
    And ".apso/autogen.lock" has a sha256 for each file that the run generated

  @api @regression @edge-case
  Scenario: [306.7] Write the lock on a first run when no file differs
    Given a TypeScript project with generated files that match the generator output and no ".apso/autogen.lock"
    When I run "apso generate --skip-format"
    Then the exit code is 0
    And ".apso/autogen.lock" has a sha256 for each file that the run generated

  @api @regression @negative
  Scenario Outline: [306.8] Stop on a hand edit in a Python project and in a Go project
    Given a <language> project that has a lock from a clean generate
    And I append the line "<comment> hand edit" to a generated file in "<autogen>"
    When I run "apso generate"
    Then the exit code is not 0
    And the output names that file
    And the output says to put behavior in "<extensions>"
    And no file in the project has changed

    Examples:
      | language | autogen     | comment | extensions      |
      | python   | app/autogen | #       | app/extensions/ |
      | go       | autogen     | //      | extensions/     |

  @api @regression @positive
  Scenario Outline: [306.9] Generated header names the command and the lock file path
    Given a <language> project with one entity "Widget"
    When I run "apso generate --skip-format"
    Then each generated file in "<autogen>" that contains "Generated with Apso" also contains "apso generate"
    And each generated file in "<autogen>" that contains "Generated with Apso" also contains ".apso/autogen.lock"

    Examples:
      | language   | autogen     |
      | typescript | src/autogen |
      | python     | app/autogen |
      | go         | autogen     |

  @api @regression @edge-case
  Scenario: [306.10] Remove the files of a deleted entity without a drift stop
    Given a TypeScript project that has a lock from a clean generate with entities "Gadget" and "Widget"
    And I remove entity "Widget" from ".apsorc"
    When I run "apso generate --skip-format"
    Then the exit code is 0
    And "src/autogen/Widget" does not exist
    And ".apso/autogen.lock" has no path that contains "Widget"

  @api @regression @positive
  Scenario: [306.11] The deprecated alias runs the same drift check
    Given a TypeScript project that has a lock from a clean generate
    And I append the line "// hand edit" to "src/autogen/Widget/Widget.service.ts"
    When I run "apso server scaffold --skip-format"
    Then the exit code is not 0
    And the output names "src/autogen/Widget/Widget.service.ts"

  @api @regression @positive
  Scenario: [306.12] Generate a new entity on a project with a clean lock
    Given a TypeScript project that has a lock from a clean generate
    And I add entity "Part" to ".apsorc"
    When I run "apso generate --skip-format"
    Then the exit code is 0
    And "src/autogen/Part/Part.entity.ts" exists
    And ".apso/autogen.lock" has a sha256 for "src/autogen/Part/Part.entity.ts"

  @api @regression @negative
  Scenario: [306.13] Stop on a hand edit with --adopt when a lock exists
    Given a TypeScript project that has a lock from a clean generate
    And I append the line "// hand edit" to "src/autogen/Widget/Widget.service.ts"
    When I run "apso generate --skip-format --adopt"
    Then the exit code is not 0
    And the output names "src/autogen/Widget/Widget.service.ts" and "--force"
    And no file in the project has changed

  @api @regression @positive
  Scenario: [306.14] Lock hashes match formatted files and a second run is clean
    Given a TypeScript project with entities "Gadget" and "Widget" and no file in "src/autogen"
    When I run "apso generate"
    And I run "apso generate" again
    Then the exit code is 0
    And each sha256 in ".apso/autogen.lock" equals the sha256 of that file on disk

  @api @regression @negative
  Scenario: [306.15] Stop when the lock file is not valid
    Given a TypeScript project that has a lock from a clean generate
    And I write "<<<<<<< HEAD" to ".apso/autogen.lock"
    When I run "apso generate --skip-format"
    Then the exit code is not 0
    And the output names ".apso/autogen.lock" and "--force"
    And no file in the project has changed

  @api @regression @edge-case
  Scenario: [306.16] Ignore Python bytecode caches in the generated directory
    Given a python project that has a lock from a clean generate
    And I add the file "app/autogen/models/__pycache__/widget.cpython-312.pyc"
    When I run "apso generate"
    Then the exit code is 0

  @api @critical @security
  Scenario: [306.17] Keep code out of the error that telemetry receives
    Given a TypeScript project that has a lock from a clean generate
    And I append the line "// secret hand edit" to "src/autogen/Widget/Widget.service.ts"
    When I run "apso generate --skip-format"
    Then the exit code is not 0
    And stderr shows "// secret hand edit"
    And the message of the thrown error does not contain "// secret hand edit" or "Widget.service.ts"
