package dev.sunbirdrc.registry.service;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.JsonNodeFactory;
import com.fasterxml.jackson.databind.node.ObjectNode;
import org.apache.commons.lang3.exception.ExceptionUtils;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.http.HttpEntity;
import org.springframework.http.HttpHeaders;
import org.springframework.http.MediaType;
import org.springframework.http.ResponseEntity;
import org.springframework.stereotype.Service;
import org.springframework.web.client.RestTemplate;

import java.net.URLEncoder;

/**
 * Optional, flag-gated hook that asks oid4vc-service for a wallet credential
 * offer when an attestation is granted. It is deliberately fail-open: any
 * error is logged and the grant goes ahead without an offer.
 *
 * The offer uses the authorization_code grant, so it carries no claims and no
 * code that redeems a credential by itself. The holder signs in, and
 * oid4vc-service builds the credential from their registry record at that
 * moment, applying whatever attestation checks it is configured with. An offer
 * therefore never issues data that changed after the grant, and it can be
 * stored on the record: it does not expire.
 *
 * It runs inside the grant, so it makes one attempt with the registry's
 * standard timeouts and no retry: an offer is optional, and a slow or
 * unreachable oid4vc-service must not hold up attestations.
 *
 * Enabled via oid4vc.enabled=true (default false).
 */
@Service
public class OID4VCIService {

    private static final Logger logger = LoggerFactory.getLogger(OID4VCIService.class);
    private static final String OFFER_SCHEME = "openid-credential-offer://?credential_offer=";
    private static final ObjectMapper objectMapper = new ObjectMapper();

    @Value("${oid4vc.enabled:false}")
    private boolean oid4vcEnabled;

    @Value("${oid4vc.offerUrl:}")
    private String offerUrl;

    @Autowired
    private RestTemplate restTemplate;

    public boolean isEnabled() {
        return oid4vcEnabled && offerUrl != null && !offerUrl.isEmpty();
    }

    /**
     * An authorization_code wallet offer for one credential configuration, as an
     * openid-credential-offer:// link carrying the offer by value, or null when
     * the hook is off or the offer could not be made. Never throws.
     *
     * @param credentialConfigurationId the oid4vc-service credential configuration id
     */
    public String createAuthorizationCodeOffer(String credentialConfigurationId) {
        if (!isEnabled() || credentialConfigurationId == null || credentialConfigurationId.isEmpty()) {
            return null;
        }
        try {
            ObjectNode body = JsonNodeFactory.instance.objectNode();
            body.put("credential_configuration_id", credentialConfigurationId);
            body.put("grant", "authorization_code");
            HttpHeaders headers = new HttpHeaders();
            headers.setContentType(MediaType.APPLICATION_JSON);
            ResponseEntity<String> response = restTemplate.postForEntity(offerUrl, new HttpEntity<>(body.toString(), headers), String.class);
            if (!response.getStatusCode().is2xxSuccessful()) {
                logger.warn("OID4VCI offer for {} returned {}", credentialConfigurationId, response.getStatusCode());
                return null;
            }
            // By value, not credential_offer_uri: that URI points at a stored
            // session which expires, while the offer object itself does not.
            JsonNode offer = objectMapper.readTree(response.getBody()).get("credential_offer");
            if (offer == null || !offer.isObject()) {
                logger.warn("OID4VCI offer for {} had no credential_offer", credentialConfigurationId);
                return null;
            }
            logger.info("OID4VCI offer created for {}", credentialConfigurationId);
            return OFFER_SCHEME + URLEncoder.encode(offer.toString(), "UTF-8");
        } catch (Exception e) {
            // fail-open: never propagate
            logger.warn("OID4VCI offer creation failed (ignored): {}", ExceptionUtils.getStackTrace(e));
            return null;
        }
    }
}
