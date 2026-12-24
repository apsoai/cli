Feature: Create a nested parent in generated Python REST services

  Scenario: [310.1] Generate nested creates for either relationship declaration
    Given a ManyToOne or OneToMany relationship with cascadeInsert true
    When I generate a Python REST service
    Then the child model and service support one transaction for the rows

  Scenario: [310.2] Keep normal generation when cascadeInsert is disabled
    Given two schemas with cascadeInsert absent or false
    When I generate Python services for both schemas
    Then they produce the same files

  Scenario: [310.3] Validate the parent through its create schema
    Given a Python child with cascadeInsert enabled
    When I generate its request schemas
    Then the create schema uses the parent's create schema
    And the replace schema has no nested parent

  Scenario: [310.4] Prepare a new parent without a separate transaction
    Given a Python child with cascadeInsert enabled
    When I generate its service
    Then the parent builder prepares a new model
    And only the child transaction commits the new rows

  Scenario: [310.5] Protect the child's tenant scope
    Given a cascadeInsert relationship that carries scopeBy
    When I validate the schema or generate the Python service
    Then validation rejects that relationship

  Scenario: [310.6] Validate cascadeInsert for Python REST
    Given a Python schema with a valid cascadeInsert relationship
    When I run MCP schema validation
    Then REST passes validation
    And GraphQL fails validation
