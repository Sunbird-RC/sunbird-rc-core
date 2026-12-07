@env=v2
Feature: Registry on the V2 stack, from an attested record to a credential in a wallet

  # Runs with MODE=v2 against docker-compose.yml plus
  # test_environments/docker-compose.v2-test.yml (make test-v2): the registry signs
  # through credentials-service, claim-ms handles attestation, and oid4vc-service
  # issues to a wallet from the registry record, only once it is attested.

  Background:
    * url baseurl
    * def data = read('registryV2.json')
    * def Wallet = Java.type('e2e.v2.Wallet')
    * def suffix = '' + (java.lang.System.currentTimeMillis() % 100000000)
    * def password = 'abcd@123'
    * configure retry = { count: 20, interval: 3000 }

  Scenario: attest a record, then issue it to a wallet only while it is attested
    # --- a credential type oid4vc-service issues from the Pupil record -----------
    # First, because the Pupil schema's attestation policy names it.
    Given url identityUrl
    And path 'did/generate'
    And request { content: [ { alsoKnownAs: ['pupil-marks-issuer'], services: [], method: 'rcw' } ] }
    When method post
    Then status 201
    * def issuerDid = response[0].id
    * def credentialName = 'Pupil Marks ' + suffix
    Given url schemaUrl
    And path 'credential-schema'
    And request
      """
      {
        "schema": {
          "type": "https://w3c-ccg.github.io/vc-json-schemas/",
          "version": "1.0.0",
          "id": "#('pupil-marks-' + suffix)",
          "name": "#(credentialName)",
          "author": "#(issuerDid)",
          "authored": "2026-01-01T00:00:00.000Z",
          "schema": {
            "$id": "#('PupilMarks-' + suffix)",
            "$schema": "https://json-schema.org/draft/2019-09/schema",
            "description": "A pupil's attested marks",
            "type": "object",
            "properties": { "name": { "type": "string" }, "marks": { "type": "string" } },
            "required": ["name", "marks"],
            "additionalProperties": true
          }
        },
        "tags": ["registry-v2-e2e"],
        "status": "PUBLISHED",
        "oid4vciConfig": { "oid4vciEnabled": true, "oid4vciFormats": ["jwt_vc_json"] }
      }
      """
    When method post
    Then status 201
    * def credentialConfigurationId = response.schema.id
    Given url oid4vcUrl
    And path '.well-known/openid-credential-issuer'
    And retry until responseStatus == 200 && response.credential_configurations_supported[credentialConfigurationId] != null
    When method get

    # --- schemas -------------------------------------------------------------
    Given url baseurl
    * def admin = call read('token.feature') { clientSecret: '**********' }
    # Created, or updated when already present, so the scenario can run again on
    # one stack (a published schema cannot be deleted).
    Given path 'api/v1/Schema/search'
    And header Authorization = admin.bearer
    And request { filters: {} }
    When method post
    Then status 200
    * def schemas = response.data || response
    * def osidOf = function(name){ var s = karate.filter(schemas, function(x){ return x.name == name }); return s.length ? s[0].osid : null }
    * def tutorOsid = osidOf('Tutor')
    * def pupilOsid = osidOf('Pupil')
    * karate.call('classpath:e2e/v2/save-schema.feature', { bearer: admin.bearer, schema: data.tutorSchema, osid: tutorOsid })
    # The policy offers this run's credential type in a wallet once granted.
    * def pupilDefinition = JSON.parse(data.pupilSchema.schema)
    * pupilDefinition._osConfig.attestationPolicies[0].oid4vcCredentialConfigurationId = credentialConfigurationId
    * def pupilSchema = { name: '#(data.pupilSchema.name)', schema: '#(JSON.stringify(pupilDefinition))', status: '#(data.pupilSchema.status)' }
    * karate.call('classpath:e2e/v2/save-schema.feature', { bearer: admin.bearer, schema: pupilSchema, osid: pupilOsid })
    # Definitions load asynchronously; search answers once Pupil is known.
    Given path 'api/v1/Pupil/search'
    And request { filters: {} }
    And retry until responseStatus == 200
    When method post
    # Signing a Pupil looks up its credential schema by tag. credential-schema
    # caches that lookup for a few seconds, and the registry looked it up (and
    # found none) just before creating it, so wait until the lookup sees it.
    Given url schemaUrl
    And path 'credential-schema'
    And param tags = 'Pupil'
    And retry until responseStatus == 200 && response.length > 0
    When method get
    Given url baseurl

    # --- an attestor and two pupils --------------------------------------------
    * def tutorMobile = '81' + suffix
    * def pupilMobile = '82' + suffix
    * def otherMobile = '83' + suffix
    Given path 'api/v1/Tutor/invite'
    And request { name: 'Test Tutor', mobile: '#(tutorMobile)' }
    When method post
    Then status 200
    # Added rather than invited: invite skips signing when invite.signature_enabled
    # is true, its default (RegistryHelper's skipSignatureForInvite).
    Given path 'api/v1/Pupil'
    And header Authorization = admin.bearer
    And request { name: 'Test Pupil', mobile: '#(pupilMobile)', marks: '81' }
    When method post
    Then status 200
    * def pupilId = response.result.Pupil.osid
    Given path 'api/v1/Pupil'
    And header Authorization = admin.bearer
    And request { name: 'Other Pupil', mobile: '#(otherMobile)', marks: '40' }
    When method post
    Then status 200
    * def tutor = call read('token.feature') { username: '#(tutorMobile)', password: '#(password)' }
    * def pupil = call read('token.feature') { username: '#(pupilMobile)', password: '#(password)' }
    * def other = call read('token.feature') { username: '#(otherMobile)', password: '#(password)' }

    # --- the registry signs through credentials-service --------------------------
    Given path 'api/v1/Pupil', pupilId
    And header Authorization = pupil.bearer
    And retry until responseStatus == 200 && response._osCredentialId != null
    When method get
    * def credentialId = response._osCredentialId
    Given url credentialUrl
    And path 'credentials', credentialId, 'verify'
    When method get
    Then status 200
    And match response.status == 'ISSUED'
    And match response.checks[0] contains { proof: 'OK', revoked: 'OK' }

    # One wallet request: nonce, proof, credential. Returns the response.
    * def wallet = new Wallet()
    * def requestCredential =
      """
      function(bearer) {
        var nonce = karate.http(oid4vcUrl + '/oid4vc/nonce').post({}).body.c_nonce;
        return karate.http(oid4vcUrl + '/oid4vc/credential')
          .header('Authorization', bearer)
          .post({ credential_configuration_id: credentialConfigurationId,
                  proof: { proof_type: 'jwt', jwt: wallet.proof(oid4vcAudience, nonce) } });
      }
      """

    # --- the pupil asks for their marks to be attested; the tutor grants it --------
    Given url baseurl
    And path 'api/v1/send'
    And header Authorization = pupil.bearer
    And request { entityName: 'Pupil', entityId: '#(pupilId)', name: 'marksAttestation' }
    When method post
    Then status 200
    * def attestationId = response.result.attestationOSID
    # While the request is pending, the pupil's own record is refused.
    * def pending = requestCredential(pupil.bearer)
    * match pending.status == 400
    * match pending.body.message contains 'not been approved'
    Given path 'api/v1/Tutor/claims'
    And header Authorization = tutor.bearer
    And retry until responseStatus == 200 && karate.filter(response.content, function(c){ return c.entityId == pupilId }).length > 0
    When method get
    * def claim = karate.filter(response.content, function(c){ return c.entityId == pupilId })[0]
    Given path 'api/v1/Tutor/claims', claim.id, 'attest'
    And header Authorization = tutor.bearer
    And request { action: 'GRANT_CLAIM', notes: 'checked' }
    When method post
    Then status 200
    # The policy has no credentialTemplate: on V2 the registry creates a policy's
    # credential schema only at startup, not when the schema is added through the
    # API, so granting a policy with a template fails on a fresh stack.
    * def published = function(r){ return karate.filter(r.marksAttestation || [], function(a){ return a._osState == 'PUBLISHED' }) }
    Given path 'api/v1/Pupil', pupilId
    And header Authorization = pupil.bearer
    And retry until responseStatus == 200 && published(response).length > 0
    When method get
    # The granted entry carries a wallet offer: authorization_code only, so it
    # holds no claims and no code that redeems a credential without signing in.
    * def offerLink = published(response)[0]._osCredentialOffer
    * match offerLink == '#regex openid-credential-offer://\\?credential_offer=.+'
    * def offer = JSON.parse(java.net.URLDecoder.decode(offerLink.substring(offerLink.indexOf('=') + 1), 'UTF-8'))
    * match offer.credential_configuration_ids == [ '#(credentialConfigurationId)' ]
    * match offer.grants.authorization_code == '#object'
    * match offer.grants contains { 'urn:ietf:params:oauth:grant-type:pre-authorized_code': '#notpresent' }

    # --- wallet login issues the attested record ---------------------------------
    * def issued = requestCredential(pupil.bearer)
    * match issued.status == 200
    * def vc = karate.fromString(Wallet.payload(issued.body.credential)).vc
    * match vc.credentialSubject contains { name: 'Test Pupil', marks: '81' }

    # --- and refuses a record that was never attested ------------------------------
    * def refused = requestCredential(other.bearer)
    * match refused.status == 400
    * match refused.body.message contains 'not been approved'

    # --- editing the attested data cancels the approval, and issuance with it ------
    Given url baseurl
    And path 'api/v1/Pupil', pupilId
    And header Authorization = pupil.bearer
    And request { name: 'Test Pupil', mobile: '#(pupilMobile)', marks: '95' }
    When method put
    Then status 200
    Given path 'api/v1/Pupil', pupilId
    And header Authorization = pupil.bearer
    And retry until responseStatus == 200 && published(response).length == 0
    When method get
    * def afterEdit = requestCredential(pupil.bearer)
    * match afterEdit.status == 400
    * match afterEdit.body.message contains 'not been approved'
