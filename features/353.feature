@issue-353
Feature: Refuse non-interactive confirmation prompts without --yes
  As a CLI user or automation agent
  I want schema push, schema pull and unlink to fail cleanly without a TTY
  So that scripts receive exit code 2 and instructions to pass --yes instead of a crash

  @api @critical @negative
  Scenario: [353.1] Refuse schema push without --yes when no TTY is attached
    Given the user has valid credentials and a project link to "my-team/my-api"
    And a valid ".apsorc" file exists in the current directory
    And "schemaApi.diff" returns "hasChanges" true with 1 added item
    And stdin is not a TTY
    When I run "apso schema push" without "--yes"
    Then the command exits with code 2
    And the error message contains "Running non-interactively"
    And the error message contains "--yes"
    And the error message contains no "ERR_USE_AFTER_CLOSE"
    And "inquirer.prompt" is not called
    And "schemaApi.update" is not called
    And "projectLink.updateSyncMetadata" is not called

  @api @critical @negative
  Scenario: [353.2] Refuse schema pull without --yes when no TTY is attached
    Given the user has valid credentials and a project link to "my-team/my-api"
    And a valid ".apsorc" file exists in the current directory
    And "schemaApi.get" returns a remote schema with 1 entity named "Item"
    And stdin is not a TTY
    When I run "apso schema pull" without "--yes"
    Then the command exits with code 2
    And the error message contains "Running non-interactively"
    And the error message contains "--yes"
    And the error message contains no "ERR_USE_AFTER_CLOSE"
    And "inquirer.prompt" is not called
    And "createBackup" is not called
    And the local ".apsorc" file is byte for byte unchanged
    And "projectLink.updateSyncMetadata" is not called

  @api @critical @negative
  Scenario: [353.3] Refuse unlink without --yes when no TTY is attached
    Given the project has a link to "my-team/my-api"
    And stdin is not a TTY
    When I run "apso unlink" without "--yes"
    Then the command exits with code 2
    And the error message contains "Running non-interactively"
    And the error message contains "--yes"
    And the error message contains no "ERR_USE_AFTER_CLOSE"
    And "inquirer.prompt" is not called
    And "projectLink.remove" is not called

  @api @smoke @positive
  Scenario: [353.4] Push schema changes with --yes when no TTY is attached
    Given the user has valid credentials and a project link to "my-team/my-api"
    And a valid ".apsorc" file exists in the current directory
    And "schemaApi.diff" returns "hasChanges" true with 1 added item
    And "schemaApi.update" returns the updated schema
    And stdin is not a TTY
    When I run "apso schema push --yes"
    Then the command exits with code 0
    And "inquirer.prompt" is not called
    And "schemaApi.update" is called once for "my-team" and "my-api"
    And "projectLink.updateSyncMetadata" is called once
    And the output contains "Schema pushed successfully."

  @api @smoke @positive
  Scenario: [353.5] Pull the remote schema with --yes when no TTY is attached
    Given the user has valid credentials and a project link to "my-team/my-api"
    And a valid ".apsorc" file exists in the current directory
    And "schemaApi.get" returns a remote schema with 1 entity named "Item"
    And stdin is not a TTY
    When I run "apso schema pull --yes"
    Then the command exits with code 0
    And "inquirer.prompt" is not called
    And "createBackup" is called once for the local ".apsorc" path
    And the local ".apsorc" file contains the remote schema JSON
    And "projectLink.updateSyncMetadata" is called once
    And the output contains "Schema pulled successfully."

  @api @smoke @positive
  Scenario: [353.6] Unlink the project with --yes when no TTY is attached
    Given the project has a link to "my-team/my-api"
    And stdin is not a TTY
    When I run "apso unlink --yes"
    Then the command exits with code 0
    And "inquirer.prompt" is not called
    And "projectLink.remove" is called once
    And the output contains "Project unlinked."

  @api @regression @edge-case
  Scenario: [353.7] Exit 0 on schema push without --yes when no changes exist and no TTY is attached
    Given the user has valid credentials and a project link to "my-team/my-api"
    And a valid ".apsorc" file exists in the current directory
    And "schemaApi.diff" returns "hasChanges" false
    And stdin is not a TTY
    When I run "apso schema push" without "--yes"
    Then the command exits with code 0
    And "inquirer.prompt" is not called
    And "schemaApi.update" is not called
    And the output contains "Already in sync. Nothing to push."

  @api @regression @edge-case
  Scenario: [353.8] Exit 0 on unlink without --yes when no project link exists and no TTY is attached
    Given the project has no link
    And stdin is not a TTY
    When I run "apso unlink" without "--yes"
    Then the command exits with code 0
    And "inquirer.prompt" is not called
    And "projectLink.remove" is not called
    And the output contains "Project is not linked. Nothing to do."

  @api @regression @edge-case
  Scenario: [353.9] Refuse all three commands without --yes for CI, APSO_NONINTERACTIVE, or non-TTY stdout
    Given the user has valid credentials, a project link to "my-team/my-api", a valid ".apsorc", and pending schema changes
    When I run "apso schema push", "apso schema pull", and "apso unlink" without "--yes" with "CI=true", with "APSO_NONINTERACTIVE=1", and with "stdout.isTTY" false
    Then each command exits with code 2
    And each error message contains "Running non-interactively"
    And each error message contains "--yes"
    And "inquirer.prompt" is not called

  @api @regression @positive
  Scenario: [353.10] Preserve interactive prompts, defaults, and cancellation when both streams are TTYs
    Given "stdin.isTTY" is true, "stdout.isTTY" is true, and "CI" and "APSO_NONINTERACTIVE" are unset
    And the user has valid credentials, a project link to "my-team/my-api", a valid ".apsorc", and pending schema changes
    When I run "apso schema push", "apso schema pull", and "apso unlink" without "--yes" and "inquirer.prompt" returns false
    Then "inquirer.prompt" receives "default" true for "schema push"
    And "inquirer.prompt" receives "default" false for "schema pull" and "unlink"
    And the outputs contain "Push cancelled.", "Pull cancelled.", and "Unlink cancelled."
    And "schemaApi.update", "createBackup", and "projectLink.remove" are not called
