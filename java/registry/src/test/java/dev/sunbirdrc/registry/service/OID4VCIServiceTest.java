package dev.sunbirdrc.registry.service;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.junit.Before;
import org.junit.Test;
import org.mockito.ArgumentCaptor;
import org.springframework.http.HttpEntity;
import org.springframework.http.HttpStatus;
import org.springframework.http.ResponseEntity;
import org.springframework.test.util.ReflectionTestUtils;
import org.springframework.web.client.HttpClientErrorException;
import org.springframework.web.client.ResourceAccessException;
import org.springframework.web.client.RestTemplate;

import java.net.URLDecoder;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.ArgumentMatchers.eq;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.times;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

public class OID4VCIServiceTest {

    private static final String OFFER_URL = "http://oid4vc-service:3400/oid4vc/offer";
    private static final String PREFIX = "openid-credential-offer://?credential_offer=";
    private static final String OFFER_RESPONSE = "{\"offer_id\":\"o-1\","
            + "\"credential_offer_uri\":\"http://oid4vc/oid4vc/offer/o-1\","
            + "\"credential_offer\":{\"credential_issuer\":\"http://oid4vc\","
            + "\"credential_configuration_ids\":[\"did:schema:marks\"],"
            + "\"grants\":{\"authorization_code\":{\"issuer_state\":\"o-1\"}}}}";

    private final ObjectMapper objectMapper = new ObjectMapper();
    private RestTemplate restTemplate;
    private OID4VCIService service;

    @Before
    public void setUp() {
        restTemplate = mock(RestTemplate.class);
        service = new OID4VCIService();
        ReflectionTestUtils.setField(service, "restTemplate", restTemplate);
        ReflectionTestUtils.setField(service, "oid4vcEnabled", true);
        ReflectionTestUtils.setField(service, "offerUrl", OFFER_URL);
    }

    @Test
    public void requestsAnAuthorizationCodeOfferWithoutClaims() throws Exception {
        when(restTemplate.postForEntity(eq(OFFER_URL), any(), eq(String.class))).thenReturn(new ResponseEntity<>(OFFER_RESPONSE, HttpStatus.CREATED));

        service.createAuthorizationCodeOffer("did:schema:marks");

        ArgumentCaptor<Object> request = ArgumentCaptor.forClass(Object.class);
        verify(restTemplate).postForEntity(eq(OFFER_URL), request.capture(), eq(String.class));
        JsonNode body = objectMapper.readTree((String) ((HttpEntity<?>) request.getValue()).getBody());
        assertEquals("did:schema:marks", body.get("credential_configuration_id").asText());
        assertEquals("authorization_code", body.get("grant").asText());
        assertFalse(body.has("claims"));
    }

    @Test
    public void returnsTheOfferByValueRatherThanTheExpiringUri() throws Exception {
        when(restTemplate.postForEntity(eq(OFFER_URL), any(), eq(String.class))).thenReturn(new ResponseEntity<>(OFFER_RESPONSE, HttpStatus.CREATED));

        String offer = service.createAuthorizationCodeOffer("did:schema:marks");

        assertTrue(offer.startsWith(PREFIX));
        JsonNode decoded = objectMapper.readTree(URLDecoder.decode(offer.substring(PREFIX.length()), "UTF-8"));
        assertEquals(objectMapper.readTree(OFFER_RESPONSE).get("credential_offer"), decoded);
    }

    @Test
    public void makesNoOfferWhenDisabled() {
        ReflectionTestUtils.setField(service, "oid4vcEnabled", false);

        assertNull(service.createAuthorizationCodeOffer("did:schema:marks"));
        verify(restTemplate, never()).postForEntity(anyString(), any(), eq(String.class));
    }

    @Test
    public void makesNoOfferWhenThePolicyNamesNoCredentialConfiguration() {
        assertNull(service.createAuthorizationCodeOffer(null));
        assertNull(service.createAuthorizationCodeOffer(""));
        verify(restTemplate, never()).postForEntity(anyString(), any(), eq(String.class));
    }

    @Test
    public void returnsNullInsteadOfThrowingWhenOid4vcIsUnreachable() {
        when(restTemplate.postForEntity(eq(OFFER_URL), any(), eq(String.class))).thenThrow(new ResourceAccessException("connection refused"));

        assertNull(service.createAuthorizationCodeOffer("did:schema:marks"));
        // One attempt only: the call runs inside the grant.
        verify(restTemplate, times(1)).postForEntity(eq(OFFER_URL), any(), eq(String.class));
    }

    @Test
    public void returnsNullWhenOid4vcRefusesTheOffer() {
        // e.g. "Credential configuration '...' not enabled for OID4VCI"
        when(restTemplate.postForEntity(eq(OFFER_URL), any(), eq(String.class))).thenThrow(new HttpClientErrorException(HttpStatus.NOT_FOUND));

        assertNull(service.createAuthorizationCodeOffer("did:schema:marks"));
    }

    @Test
    public void returnsNullWhenTheResponseHasNoOffer() {
        when(restTemplate.postForEntity(eq(OFFER_URL), any(), eq(String.class))).thenReturn(new ResponseEntity<>("{\"offer_id\":\"o-1\"}", HttpStatus.CREATED));

        assertNull(service.createAuthorizationCodeOffer("did:schema:marks"));
    }
}
