@issue-495
Feature: Public host names on the MCP endpoint of a deployed Go service
  As an owner of a deployed Go service
  I want the service to answer MCP requests for its public host name
  So that signed-in users can use the hosted MCP tools

  Background:
    Given a Go service generated with a "jwt" auth block and an entity in .apsorc that has mcp set to true
    And the service listens on a loopback address
    And "user_1" is a signed-in user with the tenant claim "org_a"

  @api @smoke @positive
  Scenario: [495.1] Answer a signed-in MCP request with a public Host header on a hosted service
    Given AWS_LAMBDA_FUNCTION_NAME is "my-service"
    When "user_1" lists the tools on "/mcp" with the Host header "my-service.staging.apso.dev"
    Then the response status is 200
    And the tools include the entity tools

  @api @critical @positive
  Scenario: [495.2] Answer a signed-in MCP request with a localhost Host header in local development
    Given AWS_LAMBDA_FUNCTION_NAME is not set
    When "user_1" lists the tools on "/mcp" with the Host header "localhost:3000"
    Then the response status is 200
    And the tools include the entity tools

  @api @critical @security
  Scenario Outline: [495.3] Refuse a hosted MCP request that has no valid credential
    Given AWS_LAMBDA_FUNCTION_NAME is "my-service"
    When a client sends <credential> to "/mcp" with the Host header "my-service.staging.apso.dev"
    Then the response status is 401
    And the response body contains no tool

    Examples:
      | credential                                    |
      | no credential                                 |
      | a token that a different key signed           |
      | the service API key in the "x-api-key" header |

  @api @critical @negative @security
  Scenario: [495.4] Keep the localhost protection when the service is not hosted
    Given AWS_LAMBDA_FUNCTION_NAME is not set
    When "user_1" lists the tools on "/mcp" with the Host header "my-service.staging.apso.dev"
    Then the response status is 403
    And the response body contains "invalid Host header"

  @api @critical @positive
  Scenario: [495.5] Answer an API key on the internal address of a hosted service
    Given AWS_LAMBDA_FUNCTION_NAME is "my-service"
    When I list the tools on "/mcp/internal" with the service API key and the Host header "my-service.staging.apso.dev"
    Then the response status is 200
    And the tools include the entity tools

  @api @regression @positive
  Scenario Outline: [495.6] Pin the MCP SDK version in go.mod
    Given .apsorc has <source>
    And "go.mod" does not contain "github.com/modelcontextprotocol/go-sdk"
    When I run "apso generate --language go"
    Then "go.mod" requires "github.com/modelcontextprotocol/go-sdk" at version "v1.9.1"
    And the output contains "go.mod"

    Examples:
      | source                                                   |
      | an entity with mcp set to true                           |
      | the storage bucket "invoices" and no entity that has mcp |

  @api @regression @edge-case
  Scenario: [495.7] Keep the pinned version after go mod tidy and a second generation
    When I run "apso generate --language go" and then "go mod tidy"
    And I run "apso generate --language go" again
    Then "go.mod" contains "github.com/modelcontextprotocol/go-sdk v1.9.1" 1 time
    And "go.mod" is the same before and after the second generation

  @api @regression @edge-case
  Scenario Outline: [495.8] Apply the minimum SDK version to an existing go.mod
    Given "go.mod" requires "github.com/modelcontextprotocol/go-sdk" at version "<declared>"
    When I run "apso generate --language go"
    Then "go.mod" requires "github.com/modelcontextprotocol/go-sdk" at version "<result>"
    And "go.mod" contains "github.com/modelcontextprotocol/go-sdk" 1 time

    Examples:
      | declared           | result       |
      | v1.4.1             | v1.9.1       |
      | v1.4.1 // indirect | v1.9.1       |
      | v1.9.1-pre.1       | v1.9.1       |
      | v1.9.1             | v1.9.1       |
      | v1.10.0            | v1.10.0      |
      | v1.10.0-rc.1       | v1.10.0-rc.1 |

  @api @regression @negative
  Scenario: [495.9] Leave go.mod unchanged for a service without MCP tools
    Given no entity in .apsorc has mcp
    And .apsorc has no storage block or has an empty buckets array
    When I run "apso generate --language go"
    Then "go.mod" does not change

  @api @regression @positive
  Scenario: [495.10] Record the reason for the hosted Host header setting
    When I run "apso generate --language go"
    Then "autogen/routes/mcp.go" contains "DisableLocalhostProtection"
    And the comment directly above that setting contains "DNS rebinding", "loopback" and "token"

  @api @critical @security
  Scenario Outline: [495.11] Refuse a hosted internal MCP request that has no valid API key
    Given AWS_LAMBDA_FUNCTION_NAME is "my-service"
    When a client sends <credential> to "/mcp/internal" with the Host header "my-service.staging.apso.dev"
    Then the response status is 401
    And the response body contains no tool

    Examples:
      | credential            |
      | no credential         |
      | an incorrect API key  |
      | the token of "user_1" |

  @api @regression @edge-case
  Scenario: [495.12] Report missing dependencies for the go mod download hint
    Given "go build ./..." prints "missing go.sum entry for go.mod file; to add it:" and then the indented hint "go mod download github.com/modelcontextprotocol/go-sdk"
    When I run "apso generate --language go"
    Then the command exits with code 0
    And stderr shows "Go project dependencies are missing"
