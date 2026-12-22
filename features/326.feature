Feature: Go PostgREST-only reads

  Background:
    Given a generated Go service with a tenant-scoped Project entity
    And the service has projects in two tenants

  Scenario: [326.1] Filter rows on a Go list without a dialect header
    When a member sends a PostgREST column filter
    Then the list includes only its matching rows

  Scenario: [326.2] Refuse legacy query parameters with their PostgREST equivalents
    When a request sends a nestjsx query parameter
    Then the response status is 400
    And the response names that parameter and its PostgREST equivalent

  Scenario: [326.3] Refuse the nestjsx dialect header
    When a request sends the nestjsx dialect header
    Then the response status is 400
    And the response identifies PostgREST as the accepted syntax

  Scenario: [326.4] Refuse a nestjsx join on a read by ID
    When a caller reads a project by ID with a nestjsx join parameter
    Then the response status is 400
    And the response recommends a PostgREST select embed

  Scenario: [326.5] Refuse a nestjsx parameter sent as an array
    When a list request sends a nestjsx filter as an array
    Then the response status is 400
    And the response identifies the filter parameter

  Scenario: [326.6] Refuse a nestjsx filter from a tenant caller
    When an authenticated tenant caller sends a nestjsx filter on a scoped route
    Then the response status is 400

  Scenario: [326.7] Return a bare JSON array when the list has no query parameters
    When an authenticated tenant caller lists projects without query parameters
    Then the response contains a bare JSON array of its projects

  Scenario: [326.8] Declare only PostgREST arguments for the Go MCP list tool
    When a caller inspects and calls the Go MCP list tool
    Then the tool exposes the PostgREST list arguments and one filter per column
    And the tool returns rows that match the caller's tenant and column filter
