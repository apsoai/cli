@issue-401
Feature: Python PostgREST relation projections
  Background:
    Given Gadget 1 named "Alpha" belongs to category "Tools"
    And its note "first" has step "Open" in the caller's tenant
    And the caller can read all three relations

  @api @smoke @positive
  Scenario: [401.1] Select columns in singular and collection relations
    When I GET "/api/gadgets?select=name,category(name),notes(name)"
    Then the first row is exactly {"name":"Alpha","category":{"name":"Tools"},"notes":[{"name":"first"}]}

  @api @critical @positive
  Scenario: [401.2] Project scoped nested relations on lists and reads by ID
    When I request "select=name,notes(name,steps(label:name))" on the gadget list and Gadget 1
    Then both return the gadget as {"name":"Alpha","notes":[{"name":"first","steps":[{"label":"Open"}]}]}

  @api @critical @negative
  Scenario: [401.3] Reject an unknown relation
    When I GET "/api/gadgets?select=notes(missing(*))"
    Then the response status is 400 and the detail names the unknown relation "missing"

  @api @regression @negative
  Scenario Outline: [401.4] Explain unsupported embed features
    When I GET "/api/gadgets?<query>"
    Then the response status is 400 and the detail names "<feature>"

    Examples:
      | query                            | feature |
      | select=items:notes(name)         | alias   |
      | select=...category(name)         | spread  |
      | notes=is.null                    | null    |
      | select=notes()                   | empty   |
      | select=notes(name)&notes.order=id | order   |
      | select=notes(name)&notes.limit=1 | limit   |
      | select=notes(name)&notes.offset=1 | offset  |

  @api @critical @security
  Scenario: [401.5] Check read permission on every relation
    Given the caller lacks permission to read steps
    When I request "select=notes(steps(name))" on the gadget list and Gadget 1
    Then both responses have status 403
