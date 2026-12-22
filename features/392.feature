Feature: TypeScript GraphQL enum names and scaffold diagnostics

  Scenario: [392.1] Generated GraphQL enum member names are valid and unique
    Given an enum with case collisions, punctuation collisions, and reserved names
    When the TypeScript GraphQL generator writes the enum
    Then each member has a distinct GraphQL name and retains its original value

  Scenario: [392.2] The generated TypeORM default retains the configured enum label
    Given two enum labels whose names normalize to the same value
    When the GraphQL generator writes an entity with a default of the second label
    Then the default refers to the member for the second label

  Scenario: [392.3] A stock legacy scaffold gets an actionable error before generation
    Given the TypeScript scaffold starts the stock REST module and has no loader
    When I run apso generate for a GraphQL schema
    Then the command fails before it writes generated files or dependencies
    And the error names the loader and the GraphQL app module

  Scenario: [392.4] A custom GraphQL entry point needs no loader
    Given a TypeScript entry point starts the GraphQL module directly
    When I run apso generate for a GraphQL schema
    Then the command generates the GraphQL service

  Scenario: [392.5] The default scaffold can use the GraphQL loader
    Given the TypeScript scaffold has the GraphQL loader
    When I run apso generate for a GraphQL schema
    Then the command generates the GraphQL service
