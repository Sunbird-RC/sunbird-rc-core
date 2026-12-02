import {
  Body,
  Controller,
  Delete,
  Get,
  Query,
  Param,
  Post,
  Res,
  BadRequestException,
  Req,
} from '@nestjs/common';
import { CredentialsService } from './credentials.service';
import { GetCredentialsBySubjectOrIssuer } from './dto/getCredentialsBySubjectOrIssuer.dto';
import { IssueCredentialDTO } from './dto/issue-credential.dto';
import { RenderTemplateDTO } from './dto/renderTemplate.dto';
import { RENDER_OUTPUT } from './enums/renderOutput.enum';
import { Request, Response } from 'express';
import { ApiBody, ApiQuery, ApiResponse, ApiTags } from '@nestjs/swagger';
import { string } from 'zod';
import { Credential } from 'src/app.interface';
import { GetCredentialsByTagsResponseDTO } from './dto/getCredentialsByTags.dto';
import { GetCredentialByIdResponseDTO } from './dto/getCredentialById.dto';
import { RevocationListDTO } from './dto/revocaiton-list.dto';
import { VerifyCredentialDTO } from './dto/verify-credential.dto';
import { StatusChangeDTO } from './dto/status-change.dto';

// If-None-Match may carry several tags and weak (W/) prefixes.
const etagMatches = (etag: string, header?: string | string[]) =>
  !!header &&
  String(header)
    .split(',')
    .map((v) => v.trim().replace(/^W\//, ''))
    .some((v) => v === etag || v === '*');

@Controller('credentials')
export class CredentialsController {
  constructor(private readonly credentialsService: CredentialsService) {}

  @ApiTags('Issuing')
  @ApiQuery({
    name: 'tags',
    description: 'A comma separated string of tags to filter by',
    type: string,
  })
  @ApiResponse({
    type: GetCredentialsByTagsResponseDTO,
    status: 200,
    description: 'Successful operation',
  })
  @Get()
  getCredentials(
    @Query('tags') tags: string,
    @Query('page') page: string,
    @Query('limit') limit: string
  ) {
    return this.credentialsService.getCredentials(
      tags.split(','),
      isNaN(parseInt(page)) ? 1 : parseInt(page),
      isNaN(parseInt(limit)) ? 10 : parseInt(limit)
    );
  }

  @Post('/search')
  getCredentialsBySubject(
    @Body() getCreds: GetCredentialsBySubjectOrIssuer,
    @Query('page') page: string,
    @Query('limit') limit: string
  ) {
    return this.credentialsService.getCredentialsBySubjectOrIssuer(
      getCreds,
      isNaN(parseInt(page)) ? 1 : parseInt(page),
      isNaN(parseInt(limit)) ? 10 : parseInt(limit)
    );
  }

  @ApiTags('Status')
  @Get('status-reasons')
  @ApiQuery({ name: 'action', required: false, description: 'revoke, suspend or reinstate. Without it, all three are returned.' })
  @ApiResponse({ description: 'The reason codes a caller may use, per action, with a label and description for display: { REVOKE: [{ code, label, description }], ... }' })
  getStatusReasons(@Query('action') action?: string) {
    return this.credentialsService.getStatusReasons(action);
  }

  @Get(':id')
  @ApiResponse({
    type: GetCredentialByIdResponseDTO,
    description: 'Returns a credential with the given id',
  })
  getCredentialById(@Param('id') id: string, @Req() req: Request) {
    const accept: string = req.headers['accept']?.trim() || 'application/json';
    const requestedTemplateId: string = req.headers['templateid'] as string;
    const externalTemplate: string = req.headers['template'] as string;

    if (!requestedTemplateId && !externalTemplate && ['application/pdf', 'text/html'].indexOf(accept) > -1)
      throw new BadRequestException('Template id or template is required');
    else if (!requestedTemplateId && !externalTemplate && accept === 'application/json')
      return this.credentialsService.getCredentialById(
        id,
        requestedTemplateId,
        externalTemplate,
        RENDER_OUTPUT.JSON
      );

    let output = RENDER_OUTPUT.JSON;
    switch (accept) {
      case 'application/json':
        output = RENDER_OUTPUT.JSON;
        break;
      case 'application/pdf':
        output = RENDER_OUTPUT.PDF;
        break;
      case 'text/html':
        output = RENDER_OUTPUT.HTML;
        break;
      case 'text/plain':
        output = RENDER_OUTPUT.STRING;
        break;
      case 'image/svg+xml':
        output = RENDER_OUTPUT.QR;
    }
    return this.credentialsService.getCredentialById(id, requestedTemplateId, externalTemplate, output);
  }

  @Post('issue')
  issueCredentials(@Body() issueRequest: IssueCredentialDTO) {
    return this.credentialsService.issueCredential(issueRequest);
  }

  @Delete(':id')
  deleteCredential(@Param('id') id: string) {
    return this.credentialsService.deleteCredential(id);
  }

  @ApiTags('Status')
  @Post(':id/revoke')
  @ApiResponse({ description: 'Revokes the credential permanently. Needs a reasonCode from GET /credentials/status-reasons?action=revoke and may carry a short note.' })
  revokeCredential(@Param('id') id: string, @Body() body: StatusChangeDTO) {
    return this.credentialsService.revokeCredential(id, body);
  }

  @ApiTags('Status')
  @Post(':id/suspend')
  @ApiResponse({ description: 'Suspends an ISSUED credential (reversible). Needs a reasonCode from GET /credentials/status-reasons?action=suspend and may carry a short note.' })
  suspendCredential(@Param('id') id: string, @Body() body: StatusChangeDTO) {
    return this.credentialsService.suspendCredential(id, body);
  }

  @ApiTags('Status')
  @Post(':id/reinstate')
  @ApiResponse({ description: 'Reinstates a SUSPENDED credential. Needs a reasonCode from GET /credentials/status-reasons?action=reinstate and may carry a short note. A revoked credential is refused (409).' })
  reinstateCredential(@Param('id') id: string, @Body() body: StatusChangeDTO) {
    return this.credentialsService.reinstateCredential(id, body);
  }

  @ApiTags('Status')
  @Get(':id/status-history')
  @ApiResponse({ description: 'Every status change of the credential, oldest first: action, states, reason code, note and time.' })
  getStatusHistory(@Param('id') id: string) {
    return this.credentialsService.getStatusHistory(id);
  }

  @Get(':id/verify')
  verifyCredentialById(@Param('id') credId: string) {
    return this.credentialsService.verifyCredentialById(credId);
  }

  @Post('/verify')
  verifyCredential(@Body() verifyRequest: VerifyCredentialDTO) {
    return this.credentialsService.verifyCredential(
      verifyRequest.verifiableCredential as any,
      undefined,
      verifyRequest.options
    );
  }

  // Status lists are public: no login, cacheable (Cache-Control from the list's
  // ttl, ETag so verifiers can revalidate with If-None-Match), and nothing here
  // records who fetches them. Do not add per-request logging to these two routes.
  @Get('status-list/:id')
  @ApiResponse({
    description:
      'Returns the signed status list credential (W3C Bitstring Status List; older lists are RevocationList2020). Public and cacheable.',
  })
  async getStatusListCredential(@Param('id') id: string, @Res() res: Response, @Req() req?: Request) {
    const { signed, etag, ttlSeconds } = await this.credentialsService.getStatusListCredentialWithMeta(id);
    res.header('ETag', etag).header('Cache-Control', `max-age=${ttlSeconds}`);
    if (etagMatches(etag, req?.headers?.['if-none-match'])) return res.status(304).send();
    return res.send(signed);
  }

  @Get('status-list/:id/token')
  @ApiResponse({
    description:
      'Returns the IETF Token Status List for the given status list as an issuer-signed statuslist+jwt. A signed token is reused until the list changes or its ttl passes. Public and cacheable.',
  })
  async getStatusListToken(@Param('id') id: string, @Res() res: Response, @Req() req?: Request) {
    const { token, ttl, etag } = await this.credentialsService.getStatusListToken(id);
    res
      .header('Content-Type', 'application/statuslist+jwt')
      .header('ETag', etag)
      .header('Cache-Control', `max-age=${ttl}`);
    if (etagMatches(etag, req?.headers?.['if-none-match'])) return res.status(304).send();
    return res.send(token);
  }

  @Get('revocation-list')
  @ApiResponse({
    type: Array<RevocationListDTO>,
    description: 'Returns a list of revocked credentials',
  })
  getRevocationList(
    @Query('issuerId') issuerId : string,
    @Query('page') page: string,
    @Query('limit') limit: string
  ) {

    return this.credentialsService.getRevocationList(
      issuerId,
      isNaN(parseInt(page)) ? 1 : parseInt(page),
      isNaN(parseInt(limit)) ? 1000 : parseInt(limit)
    );
  }
}
