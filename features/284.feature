@issue-284
Feature: apso deploy chooses the push branch from the environment
  As a developer deploying a linked service with the Apso CLI
  I want a staging deploy without --branch to push to the staging branch
  So that a staging deploy never overwrites the production branch

  Background:
    Given a linked service "orders" connected to the GitHub repo "acme/orders"
    And the production deployment row is on the branch "main"

  @api @critical @positive
  Scenario: [284.1] Staging deploy without --branch pushes to the staging branch the platform reports
    Given the staging deployment row is on the branch "stage-orders"
    When I run "apso deploy --env staging" with no --branch
    Then serverSidePush is called with branch "stage-orders"

  @api @critical @edge-case
  Scenario: [284.2] Staging deploy falls back to "staging" when the staging row carries no branch
    Given the staging deployment row has no serviceBranch
    When I run "apso deploy --env staging" with no --branch
    Then serverSidePush is called with branch "staging"

  @api @critical @negative
  Scenario: [284.3] Staging deploy without --branch never pushes to main
    Given the service record's first serviceBranches entry is "main"
    And the staging deployment row has no serviceBranch
    When I run "apso deploy --env staging --local-git" with no --branch
    Then git.pushHead is called with branch "staging"
    And no push call receives the branch "main"

  @api @smoke @positive
  Scenario: [284.4] Production deploy with no flags still pushes to main
    When I run "apso deploy" with no flags
    Then serverSidePush is called with branch "main"

  @api @regression @positive
  Scenario Outline: [284.5] An explicit --branch is used as given in both environments
    When I run "apso deploy --env <env> --branch feature-x"
    Then serverSidePush is called with branch "feature-x"

    Examples:
      | env        |
      | staging    |
      | production |

  @api @regression @positive
  Scenario Outline: [284.6] The resolved branch is logged before the push on both push paths
    Given the staging deployment row is on the branch "stage-orders"
    When I run "apso deploy --env staging <flag>" with no --branch
    Then the output contains "acme/orders#stage-orders"
    And that line is logged before <push call> is called

    Examples:
      | flag        | push call       |
      | --local-git | git.pushHead    |
      |             | serverSidePush  |

  @api @regression @positive
  Scenario: [284.7] The Deploying line shows the resolved branch
    Given the staging deployment row has no serviceBranch
    When I run "apso deploy --env staging --skip-push" with no --branch
    Then the output contains "Deploying \"orders\" (staging) from acme/orders#staging..."
    And neither serverSidePush nor git.pushHead is called

  @api @regression @positive
  Scenario: [284.8] The --branch flag has no fixed default and its help states the per-environment default
    When I read the "branch" flag of the deploy command
    Then the flag has no default value
    And its description contains "main for production"
    And its description contains "staging"

  @api @critical @negative
  Scenario: [284.9] Staging deploy without --branch stops before any push when the service has no staging environment
    Given the service has no staging deployment row
    When I run "apso deploy --env staging" with no --branch
    Then the command fails with "This service has no staging environment. Run 'apso env add staging'."
    And neither serverSidePush nor git.pushHead is called

  @api @critical @negative
  Scenario: [284.10] Staging deploy without --branch refuses a staging branch that is the production branch
    Given the staging deployment row is on the branch "main"
    When I run "apso deploy --env staging" with no --branch
    Then the command fails with "The staging environment uses the production branch main. Pass --branch to choose where to push."
    And neither serverSidePush nor git.pushHead is called

  @api @regression @security
  Scenario: [284.11] A branch name from the platform is passed to git as one argument, not through a shell
    Given the staging deployment row is on the branch "x;touch pwned"
    When I run "apso deploy --env staging --local-git" with no --branch
    Then git is run with the arguments "push", "-u", "origin" and "HEAD:x;touch pwned"
    And no shell runs the command
