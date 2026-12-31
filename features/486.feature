@issue-486
Feature: Hosted storage upgrade guide
  As a developer who has a deployed service without hosted storage tools
  I want a guide with tested versions and commands
  So that I can add the storage tools to the service

  Background:
    Given I read "docs/hosted-storage-upgrade.md" in the CLI repo

  @api @smoke @positive
  Scenario: [486.1] Show the required CLI and package versions for each language
    Then the "Required versions" table has one row for each of "TypeScript", "Python" and "Go"
    And each row has the same minimum "@apso/cli" version
    And the "TypeScript" row names "@apso/mcp"
    And the "Python" row contains the value of PYTHON_MCP_DEP and "No shared Apso package"
    And the "Go" row contains "No shared Apso package"

  @api @critical @positive
  Scenario: [486.2] Match the documented versions with the release constants
    When the guide check compares the guide with STORAGE_RELEASE_VERSION and MCP_STORAGE_DEP
    Then the guide check reports no problem
    When the check input has the CLI version "9.8.7" and the "@apso/mcp" version "9.9.9"
    And each row of the guide text has the same two versions where they apply
    Then the guide check reports no problem

  @api @critical @negative
  Scenario: [486.3] Fail the check when a documented version is different
    Given the check input has the CLI version "9.8.7" and the "@apso/mcp" version "9.9.9"
    When one row of the guide text has the CLI version "9.8.6"
    Then the guide check reports a problem that names that language, "9.8.6" and "9.8.7"
    When the "TypeScript" row has the "@apso/mcp" version "9.9.8"
    Then the guide check reports a problem that names "@apso/mcp", "9.9.8" and "9.9.9"
    When the "TypeScript" row has the "@apso/mcp" version "Not released"
    Then the guide check reports a problem that names "@apso/mcp" and "9.9.9"
    When the "Python" row has a requirement that is different from PYTHON_MCP_DEP
    Then the guide check reports a problem that names "Python" and the value of PYTHON_MCP_DEP

  @api @critical @negative
  Scenario Outline: [486.4] Fail the check when the guide omits a language
    When the "<language>" row is absent from the guide text
    Then the guide check reports a problem that names "<language>"

    Examples:
      | language   |
      | TypeScript |
      | Python     |
      | Go         |

  @api @critical @edge-case
  Scenario: [486.5] Show no version number before the storage release
    Given the check input has no CLI version and the "@apso/mcp" version "0.5.0"
    When each CLI version and the "@apso/mcp" version in the guide text are "Not released"
    Then the guide check reports no problem
    When one CLI version in the guide text is "2.2.1"
    Then the guide check reports a problem that names "2.2.1"
    When the "TypeScript" row has the "@apso/mcp" version "0.5.0"
    Then the guide check reports a problem that names "@apso/mcp" and "0.5.0"

  @api @critical @negative
  Scenario: [486.6] Refuse a release to main without the storage versions
    Given the check input has the pull request base "main"
    When the check input has no CLI version
    Then the guide check reports a problem that names "STORAGE_RELEASE_VERSION" and "docs/hosted-storage-upgrade.md"
    When the check input has the "@apso/mcp" version "0.5.0"
    Then the guide check reports a problem that names "MCP_STORAGE_DEP" and "docs/hosted-storage-upgrade.md"

  @api @regression @positive
  Scenario: [486.7] Show a valid storage declaration for .apsorc
    When parseStorage reads the "storage" property of the JSON block in "Add the storage declaration"
    Then parseStorage returns the bucket "invoices" with public false

  @api @regression @positive
  Scenario: [486.8] Show the regenerate and redeploy commands for an existing service
    Then the "Regenerate the service" section contains "apso schema validate --local" before "apso generate"
    And the "Redeploy the service" section contains "apso storage create invoices --env staging", "apso schema push" and "apso deploy --env staging" in that order
    And the same section then contains "apso storage create invoices --env production" and "apso deploy --env production" in that order
    And each "apso" command in the guide is a command of the CLI
    And each long flag of those commands is a flag of that command

  @api @regression @positive
  Scenario: [486.9] Show the procedure to verify the four hosted storage tools
    Then the "Verify the storage tools" section has a numbered procedure
    And the procedure names "/mcp"
    And the procedure names "upload_file", "list_files", "download_file" and "delete_file" in that order
    And the procedure tells the reader to compare the downloaded bytes with the uploaded bytes
    And the procedure tells the reader to delete only the uploaded version

  @api @regression @edge-case
  Scenario: [486.10] State that files uploaded before redeployment stay available
    Then the "Existing files" section contains "Files that you uploaded before the redeployment stay available."

  @api @regression @edge-case
  Scenario: [486.11] State that a service without storage does not change
    Then the "Services without storage" section contains "A service without a `storage` declaration does not change."

  @api @regression @positive
  Scenario: [486.12] Link to the guide from README.md
    When I read "README.md" in the CLI repo
    Then the "Storage declarations" section contains a link to "docs/hosted-storage-upgrade.md"
    And the link target exists
