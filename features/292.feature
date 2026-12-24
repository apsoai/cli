Feature: Generate append-only Python and Go entities

  Scenario: [292.1] Accept a valid append-only schema
    Given a Python or Go entity with appendOnly set to true
    When I validate its generator configuration
    Then validation succeeds

  Scenario: [292.2] Generate a Python append-only API
    Given an append-only entity and a mutable entity
    When I generate the Python service
    Then the append-only entity has list, get, and create routes
    And it has no update, replace, or delete operation or input schema
    And the mutable entity retains its write routes

  Scenario: [292.3] Generate a Go append-only API
    Given an append-only entity and a mutable entity
    When I generate the Go service
    Then the append-only entity has list, get, and create routes
    And it has no update or delete handler, service method, or DTO
    And the mutable entity retains its write routes

  Scenario: [292.4] Limit append-only MCP tools
    Given an append-only entity with mcp set to true
    When I generate a Python or Go service
    Then its MCP surface contains read and create tools only

  Scenario: [292.5] Limit append-only GraphQL mutations
    Given an append-only entity and a mutable entity
    When I generate the Python or Go GraphQL schema
    Then the append-only entity has a create mutation
    And it has no update or delete mutation
    And the mutable entity retains its full mutation set

  Scenario: [292.6] Reject a foreign key action that can remove rows
    Given a Python or Go append-only entity with an ON DELETE CASCADE foreign key
    When I run apso generate
    Then generation exits with code 1 and writes no files
