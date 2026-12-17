Feature: Rankings, levels and goals
  Read-only. The ranking page and the preferences panel load for any visitor.

  Scenario: The ranking loads with all three boards
    When I request "/ranking?username={user}"
    Then the response status is 200
    And the field "allTime" is a list
    And the field "weekly" is a list
    And the field "streaks" is a list
    And the field "weekStartsAt" is a date

  Scenario: A visitor who has not voted gets the default preferences
    When I request "/ranking/preferences?username={user}"
    Then the response status is 200
    And the field "gamificationEnabled" is true
    And the field "hiddenFromRanking" is false

  Scenario: Saving preferences without a username is rejected
    When I send "POST" "/ranking/preferences" with JSON "{\"gamificationEnabled\":false}"
    Then the response status is 400

  Scenario: The ranking admin view needs the API key
    When I send "GET" "/ranking/admin/quality" without credentials
    Then the response status is 401
