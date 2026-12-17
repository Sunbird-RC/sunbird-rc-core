package e2e.v2;

import java.math.BigInteger;
import java.nio.charset.StandardCharsets;
import java.security.GeneralSecurityException;
import java.security.KeyPair;
import java.security.KeyPairGenerator;
import java.security.Signature;
import java.security.interfaces.ECPublicKey;
import java.security.spec.ECGenParameterSpec;
import java.util.Arrays;
import java.util.Base64;

/**
 * A holder's wallet, for the OID4VCI steps in registry-v2.feature: one P-256
 * key, and the proof-of-possession JWT a wallet sends with a credential request.
 * JDK only, so the test module needs no extra dependency.
 */
public final class Wallet {

    private static final Base64.Encoder B64 = Base64.getUrlEncoder().withoutPadding();

    private final KeyPair keys;

    public Wallet() throws GeneralSecurityException {
        KeyPairGenerator generator = KeyPairGenerator.getInstance("EC");
        generator.initialize(new ECGenParameterSpec("secp256r1"));
        keys = generator.generateKeyPair();
    }

    /** An openid4vci-proof+jwt for one c_nonce, carrying the public key as `jwk`. */
    public String proof(String audience, String nonce) throws GeneralSecurityException {
        ECPublicKey pub = (ECPublicKey) keys.getPublic();
        String jwk = "{\"kty\":\"EC\",\"crv\":\"P-256\",\"x\":\"" + b64(coordinate(pub.getW().getAffineX()))
                + "\",\"y\":\"" + b64(coordinate(pub.getW().getAffineY())) + "\"}";
        String header = "{\"alg\":\"ES256\",\"typ\":\"openid4vci-proof+jwt\",\"jwk\":" + jwk + "}";
        String payload = "{\"aud\":\"" + audience + "\",\"iat\":" + System.currentTimeMillis() / 1000
                + ",\"nonce\":\"" + nonce + "\"}";
        String signingInput = b64(header.getBytes(StandardCharsets.UTF_8)) + "."
                + b64(payload.getBytes(StandardCharsets.UTF_8));
        Signature signer = Signature.getInstance("SHA256withECDSA");
        signer.initSign(keys.getPrivate());
        signer.update(signingInput.getBytes(StandardCharsets.US_ASCII));
        return signingInput + "." + b64(derToJose(signer.sign()));
    }

    /** The payload of a compact JWT, as a JSON string. Not verified. */
    public static String payload(String jwt) {
        return new String(Base64.getUrlDecoder().decode(jwt.split("\\.")[1]), StandardCharsets.UTF_8);
    }

    private static String b64(byte[] bytes) {
        return B64.encodeToString(bytes);
    }

    /** A P-256 coordinate as exactly 32 unsigned big-endian bytes. */
    private static byte[] coordinate(BigInteger value) {
        byte[] raw = value.toByteArray();
        byte[] out = new byte[32];
        int length = Math.min(raw.length, 32);
        System.arraycopy(raw, raw.length - length, out, 32 - length, length);
        return out;
    }

    /**
     * JCA signs ES256 as DER, SEQUENCE { INTEGER r, INTEGER s }; JWS wants r || s,
     * 32 bytes each. A P-256 signature is at most 72 bytes, so every length here
     * fits the short form.
     */
    private static byte[] derToJose(byte[] der) {
        int rLength = der[3];
        byte[] r = Arrays.copyOfRange(der, 4, 4 + rLength);
        int sOffset = 4 + rLength + 2;
        byte[] s = Arrays.copyOfRange(der, sOffset, sOffset + der[sOffset - 1]);
        byte[] out = new byte[64];
        System.arraycopy(coordinate(new BigInteger(1, r)), 0, out, 0, 32);
        System.arraycopy(coordinate(new BigInteger(1, s)), 0, out, 32, 32);
        return out;
    }
}
