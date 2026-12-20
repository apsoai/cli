@issue-158
Feature: Nested join lines in generated TypeScript controllers
  As a developer running apso generate for a TypeScript service
  I want each controller's nested join allowlist built in memory
  So that generate never fails on a missing nested-joins temp file

  Background:
    Given an .apsorc where User has many Post, Post has many Comment and Post has many Like

  @api @critical @positive
  Scenario: [158.1] A controller lists every nested join of a two-level relationship
    When generateController renders the User controller
    Then the User controller contains the line "\"posts.comments\": { eager: false },"
    And the User controller contains the line "\"posts.likes\": { eager: false },"
    And the User controller does not contain "includeFile"
    And the User controller parses as TypeScript with no syntax errors

  @api @critical @negative
  Scenario: [158.3] Generation succeeds when the temp directory does not exist
    Given os.tmpdir() is mocked to return a directory that does not exist
    When generateController renders the User controller
    Then the call resolves without an error
    And the User controller contains the line "\"posts.comments\": { eager: false },"

  @api @regression @edge-case
  Scenario: [158.4] Two renders of the same entity at once both succeed
    When generateController renders the User controller twice in parallel
    Then both calls resolve without an error
    And both User controllers contain the line "\"posts.comments\": { eager: false },"

  @api @regression @edge-case
  Scenario: [158.5] An entity with no relationships gets no nested join lines
    Given the .apsorc also has an entity Tag with no relationships
    When generateController renders the Tag controller
    Then the Tag controller contains no line ending in ": { eager: false },"
    And the Tag controller does not contain "undefined"
    And the Tag controller parses as TypeScript with no syntax errors
