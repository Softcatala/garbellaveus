Feature: Email reminders opt-in
  Read-only. Never sends an email: only the status check and the token
  endpoints with links that cannot be valid.

  Scenario: A visitor who never subscribed is not subscribed
    When I request "/subscriptions/status?username={user}"
    Then the response status is 200
    And the field "subscribed" is false

  Scenario Outline: A forged or broken email link is refused
    When I send "POST" "<path>" with JSON "{\"token\":\"<token>\"}"
    Then the response status is 400

    Examples:
      | path                       | token                                   |
      | /subscriptions/confirm     | not-a-token                             |
      | /subscriptions/confirm     | eyJlbWFpbCI6ImFAYi5jIn0.deadbeef        |
      | /subscriptions/confirm     | v2.AAAAAAAAAAAAAAAA.AAAAAAAAAAAAAAAAAAAA |
      | /subscriptions/unsubscribe | not-a-token                             |
      | /subscriptions/unsubscribe | v2.AAAAAAAAAAAAAAAA.AAAAAAAAAAAAAAAAAAAA |

  Scenario: An unsubscribe link with the token in the query string is refused when forged
    When I send "POST" "/subscriptions/unsubscribe?token=not-a-token" with JSON "{}"
    Then the response status is 400
