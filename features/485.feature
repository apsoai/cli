@issue-485
Feature: Lifecycle checks for hosted storage tools in generated services
  As a maintainer of the Apso CLI
  I want lifecycle checks for generated services with storage
  So that a generator change cannot remove or break the file tools

  # A Go service uses the tenant of the user as the storage tenant. A TypeScript or Python
  # service uses the storage tenant "default" for each user (features/512.feature and
  # features/511.feature), so for these languages the steps of [485.1] to [485.6] with the
  # stub apply to the tenant "default".

  Background:
    Given a storage API stub operates on 127.0.0.1
    And the stub examines the application token of each request
    And the stub examines the tenant of each request
    And the stub examines the grant of each request
    And the stub keeps the files of "default", "org_a" and "org_b" separate
    And APSO_STORAGE_CONFIG has the stub address
    And APSO_STORAGE_CONFIG has the environment "staging"
    And APSO_STORAGE_CONFIG has the bucket "invoices"
    And APSO_STORAGE_SIGNING_KEY has an ES256 private key
    And the stub has the public key for that private key
    And each .apsorc has the entity and the storage block of "test/apsorc-json/storage-valid.json"
    And the storage block of a TypeScript or Python .apsorc has a "signed-in" policy with the four operations
    And a TypeScript or Python service uses the storage tenant "default" in place of the tenant of the user
    And each .apsorc has a "jwt" auth block
    And the entity "Invoice" has the mcp value true
    And the entity "Invoice" has the scopeBy value "organizationId"
    And each user token has the permission "storage:upload"
    And each user token has the permission "storage:write"
    And each user token has the permission "storage:list"
    And each user token has the permission "storage:download"
    And each user token has the permission "storage:remove"

  @e2e @smoke @positive
  Scenario Outline: [485.1] Serve storage tools from a new generated service
    Given a new <language> project has the storage bucket "invoices"
    And "apso generate" did not run in this project before
    When I run "apso generate"
    And I start the service
    And a user of tenant "org_a" lists the tools on "/mcp"
    Then the tools include "upload_file"
    And the tools include "list_files"
    And the tools include "download_file"
    And the tools include "delete_file"
    When the user uploads "a.bin" with the bytes [0, 255, 16, 128] through upload_file
    Then the tool result is not an error
    And the stub has the bytes [0, 255, 16, 128] for "a.bin" of tenant "org_a"
    When the user calls list_files
    Then the tool result is not an error
    And the result has the file "a.bin"

    Examples:
      | language   |
      | typescript |
      | python     |
      | go         |

  @e2e @regression @positive
  Scenario Outline: [485.2] Preserve a file and tool registration after regeneration and restart
    Given a <language> service operates
    And the stub has "a.bin" of tenant "org_a" with the bytes [0, 255, 16, 128]
    And a user uploaded this file through upload_file
    When I stop the service
    And I run "apso generate" again
    And I build the service
    And I start a new process
    And a user of tenant "org_a" lists the tools on "/mcp"
    Then the tools include "upload_file"
    And the tools include "list_files"
    And the tools include "download_file"
    And the tools include "delete_file"
    When the user calls download_file for "a.bin"
    Then the file content is the bytes [0, 255, 16, 128]

    Examples:
      | language   |
      | typescript |
      | python     |
      | go         |

  @e2e @regression @positive
  Scenario Outline: [485.3] Add storage tools to an existing service after regeneration
    Given a <language> service has no storage block
    And the "/mcp" endpoint of the service lists no storage tool
    When I add the storage bucket "invoices" to the .apsorc
    And I run "apso generate"
    And I start the service
    And a user of tenant "org_a" lists the tools on "/mcp"
    Then the tools include "upload_file"
    And the tools include "list_files"
    And the tools include "download_file"
    And the tools include "delete_file"
    And the tools include the entity tool "list_invoices"
    When the user uploads "a.bin" with the bytes [0, 255, 16, 128] through upload_file
    Then the tool result is not an error
    And the stub has the bytes [0, 255, 16, 128] for "a.bin" of tenant "org_a"

    Examples:
      | language   |
      | typescript |
      | python     |
      | go         |

  @e2e @critical @security
  Scenario Outline: [485.4] Reject a file request from another tenant
    Given a <language> service operates
    And tenant "org_a" has the file "a.bin"
    When a user of tenant "org_b" calls download_file for "a.bin"
    Then the tool result is an error that contains "404"
    When the user of tenant "org_b" calls delete_file for "a.bin"
    Then the tool result is an error that contains "404"
    When the user of tenant "org_b" calls list_files
    Then the tool result is not an error
    And the result has no file
    And no tool result contains the content of "a.bin"
    And each of these calls sends a request to "/tenants/org_b/"
    And these calls send no request to "/tenants/org_a/"
    And the stub keeps the version of "a.bin"

    Examples:
      | language   |
      | go         |

  @e2e @critical @negative @security
  Scenario Outline: [485.5] Refuse deletion without the required storage grant
    Given a <language> service operates
    And tenant "org_a" has the file "a.bin"
    And the stub does not have the grant "remove" for the service
    When a user of tenant "org_a" calls delete_file for the version of "a.bin"
    Then the tool result is an error that contains "403"
    And the stub keeps the version of "a.bin"
    When the user calls download_file for "a.bin"
    Then the tool result is not an error

    Examples:
      | language   |
      | typescript |
      | python     |
      | go         |

  @e2e @regression @edge-case
  Scenario Outline: [485.6] Delete one file version and preserve the remaining version
    Given a <language> service operates
    And a user of tenant "org_a" uploads "a.bin" with the bytes [1]
    And the user uploads "a.bin" again with the bytes [2]
    When the user calls delete_file with the version ID of the first upload
    Then the tool result is not an error
    And the stub has only the second version of "a.bin"
    When the user calls download_file for "a.bin"
    Then the file content is the bytes [2]

    Examples:
      | language   |
      | typescript |
      | python     |
      | go         |

  @e2e @regression @edge-case
  Scenario Outline: [485.7] Preserve a service without storage
    Given a new <language> project has no storage block
    And the service environment has a valid APSO_STORAGE_CONFIG
    When I run "apso generate"
    Then no generated file contains "upload_file"
    And no generated file contains "list_files"
    And no generated file contains "download_file"
    And no generated file contains "delete_file"
    When I start the service
    And a user of tenant "org_a" lists the tools on "/mcp"
    Then the tools are only the entity tools of "Invoice"
    When the user calls the entity tool "list_invoices"
    Then the tool result is not an error
    And the stub receives no request

    Examples:
      | language   |
      | typescript |
      | python     |
      | go         |
