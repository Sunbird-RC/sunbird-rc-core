import { HttpService } from '@nestjs/axios';
import { AxiosResponse } from '@nestjs/terminus/dist/health-indicator/http/axios.interfaces';
import { DIDDocument, CredentialPayload, IssuerType } from 'vc.types';
import {
  HttpException,
  Injectable,
  InternalServerErrorException,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { W3CCredential } from 'vc.types';
import { randomUUID } from 'crypto';

@Injectable()
export class IdentityUtilsService {
  identityBaseUrl: string;
  constructor(private readonly httpService: HttpService) {
    this.identityBaseUrl = process.env.IDENTITY_BASE_URL;
    // A pooled keep-alive connection can be closed by identity-service just as
    // it is reused, failing the request with "socket hang up" (ECONNRESET) though
    // nothing is wrong. Retry such a request once. Only dropped connections:
    // HTTP errors and timeouts still fail as before.
    this.httpService?.axiosRef?.interceptors?.response?.use(undefined, (err: any) => {
      const config = err?.config;
      const dropped = err?.code === 'ECONNRESET' || /socket hang up/i.test(err?.message || '');
      if (!config || !dropped || config.__retriedDroppedConnection) throw err;
      config.__retriedDroppedConnection = true;
      this.logger.warn(`${String(config.method).toUpperCase()} ${config.url}: connection dropped, retrying once`);
      return this.httpService.axiosRef.request(config);
    });
  }

  private logger = new Logger(IdentityUtilsService.name);

  async signVC(
    credentialPlayload: CredentialPayload,
    did: IssuerType
  ): Promise<W3CCredential> {
    try {
      const signedVCResponse: AxiosResponse =
        await this.httpService.axiosRef.post(
          `${process.env.IDENTITY_BASE_URL}/utils/sign`,
          {
            DID: did,
            payload: credentialPlayload,
          }
        );
        return signedVCResponse.data as W3CCredential;
    } catch (err) {
      // identity-service refusing the document (400) or not knowing the signer (404) is the caller's
      // problem: keep its status. Anything else, including 401 and 403 (our own service token or
      // key authority), is a failure of ours.
      const status = err?.response?.status;
      if (status === 400 || status === 404) {
        const message = err.response.data?.message;
        this.logger.warn(`identity-service refused to sign (${status}): ${JSON.stringify(message)}`);
        throw new HttpException(message ?? 'Error signing VC', status);
      }
      console.log(err);
      this.logger.error('Error signing VC: ', err);
      throw new InternalServerErrorException('Error signing VC');
    }
  }

  // Signs an arbitrary payload as a compact JWS (ES256) via identity-service.
  // Used for the jwt_vc_json format.
  async signJwt(
    did: IssuerType,
    payload: object,
    header: Record<string, any> = {}
  ): Promise<string> {
    try {
      const res: AxiosResponse = await this.httpService.axiosRef.post(
        `${this.identityBaseUrl}/utils/sign-jwt`,
        { DID: did, payload, header }
      );
      return res.data?.jwt as string;
    } catch (err) {
      this.logger.error('Error signing JWT: ', err);
      throw new InternalServerErrorException('Error signing JWT');
    }
  }

  // Verifies a compact JWS via identity-service.
  async verifyJwt(
    jwt: string,
    did?: string
  ): Promise<{ verified: boolean; payload?: any; error?: string }> {
    try {
      const res: AxiosResponse = await this.httpService.axiosRef.post(
        `${this.identityBaseUrl}/utils/verify-jwt`,
        { jwt, DID: did }
      );
      return res.data;
    } catch (err) {
      // message only: the AxiosError carries the request body (the credential).
      this.logger.error(`Error verifying JWT: ${err?.message ?? err}`);
      return { verified: false, error: 'Error verifying JWT' };
    }
  }

  // Signs an SD-JWT (vc+sd-jwt) via identity-service.
  async signSdJwt(
    did: IssuerType,
    payload: Record<string, any>,
    disclosable: string[] = [],
    header: Record<string, any> = {}
  ): Promise<string> {
    try {
      const res: AxiosResponse = await this.httpService.axiosRef.post(
        `${this.identityBaseUrl}/utils/sign-sd-jwt`,
        { DID: did, payload, disclosable, header }
      );
      return res.data?.sdJwt as string;
    } catch (err) {
      this.logger.error('Error signing SD-JWT: ', err);
      throw new InternalServerErrorException('Error signing SD-JWT');
    }
  }

  // Verifies an SD-JWT via identity-service, optionally checking key binding.
  async verifySdJwt(
    sdJwt: string,
    did?: string,
    keyBinding?: { nonce?: string; audience?: string }
  ): Promise<{ verified: boolean; claims?: Record<string, any>; error?: string }> {
    try {
      const res: AxiosResponse = await this.httpService.axiosRef.post(
        `${this.identityBaseUrl}/utils/verify-sd-jwt`,
        { sdJwt, DID: did, keyBinding }
      );
      return res.data;
    } catch (err) {
      this.logger.error(`Error verifying SD-JWT: ${err?.message ?? err}`);
      return { verified: false, error: 'Error verifying SD-JWT' };
    }
  }

  // Signs an mso_mdoc (ISO/IEC 18013-5) credential via identity-service.
  async signMdoc(
    did: IssuerType,
    docType: string,
    namespaces: Record<string, Record<string, any>>,
    deviceKeyJwk?: Record<string, any>,
  ): Promise<string> {
    try {
      const res: AxiosResponse = await this.httpService.axiosRef.post(
        `${this.identityBaseUrl}/utils/sign-mdoc`,
        { DID: did, docType, namespaces, deviceKeyJwk },
      );
      return res.data?.mdoc as string;
    } catch (err) {
      this.logger.error('Error signing mdoc: ', err);
      throw new InternalServerErrorException('Error signing mdoc');
    }
  }

  // Verifies a standalone mso_mdoc credential via identity-service (issuer
  // signature + per-item digests, no device/presentation context).
  async verifyMdoc(
    mdoc: string,
  ): Promise<{ verified: boolean; claims?: Record<string, any>; docType?: string; issuer?: string; error?: string }> {
    try {
      const res: AxiosResponse = await this.httpService.axiosRef.post(
        `${this.identityBaseUrl}/utils/verify-mdoc`,
        { mdoc },
      );
      return res.data;
    } catch (err) {
      this.logger.error(`Error verifying mdoc: ${err?.message ?? err}`);
      return { verified: false, error: 'Error verifying mdoc' };
    }
  }

  async resolveDID(issuer: string): Promise<DIDDocument> {
    try {
      let url = `${this.identityBaseUrl}/did/resolve/${encodeURIComponent(issuer)}`;
      const dIDResponse: AxiosResponse = await this.httpService.axiosRef.get(
        url
      );
      return dIDResponse.data as DIDDocument;
    } catch (err) {
      this.logger.error('Error resolving DID: ', err);
      // identity-service answers 404 for a DID it does not know: that is the issuer
      // being unresolvable, unlike a transport or server failure.
      if (err?.response?.status === 404) throw new NotFoundException(`DID ${issuer} not found`);
      throw new InternalServerErrorException('Error resolving DID');
    }
  }

  // Identifier for a credential, status list or revocation list. These never sign, so they get no keys.
  // By default the DID is minted here with no DID document; RESOLVABLE_CREDENTIAL_IDS=true stores a keyless
  // document in identity-service so the DID resolves. did:web ids need identity-service's base URL, so they always go there.
  async generateIdentifier(
    alsoKnownAs: ReadonlyArray<String>,
    method: string = 'rcw'
  ): Promise<ReadonlyArray<DIDDocument>> {
    const didMethod = method?.trim() || 'rcw';
    if (process.env.RESOLVABLE_CREDENTIAL_IDS === 'true' || didMethod === 'web') {
      return this.generateDID(alsoKnownAs, didMethod, false);
    }
    return [{ id: `did:${didMethod}:${randomUUID()}` } as DIDDocument];
  }

  // withKey=false: identifier-only DID (credential, status list, revocation list); no key pair is created.
  async generateDID(
    alsoKnownAs: ReadonlyArray<String>,
    method: string = 'rcw',
    withKey: boolean = true
  ): Promise<ReadonlyArray<DIDDocument>> {
    try {
      const didGenRes: AxiosResponse = await this.httpService.axiosRef.post(
        `${process.env.IDENTITY_BASE_URL}/did/generate`,
        {
          content: [
            {
              alsoKnownAs: alsoKnownAs,
              services: [
                {
                  id: 'CredentialsService',
                  type: 'CredentialDIDService',
                },
              ],
              method,
              withKey,
            },
          ],
        }
      );
      return didGenRes.data as ReadonlyArray<DIDDocument>;
    } catch (err) {
      this.logger.error('Error generating DID: ', err);
      throw new InternalServerErrorException('Error generating DID');
    }
  }
}
