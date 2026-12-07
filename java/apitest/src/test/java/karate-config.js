function fn() {
  var env = karate.env; // get system property 'karate.env'
  karate.log('karate.env system property was:', env);
  if (!env) {
    env = 'dev';
  }
  var config = {
    env: env,
    baseurl: 'http://localhost:8081'
  }
  // CI can be slow with 16+ containers running; give services 90s to respond
  karate.configure('connectTimeout', 10000);
  karate.configure('readTimeout', 90000);
  if (env == 'dev') {
    // customize
    // e.g. config.foo = 'bar';
  } else if (env == 'e2e') {
    // customize
  } else if (env == 'v2') {
    // make test-v2. Override with environment variables to run against another stack.
    var envOr = function(name, fallback) {
      var value = java.lang.System.getenv(name);
      return value ? value : fallback;
    };
    // docker-compose.yml publishes the registry on 8091.
    config.baseurl = envOr('REGISTRY_URL', 'http://localhost:8091');
    config.keycloakUrl = envOr('KEYCLOAK_URL', 'http://localhost:8080');
    config.identityUrl = envOr('IDENTITY_URL', 'http://localhost:3332');
    config.schemaUrl = envOr('SCHEMA_URL', 'http://localhost:3333');
    config.credentialUrl = envOr('CREDENTIAL_URL', 'http://localhost:3000');
    config.oid4vcUrl = envOr('OID4VC_URL', 'http://localhost:3400');
    // The issuer identifier wallets put in a proof's aud: oid4vc-service's PUBLIC_URL.
    config.oid4vcAudience = envOr('OID4VC_AUDIENCE', 'http://localhost:3400');
  }
  return config;
}