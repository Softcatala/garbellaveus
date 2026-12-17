@writes
Feature: Submitting a corrected transcription
  Writes one human transcription on a clip nobody has voted on, then deletes
  it with the API key. This is the path a player uses for "Corregeix".

  Scenario: A player's correction is stored without the API key and can be cleaned up
    Given the next untouched clip to evaluate for "transcription"
    When I submit the correction "prova automàtica fat" on the "transcription" clip
    Then the response status is 201
    And the correction is listed in the clip's transcriptions
