@issue-485
Feature: Lifecycle checks for hosted storage tools in generated services
  As a maintainer of the Apso CLI
  I want repeatable lifecycle checks for generated services with storage
  So that a change to a generator cannot remove or break the file tools

  Background:
    Given a storage API stub on 127.0.0.1 verifies the application token, the tenant and the grant of each request
    And APSO_STORAGE_CONFIG has the stub address, the environment "staging" and the bucket "invoices"
    And the stub keeps the files of tenant "org_a" and tenant "org_b" separate
    And the .apsorc of each service starts from "test/apsorc-json/storage-valid.json" with a "jwt" auth block
    And the entity "Invoice" has mcp set to true and scopeBy "organizationId"

  @e2e @smoke @positive
  Scenario Outline: [485.1] Serve storage tools from a new generated service
    Given a new <language> project has the storage bucket "invoices" before its first "apso generate"
    When the service starts
    And a user of tenant "org_a" lists the tools on "/mcp"
    Then the tools include "upload_file", "list_files", "download_file" and "delete_file"
    When the user calls upload_file with name "a.bin" and the bytes [0, 255, 16, 128]
    Then the tool result is not an error
    And the stub stores the bytes [0, 255, 16, 128] for "a.bin" of tenant "org_a"
    When the user calls list_files
    Then the result has the file "a.bin"

    Examples:
      | language   |
      | typescript |
      | python     |
      | go         |

  @e2e @regression @positive
  Scenario Outline: [485.2] Preserve a file and tool registration after regeneration and restart
    Given a running <language> service uploaded "a.bin" with the bytes [0, 255, 16, 128]
    When I stop the service
    And I run "apso generate" again
    And I build the service
    And I start a new process
    And a user of tenant "org_a" lists the tools on "/mcp"
    Then the tools include "upload_file", "list_files", "download_file" and "delete_file"
    When the user calls download_file for "a.bin"
    Then the decoded content is the bytes [0, 255, 16, 128]

    Examples:
      | language   |
      | typescript |
      | python     |
      | go         |

  @e2e @regression @positive
  Scenario Outline: [485.3] Add storage tools to an existing service after regeneration
    Given a <language> service has no storage declaration
    And its "/mcp" lists no storage tool
    When I add the storage bucket "invoices" to its .apsorc
    And I run "apso generate"
    And I start the service
    Then the tools on "/mcp" include "upload_file", "list_files", "download_file" and "delete_file"
    And the tools include the entity tool "list_invoices"
    When a user of tenant "org_a" calls upload_file with name "a.bin" and the bytes [0, 255, 16, 128]
    Then the stub stores the bytes [0, 255, 16, 128] for "a.bin" of tenant "org_a"

    Examples:
      | language   |
      | typescript |
      | python     |
      | go         |

  @e2e @critical @security
  Scenario Outline: [485.4] Reject a file request from another tenant
    Given tenant "org_a" has the file "a.bin" in a running <language> service
    When a user with the tenant claim "org_b" calls download_file for "a.bin"
    And that user calls delete_file for "a.bin"
    Then each tool result is an error that contains "404"
    When that user calls list_files
    Then the result has no file
    And no tool result contains the content of "a.bin"
    And the stub receives no request under "/tenants/org_a/" for those calls
    And "a.bin" still has its version

    Examples:
      | language   |
      | typescript |
      | python     |
      | go         |

  @e2e @critical @negative @security
  Scenario Outline: [485.5] Refuse deletion without the required storage grant
    Given tenant "org_a" has the file "a.bin" in a running <language> service
    And the storage grant "remove" is absent
    When a user of tenant "org_a" calls delete_file for the version of "a.bin"
    Then the tool result is an error that contains "403"
    And "a.bin" still has its version
    When the user calls download_file for "a.bin"
    Then the tool result is not an error

    Examples:
      | language   |
      | typescript |
      | python     |
      | go         |

  @e2e @regression @edge-case
  Scenario Outline: [485.6] Delete one file version and preserve the remaining version
    Given a user of tenant "org_a" uploaded "a.bin" with the bytes [1] to a running <language> service
    And that user uploaded "a.bin" again with the bytes [2]
    When the user calls delete_file with the version ID of the first upload
    Then the tool result is not an error
    And the stub has only the version of the second upload for "a.bin"
    When the user calls download_file for "a.bin"
    Then the decoded content is the bytes [2]

    Examples:
      | language   |
      | typescript |
      | python     |
      | go         |

  @e2e @regression @edge-case
  Scenario Outline: [485.7] Preserve a service without storage
    Given a new <language> project has no storage declaration
    When I run "apso generate"
    And I start the service with a valid APSO_STORAGE_CONFIG
    Then no generated file contains "upload_file", "list_files", "download_file" or "delete_file"
    And the tools on "/mcp" are only the entity tools of "Invoice"
    And a user of tenant "org_a" can call the entity tool "list_invoices"
    And the stub receives no request

    Examples:
      | language   |
      | typescript |
      | python     |
      | go         |
