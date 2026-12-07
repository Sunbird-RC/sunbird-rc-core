@ignore
Feature: Registry schema, called from registry-v2.feature

  # Arguments: bearer (an admin token), schema (the request body), and osid when
  # the schema already exists. A published schema cannot be deleted, and its
  # definitions cannot change, but its _osConfig can: updating keeps a stack the
  # scenario has run on before in step with registryV2.json.
  Scenario: save schema
    * def existing = karate.get('osid')
    * def verb = existing ? 'put' : 'post'
    * url baseurl
    * path existing ? 'api/v1/Schema/' + existing : 'api/v1/Schema'
    * header Authorization = bearer
    * request schema
    * method verb
    * status 200
    * match response.params.status == 'SUCCESSFUL'
