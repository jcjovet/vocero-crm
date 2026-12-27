// Fase 6.6.5: una única conversación real, sin comodines ni modo global.
const id = (v: unknown): v is string =>
  typeof v === "string" && /^[A-Za-z0-9_.:-]{1,160}$/.test(v);
export function readEvolutionQaScope(env: Record<string, string | undefined> = process.env) {
  const org = env.EVOLUTION_AI_QA_ORG_ID;
  const conversation = env.EVOLUTION_AI_QA_CONVERSATION_ID;
  const contact = env.EVOLUTION_AI_QA_CONTACT_ID;
  const recipient = env.EVOLUTION_AI_QA_RECIPIENT;
  if (!id(org) || !id(conversation) || !id(contact) ||
      typeof recipient !== "string" || !/^[1-9][0-9]{6,14}$/.test(recipient)) return null;
  return { org, conversation, contact, recipient };
}
export function hasEvolutionQaScope(env: Record<string, string | undefined> = process.env) {
  return env.EVOLUTION_AI_QA_ONLY === "on" || ["ORG_ID", "CONVERSATION_ID", "CONTACT_ID", "RECIPIENT"]
    .some(k => Boolean(env["EVOLUTION_AI_QA_" + k]));
}
export type QaTarget = {
  conversation: { id: string; organizationId: string; contactId: string; channel: string; isTest: boolean; aiEnabled: boolean; handoffAt: unknown };
  contact: { id: string; organizationId: string; channel: string };
  recipient: string;
};
export function matchesEvolutionQaScope(scope: ReturnType<typeof readEvolutionQaScope>, target: QaTarget): boolean {
  const c = target.conversation, p = target.contact;
  return Boolean(scope && c.organizationId === scope.org && p.organizationId === scope.org &&
    c.id === scope.conversation && c.contactId === scope.contact && p.id === scope.contact &&
    c.channel === "whatsapp" && p.channel === "whatsapp" && c.isTest === false &&
    c.aiEnabled === true && c.handoffAt === null && target.recipient === scope.recipient);
}
