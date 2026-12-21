@issue-168
Feature: Import connects to Postgres without forcing SSL
  As a developer importing a local Postgres or Supabase database
  I want apso import to connect to a server that has no SSL
  So that I do not have to add ?sslmode=disable by hand

  @api @smoke @positive
  Scenario: [168.1] Introspect a local database that has no SSL
    Given the connection string "postgresql://postgres:postgres@localhost:55440/postgres"
    When apso import supabase opens its pg client
    Then the pg client's ssl setting is false

  @api @regression @edge-case
  Scenario Outline: [168.2] Treat every loopback or socket host as local
    Given the connection string "<connection>"
    When apso import supabase opens its pg client
    Then the pg client's ssl setting is false

    Examples:
      | connection                                                      |
      | postgresql://postgres:postgres@127.0.0.1:5432/postgres          |
      | postgresql://postgres:postgres@[::1]:5432/postgres              |
      | postgresql:///postgres                                          |
      | postgresql:///postgres?host=/var/run/postgresql                 |
      | postgresql://postgres:postgres@127.0.0.2:5432/postgres          |

  @api @critical @security
  Scenario: [168.3] Keep SSL for a remote host with no sslmode
    Given the connection string "postgresql://postgres:s3cr3t@db.ref.supabase.co:5432/postgres"
    When apso import supabase opens its pg client
    Then the pg client's ssl setting is an object with rejectUnauthorized false

  @api @critical @security
  Scenario: [168.4] An sslmode in the connection string wins over the local default
    Given the connection string "postgresql://postgres:postgres@localhost:5432/postgres?sslmode=verify-full"
    When apso import supabase opens its pg client
    Then the pg client's ssl setting is an object
    And the pg client's ssl setting does not set rejectUnauthorized to false

  @api @regression @positive
  Scenario: [168.5] sslmode=disable still turns SSL off for a remote host
    Given the connection string "postgresql://postgres:s3cr3t@db.internal:5432/postgres?sslmode=disable"
    When apso import supabase opens its pg client
    Then the pg client's ssl setting is false

  @api @critical @positive
  Scenario: [168.6] The data copy picks SSL for the source and the target separately
    Given the source connection string "postgresql://postgres:s3cr3t@db.ref.supabase.co:5432/postgres"
    And the target connection string "postgresql://postgres:postgres@localhost:55440/postgres"
    When apso import data opens the source reader and the target writer
    Then the source pg client's ssl setting is an object with rejectUnauthorized false
    And the target pg client's ssl setting is false

  @api @regression @negative
  Scenario: [168.7] A remote server without SSL gets an error that names the fix
    Given the connection string "postgresql://postgres:s3cr3t@db.internal:5432/postgres"
    And the server answers "The server does not support SSL connections (postgresql://postgres:s3cr3t@db.internal:5432/postgres)"
    When apso import supabase introspects the database
    Then the error says "Failed to introspect database: The server does not support SSL connections"
    And the error says "sslmode=disable"
    And the error says "postgresql://postgres:****@db.internal:5432/postgres"
    And the error does not contain "s3cr3t"

  @api @critical @security
  Scenario: [168.8] A host query parameter decides which host is local
    Given the connection string "postgresql://postgres:s3cr3t@localhost:5432/postgres?host=db.ref.supabase.co"
    When apso import supabase opens its pg client
    Then the pg client's ssl setting is an object with rejectUnauthorized false

  @api @regression @edge-case
  Scenario: [168.9] ssl=true in the connection string keeps SSL on for localhost
    Given the connection string "postgresql://postgres:postgres@localhost:5432/postgres?ssl=true"
    When apso import supabase opens its pg client
    Then the pg client's ssl setting is not false

  @api @regression @negative
  Scenario: [168.10] The data copy gives the same hint when the target refuses SSL
    Given the target connection string "postgresql://postgres:s3cr3t@db.internal:5432/postgres?application_name=apso"
    And the server answers "The server does not support SSL connections"
    When apso import data opens the target writer
    Then the error says "The server does not support SSL connections"
    And the error says "&sslmode=disable"

  @api @regression @edge-case
  Scenario: [168.11] A malformed connection string does not crash the SSL choice
    Given the connection string "not a url :s3cr3t@"
    And the server answers "The server does not support SSL connections (not a url :s3cr3t@)"
    When apso import supabase introspects the database
    Then the error says "Failed to introspect database"
    And the error says "?sslmode=disable"
    And the error does not contain "s3cr3t"

  @api @critical @security
  Scenario Outline: [168.12] The host pg connects to decides whether SSL is off
    Given the connection string "<connection>"
    And the environment sets PGHOST to "<pghost>"
    When apso import supabase opens its pg client
    Then the pg client's ssl setting is an object with rejectUnauthorized false

    Examples:
      | connection                                                                  | pghost            |
      | postgresql://postgres:s3cr3t@db.internal/postgres?host=                     |                   |
      | postgresql://u:s3cr3t@localhost/db?host=localhost&host=db.remote.example    |                   |
      | postgresql:///postgres                                                      | db.remote.example |

  @api @critical @security
  Scenario: [168.13] PGSSLMODE in the environment wins over the local default
    Given the connection string "postgresql://postgres:postgres@localhost:5432/postgres"
    And the environment sets PGSSLMODE to "require"
    When apso import supabase opens its pg client
    Then the pg client's ssl setting is not false

  @api @critical @security
  Scenario Outline: [168.14] A host name that only starts with 127. keeps SSL
    Given the connection string "<connection>"
    When apso import supabase opens its pg client
    Then the pg client's ssl setting is an object with rejectUnauthorized false

    Examples:
      | connection                                                      |
      | postgresql://postgres:s3cr3t@127.db.example.com:5432/postgres   |
      | postgresql://postgres:s3cr3t@127.0.0.1.nip.io:5432/postgres     |
      | postgresql://postgres:s3cr3t@localhost.example.com:5432/postgres |

  @api @critical @security
  Scenario: [168.15] An empty sslmode keeps SSL on for a remote host
    Given the connection string "postgresql://postgres:s3cr3t@db.remote.example:5432/postgres?sslmode="
    When apso import supabase opens its pg client
    Then the pg client's ssl setting is an object with rejectUnauthorized false

  @api @regression @edge-case
  Scenario: [168.16] A connection string that the parser rejects keeps SSL on
    Given the connection string "postgresql://postgres:s3cr3t@[bad/postgres"
    When apso import supabase opens its pg client
    Then the ssl option passed to the pg client is an object with rejectUnauthorized false
    And the error does not contain "s3cr3t"
