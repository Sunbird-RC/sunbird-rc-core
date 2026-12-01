export class StatusChangeDTO {
  // who is making the change (recorded in the status history)
  actor: string;
  // why (recorded in the status history)
  reason: string;
}
