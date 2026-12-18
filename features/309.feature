@issue-309
Feature: Opt-in cascadeInsert relationship key for TypeScript services
  As a developer who generates a TypeScript service with Apso
  I want to create a child row and its new parent row in one POST
  So that a client does not need two requests and a client-side rollback

  Background:
    Given an .apsorc with the entities "Author" (field "name" text, required) and "Book" (field "title" text, required)

  @api @smoke @positive
  Scenario: [309.1] Create a child and its nested parent in one POST when cascadeInsert is true
    Given the relationship "Book" ManyToOne "Author" sets "cascadeInsert": true
    And the TypeScript service is generated and runs on PGlite
    When I POST "/Books" with title "Dune" and author { "name": "Frank Herbert" } and no authorId
    Then the response status is 201
    And the database has 1 Author row with name "Frank Herbert"
    And the database has 1 Book row with title "Dune" and its authorId equal to that Author row's id

  @api @critical @positive
  Scenario: [309.2] Carry cascadeInsert from a OneToMany declared on the parent side to the ManyToOne entity
    Given the relationship "Author" OneToMany "Book" sets "cascadeInsert": true
    When I run "apso generate --language typescript"
    Then the generated "Book/Book.entity.ts" has a @ManyToOne to Author with the option cascade: ["insert"]
    And the generated "Author/Author.entity.ts" has no cascade option on its @OneToMany
    And the class "BookCreate" in "Book/dtos/Book.dto.ts" has an optional property "author" of type "AuthorCreate"

  @api @regression @positive
  Scenario Outline: [309.3] Generate the same entity and DTO as before when cascadeInsert is not true
    Given the relationship "Book" ManyToOne "Author" <setting>
    When I run "apso generate --language typescript"
    Then the generated "Book/Book.entity.ts" is byte-identical to the output of the CLI before this change
    And the generated "Book/dtos/Book.dto.ts" is byte-identical to the output of the CLI before this change

    Examples:
      | setting                      |
      | does not set "cascadeInsert" |
      | sets "cascadeInsert": false  |

  @api @critical @negative
  Scenario: [309.4] Reject a nested parent that fails the parent's create validation with status 400
    Given the relationship "Book" ManyToOne "Author" sets "cascadeInsert": true
    And the TypeScript service is generated and runs on PGlite
    When I POST "/Books" with title "Dune" and author { "name": 42 }
    Then the response status is 400
    And the error names the property "author.name"
    And the database has 0 Author rows and 0 Book rows

  @api @critical @negative
  Scenario Outline: [309.5] Fail generation for a Python or Go service that sets cascadeInsert
    Given the relationship <declaration> sets "cascadeInsert": true
    When I run "apso generate --language <language>"
    Then the command exits with a non-zero status
    And the error says "cascadeInsert" and "<name>"
    And no file under "autogen" is written

    Examples:
      | declaration                | language | name   |
      | "Book" ManyToOne "Author"  | python   | Python |
      | "Book" ManyToOne "Author"  | go       | Go     |
      | "Author" OneToMany "Book"  | python   | Python |
      | "Author" OneToMany "Book"  | go       | Go     |

  @api @critical @security
  Scenario Outline: [309.6] Leave an existing parent unchanged when the nested object carries its id and new field values
    Given "Author" has primaryKeyType "<keyType>"
    And the relationship "Book" ManyToOne "Author" sets "cascadeInsert": true
    And the TypeScript service is generated and runs on PGlite
    And the database has 1 Author row with id A1 and name "Original"
    When I POST "/Books" with title "Dune" and author { "id": A1, "name": "Changed" }
    Then the response status is 201
    And the Author row with id A1 still has name "Original"
    And the new Book row's author has name "<bookAuthor>"
    And the database has <authors> Author rows

    Examples:
      | keyType | bookAuthor | authors |
      | uuid    | Original   | 1       |
      | serial  | Changed    | 2       |

  @api @critical @edge-case
  Scenario Outline: [309.7] Reject a POST with no usable foreign key or nested parent
    Given the relationship "Book" ManyToOne "Author" sets "cascadeInsert": true and is not nullable
    And the TypeScript service is generated and runs on PGlite
    When I POST "/Books" with title "Dune" and <body>
    Then the response status is 400
    And the database has 0 Book rows

    Examples:
      | body                                      |
      | no authorId and no author                 |
      | no authorId and author null               |
      | no authorId and author []                 |
      | authorId of a stored Author and author { "name": "X" } |
      | authorId of a stored Author and author null            |

  @api @regression @edge-case
  Scenario: [309.8] Combine cascadeInsert with an ON DELETE rule in one ManyToOne options object
    Given the relationship "Book" ManyToOne "Author" sets "cascadeInsert": true and "cascadeDelete": true
    When I run "apso generate --language typescript"
    Then the generated "Book/Book.entity.ts" has a @ManyToOne to Author with the options onDelete: "CASCADE" and cascade: ["insert"] in one object
    And the generated project passes "npx tsc --noEmit"

  @api @regression @negative
  Scenario Outline: [309.9] Reject cascadeInsert true on a ManyToMany or a OneToOne relationship
    Given the relationship "Book" <type> "Author" sets "cascadeInsert": true
    When I run "apso generate --language typescript"
    Then the command exits with a non-zero status
    And the error says "cascadeInsert" and "only a ManyToOne or OneToMany takes"

    Examples:
      | type       |
      | ManyToMany |
      | OneToOne   |

  @api @regression @positive
  Scenario: [309.10] Document cascadeInsert as opt-in in the schema and the MCP key table
    When I read "apsorc.schema.json"
    Then the relationship property "cascadeInsert" has type "boolean" and default false
    And its description says the parent route's guards do not run for the nested parent
    And the relationship key table in "src/commands/mcp/serve.ts" has a row for "cascadeInsert" that says "TypeScript only"

  @api @critical @negative
  Scenario: [309.11] Roll back the new parent when the child insert fails in the database
    Given "Book" field "title" is unique
    And the relationship "Book" ManyToOne "Author" sets "cascadeInsert": true
    And the TypeScript service is generated and runs on PGlite
    And the database has 1 Book row with title "Dune"
    When I POST "/Books" with title "Dune" and author { "name": "New Author" }
    Then the response status is not 201
    And the database has 0 Author rows with name "New Author"

  @api @critical @security
  Scenario Outline: [309.12] Refuse to generate cascadeInsert where the nested parent would skip a guard or cannot be built
    Given the relationship "Book" ManyToOne "Author" sets "cascadeInsert": true
    And <condition>
    When I run "apso generate --language typescript"
    Then the command exits with a non-zero status
    And the error says "cascadeInsert" and "<reason>"

    Examples:
      | condition                                                     | reason      |
      | "Author" sets "scopeBy"                                       | scopeBy     |
      | "Author" sets "permissions"                                   | permissions |
      | "Author" sets "http": false                                   | http        |
      | "Author" is a Better Auth entity                              | auth entity |
      | "Author" ManyToOne "Project" and "Project" sets "scopeBy"     | foreign key to Project |
      | the .apsorc sets "apiType": "graphql"                         | graphql     |
      | the relationship is "Author" ManyToOne "Author" instead       | itself      |
      | "Author" ManyToOne "Book" also sets "cascadeInsert": true     | cycle       |

  @api @critical @security
  Scenario: [309.13] Insert no parent from a PATCH with a nested parent
    Given the relationship "Book" ManyToOne "Author" sets "cascadeInsert": true
    And the TypeScript service is generated and runs on PGlite
    And the database has 1 Book row with id B1
    When I PATCH "/Books/B1" with author { "name": "Sneaky" }
    Then the database has 0 Author rows with name "Sneaky"

  @api @regression @edge-case
  Scenario: [309.14] Accept a POST with neither foreign key nor nested parent when the relationship is nullable
    Given the relationship "Book" ManyToOne "Author" sets "cascadeInsert": true and "nullable": true
    And the TypeScript service is generated and runs on PGlite
    When I POST "/Books" with title "Dune" only
    Then the response status is 201
    And the new Book row has authorId null
