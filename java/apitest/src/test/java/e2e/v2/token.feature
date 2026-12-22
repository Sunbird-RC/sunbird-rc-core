@ignore
Feature: Keycloak token, called from registry-v2.feature

  # Arguments: for an admin token, clientSecret; for a user token, username and password.
  Scenario: token
    * def fields = karate.get('username') ? { grant_type: 'password', client_id: 'registry-frontend', username: username, password: password } : { grant_type: 'client_credentials', client_id: 'admin-api', client_secret: clientSecret }
    * url keycloakUrl
    * path 'auth/realms/sunbird-rc/protocol/openid-connect/token'
    # Host makes the token's issuer the in-network URL the registry and
    # oid4vc-service expect. X-Forwarded-For satisfies the realm's "HTTPS required
    # for external requests" when Docker presents host requests as external (as on
    # macOS); Keycloak runs with PROXY_ADDRESS_FORWARDING=true.
    * header Host = 'keycloak:8080'
    * header X-Forwarded-For = '127.0.0.1'
    * form fields fields
    * method post
    * status 200
    * def bearer = 'Bearer ' + response.access_token
