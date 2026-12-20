@issue-348
Feature: Align CLI Node.js version metadata with the CI test matrix
  As a developer who installs or contributes to @apso/cli
  I want package.json, npm-shrinkwrap.json, .nvmrc, and README.md to state Node 22 or higher
  So that npm warns users on unsupported Node versions and contributors match CI

  @api @smoke @positive
  Scenario: [348.1] Declare Node >=22 in package.json and npm-shrinkwrap.json
    When I read "package.json" and "npm-shrinkwrap.json"
    Then the field "engines.node" in "package.json" equals ">=22"
    And the field "engines.node" of root package "" in "npm-shrinkwrap.json" equals ">=22"

  @api @smoke @positive
  Scenario: [348.2] Set .nvmrc to a Node major version in the CI test matrix
    When I read ".nvmrc" and ".github/workflows/unitTests.yml"
    Then the trimmed value of ".nvmrc" is an entry in the "node" matrix of ".github/workflows/unitTests.yml"
    And the trimmed value of ".nvmrc" is "22" or "24"

  @api @critical @negative
  Scenario: [348.3] Reject Node 18 and Node 20 with the engines.node range
    When I evaluate the field "engines.node" in "package.json" against Node versions "18.0.0", "18.20.4", "20.0.0", and "20.19.0"
    Then the range rejects "18.0.0"
    And the range rejects "18.20.4"
    And the range rejects "20.0.0"
    And the range rejects "20.19.0"

  @api @regression @edge-case
  Scenario: [348.4] Accept Node 22.0.0 and Node 24 and reject Node 21.9.9
    When I evaluate the field "engines.node" in "package.json" against Node versions "21.9.9", "22.0.0", "24.0.0", and "24.22.1"
    Then the range rejects "21.9.9"
    And the range accepts "22.0.0"
    And the range accepts "24.0.0"
    And the range accepts "24.22.1"

  @api @regression @positive
  Scenario: [348.5] State Node.js 22 or higher in the README.md install section
    When I read "README.md" in the CLI repo
    Then the "Install" section contains "Requires Node.js 22 or higher."
    And the "Install" section does not contain "Node.js 18"
