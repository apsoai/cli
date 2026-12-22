Feature: Create a nested parent in generated Go REST services

  Scenario: [311.1] Generate a nested create for either relationship declaration
    Given a ManyToOne or OneToMany relationship with cascadeInsert true
    When I generate a Go REST service
    Then the child input accepts the parent's create input
    And the service records the inserted parent's key

  Scenario: [311.2] Keep normal generation when cascadeInsert is disabled
    Given two schemas with cascadeInsert absent or false
    When I generate Go services for both schemas
    Then they produce the same files

  Scenario: [311.3] Use the parent's normal binding rules
    Given a Go child with cascadeInsert enabled
    When I generate the request handler and input
    Then the nested parent retains the required fields from its create input

  Scenario: [311.4] Insert both rows in one transaction
    Given a Go child with cascadeInsert enabled
    When I generate its service
    Then explicit inserts add the parent and child in one transaction

  Scenario: [311.5] Protect the child's tenant scope
    Given a cascadeInsert relationship that carries scopeBy
    When I validate the schema or generate the Go service
    Then validation rejects that relationship

  Scenario: [311.6] Describe nested creation in the Go MCP tool
    Given the child sets cascadeInsert and exposes its create MCP tool
    When I generate a Go service
    Then the tool schema offers a nested parent or its foreign key
