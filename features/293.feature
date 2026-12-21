@issue-293
Feature: A scopeBy field can match a list of allowed values in a generated TypeScript service
  As a developer whose users hold grants to several facilities inside one organization
  I want a direct scopeBy field whose context value is a list to limit rows to that list
  So that a caller reads and writes only rows for the facilities they hold, without hand-written controllers

  Background:
    Given a TypeScript service generated with sign-in, where Visit has scopeBy ["organizationId", "facilityId"]
    And a smoke fixture sets request.facilityId to the JSON array in the test header "x-test-facility-ids" before ScopeGuard runs
    And organization 1 has Visit rows v1 with facilityId "f1", v2 with facilityId "f2" and v3 with facilityId "f3"
    And organization 2 has a Visit row v4 with facilityId "f1"
    And I am signed in as a member of organization 1 whose allowed facilityId list is ["f1", "f2"]

  @api @smoke @positive
  Scenario: [293.1] List returns only rows whose scoped field is in the caller's allowed list
    When I GET "/Visits" with the header "Prefer: count=exact"
    Then the response status is 200
    And the response ids are exactly v1 and v2
    And the Content-Range total is 2

  @api @critical @positive
  Scenario: [293.2] Create a row whose scoped field is in the caller's allowed list
    When I POST "/Visits" with facilityId "f2" and organizationId "2"
    Then the response status is 201
    And the stored row has facilityId "f2"
    And the stored row has organizationId "1"

  @api @critical @negative
  Scenario: [293.3] Refuse a get of a row whose scoped field is outside the allowed list
    When I GET "/Visits/v3"
    Then the response status is 403

  @api @critical @negative
  Scenario Outline: [293.4] Refuse an update or delete of a row outside the allowed list
    When I <method> "/Visits/v3"
    Then the response status is 403
    And row v3 is unchanged in the database

    Examples:
      | method |
      | PATCH  |
      | PUT    |
      | DELETE |

  @api @critical @security
  Scenario: [293.5] Refuse a create whose body names a value outside the allowed list
    When I POST "/Visits" with facilityId "f3"
    Then the response status is 403
    And no Visit row with facilityId "f3" was added

  @api @critical @negative
  Scenario: [293.6] Refuse a create whose body names no value for the list-scoped field
    When I POST "/Visits" with no facilityId
    Then the response status is 403
    And no Visit row was added

  @api @critical @security
  Scenario Outline: [293.7] A query filter or an or group cannot return rows outside the allowed list
    When I GET "/Visits?<query>"
    Then the response status is 200
    And the response ids are exactly <ids>

    Examples:
      | query                                  | ids        |
      | facilityId=eq.f3                       | none       |
      | or=(facilityId.eq.f3,facilityId.eq.f1) | v1         |
      | facilityId=in.(f1,f2,f3)               | v1 and v2  |

  @api @regression @edge-case
  Scenario: [293.8] An empty allowed list returns no rows and refuses writes with 403
    Given my allowed facilityId list is []
    When I GET "/Visits" with the header "Prefer: count=exact"
    Then the response status is 200
    And the response has no rows
    And the Content-Range total is 0
    And GET "/Visits/v1" answers 403
    And POST "/Visits" with facilityId "f1" answers 403
    And PATCH "/Visits/v1" answers 403
    And DELETE "/Visits/v1" answers 403

  @api @regression @edge-case
  Scenario: [293.9] A row in the allowed list but in another organization is still refused
    When I GET "/Visits/v4"
    Then the response status is 403
    And GET "/Visits" does not contain v4

  @api @regression @positive
  Scenario: [293.10] A scopeBy field with a single context value behaves as before
    Given no test header sets request.facilityId
    And Project has scopeBy "organizationId"
    When I GET "/Projects"
    Then the response status is 200
    And every returned row has organizationId "1"
    And POST "/Projects" with organizationId "2" stores organizationId "1"

  @api @regression @positive
  Scenario Outline: [293.11] A bypass role or service caller is not limited by the allowed list
    Given Visit has scopeOptions.bypassRoles ["support"]
    And I call as <caller>
    When I GET "/Visits"
    Then the response status is 200
    And the response contains v3

    Examples:
      | caller                                     |
      | a user of organization 1 with role support |
      | a service with a valid API key             |

  @api @critical @security
  Scenario: [293.12] Refuse an update whose body moves a row to a value outside the allowed list
    When I PATCH "/Visits/v1" with facilityId "f3"
    Then the response status is 403
    And row v1 still has facilityId "f1"

  @api @critical @security
  Scenario: [293.13] An embed onto an entity scoped by the same list loads only rows in the list
    Given VisitNote has scopeBy ["organizationId", "facilityId"] and a many-to-one relation to Visit
    And organization 1 has VisitNote n1 with facilityId "f1" and VisitNote n3 with facilityId "f3", both with visitId v1
    When I GET "/Visits?select=*,visitNotes(*)&id=eq.v1"
    Then the response status is 200
    And the response contains v1
    And the embedded visitNotes ids of v1 are exactly n1

  @api @critical @positive
  Scenario: [293.14] Read, update and delete a row whose scoped field is in the allowed list
    When I GET "/Visits/v1"
    Then the response status is 200
    And PATCH "/Visits/v1" with title "Checked" and no facilityId answers 200
    And row v1 has facilityId "f1" and organizationId "1"
    And PATCH "/Visits/v1" with facilityId "f2" answers 200
    And row v1 has facilityId "f2"
    And DELETE "/Visits/v1" answers 200

  @api @critical @security
  Scenario Outline: [293.15] Refuse a bulk create when any row names a value outside the list or none
    When I POST "/Visits/bulk" with rows <rows>
    Then the response status is 403
    And no Visit row was added

    Examples:
      | rows                                  |
      | facilityId "f1" and facilityId "f3"   |
      | facilityId "f1" and no facilityId     |

  @api @critical @negative
  Scenario: [293.16] Refuse a PUT that omits the list-scoped field
    When I PUT "/Visits/v1" with title "Replaced" and no facilityId
    Then the response status is 403
    And row v1 still has facilityId "f1"

  @api @critical @security
  Scenario Outline: [293.17] Refuse a write whose list-scoped value is not a string or a number
    When I PATCH "/Visits/v1" with facilityId <value>
    Then the response status is 403
    And row v1 still has facilityId "f1"

    Examples:
      | value  |
      | null   |
      | ["f1"] |
      | {}     |

  @api @critical @security
  Scenario Outline: [293.18] A foreign key in a write body must name a row inside the allowed list
    When I POST "/VisitNotes" with facilityId "f1" and visitId <visit>
    Then the response status is <status>

    Examples:
      | visit | status |
      | v3    | 403    |
      | v1    | 201    |

  @api @critical @security
  Scenario: [293.19] An embed onto an entity whose nested scope resolves to a list is refused
    Given VisitComment has scopeBy "visit.facilityId" and a many-to-one relation to Visit
    And organization 1 has VisitComment c1 with visitId v1
    When I GET "/Visits?select=*,visitComments(*)&id=eq.v1"
    Then the response status is 403
    And GET "/VisitComments" answers 403

  @api @critical @security
  Scenario: [293.20] A single-row create cannot pass the list check through a bulk property
    When I POST "/Visits" with facilityId "f3" and a bulk property with one row with facilityId "f1"
    Then the response status is 403
    And no Visit row with facilityId "f3" was added

  @api @critical @security
  Scenario: [293.21] A collection write cannot move a child row outside the allowed list
    Given Facility has scopeBy "organizationId" and a one-to-many relation visits to Visit on facilityId
    And organization 1 has Facility rows "f1" and "f3"
    When I PATCH "/Facilities/f3" with visits containing v1
    Then the response status is 403
    And row v1 still has facilityId "f1"

  @api @regression @edge-case
  Scenario Outline: [293.22] An embed keeps a parent whose children are all outside the allowed list
    Given VisitNote has scopeBy ["organizationId", "facilityId"] and a many-to-one relation to Visit
    And organization 1 has VisitNote n4 with facilityId "f3" and visitId v2
    And my allowed facilityId list is <list>
    When I GET "/Visits?select=*,visitNotes(*)&id=eq.v2"
    Then the response status is <status>
    And the response <result>

    Examples:
      | list         | status | result                                    |
      | ["f1", "f2"] | 200    | contains v2 with an empty visitNotes list |
      | []           | 200    | has no rows                               |
