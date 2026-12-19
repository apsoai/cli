@issue-335
Feature: Put the extractLimitInfo doc comment above extractLimitInfo in the API client
  As a developer who reads src/lib/api/client.ts
  I want each function to have its own doc comment directly above it
  So that extractLimitInfo has a doc and pickMessage has one doc block only

  Background:
    Given the doc test parses src/lib/api/client.ts with ts.createSourceFile

  @api @regression @positive
  Scenario: [335.1] Put the extractLimitInfo doc comment directly above extractLimitInfo
    When the doc test reads the JSDoc comments attached to the function "extractLimitInfo"
    Then the function has exactly 1 JSDoc comment
    And that comment contains "Pull an entitlement/limit code + upgrade URL out of an error body."

  @api @regression @negative
  Scenario: [335.2] Keep exactly one doc comment above pickMessage
    When the doc test reads the JSDoc comments attached to the function "pickMessage"
    Then the function has exactly 1 JSDoc comment
    And that comment contains "Pick the error sentence from an error body"
    And that comment does not contain "Pull an entitlement/limit code"

  @api @regression @edge-case
  Scenario: [335.3] Keep one copy of the extractLimitInfo doc text in the file
    When the doc test counts "Pull an entitlement/limit code + upgrade URL out of an error body." in the file
    Then the count is 1
