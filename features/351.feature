@issue-351
Feature: Generate TypeScript controller specs without empty arrow functions
  As a developer generating a TypeScript service with the Apso CLI
  I want generated controller spec files to contain no empty function bodies
  So that npm run lint passes on a new service

  @api @smoke @positive
  Scenario: [351.1] Generate a controller spec without an empty arrow function
    Given a version 2 .apsorc with language "typescript" and entity "Workspace" with text field "name"
    When generateController renders "Workspace/Workspace.controller.spec.ts"
    Then the generated file contains "getOne: jest.fn(() => ({}))"
    And the generated file does not contain "=> {}"
    And the generated file does not contain "=> { }"
    And findEmptyFunctionBodies returns [] for the generated file
    And the generated file parses as TypeScript with no syntax errors

  @e2e @critical @positive
  Scenario: [351.2] Pass npm run lint on a generated project with two entities and one relationship
    Given a project directory made by scripts/new-test-project.mjs with "--name app-ts --language typescript"
    And its .apsorc defines entities "Workspace" and "Project" with a "OneToMany" relationship from "Workspace" to "Project"
    When I run "apso generate", "npm install", and "npm run lint" in that project
    Then "npm run lint" exits with code 0
    And the lint output reports 0 errors

  @api @critical @negative
  Scenario: [351.3] Fail the CLI spec check when a generated spec file contains an empty function body
    Given a spec source string with "getOne: jest.fn(() => {})"
    And a second spec source string with "function stub() {}"
    When findEmptyFunctionBodies inspects each source string
    Then it returns 1 finding for the first source string
    And it returns 1 finding for the second source string

  @api @regression @edge-case
  Scenario: [351.4] Detect an empty arrow function body that contains spaces or newlines
    Given spec source strings with "jest.fn(() => { })", "jest.fn(() => {\n  \n})", and "jest.fn(() => { /* todo */ })"
    And valid spec source strings with "jest.fn(() => ({}))" and "jest.fn(() => [])"
    When findEmptyFunctionBodies inspects each source string
    Then it returns 1 finding for each empty arrow function string
    And it returns 0 findings for each valid spec source string

  @api @critical @positive
  Scenario: [351.5] Pass the empty function check on all generated spec files for two entities and one relationship
    Given a version 2 .apsorc with language "typescript", entities "Workspace" and "Project", and "Workspace" OneToMany "Project"
    When generateAllFrom generates TypeScript files for that .apsorc
    Then the generated spec files are "Workspace/Workspace.controller.spec.ts", "Workspace/Workspace.service.spec.ts", "Project/Project.controller.spec.ts", and "Project/Project.service.spec.ts"
    And findEmptyFunctionBodies returns [] for each generated spec file
    And each generated spec file parses as TypeScript with no syntax errors

  @api @regression @edge-case
  Scenario: [351.6] Report line numbers for function expressions, methods, and nested functions without object false positives
    Given a spec source string with:
      """
      const req = { search: {}, options: {} };
      const helper = function () {};
      const mock = {
        getOne() { },
        run() {
          return () => {
          };
        }
      };
      """
    When findEmptyFunctionBodies inspects the source string
    Then it returns 3 findings on lines 2, 4, and 6
    And it reports no finding on lines 1 or 5
