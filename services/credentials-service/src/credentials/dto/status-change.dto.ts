export class StatusChangeDTO {
  // one of the codes allowed for the action (see status-reasons.ts)
  reasonCode: string;
  // optional free text, up to 500 characters; do not enter personal data
  note?: string;
}
